import rateLimit from 'express-rate-limit';

// Login and registration: failed attempts only, so a normal sign-in is never
// penalised. Ten wrong passwords per IP per 15 minutes is far above what a
// person needs and far below what a password-spraying script wants.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { message: 'Слишком много попыток входа. Повторите через 15 минут.' },
});

// Cheap guard for the rest of the REST API. WebSocket traffic is not affected.
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Слишком много запросов. Немного подождите.' },
});
