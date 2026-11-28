import Fastify from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { ZodError } from 'zod';
import type { Queue } from '@stevedore/queue-core';
import type { Logger } from '@stevedore/shared';
import { healthRoutes } from './routes/health.js';
import { jobRoutes } from './routes/jobs.js';

export interface AppDeps {
  logger: Logger;
  redis: Redis;
  pgPool: pg.Pool;
  queue: Queue;
}

/**
 * Builds the Fastify instance WITHOUT starting a server. Keeping "build" separate
 * from "listen" is what lets tests call app.inject() with no network port.
 * Dependencies are passed in (dependency injection) so tests can supply fakes.
 */
export async function buildApp(deps: AppDeps) {
  const app = Fastify({
    loggerInstance: deps.logger,
    // Reject oversized bodies early (1 MiB) - a basic DoS guard.
    bodyLimit: 1_048_576,
    // Honour or generate a request id so one request can be traced across log lines.
    requestIdHeader: 'x-request-id',
  });

  // One place decides how errors look to clients. Internals are never leaked.
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: 'request validation failed',
        issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) {
      req.log.error({ err: error }, 'unhandled error');
      return reply.code(500).send({ error: 'internal_error', message: 'internal server error' });
    }
    // Framework-raised 4xx (bad JSON, payload too large...) are safe to describe.
    return reply
      .code(status)
      .send({ error: 'bad_request', message: (error as { message?: string }).message });
  });

  await app.register(healthRoutes, { redis: deps.redis, pgPool: deps.pgPool });
  await app.register(jobRoutes, { queue: deps.queue });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
