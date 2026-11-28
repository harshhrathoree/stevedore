import { createLogger, createPgPool, createRedis, loadConfig } from '@stevedore/shared';
import { buildApp } from './app.js';

const config = loadConfig();
const logger = createLogger(config, 'api');
const redis = createRedis(config);
const pgPool = createPgPool(config);

// Connection errors must be handled or Node treats them as uncaught and crashes.
redis.on('error', (err) => {
  logger.error({ err }, 'redis error');
});
pgPool.on('error', (err) => {
  logger.error({ err }, 'postgres pool error');
});

const app = await buildApp({ logger, redis, pgPool });

let shuttingDown = false;

/**
 * Graceful shutdown: stop accepting new connections, let in-flight requests
 * finish, close dependencies, then exit. A hard timeout guarantees we never hang.
 * Orchestrators send SIGTERM first and SIGKILL after a grace period.
 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutdown started');

  const forceExit = setTimeout(() => {
    logger.error('shutdown timed out, forcing exit');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS);
  forceExit.unref(); // don't let this timer itself keep the process alive

  try {
    await app.close();
    await Promise.all([redis.quit(), pgPool.end()]);
    logger.info('shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'shutdown failed');
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  logger.fatal({ reason }, 'unhandled rejection');
  void shutdown('unhandledRejection');
});

await app.listen({ host: config.HOST, port: config.PORT });
