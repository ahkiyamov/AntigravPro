import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Loaded once, at import time. `index.ts` imports this module first so that
// every other module already sees a populated `process.env`.
dotenv.config();

const MIN_SECRET_LENGTH = 32;
const GENERATED_SECRET_BYTES = 48;

// Origins used by the Capacitor shell. The Android build opens the bundled app
// on https://localhost, iOS on capacitor://localhost. Origin headers are set by
// the browser/webview and cannot be spoofed by page JavaScript.
const APP_SHELL_ORIGINS = ['https://localhost', 'capacitor://localhost', 'http://localhost'];

/**
 * Configuration problems and "cannot persist a generated file" are different
 * things: the first must stop the process, the second may degrade to an
 * in-memory value with a warning. They were both plain Errors, so a corrupt
 * secret file was silently replaced by an ephemeral secret - sessions would drop
 * on every restart and the corrupted file would stay on the volume unnoticed.
 */
class ConfigError extends Error {
  constructor(message: string) {
    super(`[config] ${message}`);
    this.name = 'ConfigError';
  }
}

const fail = (message: string): never => {
  throw new ConfigError(message);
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

/** Where issued tokens come from: an explicit variable, the volume, or memory. */
export type JwtSecretSource = 'env' | 'file' | 'ephemeral';

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProduction = nodeEnv === 'production';

/**
 * Persistent directory: on Amvera this is the `persistenceMount` from
 * amvera.yml, so everything here survives a redeploy.
 */
const isWritable = (dir: string): boolean => {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const readDataDir = (): string => {
  const configured = (process.env.DATA_DIR ?? '').trim();

  if (configured.length > 0) {
    return path.resolve(configured);
  }

  const localData = path.resolve(process.cwd(), 'data');

  // /data is the Amvera persistenceMount. On a host that has no such directory
  // (shared hosting, a plain VPS) falling back to ./data beats starting with an
  // ephemeral secret and an unwritable upload directory.
  if (!isProduction || !isWritable('/data')) {
    return localData;
  }

  return '/data';
};

const dataDir = readDataDir();

/**
 * Passenger - the Node.js layer on Sprinthost and most shared hosts - does not
 * pass a port number: it passes the path of a Unix socket in PORT and expects the
 * app to listen on it. `Number('/tmp/passenger.../app.sock')` is NaN, so the
 * previous integer-only check made a Passenger deployment fail at startup with
 * "PORT must be a valid TCP port". Docker and local runs still get a number.
 */
const readListenTarget = (): number | string => {
  const raw = (process.env.PORT ?? '5000').trim();

  if (raw.startsWith('/')) {
    return raw;
  }

  const port = Number(raw);

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return fail(`PORT must be a TCP port or a socket path, got "${raw}".`);
  }

  return port;
};

const readSecretFile = (filePath: string): string => {
  const stored = fs.readFileSync(filePath, 'utf8').trim();

  if (stored.length < MIN_SECRET_LENGTH) {
    // Silently regenerating would invalidate every issued session with no trace.
    return fail(
      `${filePath} exists but holds only ${stored.length} characters. Delete the file to ` +
        'generate a new secret (this logs everyone out), or set JWT_SECRET explicitly.'
    );
  }

  return stored;
};

const writeSecretFile = (filePath: string): string => {
  const generated = crypto.randomBytes(GENERATED_SECRET_BYTES).toString('base64');

  try {
    // 'wx' fails if the file appeared in between: two instances starting at the
    // same time must converge on one secret, not overwrite each other.
    fs.writeFileSync(filePath, `${generated}\n`, { mode: 0o600, flag: 'wx' });
    return generated;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === 'EEXIST') {
      return readSecretFile(filePath);
    }

    throw error;
  }
};

/**
 * JWT_SECRET from the environment wins. Without it, the first boot generates a
 * random secret and stores it next to the database on the persistent volume, so
 * a deployment never fails for a missing variable and tokens stay valid across
 * restarts.
 *
 * The earlier behaviour - refuse to start without JWT_SECRET - was correct
 * security-wise (no published default) but made the first deploy a two-step
 * procedure: set the variable, then deploy, or watch the container restart-loop.
 * A per-instance generated secret keeps both properties.
 */
const readJwtSecret = (): { value: string; source: JwtSecretSource } => {
  const fromEnv = (process.env.JWT_SECRET ?? '').trim();

  if (fromEnv.length > 0) {
    if (fromEnv.length < MIN_SECRET_LENGTH) {
      return fail(
        `JWT_SECRET is too short (${fromEnv.length} chars). Use at least ` +
          `${MIN_SECRET_LENGTH} random characters, e.g. \`openssl rand -base64 48\`.`
      );
    }

    return { value: fromEnv, source: 'env' };
  }

  const filePath = path.join(dataDir, 'jwt-secret');

  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    console.warn(
      `[config] Cannot create ${dataDir} (${(error as Error).message}). ` +
        'Falling back to an in-memory secret: sessions will not survive a restart.'
    );

    return { value: crypto.randomBytes(GENERATED_SECRET_BYTES).toString('base64'), source: 'ephemeral' };
  }

  try {
    if (fs.existsSync(filePath)) {
      return { value: readSecretFile(filePath), source: 'file' };
    }

    const generated = writeSecretFile(filePath);
    console.log(`[config] Generated a new JWT secret and saved it to ${filePath}.`);

    return { value: generated, source: 'file' };
  } catch (error) {
    // A malformed secret file is a configuration error, not a write failure:
    // regenerating silently would invalidate every session on each restart.
    if (error instanceof ConfigError) throw error;

    console.warn(
      `[config] Could not persist the JWT secret to ${filePath} ` +
        `(${(error as Error).message}). Falling back to an in-memory secret: sessions ` +
        'will not survive a restart. Set JWT_SECRET to make it explicit.'
    );

    return { value: crypto.randomBytes(GENERATED_SECRET_BYTES).toString('base64'), source: 'ephemeral' };
  }
};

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

  // Defaults to <DATA_DIR>/uploads so attachments follow the secret when the
  // persistent mount is absent (see readDataDir).
  return path.join(dataDir, 'uploads');
};

const readMaxUploadBytes = (): number => {
  const megabytes = Number(process.env.MAX_UPLOAD_MB ?? 10);

  if (!Number.isFinite(megabytes) || megabytes <= 0 || megabytes > 100) {
    return fail(`MAX_UPLOAD_MB must be between 1 and 100, got "${process.env.MAX_UPLOAD_MB}".`);
  }

  return Math.floor(megabytes * 1024 * 1024);
};

const jwtSecret = readJwtSecret();

export const config = {
  jwtSecret: jwtSecret.value,
  jwtSecretSource: jwtSecret.source,
  port: readListenTarget(),
  nodeEnv,
  isProduction,
  dataDir,
  allowedOrigins: readAllowedOrigins(),
  firebaseCredentials: readFirebaseCredentials(),
  uploadDir: readUploadDir(),
  maxUploadBytes: readMaxUploadBytes(),
} as const;
