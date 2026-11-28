import { Queue } from '@stevedore/queue-core';
import {
  createLogger,
  createPgPool,
  createRedis,
  installGracefulShutdown,
  loadConfig,
} from '@stevedore/shared';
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

const queue = new Queue(redis, {
  name: config.WORKER_QUEUE,
  retentionSeconds: config.JOB_RETENTION_SECONDS,
});

const app = await buildApp({ logger, redis, pgPool, queue });

installGracefulShutdown({
  logger,
  timeoutMs: config.SHUTDOWN_TIMEOUT_MS,
  close: async () => {
    await app.close(); // stop accepting + drain in-flight requests
    await Promise.all([redis.quit(), pgPool.end()]);
  },
});

await app.listen({ host: config.HOST, port: config.PORT });
