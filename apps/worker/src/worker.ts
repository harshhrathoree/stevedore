import { setTimeout as sleep } from 'node:timers/promises';
import type { ClaimedJob, FailOutcome, ReapedJob } from '@stevedore/queue-core';
import type { Logger } from '@stevedore/shared';
import { NonRetryableError } from './errors.js';

/** What the worker needs from a queue. A narrow interface lets tests pass a fake. */
export interface WorkerQueue {
  claim(): Promise<ClaimedJob | null>;
  heartbeat(job: Pick<ClaimedJob, 'id' | 'token'>): Promise<boolean>;
  complete(job: Pick<ClaimedJob, 'id' | 'token'>, result?: unknown): Promise<boolean>;
  fail(
    job: Pick<ClaimedJob, 'id' | 'token' | 'attempts'>,
    error: string,
    options?: { retryable?: boolean },
  ): Promise<FailOutcome>;
  promoteDue(): Promise<number>;
  reapExpired(): Promise<ReapedJob[]>;
}

export interface JobContext {
  /**
   * Aborted when the worker lost its lease on this job (another worker may now own it),
   * so a well-behaved handler should stop work. Pass it to fetch(), timers, etc.
   */
  signal: AbortSignal;
}

/** A handler receives the job and returns a JSON-serialisable result. Throwing = failure. */
export type JobHandler = (job: ClaimedJob, ctx: JobContext) => Promise<unknown>;
export type HandlerRegistry = Readonly<Record<string, JobHandler>>;

export interface WorkerOptions {
  queue: WorkerQueue;
  handlers: HandlerRegistry;
  logger: Logger;
  /** Max jobs processed at the same time by this process. */
  concurrency: number;
  /** How long an idle loop waits before asking for work again. */
  pollIntervalMs: number;
  /** How often a running job renews its lease. Must be well below the lease length. */
  heartbeatIntervalMs: number;
  /** How often this worker promotes due retries and reaps expired leases. */
  maintenanceIntervalMs: number;
}

/**
 * Runs `concurrency` independent loops. Each loop: claim -> run handler (while
 * heartbeating) -> ack/nack. A separate maintenance loop keeps the queue healthy.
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
    this.#loops = [
      ...Array.from({ length: this.#options.concurrency }, () => this.#loop()),
      this.#maintenanceLoop(),
    ];
    this.#options.logger.info({ concurrency: this.#options.concurrency }, 'worker started');
  }

  /**
   * Graceful stop: no new jobs are claimed, but jobs already running keep their
   * heartbeats, finish and are acknowledged. Resolves when every loop has exited.
   */
  async stop(): Promise<void> {
    this.#stopSignal.abort(); // wakes idle loops immediately
    await Promise.all(this.#loops);
    this.#options.logger.info('worker stopped');
  }

  async #loop(): Promise<void> {
    const { queue, pollIntervalMs, logger } = this.#options;
    while (!this.#stopSignal.signal.aborted) {
      let job: ClaimedJob | null;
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

  /**
   * Housekeeping, run by EVERY worker. That is safe because both operations are
   * atomic Lua scripts: if several workers sweep at once, each retry is promoted and
   * each expired lease is reaped exactly once. No leader election needed, and no
   * single point of failure: while at least one worker lives, recovery happens.
   */
  async #maintenanceLoop(): Promise<void> {
    const { queue, logger, maintenanceIntervalMs } = this.#options;
    while (!this.#stopSignal.signal.aborted) {
      try {
        const promoted = await queue.promoteDue();
        if (promoted > 0) logger.info({ promoted }, 'retries promoted');
        for (const { id, outcome } of await queue.reapExpired()) {
          logger.warn({ jobId: id, outcome }, 'expired lease reaped (worker presumed dead)');
        }
      } catch (err) {
        logger.error({ err }, 'maintenance sweep failed');
      }
      await this.#idle(maintenanceIntervalMs);
    }
  }

  async #process(job: ClaimedJob): Promise<void> {
    const { queue, handlers, logger } = this.#options;
    const log = logger.child({ jobId: job.id, jobName: job.name, attempt: job.attempts });
    const leaseLost = new AbortController();
    const stopHeartbeat = this.#startHeartbeat(job, leaseLost, log);
    this.#inFlight++;
    try {
      const handler = handlers[job.name];
      if (!handler) {
        // Retrying cannot create a handler, so skip straight to the DLQ.
        log.warn('no handler registered');
        await queue.fail(job, `no handler registered for "${job.name}"`, { retryable: false });
        return;
      }

      const result = await handler(job, { signal: leaseLost.signal });
      if (await queue.complete(job, result ?? null)) {
        log.info('job completed');
      } else {
        // Our lease expired and the job was reclaimed: our result is stale. Drop it.
        log.warn('lease lost: result discarded, job belongs to another claim');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const retryable = !(err instanceof NonRetryableError);
      try {
        const outcome = await queue.fail(job, message, { retryable });
        if (outcome === 'stale') {
          log.warn({ err }, 'lease lost: failure discarded, job belongs to another claim');
        } else {
          log.error(
            { err, outcome },
            outcome === 'dead' ? 'job failed permanently' : 'job failed, retry scheduled',
          );
        }
      } catch (ackErr) {
        // Could not even report the failure. The lease will expire and the reaper recovers it.
        log.error({ err: ackErr }, 'could not record failure');
      }
    } finally {
      stopHeartbeat();
      this.#inFlight--;
    }
  }

  /**
   * Renews the lease on a timer while the handler runs. If Redis says we no longer
   * own the job, abort the handler's signal. A heartbeat that merely ERRORS (network
   * blip) is retried on the next tick: the lease may still be valid.
   */
  #startHeartbeat(job: ClaimedJob, leaseLost: AbortController, log: Logger): () => void {
    const timer = setInterval(() => {
      this.#options.queue.heartbeat(job).then(
        (stillOwner) => {
          if (!stillOwner && !leaseLost.signal.aborted) {
            log.warn('heartbeat rejected: lease lost');
            leaseLost.abort();
            clearInterval(timer);
          }
        },
        (err: unknown) => {
          log.error({ err }, 'heartbeat failed, will retry');
        },
      );
    }, this.#options.heartbeatIntervalMs);
    return () => {
      clearInterval(timer);
    };
  }

  async #idle(ms: number): Promise<void> {
    try {
      await sleep(ms, undefined, { signal: this.#stopSignal.signal });
    } catch {
      // AbortError: stop() was called; the while-condition will end the loop.
    }
  }
}
