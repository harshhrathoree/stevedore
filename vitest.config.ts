import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
    environment: 'node',
    coverage: { provider: 'v8', include: ['packages/*/src/**', 'apps/*/src/**'] },
  },
  resolve: {
    alias: {
      '@stevedore/shared': new URL('./packages/shared/src/index.ts', import.meta.url).pathname,
    },
  },
});
