import dotenv from 'dotenv';

// Loaded once, at import time. `index.ts` imports this module first so that
// every other module already sees a populated `process.env`.
dotenv.config();

const MIN_SECRET_LENGTH = 32;

const fail = (message: string): never => {
  throw new Error(`[config] ${message}`);
};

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

export const config = {
  jwtSecret: readJwtSecret(),
  port: readPort(),
  nodeEnv,
  isProduction: nodeEnv === 'production',
} as const;
