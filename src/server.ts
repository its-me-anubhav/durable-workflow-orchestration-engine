import { createApp } from './app';
import { env } from './config/env';
import { logger } from './observability/logger';

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info('API server started', {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
  });
});

function shutdown(signal: string): void {
  logger.info('Shutdown signal received, closing HTTP server', { signal });
  server.close((err) => {
    if (err) {
      logger.error('Error while closing HTTP server', { errorMessage: err.message });
      process.exit(1);
    }
    logger.info('HTTP server closed cleanly');
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
