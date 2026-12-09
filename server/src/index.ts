import path from 'node:path';
import dotenv from 'dotenv';
import cors from 'cors';
import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import analysesRouter from './routes/analyses';
import { getDb } from './db/database';

dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export function createApp(): express.Application {
  const app = express();

  app.use(helmet());
  app.use(
    cors({
      origin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
      methods: ['GET', 'POST'],
    }),
  );
  app.use(express.json({ limit: '2mb' }));

  // Ensure SQLite schema is initialized on boot
  getDb();

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'halcyon-workbench-server',
      aiProvider: process.env.OPENAI_API_KEY?.trim()
        ? process.env.OPENAI_MODEL || 'gpt-4o-mini'
        : 'workbench-deterministic-v1',
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/analyses', analysesRouter);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(500).json({ error: message });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 4000;
  const app = createApp();
  app.listen(port, () => {
    console.log(`Halcyon Workbench API listening on http://localhost:${port}`);
  });
}
