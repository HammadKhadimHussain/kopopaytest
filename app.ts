import express, { type Express } from 'express';
import { errorHandler } from './errors';
import { apiRouter, webhookRouter } from './routes/api';

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(webhookRouter);
  app.use(express.json({ limit: '256kb' }));
  app.use(apiRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'That route does not exist.' } });
  });
  app.use(errorHandler);
  return app;
}
