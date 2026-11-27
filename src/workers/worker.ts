import { parseWorkerEnv } from '../config/env';
import { logger } from '../observability/logger';
import { prisma } from '../repositories/prisma';
import { prismaTaskRepository } from '../repositories/task.repository';
import { createDefaultTaskRegistry } from './task-registry';
import { WorkerRunner } from './worker-runner';

const workerConfig = parseWorkerEnv(process.env);

const runner = new WorkerRunner({
  workerId: workerConfig.WORKER_ID,
  pollIntervalMs: workerConfig.WORKER_POLL_INTERVAL_MS,
  leaseDurationMs: workerConfig.WORKER_LEASE_DURATION_MS,
  taskRepository: prismaTaskRepository,
  taskRegistry: createDefaultTaskRegistry(),
});

runner.start();

async function shutdown(signal: string): Promise<void> {
  logger.info('Worker shutdown signal received', { signal, workerId: workerConfig.WORKER_ID });
  try {
    await runner.stop();
    await prisma.$disconnect();
    process.exit(0);
  } catch (err) {
    logger.error('Error during worker shutdown', {
      workerId: workerConfig.WORKER_ID,
      errorMessage: err instanceof Error ? err.message : 'Unknown error',
    });
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
