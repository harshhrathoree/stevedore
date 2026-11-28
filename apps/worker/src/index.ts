import { Queue, queueOptionsFromConfig } from '@stevedore/queue-core';
import { createLogger, createRedis, installGracefulShutdown, loadConfig } from '@stevedore/shared';
import { handlers } from './handlers.js';
import { Worker } from './worker.js';

const config = loadConfig();
const logger = createLogger(config, 'worker');
const redis = createRedis(config);
redis.on('error', (err) => {
  logger.error({ err }, 'redis error');
});

const queue = new Queue(redis, queueOptionsFromConfig(config));

const worker = new Worker({
  queue,
  handlers,
  logger,
  concurrency: config.WORKER_CONCURRENCY,
  pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
  // Renew three times per lease, so two heartbeats can be lost before the lease expires.
  heartbeatIntervalMs: Math.floor(config.LEASE_MS / 3),
  maintenanceIntervalMs: config.MAINTENANCE_INTERVAL_MS,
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
