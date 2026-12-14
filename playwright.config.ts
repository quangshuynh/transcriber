import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against the production build served under /transcriber/, exactly as
 * GitHub Pages serves it. Browser-module tests (which import source files, for example to check
 * decoding of every container with the browser's own codecs) run against the dev server.
 */
const PREVIEW_PORT = 4173;
// Vite allows one dev server per project, so a dev server already running locally is reused.
const DEV_PORT = 5173;
// Serves media fixtures for the URL import tests (tests/e2e/support/media-server.mjs).
const MEDIA_PORT = Number(process.env.MEDIA_SERVER_PORT ?? 4321);
const PREVIEW_URL = `http://localhost:${PREVIEW_PORT}/transcriber/`;
const DEV_URL = `http://localhost:${DEV_PORT}/transcriber/`;
const CI = Boolean(process.env.CI);
// Firefox and WebKit (Safari's engine) run the same app tests on request: E2E_BROWSERS=all.
const ALL_BROWSERS = process.env.E2E_BROWSERS === 'all';
// The queue tests on the GPU, in the installed Chrome with WebGPU, on request: E2E_GPU=1.
const GPU = Boolean(process.env.E2E_GPU);

// `device` is the test fixtures' option for where the model runs (see tests/e2e/support/fixtures).
export default defineConfig<{ device: 'wasm' | 'webgpu' }>({
  globalSetup: './tests/e2e/support/global-setup.ts',
  outputDir: 'test-results',
  fullyParallel: false,
  workers: CI ? 1 : 2,
  retries: CI ? 1 : 0,
  forbidOnly: CI,
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'desktop',
      testDir: 'tests/e2e',
      testIgnore: '**/mobile.spec.ts',
      use: { ...devices['Desktop Chrome'], baseURL: PREVIEW_URL },
    },
    {
      name: 'mobile',
      testDir: 'tests/e2e',
      testMatch: '**/mobile.spec.ts',
      use: { ...devices['Pixel 7'], baseURL: PREVIEW_URL },
    },
    ...(ALL_BROWSERS
      ? [
          {
            name: 'firefox',
            testDir: 'tests/e2e',
            testIgnore: '**/mobile.spec.ts',
            use: { ...devices['Desktop Firefox'], baseURL: PREVIEW_URL },
          },
          {
            name: 'webkit',
            testDir: 'tests/e2e',
            testIgnore: '**/mobile.spec.ts',
            use: { ...devices['Desktop Safari'], baseURL: PREVIEW_URL },
          },
        ]
      : []),
    ...(GPU
      ? [
          {
            name: 'gpu',
            testDir: 'tests/e2e',
            testMatch: ['**/queue.spec.ts', '**/queue-long.spec.ts'],
            use: {
              ...devices['Desktop Chrome'],
              channel: 'chrome',
              launchOptions: { args: ['--enable-unsafe-webgpu'] },
              baseURL: PREVIEW_URL,
              device: 'webgpu' as const,
            },
          },
        ]
      : []),
    {
      name: 'browser-modules',
      testDir: 'tests/browser',
      use: { ...devices['Desktop Chrome'], baseURL: DEV_URL },
    },
  ],
  webServer: [
    {
      command: `npm run build && npx vite preview --port ${PREVIEW_PORT} --strictPort`,
      url: PREVIEW_URL,
      reuseExistingServer: !CI,
      timeout: 240_000,
    },
    {
      command: `npx vite --port ${DEV_PORT} --strictPort`,
      url: DEV_URL,
      reuseExistingServer: !CI,
      timeout: 120_000,
    },
    {
      command: `node tests/e2e/support/media-server.mjs ${MEDIA_PORT}`,
      url: `http://127.0.0.1:${MEDIA_PORT}/__requests`,
      reuseExistingServer: !CI,
      timeout: 30_000,
    },
  ],
});
