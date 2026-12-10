import { Router, Request, Response } from 'express';
import multer from 'multer';

import { config } from '../config.js';
import { authenticateToken } from '../middlewares/auth.js';
import {
  mediaKind,
  UnsupportedMediaTypeError,
  uploadSingleFile,
} from '../middlewares/upload.js';

const router = Router();

router.post('/', authenticateToken, (req: Request, res: Response) => {
  uploadSingleFile(req, res, (error: unknown) => {
    if (error) {
      if (error instanceof UnsupportedMediaTypeError) {
        res.status(415).json({
          message: 'Этот тип файла не поддерживается',
          mime: error.mimeType,
        });
        return;
      }

      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({
            message: `Файл больше ${Math.round(config.maxUploadBytes / (1024 * 1024))} МБ`,
          });
          return;
        }

        res.status(400).json({ message: 'Не удалось принять файл', code: error.code });
        return;
      }

      console.error('Upload error:', error);
      res.status(500).json({ message: 'Ошибка при загрузке файла' });
      return;
    }

    const file = req.file;

    if (!file) {
      res.status(400).json({ message: 'Файл не передан (поле "file")' });
      return;
    }

    res.status(201).json({
      url: `/uploads/${file.filename}`,
      kind: mediaKind(file.mimetype),
      mime: file.mimetype,
      size: file.size,
    });
  });
});

export default router;
