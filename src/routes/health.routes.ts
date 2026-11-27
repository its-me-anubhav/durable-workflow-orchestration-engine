import { Request, Response, Router } from 'express';
import { asyncHandler } from '../errors/async-handler';
import { prisma } from '../repositories/prisma';

export type DatabaseReadinessCheck = () => Promise<boolean>;

async function defaultDatabaseCheck(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates liveness (/health) and readiness (/ready) routes.
 */
export function createHealthRouter(
  checkDatabase: DatabaseReadinessCheck = defaultDatabaseCheck,
): Router {
  const router = Router();

  router.get('/health', (req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      service: 'durable-workflow-engine-api',
      timestamp: new Date().toISOString(),
      requestId: req.requestId,
    });
  });

  router.get(
    '/ready',
    asyncHandler(async (req: Request, res: Response) => {
      const dbConnected = await checkDatabase();
      if (!dbConnected) {
        res.status(503).json({
          status: 'not_ready',
          service: 'durable-workflow-engine-api',
          checks: { database: 'disconnected' },
          timestamp: new Date().toISOString(),
          requestId: req.requestId,
        });
        return;
      }

      res.status(200).json({
        status: 'ready',
        service: 'durable-workflow-engine-api',
        checks: { database: 'connected' },
        timestamp: new Date().toISOString(),
        requestId: req.requestId,
      });
    }),
  );

  return router;
}
