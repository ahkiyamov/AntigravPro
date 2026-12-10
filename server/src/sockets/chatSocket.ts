import { Server, Socket } from 'socket.io';
import { verifySocketToken } from '../middlewares/auth.js';
import { prisma } from '../prisma.js';
import { sendPushToUsers } from '../services/fcmService.js';

// userId -> Set of active socket ids
const onlineUsers = new Map<string, Set<string>>();

const MAX_TEXT_LENGTH = 4000;
const MAX_MEDIA_URL_LENGTH = 512;

// Attachments must point at something the server itself serves: a path returned
// by POST /api/uploads, or an absolute http(s) URL. Base64 data URLs are no
// longer accepted - they were the old storage format, they bloat SQLite, and a
// single phone photo exceeds the Socket.IO frame limit anyway.
const validMediaUrl = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_MEDIA_URL_LENGTH) {
    return null;
  }

  if (value.startsWith('/uploads/')) return value;
  if (/^https?:\/\//i.test(value)) return value;

  return null;
};

// Every authenticated socket joins a personal room. Events that are meant for
// "all members of a chat" are addressed to these rooms, so they reach exactly
// the participants regardless of which chat they currently have open.
const userRoom = (userId: string): string => `user:${userId}`;

const isMember = async (roomId: string, userId: string): Promise<boolean> => {
  const member = await prisma.roomMember.findUnique({
    where: { roomId_userId: { roomId, userId } },
    select: { id: true },
  });

  return Boolean(member);
};

const validRoomId = (roomId: unknown): roomId is string =>
  typeof roomId === 'string' && roomId.length > 0 && roomId.length <= 64;

export const setupChatSockets = (io: Server) => {
  // Authentication middleware
  io.use((socket: Socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) {
      return next(new Error('Authentication error: Token required'));
    }

    const payload = verifySocketToken(token);
    if (!payload) {
      return next(new Error('Authentication error: Invalid token'));
    }

    socket.data.userId = payload.userId;
    socket.data.username = payload.username;
    next();
  });

  io.on('connection', async (socket: Socket) => {
    const userId: string = socket.data.userId;
    const username: string = socket.data.username;

    // Personal room, joined on connect: no membership check needed, the room id
    // is derived from the authenticated userId.
    await socket.join(userRoom(userId));

    // Track online user
    if (!onlineUsers.has(userId)) {
      onlineUsers.set(userId, new Set());
      // First connection for this user - mark as online in DB & broadcast
      await prisma.user.update({
        where: { id: userId },
        data: { status: 'online' },
      }).catch(() => {});

      io.emit('user_status_changed', { userId, status: 'online' });
    }
    onlineUsers.get(userId)!.add(socket.id);

    // Send currently online user IDs to the connected client
    socket.emit('online_users_list', Array.from(onlineUsers.keys()));

    // Join room. Previously this was `socket.join(roomId)` with no check at all,
    // so any authenticated user could subscribe to any room and receive its
    // messages. Membership is now verified against the database.
    socket.on('join_room', async (roomId: unknown) => {
      if (!validRoomId(roomId)) return;

      try {
        if (!(await isMember(roomId, userId))) {
          socket.emit('error', { message: 'Нет доступа к этому чату' });
          return;
        }

        await socket.join(roomId);
      } catch (error) {
        console.error('Error joining room:', error);
        socket.emit('error', { message: 'Не удалось открыть чат' });
      }
    });

    // Leave room
    socket.on('leave_room', (roomId: unknown) => {
      if (!validRoomId(roomId)) return;
      socket.leave(roomId);
    });

    // Handle new message
    socket.on('send_message', async (data: { roomId: string; content?: string; imageUrl?: string; audioUrl?: string }) => {
      try {
        const roomId = data?.roomId;
        if (!validRoomId(roomId)) return;

        const content = typeof data.content === 'string' ? data.content.trim() : '';
        const imageUrl = validMediaUrl(data.imageUrl);
        const audioUrl = validMediaUrl(data.audioUrl);

        if ((data.imageUrl && !imageUrl) || (data.audioUrl && !audioUrl)) {
          socket.emit('error', { message: 'Вложение нужно сначала загрузить через /api/uploads' });
          return;
        }

        if (!content && !imageUrl && !audioUrl) return;

        if (content.length > MAX_TEXT_LENGTH) {
          socket.emit('error', { message: `Сообщение длиннее ${MAX_TEXT_LENGTH} символов` });
          return;
        }

        // Verify membership
        if (!(await isMember(roomId, userId))) {
          socket.emit('error', { message: 'Вы не состоите в этом чате' });
          return;
        }

        // One query for both the room_updated fan-out and the push notifications.
        const members = await prisma.roomMember.findMany({
          where: { roomId },
          select: { userId: true, room: { select: { name: true, isGroup: true } } },
        });

        const message = await prisma.message.create({
          data: {
            content,
            imageUrl,
            audioUrl,
            roomId,
            senderId: userId,
          },
          include: {
            sender: {
              select: {
                id: true,
                username: true,
                avatar: true,
              },
            },
          },
        });

        // Deliver to sockets that currently have the chat open
        io.to(roomId).emit('receive_message', message);

        // Update the chat list of every participant only. This used to be
        // `io.emit('room_updated', ...)`, i.e. every connected client - including
        // people who are not in the room - received the room id and the text of
        // the last message, private conversations included.
        for (const member of members) {
          io.to(userRoom(member.userId)).emit('room_updated', {
            roomId,
            lastMessage: message,
          });
        }

        // Send FCM Push notification to all other members (wakes up mobile phones with sound even if closed)
        const recipients = members.filter((member) => member.userId !== userId);
        const room = members[0]?.room;

        if (recipients.length > 0 && room) {
          const pushTitle = room.isGroup
            ? `${message.sender.username} (#${room.name})`
            : message.sender.username;
          const pushBody =
            message.content ||
            (message.imageUrl
              ? '📷 Изображение'
              : message.audioUrl
              ? '🎤 Голосовое сообщение'
              : 'Новое сообщение');

          sendPushToUsers(
            recipients.map((member) => member.userId),
            {
              title: pushTitle,
              body: pushBody,
              roomId,
              avatar: message.sender.avatar,
            }
          ).catch((err) => console.error('FCM dispatch error:', err));
        }
      } catch (error) {
        console.error('Error handling send_message:', error);
        socket.emit('error', { message: 'Ошибка при отправке сообщения' });
      }
    });

    // Handle edit message
    socket.on('edit_message', async (data: { messageId: string; roomId: string; newContent: string }) => {
      try {
        const { messageId, newContent } = data ?? {};
        if (!messageId || typeof newContent !== 'string' || !newContent.trim()) return;

        if (newContent.trim().length > MAX_TEXT_LENGTH) {
          socket.emit('error', { message: `Сообщение длиннее ${MAX_TEXT_LENGTH} символов` });
          return;
        }

        const message = await prisma.message.findUnique({
          where: { id: messageId },
        });

        if (!message || message.senderId !== userId) {
          socket.emit('error', { message: 'Нет прав на редактирование' });
          return;
        }

        const updated = await prisma.message.update({
          where: { id: messageId },
          data: {
            content: newContent.trim(),
            isEdited: true,
          },
          include: {
            sender: {
              select: {
                id: true,
                username: true,
                avatar: true,
              },
            },
          },
        });

        // Trust the stored roomId, not the one supplied by the client.
        io.to(message.roomId).emit('message_edited', updated);

        const members = await prisma.roomMember.findMany({
          where: { roomId: message.roomId },
          select: { userId: true },
        });

        for (const member of members) {
          io.to(userRoom(member.userId)).emit('room_updated', {
            roomId: message.roomId,
            lastMessage: updated,
          });
        }
      } catch (error) {
        console.error('Error editing message:', error);
      }
    });

    // Handle delete message
    socket.on('delete_message', async (data: { messageId: string; roomId: string }) => {
      try {
        const { messageId } = data ?? {};
        if (!messageId) return;

        const message = await prisma.message.findUnique({
          where: { id: messageId },
        });

        if (!message || message.senderId !== userId) {
          socket.emit('error', { message: 'Нет прав на удаление' });
          return;
        }

        await prisma.message.delete({
          where: { id: messageId },
        });

        io.to(message.roomId).emit('message_deleted', { messageId, roomId: message.roomId });
      } catch (error) {
        console.error('Error deleting message:', error);
      }
    });

    // Typing status
    socket.on('typing_start', (roomId: unknown) => {
      if (!validRoomId(roomId)) return;

      socket.to(roomId).emit('user_typing', {
        roomId,
        userId,
        username,
      });
    });

    socket.on('typing_stop', (roomId: unknown) => {
      if (!validRoomId(roomId)) return;

      socket.to(roomId).emit('user_stop_typing', {
        roomId,
        userId,
      });
    });

    // Disconnect
    socket.on('disconnect', async () => {
      const userSockets = onlineUsers.get(userId);
      if (userSockets) {
        userSockets.delete(socket.id);
        if (userSockets.size === 0) {
          onlineUsers.delete(userId);

          // Mark offline in DB and broadcast
          await prisma.user.update({
            where: { id: userId },
            data: { status: 'offline' },
          }).catch(() => {});

          io.emit('user_status_changed', { userId, status: 'offline' });
        }
      }
    });
  });
};
