import { initializeApp, cert, App } from 'firebase-admin/app';
import { getMessaging, MulticastMessage } from 'firebase-admin/messaging';
import fs from 'fs';
import path from 'path';

import { prisma } from '../prisma.js';
import { config, FirebaseCredentials } from '../config.js';

// FCM accepts at most 500 tokens per multicast call.
const MULTICAST_LIMIT = 500;

// This file used to look for firebase-service-account.json in the working
// directory. The Dockerfile does not copy it (correctly - it is a secret), so in
// a container the file was never there, the SDK silently stayed uninitialized,
// and every notification ended up in the "would send push" simulation branch.
// Push looked configured and did nothing. Credentials now come from the
// environment, and their absence is reported instead of hidden.
export type PushStatus = 'ready' | 'disabled' | 'error';

let pushStatus: PushStatus = 'disabled';
let pushStatusDetail = 'FIREBASE_SERVICE_ACCOUNT is not set';

let firebaseApp: App | null = null;

const resolveCredentials = (): { credentials: FirebaseCredentials; source: string } | null => {
  if (config.firebaseCredentials) {
    return { credentials: config.firebaseCredentials, source: 'FIREBASE_SERVICE_ACCOUNT' };
  }

  // Local development convenience only: a key file next to the server. Ignored in
  // production so that a stray file in the image can never be the config source.
  if (!config.isProduction) {
    const filePath = path.resolve(process.cwd(), 'firebase-service-account.json');

    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, string>;

      return {
        credentials: {
          projectId: parsed.project_id ?? parsed.projectId,
          clientEmail: parsed.client_email ?? parsed.clientEmail,
          privateKey: (parsed.private_key ?? parsed.privateKey ?? '').replace(/\\n/g, '\n'),
        },
        source: filePath,
      };
    }
  }

  return null;
};

const initializePush = (): void => {
  const resolved = resolveCredentials();

  if (!resolved) {
    pushStatus = 'disabled';
    pushStatusDetail = 'FIREBASE_SERVICE_ACCOUNT is not set';
    console.warn(
      '⚠️  [FCM] Push notifications are DISABLED: FIREBASE_SERVICE_ACCOUNT is not set. ' +
        'Messages still work, but no phone will be woken up. To enable: Firebase Console -> ' +
        'Project settings -> Service accounts -> Generate new private key, then put its ' +
        'base64 into the FIREBASE_SERVICE_ACCOUNT environment variable ' +
        '(`base64 -w0 firebase-service-account.json`).'
    );
    return;
  }

  try {
    firebaseApp = initializeApp({
      credential: cert({
        projectId: resolved.credentials.projectId,
        clientEmail: resolved.credentials.clientEmail,
        privateKey: resolved.credentials.privateKey,
      }),
    });

    // Initialize the messaging module eagerly: a malformed private key only blows
    // up on first use otherwise, long after startup.
    getMessaging(firebaseApp);

    pushStatus = 'ready';
    pushStatusDetail = `project ${resolved.credentials.projectId}, source ${resolved.source}`;
    console.log(`✅ [FCM] Push notifications enabled (${pushStatusDetail}).`);
  } catch (error) {
    firebaseApp = null;
    pushStatus = 'error';
    pushStatusDetail = error instanceof Error ? error.message : String(error);
    console.error(
      `❌ [FCM] Push notifications are BROKEN: credentials from ${resolved.source} were ` +
        `rejected - ${pushStatusDetail}`
    );
  }
};

initializePush();

export const getPushStatus = (): { status: PushStatus; detail: string } => ({
  status: pushStatus,
  detail: pushStatusDetail,
});

// Save or update device token for user
export const saveDeviceToken = async (userId: string, token: string) => {
  try {
    await prisma.deviceToken.upsert({
      where: { token },
      update: { userId },
      create: { userId, token },
    });
    console.log(`📱 [FCM] Saved device token for user ${userId}`);
  } catch (err) {
    console.error('Error saving device token:', err);
  }
};

// Send push notification to target users
export const sendPushToUsers = async (
  userIds: string[],
  payload: {
    title: string;
    body: string;
    roomId: string;
    avatar?: string | null;
  }
) => {
  try {
    if (userIds.length === 0) return;

    // 1. Fetch tokens for these users from database
    const deviceRecords = await prisma.deviceToken.findMany({
      where: {
        userId: { in: userIds },
      },
    });

    if (deviceRecords.length === 0) {
      return;
    }

    const tokens = deviceRecords.map((d) => d.token);

    if (pushStatus !== 'ready' || !firebaseApp) {
      // Visible in the logs on purpose: this is the difference between "the phone
      // did not ring because nobody has a token" and "push is not configured".
      console.warn(
        `🔇 [FCM] Push not sent to ${tokens.length} device(s): status=${pushStatus} (${payload.roomId})`
      );
      return;
    }

    const messaging = getMessaging(firebaseApp);
    const invalidTokens: string[] = [];
    let successCount = 0;
    let failureCount = 0;

    for (let offset = 0; offset < tokens.length; offset += MULTICAST_LIMIT) {
      const chunk = tokens.slice(offset, offset + MULTICAST_LIMIT);

      const message: MulticastMessage = {
        tokens: chunk,
        notification: {
          title: payload.title,
          body: payload.body,
        },
        data: {
          roomId: payload.roomId,
        },
        android: {
          priority: 'high',
          notification: {
            channelId: 'chat_messages',
            sound: 'default',
            defaultSound: true,
            defaultVibrateTimings: true,
            priority: 'high',
            visibility: 'public',
          },
        },
      };

      const response = await messaging.sendEachForMulticast(message);
      successCount += response.successCount;
      failureCount += response.failureCount;

      response.responses.forEach((resp, idx) => {
        if (resp.success) return;

        const errCode = resp.error?.code;

        if (
          errCode === 'messaging/invalid-registration-token' ||
          errCode === 'messaging/registration-token-not-registered'
        ) {
          invalidTokens.push(chunk[idx]);
        } else {
          console.error(`[FCM] send failed for one token: ${errCode ?? resp.error?.message}`);
        }
      });
    }

    console.log(
      `🚀 [FCM] Push sent: ${successCount} success, ${failureCount} failed, ${tokens.length} total.`
    );

    if (invalidTokens.length > 0) {
      await prisma.deviceToken.deleteMany({
        where: { token: { in: invalidTokens } },
      });
      console.log(`🧹 [FCM] Cleaned up ${invalidTokens.length} expired tokens.`);
    }
  } catch (err) {
    console.error('Error sending push notification via FCM:', err);
  }
};
