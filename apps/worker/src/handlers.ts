import { NonRetryableError } from './errors.js';
import type { HandlerRegistry } from './worker.js';

/**
 * The registry maps a job name to the function that performs it.
 * These demo handlers exist so every behaviour of the queue can be exercised by hand.
 */
export const handlers: HandlerRegistry = {
  // Echoes the payload back: proves payload -> handler -> result round trip.
  echo: (job) => Promise.resolve({ echoed: job.payload }),

  // Simulates slow I/O. Stops early if the lease is lost (cooperative cancellation).
  sleep: async (job, { signal }) => {
    const ms =
      typeof job.payload === 'object' && job.payload !== null && 'ms' in job.payload
        ? Number(job.payload.ms)
        : 100;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, Math.min(ms, 300_000));
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted: lease lost'));
      });
    });
    return { sleptMs: ms };
  },

  // Always throws (retryable): watch it retry with backoff, then land in the DLQ.
  boom: () => Promise.reject(new Error('boom: this handler always fails')),

  // Fails once, then succeeds on the next attempt: proves a retry can heal a job.
  flaky: (job) =>
    job.attempts < 2
      ? Promise.reject(new Error(`flaky: failing on attempt ${job.attempts}`))
      : Promise.resolve({ succeededOnAttempt: job.attempts }),

  // Throws NonRetryableError: skips the remaining attempts and goes straight to the DLQ.
  invalid: () => Promise.reject(new NonRetryableError('invalid: bad input, retrying cannot help')),
};
