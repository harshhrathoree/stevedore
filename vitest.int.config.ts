import { defineConfig } from 'vitest/config';

// Integration tests: need a real Redis (docker compose up -d redis, or a CI service).
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.int.test.ts', 'apps/*/src/**/*.int.test.ts'],
    environment: 'node',
    // All suites share one Redis, so run files one at a time to avoid cross-talk.
    fileParallelism: false,
    testTimeout: 15_000,
  },
  resolve: {
    alias: {
      '@stevedore/shared': new URL('./packages/shared/src/index.ts', import.meta.url).pathname,
      '@stevedore/queue-core': new URL('./packages/queue-core/src/index.ts', import.meta.url)
        .pathname,
    },
  },
});
