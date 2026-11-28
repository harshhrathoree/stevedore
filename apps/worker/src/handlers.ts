import type { HandlerRegistry } from './worker.js';

/**
 * The registry maps a job name to the function that performs it.
 * Phase 1 ships demo handlers so the system can be exercised end-to-end;
 * real applications register their own.
 */
export const handlers: HandlerRegistry = {
  // Echoes the payload back: proves payload -> handler -> result round trip.
  echo: (job) => Promise.resolve({ echoed: job.payload }),

  // Simulates slow I/O (an email provider, an image resize...).
  sleep: async (job) => {
    const ms =
      typeof job.payload === 'object' && job.payload !== null && 'ms' in job.payload
        ? Number(job.payload.ms)
        : 100;
    await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 30_000)));
    return { sleptMs: ms };
  },

  // Always throws: lets you watch the failure path.
  boom: () => Promise.reject(new Error('boom: this handler always fails')),
};
