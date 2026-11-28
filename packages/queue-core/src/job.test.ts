import { describe, expect, it } from 'vitest';
import { parseJob } from './job.js';

const base = [
  'id',
  'j1',
  'queue',
  'q',
  'name',
  'send-email',
  'payload',
  '{"to":"a@b.c"}',
  'status',
  'waiting',
  'attempts',
  '0',
  'createdAt',
  '1700000000000',
];

describe('parseJob', () => {
  it('turns a flat Redis hash into a typed job', () => {
    const job = parseJob(base);
    expect(job).toEqual({
      id: 'j1',
      queue: 'q',
      name: 'send-email',
      payload: { to: 'a@b.c' },
      status: 'waiting',
      attempts: 0,
      createdAt: 1700000000000,
    });
  });

  it('coerces numeric strings and parses optional result JSON', () => {
    const job = parseJob([...base, 'startedAt', '5', 'finishedAt', '9', 'result', '{"ok":true}']);
    expect(job.startedAt).toBe(5);
    expect(job.finishedAt).toBe(9);
    expect(job.result).toEqual({ ok: true });
  });

  it('rejects an unknown status', () => {
    expect(() => parseJob([...base.slice(0, 9), 'exploded', ...base.slice(10)])).toThrow();
  });

  it('rejects malformed payload JSON', () => {
    expect(() => parseJob([...base.slice(0, 7), '{nope', ...base.slice(8)])).toThrow();
  });
});
