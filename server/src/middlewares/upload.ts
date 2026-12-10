import crypto from 'crypto';
import fs from 'fs';
import multer from 'multer';

import { config } from '../config.js';

// Extensions are derived from the reported MIME type, never from the client's
// filename: `../../etc/passwd` or `photo.jpg.php` never reaches the filesystem.
const IMAGE_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const AUDIO_MIME_TO_EXT: Record<string, string> = {
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
};

const ALLOWED_MIME_TO_EXT: Record<string, string> = {
  ...IMAGE_MIME_TO_EXT,
  ...AUDIO_MIME_TO_EXT,
};

export class UnsupportedMediaTypeError extends Error {
  readonly mimeType: string;

  constructor(mimeType: string) {
    super(`Unsupported media type: ${mimeType}`);
    this.name = 'UnsupportedMediaTypeError';
    this.mimeType = mimeType;
  }
}

// Shared with the attachment migration script, so files written from the old
// base64 rows get exactly the same naming rules as new uploads.
export const extensionForMime = (mimeType: string): string | null =>
  ALLOWED_MIME_TO_EXT[mimeType] ?? null;

export const isImageMime = (mimeType: string): boolean =>
  Object.prototype.hasOwnProperty.call(IMAGE_MIME_TO_EXT, mimeType);

export const mediaKind = (mimeType: string): 'image' | 'audio' =>
  isImageMime(mimeType) ? 'image' : 'audio';

// Created at import time so the first upload cannot fail on a missing directory.
fs.mkdirSync(config.uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, callback) => {
    callback(null, config.uploadDir);
  },
  filename: (_req, file, callback) => {
    const extension = extensionForMime(file.mimetype) ?? '';
    const unique = `${Date.now().toString(36)}-${crypto.randomBytes(10).toString('hex')}`;
    callback(null, `${unique}${extension}`);
  },
});

export const uploadSingleFile = multer({
  storage,
  limits: {
    fileSize: config.maxUploadBytes,
    files: 1,
    fields: 4,
  },
  fileFilter: (_req, file, callback) => {
    if (!Object.prototype.hasOwnProperty.call(ALLOWED_MIME_TO_EXT, file.mimetype)) {
      callback(new UnsupportedMediaTypeError(file.mimetype));
      return;
    }

    callback(null, true);
  },
}).single('file');
