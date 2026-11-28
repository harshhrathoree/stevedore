import { z } from 'zod';

/** Restricted charset: a queue name becomes part of a Redis key, so no ":", "{" or "}". */
export const queueNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'queue name must be 1-64 chars of letters, digits, _ or -');

export interface QueueKeys {
  /** LIST of job ids ready to be claimed (LPUSH to add, RPOP to take = FIFO). */
  waiting: string;
  /** ZSET: job id -> lease deadline (ms). Expired scores mean the worker is presumed dead. */
  active: string;
  /** ZSET: job id -> time (ms) the job becomes ready again after a failed attempt. */
  delayed: string;
  /** ZSET: job id -> time (ms) it died. This is the dead-letter queue. */
  dead: string;
  /** Prefix; the hash for a job is `${jobPrefix}${id}`. */
  jobPrefix: string;
}

/**
 * The {name} braces are a Redis "hash tag": in Redis Cluster only the text inside
 * the braces decides which node (slot) a key lives on. Putting the queue name in
 * braces keeps ALL of a queue's keys on one node, which Lua scripts require.
 */
export function queueKeys(queue: string): QueueKeys {
  const base = `stevedore:{${queue}}`;
  return {
    waiting: `${base}:waiting`,
    active: `${base}:active`,
    delayed: `${base}:delayed`,
    dead: `${base}:dead`,
    jobPrefix: `${base}:job:`,
  };
}
