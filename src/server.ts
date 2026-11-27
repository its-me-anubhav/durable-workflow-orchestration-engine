import { createApp } from './app';
import { env } from './config/env';
import { logger } from './observability/logger';
import { prisma } from './repositories/prisma';

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info('API server started', {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
  });
});

function shutdown(signal: string): void {
  logger.info('Shutdown signal received, closing HTTP server', { signal });
  server.close(async (err) => {
    if (err) {
      logger.error('Error while closing HTTP server', { errorMessage: err.message });
      process.exit(1);
    }
    try {
      await prisma.$disconnect();
      logger.info('HTTP server and database connections closed cleanly');
      process.exit(0);
    } catch (disconnectErr) {
      logger.error('Error disconnecting Prisma client', {
        errorMessage:
          disconnectErr instanceof Error ? disconnectErr.message : 'Unknown disconnect error',
      });
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
