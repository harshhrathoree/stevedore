import { pino, type Logger, type LoggerOptions } from 'pino';
import type { Config } from './config.js';

export type { Logger };

/**
 * Builds the structured (JSON) logger. In production we emit raw JSON lines that
 * log aggregators can index; in development we pipe through pino-pretty for humans.
 */
export function createLogger(
  config: Pick<Config, 'LOG_LEVEL' | 'NODE_ENV'>,
  service: string,
): Logger {
  const options: LoggerOptions = {
    level: config.LOG_LEVEL,
    base: { service },
    // Never let credentials leak into logs.
    redact: ['req.headers.authorization', 'req.headers.cookie'],
    ...(config.NODE_ENV === 'development' && {
      transport: { target: 'pino-pretty', options: { colorize: true } },
    }),
  };
  return pino(options);
}
