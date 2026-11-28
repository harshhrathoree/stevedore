import { describe, expect, it } from 'vitest';
import { parseJob } from './job.js';

/** Builds the flat [k1, v1, k2, v2...] array Redis returns, from a readable record. */
const flat = (record: Record<string, string>): string[] => Object.entries(record).flat();

const base = {
  id: 'j1',
  queue: 'q',
  name: 'send-email',
  payload: '{"to":"a@b.c"}',
  status: 'waiting',
  attempts: '0',
  maxAttempts: '3',
  createdAt: '1700000000000',
};

describe('parseJob', () => {
  it('turns a flat Redis hash into a typed job', () => {
    expect(parseJob(flat(base))).toEqual({
      id: 'j1',
      queue: 'q',
      name: 'send-email',
      payload: { to: 'a@b.c' },
      status: 'waiting',
      attempts: 0,
      maxAttempts: 3,
      createdAt: 1700000000000,
    });
  });

  it('coerces numeric strings and parses optional result JSON', () => {
    const job = parseJob(
      flat({ ...base, startedAt: '5', finishedAt: '9', result: '{"ok":true}', error: 'earlier' }),
    );
    expect(job.startedAt).toBe(5);
    expect(job.finishedAt).toBe(9);
    expect(job.result).toEqual({ ok: true });
    expect(job.error).toBe('earlier');
  });

  it('parses the Phase 2 lease, retry and fencing fields', () => {
    const job = parseJob(
      flat({
        ...base,
        status: 'active',
        leaseExpiresAt: '1700000030000',
        nextRunAt: '1700000060000',
        token: 'abc-123',
      }),
    );
    expect(job.leaseExpiresAt).toBe(1700000030000);
    expect(job.nextRunAt).toBe(1700000060000);
    expect(job.token).toBe('abc-123');
  });

  it.each(['waiting', 'active', 'delayed', 'completed', 'dead'])('accepts status %s', (status) => {
    expect(parseJob(flat({ ...base, status })).status).toBe(status);
  });

  it('rejects the removed "failed" status and unknown statuses', () => {
    expect(() => parseJob(flat({ ...base, status: 'failed' }))).toThrow();
    expect(() => parseJob(flat({ ...base, status: 'exploded' }))).toThrow();
  });

  it('rejects malformed payload JSON', () => {
    expect(() => parseJob(flat({ ...base, payload: '{nope' }))).toThrow();
  });

  it('rejects a job without maxAttempts', () => {
    const withoutMax: Record<string, string> = { ...base };
    delete withoutMax['maxAttempts'];
    expect(() => parseJob(flat(withoutMax))).toThrow();
  });
});
