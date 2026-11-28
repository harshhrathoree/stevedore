import { Queue } from '@stevedore/queue-core';
import { createLogger, createRedis, installGracefulShutdown, loadConfig } from '@stevedore/shared';
import { handlers } from './handlers.js';
import { Worker } from './worker.js';

const config = loadConfig();
const logger = createLogger(config, 'worker');
const redis = createRedis(config);
redis.on('error', (err) => {
  logger.error({ err }, 'redis error');
});

const queue = new Queue(redis, {
  name: config.WORKER_QUEUE,
  retentionSeconds: config.JOB_RETENTION_SECONDS,
});

const worker = new Worker({
  queue,
  handlers,
  logger,
  concurrency: config.WORKER_CONCURRENCY,
  pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
});

installGracefulShutdown({
  logger,
  timeoutMs: config.SHUTDOWN_TIMEOUT_MS,
  close: async () => {
    await worker.stop(); // let in-flight jobs finish and be acked first...
    await redis.quit(); // ...and only then close the connection they need.
  },
});

worker.start();
