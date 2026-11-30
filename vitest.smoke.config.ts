import { defineConfig } from 'vitest/config';

/** Real-model smoke tests: genuine inference, network access on first run, long timeouts. */
export default defineConfig({
  test: {
    include: ['tests/smoke/**/*.test.ts'],
    environment: 'node',
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
