import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { computeBackoffMs, type BackoffPolicy } from './backoff.js';
import { parseJob, type Job } from './job.js';
import { queueKeys, queueNameSchema, type QueueKeys } from './keys.js';
import { getScripts, type ScriptCommands } from './scripts.js';

export interface QueueOptions {
  name: string;
  /** How long completed jobs stay readable before Redis expires them. */
  retentionSeconds: number;
  /** How long a claim is valid without a heartbeat. */
  leaseMs: number;
  /** Default total tries per job (first run + retries). A job may override it. */
  maxAttempts: number;
  /** Retry wait: exponential from baseMs, capped at maxMs, with jitter. */
  backoff: BackoffPolicy;
}

export interface QueueStats {
  waiting: number;
  active: number;
  delayed: number;
  dead: number;
}

export interface EnqueueOptions {
  maxAttempts?: number;
}

/** A job returned by claim(): the token is guaranteed present. */
export type ClaimedJob = Job & { token: string };

/** The minimum a worker must present to heartbeat, complete or fail its claim. */
export type ClaimRef = Pick<ClaimedJob, 'id' | 'token' | 'attempts'>;

/**
 * - delayed: a retry was scheduled
 * - dead:    no tries left (or the failure was not retryable) -> now in the DLQ
 * - stale:   the caller no longer owns the job (lease expired and it was reclaimed)
 */
export type FailOutcome = 'delayed' | 'dead' | 'stale';

export interface ReapedJob {
  id: string;
  outcome: 'requeued' | 'dead';
}

const MAX_ERROR_LENGTH = 1000;

/**
 * A thin, typed facade over the Lua scripts. It holds no state besides keys and
 * settings, so creating one per request is cheap.
 */
export class Queue {
  readonly name: string;
  readonly #redis: Redis;
  readonly #keys: QueueKeys;
  readonly #scripts: ScriptCommands;
  readonly #options: QueueOptions;

  constructor(redis: Redis, options: QueueOptions) {
    this.name = queueNameSchema.parse(options.name);
    this.#redis = redis;
    this.#keys = queueKeys(this.name);
    this.#scripts = getScripts(redis);
    this.#options = options;
  }

  get leaseMs(): number {
    return this.#options.leaseMs;
  }

  /** Adds a job in state `waiting`. `payload` must be JSON-serialisable. */
  async enqueue(
    jobName: string,
    payload: unknown = {},
    options: EnqueueOptions = {},
  ): Promise<Job> {
    const id = randomUUID();
    const flat = await this.#scripts.stevedoreEnqueue(
      this.#jobKey(id),
      this.#keys.waiting,
      id,
      this.name,
      jobName,
      JSON.stringify(payload),
      options.maxAttempts ?? this.#options.maxAttempts,
    );
    return parseJob(flat);
  }

  /**
   * Atomically takes the oldest waiting job, leases it to the caller and returns it
   * with a fresh fencing token. Null if nothing is waiting.
   */
  async claim(): Promise<ClaimedJob | null> {
    const flat = await this.#scripts.stevedoreClaim(
      this.#keys.waiting,
      this.#keys.active,
      this.#keys.jobPrefix,
      this.#options.leaseMs,
      randomUUID(),
    );
    if (!flat) return null;
    const job = parseJob(flat);
    if (job.token === undefined) throw new Error(`claimed job ${job.id} has no token`);
    return { ...job, token: job.token };
  }

  /** Extends the lease. False means the caller lost the job and should stop working on it. */
  async heartbeat(job: Pick<ClaimRef, 'id' | 'token'>): Promise<boolean> {
    const ok = await this.#scripts.stevedoreHeartbeat(
      this.#jobKey(job.id),
      this.#keys.active,
      job.id,
      job.token,
      this.#options.leaseMs,
    );
    return ok === 1;
  }

  /** active -> completed. False if the caller no longer owns the job (result discarded). */
  async complete(job: Pick<ClaimRef, 'id' | 'token'>, result: unknown = null): Promise<boolean> {
    const ok = await this.#scripts.stevedoreComplete(
      this.#jobKey(job.id),
      this.#keys.active,
      job.id,
      job.token,
      JSON.stringify(result),
      this.#options.retentionSeconds,
    );
    return ok === 1;
  }

  /**
   * Records a failed attempt: schedules a retry with backoff, or sends the job to the
   * DLQ when attempts are exhausted or `retryable` is false.
   */
  async fail(
    job: ClaimRef,
    error: string,
    options: { retryable?: boolean } = {},
  ): Promise<FailOutcome> {
    const outcome = await this.#scripts.stevedoreFail(
      this.#jobKey(job.id),
      this.#keys.active,
      this.#keys.delayed,
      this.#keys.dead,
      job.id,
      job.token,
      error.slice(0, MAX_ERROR_LENGTH),
      computeBackoffMs(job.attempts, this.#options.backoff),
      options.retryable === false ? '0' : '1',
    );
    return outcome === 'delayed' || outcome === 'dead' ? outcome : 'stale';
  }

  /** Moves retries whose wait is over back to `waiting`. Returns how many moved. */
  async promoteDue(limit = 100): Promise<number> {
    return this.#scripts.stevedorePromote(
      this.#keys.delayed,
      this.#keys.waiting,
      this.#keys.jobPrefix,
      limit,
    );
  }

  /** Recovers jobs whose lease expired (crashed or stalled workers). Safe to run concurrently. */
  async reapExpired(limit = 100): Promise<ReapedJob[]> {
    const flat = await this.#scripts.stevedoreReap(
      this.#keys.active,
      this.#keys.waiting,
      this.#keys.dead,
      this.#keys.jobPrefix,
      limit,
    );
    const reaped: ReapedJob[] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const id = flat[i];
      const outcome = flat[i + 1];
      if (id !== undefined && (outcome === 'requeued' || outcome === 'dead')) {
        reaped.push({ id, outcome });
      }
    }
    return reaped;
  }

  /** The DLQ, newest first. */
  async listDead(limit = 50): Promise<Job[]> {
    const ids = await this.#redis.zrevrange(this.#keys.dead, 0, limit - 1);
    if (ids.length === 0) return [];
    const pipeline = this.#redis.pipeline();
    for (const id of ids) pipeline.hgetall(this.#jobKey(id));
    const results = (await pipeline.exec()) ?? [];
    const jobs: Job[] = [];
    for (const [err, record] of results) {
      if (err) throw err;
      const hash = record as Record<string, string>;
      // A job purged between the two reads comes back empty: skip it.
      if (Object.keys(hash).length > 0) jobs.push(parseJob(Object.entries(hash).flat()));
    }
    return jobs;
  }

  /** DLQ -> waiting with a fresh attempt budget. False if the job is not in the DLQ. */
  async replay(id: string): Promise<boolean> {
    const ok = await this.#scripts.stevedoreReplay(
      this.#jobKey(id),
      this.#keys.dead,
      this.#keys.waiting,
      id,
    );
    return ok === 1;
  }

  /** Permanently deletes a dead job. False if the job is not in the DLQ. */
  async purge(id: string): Promise<boolean> {
    const ok = await this.#scripts.stevedorePurge(this.#jobKey(id), this.#keys.dead, id);
    return ok === 1;
  }

  async getJob(id: string): Promise<Job | null> {
    const record = await this.#redis.hgetall(this.#jobKey(id));
    if (Object.keys(record).length === 0) return null;
    return parseJob(Object.entries(record).flat());
  }

  async stats(): Promise<QueueStats> {
    const [waiting, active, delayed, dead] = await Promise.all([
      this.#redis.llen(this.#keys.waiting),
      this.#redis.zcard(this.#keys.active),
      this.#redis.zcard(this.#keys.delayed),
      this.#redis.zcard(this.#keys.dead),
    ]);
    return { waiting, active, delayed, dead };
  }

  #jobKey(id: string): string {
    return `${this.#keys.jobPrefix}${id}`;
  }
}
