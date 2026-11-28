import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { parseJob, type Job } from './job.js';
import { queueKeys, queueNameSchema, type QueueKeys } from './keys.js';
import { getScripts, type ScriptCommands } from './scripts.js';

export interface QueueOptions {
  name: string;
  /** How long completed/failed jobs stay readable before Redis expires them. */
  retentionSeconds: number;
}

export interface QueueStats {
  waiting: number;
  active: number;
}

const MAX_ERROR_LENGTH = 1000;

/**
 * A thin, typed facade over the Lua scripts. It holds no state besides keys, so
 * creating one per request is cheap.
 */
export class Queue {
  readonly name: string;
  readonly #redis: Redis;
  readonly #keys: QueueKeys;
  readonly #scripts: ScriptCommands;
  readonly #retentionSeconds: number;

  constructor(redis: Redis, options: QueueOptions) {
    this.name = queueNameSchema.parse(options.name);
    this.#redis = redis;
    this.#keys = queueKeys(this.name);
    this.#scripts = getScripts(redis);
    this.#retentionSeconds = options.retentionSeconds;
  }

  /** Adds a job in state `waiting`. `payload` must be JSON-serialisable. */
  async enqueue(jobName: string, payload: unknown = {}): Promise<Job> {
    const id = randomUUID();
    const flat = await this.#scripts.stevedoreEnqueue(
      this.#jobKey(id),
      this.#keys.waiting,
      id,
      this.name,
      jobName,
      JSON.stringify(payload),
    );
    return parseJob(flat);
  }

  /** Atomically takes the oldest waiting job and marks it `active`. Null if none. */
  async claim(): Promise<Job | null> {
    const flat = await this.#scripts.stevedoreClaim(
      this.#keys.waiting,
      this.#keys.active,
      this.#keys.jobPrefix,
    );
    return flat ? parseJob(flat) : null;
  }

  /** active -> completed. Returns false if the job was not active (e.g. duplicate ack). */
  async complete(id: string, result: unknown = null): Promise<boolean> {
    return this.#finish(id, 'completed', 'result', JSON.stringify(result));
  }

  /** active -> failed. Returns false if the job was not active. */
  async fail(id: string, error: string): Promise<boolean> {
    return this.#finish(id, 'failed', 'error', error.slice(0, MAX_ERROR_LENGTH));
  }

  async getJob(id: string): Promise<Job | null> {
    const record = await this.#redis.hgetall(this.#jobKey(id));
    if (Object.keys(record).length === 0) return null;
    return parseJob(Object.entries(record).flat());
  }

  async stats(): Promise<QueueStats> {
    const [waiting, active] = await Promise.all([
      this.#redis.llen(this.#keys.waiting),
      this.#redis.scard(this.#keys.active),
    ]);
    return { waiting, active };
  }

  async #finish(id: string, status: string, field: string, value: string): Promise<boolean> {
    const changed = await this.#scripts.stevedoreFinish(
      this.#jobKey(id),
      this.#keys.active,
      id,
      status,
      field,
      value,
      this.#retentionSeconds,
    );
    return changed === 1;
  }

  #jobKey(id: string): string {
    return `${this.#keys.jobPrefix}${id}`;
  }
}
