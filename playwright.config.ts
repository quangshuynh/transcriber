import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against the production build served under /transcriber/, exactly as
 * GitHub Pages serves it. Browser-module tests (which import source files, for example to check
 * decoding of every container with the browser's own codecs) run against the dev server.
 */
const PREVIEW_PORT = 4173;
// Vite allows one dev server per project, so a dev server already running locally is reused.
const DEV_PORT = 5173;
const PREVIEW_URL = `http://localhost:${PREVIEW_PORT}/transcriber/`;
const DEV_URL = `http://localhost:${DEV_PORT}/transcriber/`;
const CI = Boolean(process.env.CI);
// Firefox and WebKit (Safari's engine) run the same app tests on request: E2E_BROWSERS=all.
const ALL_BROWSERS = process.env.E2E_BROWSERS === 'all';

export default defineConfig({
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
  ],
});
