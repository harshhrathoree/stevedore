import type { Logger } from './logger.js';

export interface ShutdownOptions {
  logger: Logger;
  /** Hard deadline: if cleanup takes longer, force-exit so we never hang past SIGKILL. */
  timeoutMs: number;
  /** Close servers, workers and connections here. */
  close: () => Promise<void>;
  /** Injectable so tests can observe the exit code instead of killing the test runner. */
  exit?: (code: number) => void;
}

/**
 * Returns a shutdown function that is safe to call many times (signals can repeat):
 * only the first call does work.
 */
export function createShutdown(options: ShutdownOptions): (reason: string) => Promise<void> {
  const { logger, timeoutMs, close } = options;
  const exit = options.exit ?? ((code: number): void => process.exit(code));
  let started = false;

  return async (reason) => {
    if (started) return;
    started = true;
    logger.info({ reason }, 'shutdown started');

    const forceExit = setTimeout(() => {
      logger.error('shutdown timed out, forcing exit');
      exit(1);
    }, timeoutMs);
    forceExit.unref(); // this timer alone must not keep the process alive

    try {
      await close();
      logger.info('shutdown complete');
      clearTimeout(forceExit);
      exit(0);
    } catch (err) {
      logger.error({ err }, 'shutdown failed');
      clearTimeout(forceExit);
      exit(1);
    }
  };
}

/** Wires OS signals and fatal errors to a graceful shutdown. Call once per process. */
export function installGracefulShutdown(options: ShutdownOptions): void {
  const shutdown = createShutdown(options);
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    options.logger.fatal({ reason }, 'unhandled rejection');
    void shutdown('unhandledRejection');
  });
}
