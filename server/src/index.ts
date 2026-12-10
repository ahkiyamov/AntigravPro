// Imported first on purpose: it loads .env and validates required variables
// before any other module reads process.env.
import { config } from './config.js';

import express from 'express';
import http from 'http';
import cors, { CorsOptions } from 'cors';
import path from 'path';
import fs from 'fs';
import { Server } from 'socket.io';

import authRoutes from './routes/authRoutes.js';
import userRoutes from './routes/userRoutes.js';
import chatRoutes from './routes/chatRoutes.js';
import uploadRoutes from './routes/uploadRoutes.js';
import { setupChatSockets } from './sockets/chatSocket.js';
import { apiLimiter } from './middlewares/rateLimit.js';
import { getPushStatus } from './services/fcmService.js';

const app = express();
const server = http.createServer(app);

const PORT = config.port;

// Amvera (like any reverse proxy) terminates TLS and forwards the client address
// in X-Forwarded-For. Without this, every request would look like it came from
// the proxy and rate limiting would be shared by all users at once.
app.set('trust proxy', 1);

// Was `origin: true`, which echoes whatever Origin the caller sent, so any site
// on the internet could call this API from a victim's browser. Now only the
// configured origins, the mobile app shell, and same-origin requests pass.
const corsOptions: CorsOptions = {
  origin: (origin, callback) => {
    // No Origin header: same-origin request, curl, or server-to-server call.
    if (!origin) {
      callback(null, true);
      return;
    }

    if (config.allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }

    console.warn(`[cors] blocked origin: ${origin}`);
    callback(null, false);
  },
  credentials: true,
};

// Middleware
app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));

// Routes
app.use('/api', apiLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/uploads', uploadRoutes);

// Uploaded attachments (images, voice messages) live on the persistent volume.
// Names are random and never reused, so they can be cached aggressively.
app.use(
  '/uploads',
  express.static(config.uploadDir, {
    index: false,
    dotfiles: 'deny',
    maxAge: '365d',
    immutable: true,
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // Rendered by the web client and by the Capacitor shell (https://localhost).
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    },
  })
);

// Health check. `push` makes the FCM configuration observable from outside:
// the previous version could only be diagnosed by noticing that phones stayed
// silent, because a missing service account was logged as a harmless info line.
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    push: getPushStatus().status,
    // 'env' - JWT_SECRET variable, 'file' - generated once on the volume,
    // 'ephemeral' - could not persist, sessions drop on restart.
    jwt: config.jwtSecretSource,
    timestamp: new Date().toISOString(),
  });
});

// Serve static frontend files if present (Fullstack single container deployment)
// Pick the first candidate that actually contains index.html. Under Passenger
// the working directory is whatever the panel calls the application root, which
// is often a document root holding no built SPA - choosing by existence of the
// directory alone made the catch-all route send a file that was not there.
const publicCandidates = [
  path.resolve(process.cwd(), 'public'),
  path.resolve(process.cwd(), '../client/dist'),
  path.resolve(__dirname, '../public'),
];

const staticPath =
  publicCandidates.find((dir) => fs.existsSync(path.join(dir, 'index.html'))) ?? null;

if (staticPath) {
  app.use(express.static(staticPath));
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/socket.io') ||
      req.path.startsWith('/uploads') ||
      req.path === '/health'
    ) {
      return next();
    }
    res.sendFile(path.join(staticPath, 'index.html'));
  });
}

// Socket.IO
const io = new Server(server, {
  cors: corsOptions,
});

setupChatSockets(io);

// No explicit host: Node listens on all interfaces, which is what Passenger
// (Sprinthost's shared hosting) and Docker both expect. Passenger passes the port
// through PORT and proxies to it; binding 0.0.0.0 explicitly works on Docker but
// is not needed anywhere, so the default is left to Node.
server.listen(PORT, () => {
  const where = typeof PORT === 'string' ? `socket ${PORT}` : `port ${PORT}`;
  console.log(`🚀 Chat Server is running on ${where}`);
});
