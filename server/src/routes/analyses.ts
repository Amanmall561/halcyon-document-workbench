import crypto from 'node:crypto';
import express, { NextFunction, Request, Response } from 'express';
import multer, { MulterError } from 'multer';
import { getAnalysisById, listAnalyses, saveAnalysis } from '../db/database';
import { runAnalysisPipeline } from '../pipeline/analyzer';
import { getMaxFileSizeBytes, parseUploadedDocument } from '../pipeline/parsers';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: 10,
    fileSize: getMaxFileSizeBytes(),
  },
});

function handleUpload(req: Request, res: Response, next: NextFunction): void {
  upload.array('files', 10)(req, res, (err: unknown) => {
    if (err instanceof MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({
          error: `A file exceeded the maximum upload size of ${Math.round(getMaxFileSizeBytes() / (1024 * 1024))}MB.`,
        });
        return;
      }
      if (err.code === 'LIMIT_FILE_COUNT') {
        res.status(400).json({
          error: 'Maximum of 10 files allowed per analysis batch.',
        });
        return;
      }
      res.status(400).json({ error: `Upload error: ${err.message}` });
      return;
    }
    if (err) {
      next(err);
      return;
    }
    next();
  });
}

router.post('/', handleUpload, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const instruction = typeof req.body?.instruction === 'string' ? req.body.instruction.trim() : '';
    if (!instruction) {
      res.status(400).json({ error: 'An analysis instruction is required.' });
      return;
    }

    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) {
      res.status(400).json({ error: 'Please upload at least one document (.pdf, .csv, .txt, .md).' });
      return;
    }

    const parseStart = performance.now();
    const parsedDocuments = await Promise.all(
      files.map((file) =>
        parseUploadedDocument({
          id: crypto.randomUUID(),
          originalName: file.originalname,
          mimeType: file.mimetype || 'application/octet-stream',
          buffer: file.buffer,
        }),
      ),
    );
    const validationDurationMs = performance.now() - parseStart;

    const validDocs = parsedDocuments.filter((p) => p.document.status === 'parsed');
    if (validDocs.length === 0) {
      res.status(422).json({
        error: 'All uploaded files failed validation or could not be parsed.',
        documents: parsedDocuments.map((p) => p.document),
      });
      return;
    }

    const result = await runAnalysisPipeline({
      instruction,
      parsedDocuments,
      validationDurationMs,
    });

    saveAnalysis(result);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/', (_req: Request, res: Response, next: NextFunction) => {
  try {
    const analyses = listAnalyses(50);
    res.json({ analyses });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'Analysis ID is required.' });
      return;
    }
    const analysis = getAnalysisById(id);
    if (!analysis) {
      res.status(404).json({ error: `Analysis "${id}" not found.` });
      return;
    }
    res.json(analysis);
  } catch (err) {
    next(err);
  }
});

export default router;
