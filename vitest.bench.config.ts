import { defineConfig } from 'vitest/config';

/** Long-running benchmarks, run on demand (npm run bench:long). */
export default defineConfig({
  test: {
    include: ['bench/**/*.bench.ts'],
    environment: 'node',
    testTimeout: 3 * 60 * 60 * 1000,
    // Report measurements as they are printed.
    silent: false,
  },
});
