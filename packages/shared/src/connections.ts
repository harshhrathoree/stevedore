import { Redis } from 'ioredis';
import pg from 'pg';
import type { Config } from './config.js';

export function createRedis(config: Pick<Config, 'REDIS_URL'>): Redis {
  return new Redis(config.REDIS_URL, {
    // Fail a command quickly instead of queueing it forever when Redis is down.
    maxRetriesPerRequest: 2,
    // Exponential-ish reconnect delay capped at 2s.
    retryStrategy: (attempt) => Math.min(attempt * 100, 2000),
  });
}

export function createPgPool(config: Pick<Config, 'DATABASE_URL'>): pg.Pool {
  return new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,
  });
}
