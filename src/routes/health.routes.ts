import { Router, Request, Response } from 'express';

export const healthRouter = Router();

/**
 * Liveness endpoint confirming the HTTP API process is responsive.
 * Readiness (/ready) with DB connectivity checks is added alongside persistence.
 */
healthRouter.get('/health', (req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: 'durable-workflow-engine-api',
    timestamp: new Date().toISOString(),
    requestId: req.requestId,
  });
});
