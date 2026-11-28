export interface BackoffPolicy {
  /** Delay ceiling for the first retry. Doubles with every further attempt. */
  baseMs: number;
  /** The doubling stops here, so waits never grow without bound. */
  maxMs: number;
}

/**
 * Exponential backoff with "equal jitter".
 *
 *   ceiling = min(maxMs, baseMs * 2^(attempt - 1))
 *   delay   = ceiling / 2  +  random() * ceiling / 2        (so: ceiling/2 .. ceiling)
 *
 * Why exponential: a struggling dependency (database, email API) needs breathing room,
 * so each retry waits longer than the last.
 * Why jitter: without randomness, 1000 jobs that failed together all retry at the same
 * instant and knock the dependency over again (a "thundering herd").
 * Why "equal" jitter: it keeps a guaranteed minimum wait (half the ceiling), unlike
 * "full" jitter (0..ceiling) which can retry almost immediately.
 *
 * `random` is injectable so tests are deterministic.
 */
export function computeBackoffMs(
  attempt: number,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(attempt, 1) - 1;
  const ceiling = Math.min(policy.maxMs, policy.baseMs * 2 ** exponent);
  return Math.floor(ceiling / 2 + random() * (ceiling / 2));
}
