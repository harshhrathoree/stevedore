import { setTimeout as sleep } from 'node:timers/promises';
import type { Job } from '@stevedore/queue-core';
import type { Logger } from '@stevedore/shared';

/** What the worker needs from a queue. A narrow interface lets tests pass a fake. */
export interface WorkerQueue {
  claim(): Promise<Job | null>;
  complete(id: string, result?: unknown): Promise<boolean>;
  fail(id: string, error: string): Promise<boolean>;
}

/** A handler receives the job and returns a JSON-serialisable result. Throwing = failure. */
export type JobHandler = (job: Job) => Promise<unknown>;
export type HandlerRegistry = Readonly<Record<string, JobHandler>>;

export interface WorkerOptions {
  queue: WorkerQueue;
  handlers: HandlerRegistry;
  logger: Logger;
  /** Max jobs processed at the same time by this process. */
  concurrency: number;
  /** How long an idle loop waits before asking for work again. */
  pollIntervalMs: number;
}

/**
 * Runs `concurrency` independent loops. Each loop: claim -> run handler -> ack/nack.
 * Node is single-threaded, but handlers mostly wait on I/O, so several can be
 * "in flight" at once; that is what `concurrency` controls.
 */
export class Worker {
  readonly #options: WorkerOptions;
  readonly #stopSignal = new AbortController();
  #loops: Promise<void>[] = [];
  #inFlight = 0;

  constructor(options: WorkerOptions) {
    this.#options = options;
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  start(): void {
    if (this.#loops.length > 0) throw new Error('worker already started');
    this.#loops = Array.from({ length: this.#options.concurrency }, () => this.#loop());
    this.#options.logger.info({ concurrency: this.#options.concurrency }, 'worker started');
  }

  /**
   * Graceful stop: no new jobs are claimed, but jobs already running are allowed
   * to finish and be acknowledged. Resolves when every loop has exited.
   */
  async stop(): Promise<void> {
    this.#stopSignal.abort(); // wakes idle loops immediately
    await Promise.all(this.#loops);
    this.#options.logger.info('worker stopped');
  }

  async #loop(): Promise<void> {
    const { queue, pollIntervalMs, logger } = this.#options;
    while (!this.#stopSignal.signal.aborted) {
      let job: Job | null;
      try {
        job = await queue.claim();
      } catch (err) {
        // Redis hiccup: back off and keep the loop alive instead of crashing the worker.
        logger.error({ err }, 'claim failed');
        await this.#idle(pollIntervalMs);
        continue;
      }

      if (job) {
        await this.#process(job);
      } else {
        await this.#idle(pollIntervalMs);
      }
    }
  }

  async #process(job: Job): Promise<void> {
    const { queue, handlers, logger } = this.#options;
    const log = logger.child({ jobId: job.id, jobName: job.name, attempt: job.attempts });
    this.#inFlight++;
    try {
      const handler = handlers[job.name];
      if (!handler) {
        log.warn('no handler registered');
        await queue.fail(job.id, `no handler registered for "${job.name}"`);
        return;
      }
      const result = await handler(job);
      await queue.complete(job.id, result ?? null);
      log.info('job completed');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error({ err }, 'job failed');
      try {
        await queue.fail(job.id, message);
      } catch (ackErr) {
        log.error({ err: ackErr }, 'could not record failure');
      }
    } finally {
      this.#inFlight--;
    }
  }

  async #idle(ms: number): Promise<void> {
    try {
      await sleep(ms, undefined, { signal: this.#stopSignal.signal });
    } catch {
      // AbortError: stop() was called; the while-condition will end the loop.
    }
  }
}
