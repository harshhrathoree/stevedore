import Fastify from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Logger } from '@stevedore/shared';
import { healthRoutes } from './routes/health.js';

export interface AppDeps {
  logger: Logger;
  redis: Redis;
  pgPool: pg.Pool;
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

  await app.register(healthRoutes, { redis: deps.redis, pgPool: deps.pgPool });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
