import { defineConfig } from 'vitest/config';

const alias = {
  '@stevedore/shared': new URL('./packages/shared/src/index.ts', import.meta.url).pathname,
  '@stevedore/queue-core': new URL('./packages/queue-core/src/index.ts', import.meta.url).pathname,
};

// Unit tests: fast, no external services. Integration tests live in vitest.int.config.ts.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
    exclude: ['**/*.int.test.ts', '**/node_modules/**', '**/dist/**'],
    environment: 'node',
    coverage: { provider: 'v8', include: ['packages/*/src/**', 'apps/*/src/**'] },
  },
  resolve: { alias },
});
