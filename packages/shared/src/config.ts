import { z } from 'zod';

/**
 * The single source of truth for runtime configuration.
 * Everything comes from environment variables (12-factor app), is validated once
 * at startup, and is exposed as a fully typed object. If anything is wrong the
 * process fails fast with a readable message instead of crashing later.
 */
const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  HOST: z.string().default('0.0.0.0'),
  // Env vars are always strings, so `coerce` converts "3000" -> 3000 before validating.
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  REDIS_URL: z.url().default('redis://localhost:6379'),
  DATABASE_URL: z.url().default('postgres://stevedore:stevedore@localhost:5432/stevedore'),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000),
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
