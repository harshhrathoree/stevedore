import { z } from 'zod';

/**
 * Job lifecycle (Phase 2):
 *
 *   waiting --claim--> active --complete--------------------> completed
 *      ^                 |
 *      |                 +--fail / lease expired, tries left--> delayed --due--> waiting
 *      |                 |
 *      |                 +--fail / lease expired, no tries----> dead  (the DLQ)
 *      +-------------------------- replay ------------------------+
 *
 * `failed` is gone: a failure is either a retry (`delayed`) or terminal (`dead`).
 * The legal transitions are enforced inside the Lua scripts, because that is the
 * only place where "check the current state, then change it" can be atomic.
 */
export const JOB_STATUSES = ['waiting', 'active', 'delayed', 'completed', 'dead'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** A JSON string -> parsed value, reported as a validation issue (not a throw) if malformed. */
const jsonString = z.string().transform((raw, ctx): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    ctx.addIssue({ code: 'custom', message: 'not valid JSON' });
    return z.NEVER;
  }
});

/**
 * Redis hashes only store strings, so every field arrives as a string.
 * This schema is the boundary where untrusted strings become a typed Job:
 * `coerce` turns "3" into 3, and `jsonString` parses payload/result.
 */
const jobSchema = z.object({
  id: z.string(),
  queue: z.string(),
  name: z.string(),
  payload: jsonString,
  status: z.enum(JOB_STATUSES),
  attempts: z.coerce.number().int().nonnegative(),
  maxAttempts: z.coerce.number().int().positive(),
  createdAt: z.coerce.number(),
  startedAt: z.coerce.number().optional(),
  finishedAt: z.coerce.number().optional(),
  /** When a `delayed` job becomes ready again. */
  nextRunAt: z.coerce.number().optional(),
  /** While `active`: the lease deadline. The job is reclaimed if it passes. */
  leaseExpiresAt: z.coerce.number().optional(),
  /** Fencing token of the CURRENT claim. Only its holder may heartbeat or finish. */
  token: z.string().optional(),
  result: jsonString.optional(),
  /** Message of the most recent failure (kept while the job waits for its retry). */
  error: z.string().optional(),
});

export type Job = z.infer<typeof jobSchema>;

/** Redis returns hashes from Lua as a flat array: [k1, v1, k2, v2, ...]. */
export function parseJob(flat: readonly string[]): Job {
  const record: Record<string, string> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const [key, value] = flat.slice(i, i + 2);
    if (key !== undefined && value !== undefined) record[key] = value;
  }
  return jobSchema.parse(record);
}
