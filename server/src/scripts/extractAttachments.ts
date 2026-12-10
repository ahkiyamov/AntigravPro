import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { prisma } from '../prisma.js';
import { config } from '../config.js';
import { extensionForMime } from '../middlewares/upload.js';

// One-off migration: messages sent before the switch to file uploads have their
// attachments stored inline in the database as `data:image/png;base64,...`
// strings in Message.imageUrl / Message.audioUrl. That inflates dev.db, makes
// every history fetch re-download the whole image, and is the reason those
// messages never worked reliably through Socket.IO in the first place.
//
// This script moves them out to UPLOAD_DIR and rewrites the row to the new
// /uploads/<name> path, which is exactly the format the server now accepts.
//
// Dry run (default):
//   npm run migrate:attachments
// Actually write:
//   npm run migrate:attachments -- --apply
// In the container:
//   npm run migrate:attachments:prod -- --apply

const DATA_URL_PATTERN = /^data:([a-z0-9.+/-]+);base64,(.+)$/i;

interface ParsedDataUrl {
  mimeType: string;
  buffer: Buffer;
}

const parseDataUrl = (value: string): ParsedDataUrl | null => {
  const match = DATA_URL_PATTERN.exec(value);

  if (!match) return null;

  const [, mimeType, payload] = match;

  try {
    return { mimeType: mimeType.toLowerCase(), buffer: Buffer.from(payload, 'base64') };
  } catch {
    return null;
  }
};

const writeAttachment = (parsed: ParsedDataUrl): { url: string; bytes: number } | null => {
  const extension = extensionForMime(parsed.mimeType);

  if (!extension) {
    return null;
  }

  const unique = `${Date.now().toString(36)}-${crypto.randomBytes(10).toString('hex')}`;
  const filename = `${unique}${extension}`;
  const target = path.join(config.uploadDir, filename);

  fs.mkdirSync(config.uploadDir, { recursive: true });
  fs.writeFileSync(target, parsed.buffer);

  return { url: `/uploads/${filename}`, bytes: parsed.buffer.length };
};

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const limitArg = process.argv.find((arg) => arg.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : undefined;

  const messages = await prisma.message.findMany({
    where: {
      OR: [{ imageUrl: { startsWith: 'data:' } }, { audioUrl: { startsWith: 'data:' } }],
    },
    select: { id: true, imageUrl: true, audioUrl: true },
    ...(limit && Number.isInteger(limit) ? { take: limit } : {}),
  });

  if (messages.length === 0) {
    console.log('Nothing to migrate: no messages with inline base64 attachments.');
    return;
  }

  let migratedFields = 0;
  let skipped = 0;
  let bytesWritten = 0;

  for (const message of messages) {
    const update: { imageUrl?: string; audioUrl?: string } = {};

    for (const field of ['imageUrl', 'audioUrl'] as const) {
      const value = message[field];

      if (typeof value !== 'string' || !value.startsWith('data:')) continue;

      const parsed = parseDataUrl(value);

      if (!parsed) {
        console.warn(`  ! ${message.id} ${field}: not a base64 data URL, skipped`);
        skipped += 1;
        continue;
      }

      if (!apply) {
        const extension = extensionForMime(parsed.mimeType);

        if (!extension) {
          console.warn(
            `  ! ${message.id} ${field}: unsupported MIME ${parsed.mimeType}, would be skipped`
          );
          skipped += 1;
          continue;
        }

        console.log(
          `  · ${message.id} ${field}: ${parsed.mimeType}, ` +
            `${(parsed.buffer.length / 1024).toFixed(1)} KiB -> /uploads/*${extension}`
        );
        migratedFields += 1;
        bytesWritten += parsed.buffer.length;
        continue;
      }

      const written = writeAttachment(parsed);

      if (!written) {
        console.warn(`  ! ${message.id} ${field}: unsupported MIME ${parsed.mimeType}, skipped`);
        skipped += 1;
        continue;
      }

      update[field] = written.url;
      bytesWritten += written.bytes;
      migratedFields += 1;
      console.log(`  → ${message.id} ${field}: ${written.url}`);
    }

    if (apply && Object.keys(update).length > 0) {
      await prisma.message.update({ where: { id: message.id }, data: update });
    }
  }

  const megabytes = (bytesWritten / (1024 * 1024)).toFixed(2);

  console.log('');
  console.log(`${apply ? 'Migrated' : 'Dry run — would migrate'}: ${migratedFields} field(s), ${megabytes} MB`);
  console.log(`Skipped: ${skipped}`);
  console.log(`Target directory: ${config.uploadDir}`);

  if (!apply) {
    console.log('');
    console.log('Nothing was written. Re-run with --apply to perform the migration.');
    console.log('Back up the database first: cp dev.db dev.db.bak');
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
