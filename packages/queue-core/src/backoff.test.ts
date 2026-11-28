import { describe, expect, it } from 'vitest';
import { computeBackoffMs } from './backoff.js';

const policy = { baseMs: 1000, maxMs: 60_000 };

describe('computeBackoffMs', () => {
  it('doubles the ceiling each attempt (random = 1 gives the ceiling)', () => {
    const top = (attempt: number) => computeBackoffMs(attempt, policy, () => 1);
    expect([1, 2, 3, 4, 5].map(top)).toEqual([1000, 2000, 4000, 8000, 16_000]);
  });

  it('never goes below half the ceiling (random = 0)', () => {
    const bottom = (attempt: number) => computeBackoffMs(attempt, policy, () => 0);
    expect([1, 2, 3].map(bottom)).toEqual([500, 1000, 2000]);
  });

  it('caps at maxMs however many attempts have happened', () => {
    expect(computeBackoffMs(10, policy, () => 1)).toBe(60_000);
    expect(computeBackoffMs(5000, policy, () => 1)).toBe(60_000);
  });

  it('treats attempt < 1 like attempt 1', () => {
    expect(computeBackoffMs(0, policy, () => 1)).toBe(1000);
    expect(computeBackoffMs(-3, policy, () => 1)).toBe(1000);
  });

  it('spreads retries out: different random values give different delays', () => {
    const delays = new Set([0.1, 0.4, 0.9].map((r) => computeBackoffMs(3, policy, () => r)));
    expect(delays.size).toBe(3);
  });

  it('stays inside [ceiling/2, ceiling] for real random values', () => {
    for (let i = 0; i < 200; i++) {
      const d = computeBackoffMs(4, policy);
      expect(d).toBeGreaterThanOrEqual(4000);
      expect(d).toBeLessThanOrEqual(8000);
    }
  });
});
