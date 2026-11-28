import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Job, Queue } from '@stevedore/queue-core';
import { createLogger } from '@stevedore/shared';
import { buildApp, type App } from '../app.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' }, 'test');
const ID = '3f0c1c1e-8f0e-4c5e-9d3a-0d5b3f6c7a10';

const sampleJob: Job = {
  id: ID,
  queue: 'default',
  name: 'echo',
  payload: { a: 1 },
  status: 'waiting',
  attempts: 0,
  createdAt: 1,
};

function fakeQueue(overrides: Partial<Record<keyof Queue, unknown>> = {}) {
  const enqueue = vi.fn((_name: string, _payload?: unknown) => Promise.resolve(sampleJob));
  const queue = {
    name: 'default',
    enqueue,
    getJob: vi.fn(() => Promise.resolve(sampleJob)),
    stats: vi.fn(() => Promise.resolve({ waiting: 2, active: 1 })),
    ...overrides,
  } as unknown as Queue;
  return { queue, enqueue };
}

describe('job routes', () => {
  let app: App;
  const build = async (queue: Queue) => {
    app = await buildApp({
      logger,
      redis: {} as unknown as Redis,
      pgPool: {} as unknown as pg.Pool,
      queue,
    });
    return app;
  };
  afterEach(async () => app.close());

  it('POST /jobs enqueues and returns 202 with the job', async () => {
    const { queue, enqueue } = fakeQueue();
    await build(queue);
    const res = await app.inject({
      method: 'POST',
      url: '/jobs',
      payload: { name: 'echo', payload: { a: 1 } },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ id: ID, status: 'waiting' });
    expect(enqueue).toHaveBeenCalledWith('echo', { a: 1 });
  });

  it('POST /jobs defaults the payload to {}', async () => {
    const { queue, enqueue } = fakeQueue();
    await build(queue);
    await app.inject({ method: 'POST', url: '/jobs', payload: { name: 'echo' } });
    expect(enqueue).toHaveBeenCalledWith('echo', {});
  });

  it('POST /jobs rejects a missing name with a 400 validation error', async () => {
    await build(fakeQueue().queue);
    const res = await app.inject({ method: 'POST', url: '/jobs', payload: { payload: 1 } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'validation_error' });
    expect(res.json<{ issues: { path: string }[] }>().issues[0]?.path).toBe('name');
  });

  it('POST /jobs rejects malformed JSON with a 400', async () => {
    await build(fakeQueue().queue);
    const res = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(res.statusCode).toBe(400);
  });

  it('GET /jobs/:id returns the job', async () => {
    await build(fakeQueue().queue);
    const res = await app.inject({ method: 'GET', url: `/jobs/${ID}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: ID });
  });

  it('GET /jobs/:id returns 404 when the job does not exist', async () => {
    await build(fakeQueue({ getJob: () => Promise.resolve(null) }).queue);
    const res = await app.inject({ method: 'GET', url: `/jobs/${ID}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'not_found' });
  });

  it('GET /jobs/:id rejects a non-uuid id with a 400', async () => {
    await build(fakeQueue().queue);
    const res = await app.inject({ method: 'GET', url: '/jobs/not-a-uuid' });
    expect(res.statusCode).toBe(400);
  });

  it('returns a generic 500 and hides internals when the queue blows up', async () => {
    await build(
      fakeQueue({ stats: () => Promise.reject(new Error('secret redis host x.y.z')) }).queue,
    );
    const res = await app.inject({ method: 'GET', url: '/queue/stats' });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret');
    expect(res.json()).toEqual({ error: 'internal_error', message: 'internal server error' });
  });

  it('GET /queue/stats reports counts', async () => {
    await build(fakeQueue().queue);
    const res = await app.inject({ method: 'GET', url: '/queue/stats' });
    expect(res.json()).toEqual({ queue: 'default', waiting: 2, active: 1 });
  });
});
