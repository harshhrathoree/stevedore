import type { QueueOptions } from './queue.js';

/**
 * The slice of the app config that a Queue needs. Declared structurally, so
 * queue-core does not have to depend on @stevedore/shared: any object with these
 * fields (the real Config, or a test fixture) fits.
 */
export interface QueueConfigSource {
  WORKER_QUEUE: string;
  JOB_RETENTION_SECONDS: number;
  LEASE_MS: number;
  JOB_MAX_ATTEMPTS: number;
  RETRY_BASE_DELAY_MS: number;
  RETRY_MAX_DELAY_MS: number;
}

export function queueOptionsFromConfig(config: QueueConfigSource): QueueOptions {
  return {
    name: config.WORKER_QUEUE,
    retentionSeconds: config.JOB_RETENTION_SECONDS,
    leaseMs: config.LEASE_MS,
    maxAttempts: config.JOB_MAX_ATTEMPTS,
    backoff: { baseMs: config.RETRY_BASE_DELAY_MS, maxMs: config.RETRY_MAX_DELAY_MS },
  };
}
