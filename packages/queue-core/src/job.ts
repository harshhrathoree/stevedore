import { z } from 'zod';

/**
 * Job lifecycle (Phase 1):
 *
 *   waiting --claim--> active --complete--> completed
 *                         \--fail-------->  failed
 *
 * Phase 2 adds retry edges (active -> waiting) and a dead-letter state.
 * The legal transitions are enforced inside the Lua scripts, because that is the
 * only place where "check the current state, then change it" can be atomic.
 */
export const JOB_STATUSES = ['waiting', 'active', 'completed', 'failed'] as const;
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
  createdAt: z.coerce.number(),
  startedAt: z.coerce.number().optional(),
  finishedAt: z.coerce.number().optional(),
  result: jsonString.optional(),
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
