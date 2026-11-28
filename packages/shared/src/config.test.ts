import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('loadConfig', () => {
  it('applies defaults when env is empty', () => {
    const config = loadConfig({});
    expect(config.PORT).toBe(3000);
    expect(config.NODE_ENV).toBe('development');
    expect(config.REDIS_URL).toBe('redis://localhost:6379');
  });

  it('coerces PORT from string to number', () => {
    expect(loadConfig({ PORT: '8080' }).PORT).toBe(8080);
  });

  it('throws a readable error for an invalid PORT', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/Invalid environment configuration/);
  });

  it('rejects an out-of-range PORT', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow(/PORT/);
  });

  it('rejects an unknown NODE_ENV', () => {
    expect(() => loadConfig({ NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
  });

  it('applies worker defaults', () => {
    const config = loadConfig({});
    expect(config.WORKER_QUEUE).toBe('default');
    expect(config.WORKER_CONCURRENCY).toBe(5);
    expect(config.JOB_RETENTION_SECONDS).toBe(3600);
  });

  it('rejects a queue name that could break Redis key syntax', () => {
    expect(() => loadConfig({ WORKER_QUEUE: 'a:b{c}' })).toThrow(/WORKER_QUEUE/);
  });

  it('applies reliability defaults', () => {
    const config = loadConfig({});
    expect(config.LEASE_MS).toBe(30_000);
    expect(config.JOB_MAX_ATTEMPTS).toBe(3);
    expect(config.MAINTENANCE_INTERVAL_MS).toBe(1000);
  });

  it('rejects a lease shorter than 1 second', () => {
    expect(() => loadConfig({ LEASE_MS: '500' })).toThrow(/LEASE_MS/);
  });

  it('rejects a retry max delay smaller than the base delay', () => {
    expect(() => loadConfig({ RETRY_BASE_DELAY_MS: '5000', RETRY_MAX_DELAY_MS: '1000' })).toThrow(
      /RETRY_MAX_DELAY_MS/,
    );
  });
});
