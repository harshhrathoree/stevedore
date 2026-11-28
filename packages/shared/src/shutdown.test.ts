import { describe, expect, it, vi } from 'vitest';
import { createLogger } from './logger.js';
import { createShutdown } from './shutdown.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' }, 'test');

describe('createShutdown', () => {
  it('closes resources then exits 0', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const exit = vi.fn();
    await createShutdown({ logger, timeoutMs: 1000, close, exit })('SIGTERM');
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('exits 1 when cleanup fails', async () => {
    const exit = vi.fn();
    const close = vi.fn().mockRejectedValue(new Error('boom'));
    await createShutdown({ logger, timeoutMs: 1000, close, exit })('SIGTERM');
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('runs cleanup only once when signalled repeatedly', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const shutdown = createShutdown({ logger, timeoutMs: 1000, close, exit: vi.fn() });
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('force-exits with 1 if cleanup hangs past the timeout', async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const close = () => new Promise<void>(() => undefined); // never resolves
    void createShutdown({ logger, timeoutMs: 1000, close, exit })('SIGTERM');
    await vi.advanceTimersByTimeAsync(1000);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    vi.useRealTimers();
  });
});
