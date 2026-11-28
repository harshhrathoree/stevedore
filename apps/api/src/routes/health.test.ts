import { afterEach, describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Queue } from '@stevedore/queue-core';
import { createLogger } from '@stevedore/shared';
import { buildApp, type App } from '../app.js';

// Minimal fakes: we only implement the methods the health route calls.
const fakeRedis = (ok: boolean) =>
  ({
    ping: () => (ok ? Promise.resolve('PONG') : Promise.reject(new Error('down'))),
  }) as unknown as Redis;
const fakePg = (ok: boolean) =>
  ({
    query: () => (ok ? Promise.resolve({}) : Promise.reject(new Error('down'))),
  }) as unknown as pg.Pool;

const queue = {} as unknown as Queue; // health routes never touch the queue
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' }, 'test');

describe('health routes', () => {
  let app: App;
  afterEach(async () => app.close());

  it('GET /health/live always returns 200', async () => {
    app = await buildApp({ logger, redis: fakeRedis(false), pgPool: fakePg(false), queue });
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('GET /health/ready returns 200 when dependencies are up', async () => {
    app = await buildApp({ logger, redis: fakeRedis(true), pgPool: fakePg(true), queue });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready', checks: { redis: true, postgres: true } });
  });

  it('GET /health/ready returns 503 when Redis is down', async () => {
    app = await buildApp({ logger, redis: fakeRedis(false), pgPool: fakePg(true), queue });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded', checks: { redis: false, postgres: true } });
  });
});
