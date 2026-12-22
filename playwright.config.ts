import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against the production build served under /transcriber/, exactly as
 * GitHub Pages serves it. Browser-module tests (which import source files, for example to check
 * decoding of every container with the browser's own codecs) run against the dev server.
 */
const PREVIEW_PORT = Number(process.env.E2E_PREVIEW_PORT ?? 4173);
// Vite allows one dev server per project, so a dev server already running locally is reused.
const DEV_PORT = Number(process.env.E2E_DEV_PORT ?? 5173);
// Serves media fixtures for the URL import tests (tests/e2e/support/media-server.mjs).
const MEDIA_PORT = Number(process.env.MEDIA_SERVER_PORT ?? 4321);
const PREVIEW_URL = `http://localhost:${PREVIEW_PORT}/transcriber/`;
const DEV_URL = `http://localhost:${DEV_PORT}/transcriber/`;
const CI = Boolean(process.env.CI);
// Firefox and WebKit (Safari's engine) run the same app tests on request: E2E_BROWSERS=all.
const ALL_BROWSERS = process.env.E2E_BROWSERS === 'all';
// The queue tests on the GPU, in the installed Chrome with WebGPU, on request: E2E_GPU=1.
const GPU = Boolean(process.env.E2E_GPU);
// The tests with the real companion, which needs Python, on request: E2E_COMPANION=1.
const COMPANION = Boolean(process.env.E2E_COMPANION);
const COMPANION_PORT = Number(process.env.E2E_COMPANION_PORT ?? 28790);
/** Specs with a project of their own, which the others leave out. */
const OWN_PROJECT = ['**/mobile.spec.ts', '**/companion.spec.ts'];

/** The page at its production address, together with the companion on the given port. */
const withCompanion = (companionPort: number) => ({
  testDir: 'tests/e2e',
  testMatch: '**/companion.spec.ts',
  // One companion at a time: the tests of a project share its port.
  workers: 1,
  use: {
    // Answered from the production build served locally (tests/e2e/support/companion).
    baseURL: 'https://quangshuynh.github.io/transcriber/',
    actionTimeout: 20_000,
    previewUrl: PREVIEW_URL,
    companionPort,
  },
});

/** The options of the test fixtures, as tests/e2e/support/fixtures describes them. */
interface TestOptions {
  device: 'wasm' | 'webgpu';
  companionPort: number | null;
  previewUrl: string;
}

export default defineConfig<TestOptions>({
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
      testIgnore: OWN_PROJECT,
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
            testIgnore: OWN_PROJECT,
            use: { ...devices['Desktop Firefox'], baseURL: PREVIEW_URL },
          },
          {
            name: 'webkit',
            testDir: 'tests/e2e',
            testIgnore: OWN_PROJECT,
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
    ...(COMPANION
      ? [
          {
            ...withCompanion(COMPANION_PORT),
            name: 'companion',
            use: { ...devices['Desktop Chrome'], ...withCompanion(COMPANION_PORT).use },
          },
        ]
      : []),
    ...(COMPANION && ALL_BROWSERS
      ? [
          {
            ...withCompanion(COMPANION_PORT + 1),
            name: 'companion-firefox',
            use: {
              ...devices['Desktop Firefox'],
              ...withCompanion(COMPANION_PORT + 1).use,
              // As if the user had allowed the page to access apps on this device.
              launchOptions: { firefoxUserPrefs: { 'permissions.default.loopback-network': 1 } },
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
