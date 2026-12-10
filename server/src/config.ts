import dotenv from 'dotenv';
import path from 'path';

// Loaded once, at import time. `index.ts` imports this module first so that
// every other module already sees a populated `process.env`.
dotenv.config();

const MIN_SECRET_LENGTH = 32;

// Origins used by the Capacitor shell. The Android build opens the bundled app
// on https://localhost, iOS on capacitor://localhost. Origin headers are set by
// the browser/webview and cannot be spoofed by page JavaScript.
const APP_SHELL_ORIGINS = ['https://localhost', 'capacitor://localhost', 'http://localhost'];

const fail = (message: string): never => {
  throw new Error(`[config] ${message}`);
};

/**
 * firebase-admin's `cert()` reads camelCase fields, while the JSON file Google
 * hands out uses snake_case. Passing the parsed file straight to `cert()`
 * (which is what this project used to do) leaves projectId/clientEmail
 * undefined and the first send fails with a confusing PEM error.
 */
export interface FirebaseCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

const readJwtSecret = (): string => {
  const secret = (process.env.JWT_SECRET ?? '').trim();

  if (secret.length === 0) {
    return fail(
      'JWT_SECRET is not set. The server refuses to start without it, because a ' +
        'hardcoded fallback would let anyone forge auth tokens. Local development: ' +
        'copy server/.env.example to server/.env and put the output of ' +
        '`openssl rand -base64 48` there. Amvera: add the JWT_SECRET variable in ' +
        'the project settings.'
    );
  }

  if (secret.length < MIN_SECRET_LENGTH) {
    return fail(
      `JWT_SECRET is too short (${secret.length} chars). Use at least ` +
        `${MIN_SECRET_LENGTH} random characters, e.g. \`openssl rand -base64 48\`.`
    );
  }

  return secret;
};

const readPort = (): number => {
  const port = Number(process.env.PORT ?? 5000);

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return fail(`PORT must be a valid TCP port, got "${process.env.PORT}".`);
  }

  return port;
};

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProduction = nodeEnv === 'production';

const readAllowedOrigins = (): string[] => {
  const configured = (process.env.CLIENT_ORIGIN ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  if (configured.length === 0 && isProduction) {
    console.warn(
      '[config] CLIENT_ORIGIN is not set. Only same-origin requests and the mobile ' +
        'app shell will be accepted. Set it if the web client is served from another host.'
    );
  }

  const devOrigins = isProduction ? [] : ['http://localhost:5173'];

  return [...new Set([...configured, ...devOrigins, ...APP_SHELL_ORIGINS])];
};

/**
 * Reads FIREBASE_SERVICE_ACCOUNT: either the raw JSON of the service account
 * key, or that JSON base64-encoded (base64 is easier to paste into a single
 * environment-variable field and survives newlines in `private_key`).
 */
const readFirebaseCredentials = (): FirebaseCredentials | null => {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT ?? '').trim();

  if (raw.length === 0) {
    return null;
  }

  const json = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');

  let parsed: Record<string, unknown>;

  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return fail(
      'FIREBASE_SERVICE_ACCOUNT is set but is not valid JSON. Paste the service ' +
        'account JSON as is, or its base64 encoding: ' +
        '`base64 -w0 firebase-service-account.json`.'
    );
  }

  const projectId = (parsed.project_id ?? parsed.projectId) as string | undefined;
  const clientEmail = (parsed.client_email ?? parsed.clientEmail) as string | undefined;
  const privateKey = (parsed.private_key ?? parsed.privateKey) as string | undefined;

  const missing = [
    projectId ? null : 'project_id',
    clientEmail ? null : 'client_email',
    privateKey ? null : 'private_key',
  ].filter(Boolean);

  if (missing.length > 0) {
    return fail(
      `FIREBASE_SERVICE_ACCOUNT is missing ${missing.join(', ')}. ` +
        'Use the service account key from Firebase Console -> Project settings -> Service accounts.'
    );
  }

  return {
    projectId: projectId!,
    clientEmail: clientEmail!,
    // Env variables often arrive with literal "\n" sequences instead of newlines.
    privateKey: privateKey!.includes('\\n') ? privateKey!.replace(/\\n/g, '\n') : privateKey!,
  };
};

/**
 * Attachments live on the same persistent volume as the database, so they
 * survive a redeploy: /data is the Amvera persistenceMount. Previously images
 * and voice messages were stored as base64 data URLs inside SQLite, which
 * inflates the database by ~33% per file and pushes payloads through Socket.IO
 * (default max 1 MB), so anything photographed on a phone silently failed.
 */
const readUploadDir = (): string => {
  const configured = (process.env.UPLOAD_DIR ?? '').trim();

  if (configured.length > 0) {
    return path.resolve(configured);
  }

  return isProduction ? '/data/uploads' : path.resolve(process.cwd(), 'uploads');
};

const readMaxUploadBytes = (): number => {
  const megabytes = Number(process.env.MAX_UPLOAD_MB ?? 10);

  if (!Number.isFinite(megabytes) || megabytes <= 0 || megabytes > 100) {
    return fail(`MAX_UPLOAD_MB must be between 1 and 100, got "${process.env.MAX_UPLOAD_MB}".`);
  }

  return Math.floor(megabytes * 1024 * 1024);
};

export const config = {
  jwtSecret: readJwtSecret(),
  port: readPort(),
  nodeEnv,
  isProduction,
  allowedOrigins: readAllowedOrigins(),
  firebaseCredentials: readFirebaseCredentials(),
  uploadDir: readUploadDir(),
  maxUploadBytes: readMaxUploadBytes(),
} as const;
