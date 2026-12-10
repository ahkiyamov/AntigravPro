import { randomBytes } from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from './prisma.js';

// Demo data for local development only.
//
//   npm run seed                                   (development)
//   NODE_ENV=production npm run seed:prod -- --force
//
// There is deliberately no auto-seed on server start any more. It used to create
// accounts with published passwords (albert/albert, alex/password123) the first
// time an empty database was seen - which on a fresh cloud volume means a login
// that everyone who read the repository already knows.

const DEMO_USERS = [
  { username: 'alex', email: 'alex@example.com' },
  { username: 'maria', email: 'maria@example.com' },
  { username: 'john', email: 'john@example.com' },
];

const GENERAL_ROOM_NAME = 'Общий чат';

async function main(): Promise<void> {
  const force = process.argv.includes('--force');

  if (process.env.NODE_ENV === 'production' && !force) {
    throw new Error(
      'Refusing to seed a production database. Re-run with --force if this is really what you want.'
    );
  }

  const password = process.env.SEED_PASSWORD ?? randomBytes(9).toString('base64url');
  const passwordHash = await bcrypt.hash(password, 10);

  for (const { username, email } of DEMO_USERS) {
    await prisma.user.upsert({
      where: { username },
      update: {},
      create: {
        username,
        email,
        password: passwordHash,
        avatar: `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(username)}`,
        status: 'offline',
      },
    });
  }

  let general = await prisma.room.findFirst({
    where: { name: GENERAL_ROOM_NAME, isGroup: true },
  });

  if (!general) {
    general = await prisma.room.create({
      data: { name: GENERAL_ROOM_NAME, isGroup: true },
    });
  }

  const users = await prisma.user.findMany({
    where: { username: { in: DEMO_USERS.map((u) => u.username) } },
    orderBy: { username: 'asc' },
  });

  for (const user of users) {
    await prisma.roomMember.upsert({
      where: { roomId_userId: { roomId: general.id, userId: user.id } },
      update: {},
      create: { roomId: general.id, userId: user.id },
    });
  }

  const messageCount = await prisma.message.count({ where: { roomId: general.id } });

  if (messageCount === 0) {
    const [first, second] = users;

    if (first) {
      await prisma.message.create({
        data: {
          roomId: general.id,
          senderId: first.id,
          content: 'Всем привет! Добро пожаловать в наш новый чат! 🚀',
        },
      });
    }

    if (second) {
      await prisma.message.create({
        data: {
          roomId: general.id,
          senderId: second.id,
          content: 'Привет! Сообщения приходят мгновенно, дизайн отличный! 🎉',
        },
      });
    }
  }

  console.log('Seed completed.');
  console.log(`Demo users: ${DEMO_USERS.map((u) => u.username).join(', ')}`);
  console.log(
    process.env.SEED_PASSWORD
      ? 'Password: taken from SEED_PASSWORD'
      : `Password: ${password}  (generated, save it now)`
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
