import type { FastifyPluginCallback } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';

interface HealthOptions {
  redis: Redis;
  pgPool: pg.Pool;
}

/**
 * Two different probes, on purpose (this is how Kubernetes thinks):
 *  - /health/live  : "is the process alive?"  -> if it fails, restart the container.
 *  - /health/ready : "can it serve traffic?"  -> if it fails, stop routing requests
 *                    to it but do NOT restart it (Redis/Postgres may just be blipping).
 */
export const healthRoutes: FastifyPluginCallback<HealthOptions> = (app, opts, done) => {
  app.get('/health/live', () => ({ status: 'ok' }));

  app.get('/health/ready', async (_req, reply) => {
    const [redis, postgres] = await Promise.all([
      check(async () => {
        await opts.redis.ping();
        return true;
      }),
      check(async () => {
        await opts.pgPool.query('SELECT 1');
        return true;
      }),
    ]);
    const ready = redis && postgres;
    return reply
      .code(ready ? 200 : 503)
      .send({ status: ready ? 'ready' : 'degraded', checks: { redis, postgres } });
  });

  done();
};

async function check(fn: () => Promise<boolean>): Promise<boolean> {
  try {
    return await fn();
  } catch {
    return false;
  }
}
