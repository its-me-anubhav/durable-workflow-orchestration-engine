import crypto from 'node:crypto';
import express, { Express, NextFunction, Request, Response } from 'express';
import { errorMiddleware, NotFoundError } from './errors/app-error';
import { logger } from './observability/logger';
import { healthRouter } from './routes/health.routes';

/**
 * Attaches a correlation requestId to every incoming request and response header
 * so API logs can be traced through downstream workflow execution.
 */
function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incomingId = req.header('x-request-id')?.trim();
  const requestId = incomingId && incomingId.length > 0 ? incomingId : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    logger.info('HTTP request completed', {
      requestId,
      method: req.method,
      path: req.originalUrl,
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
    });
  });

  next();
}

/**
 * Creates the Express application without binding a network port,
 * allowing integration tests to invoke routes cleanly via Supertest.
 */
export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(requestContextMiddleware);
  app.use(express.json({ limit: '256kb' }));

  app.use(healthRouter);

  app.use((req: Request, _res: Response, next: NextFunction) => {
    next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`, 'ROUTE_NOT_FOUND'));
  });

  app.use(errorMiddleware);

  return app;
}
