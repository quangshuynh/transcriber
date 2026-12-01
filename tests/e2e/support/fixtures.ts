import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import { routeNetwork } from './models';

const MEDIA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'media');

export function fixture(name: string): string {
  return join(MEDIA_DIR, name);
}

export function fixtureBytes(name: string): string {
  return readFileSync(fixture(name)).toString('base64');
}

/**
 * A 90-second WAV recording: the speech clip followed by four seconds of silence, six times. Long
 * enough (three 30-second windows) to pause, cancel, or reload while it is being transcribed.
 * Built from the committed clip on first use instead of committing another large file.
 */
export function longRecording(): string {
  const path = join(dirname(MEDIA_DIR), '..', '..', '.cache', 'e2e-media', 'speech-90s.wav');
  if (existsSync(path)) return path;
  const source = readFileSync(fixture('speech.wav'));
  // speech.wav is 16 kHz mono 16-bit PCM with a 44-byte header (see scripts/make-fixtures.mjs).
  const speech = source.subarray(44);
  const silence = Buffer.alloc(4 * 16000 * 2);
  const data = Buffer.concat(Array.from({ length: 6 }, () => [speech, silence]).flat());
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(16000 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.concat([header, data]));
  return path;
}

interface Network {
  /** Requests that tried to reach a host other than the test server or the model host. */
  blocked: string[];
  /** Model files served from the local cache. */
  served: string[];
  /** Requests other than GET (nothing may be uploaded). */
  uploads: string[];
}

/**
 * Every test runs on the CPU with Whisper Tiny, with network access limited to the app itself
 * and the (locally served) model files. After each test, it checks that nothing tried to reach
 * another host, nothing was uploaded, and no errors reached the console.
 */
export const test = base.extend<{
  network: Network;
  consoleErrors: string[];
  /** Where the model runs: the CPU, or the GPU in the opt-in GPU project (E2E_GPU=1). */
  device: 'wasm' | 'webgpu';
}>({
  device: ['wasm', { option: true }],
  // Auto fixtures: set up before every test (before the page loads), checked after it.
  network: [
    async ({ context, device }, use) => {
      await context.addInitScript((preferred) => {
        if (!localStorage.getItem('transcriber.settings')) {
          localStorage.setItem(
            'transcriber.settings',
            JSON.stringify({ version: 1, settings: { device: preferred, modelId: 'tiny' } }),
          );
        }
      }, device);
      const network: Network = { ...(await routeNetwork(context)), uploads: [] };
      context.on('request', (request) => {
        if (request.method() !== 'GET' && request.method() !== 'HEAD') {
          network.uploads.push(`${request.method()} ${request.url()}`);
        }
      });
      await use(network);
      expect(network.blocked, 'requests to other hosts').toEqual([]);
      expect(network.uploads, 'requests that send data').toEqual([]);
    },
    { auto: true },
  ],
  consoleErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('pageerror', (error) => errors.push(String(error)));
      await use(errors);
      expect(errors, 'console errors').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

export function queueRows(page: Page): Locator {
  return page.getByTestId('queue-row');
}

export async function addFiles(page: Page, ...names: string[]): Promise<void> {
  await page.locator('#file-input').setInputFiles(names.map(fixture));
}

export async function waitForStatus(
  page: Page,
  statuses: string[],
  timeout = 150_000,
  row: Locator = queueRows(page).first(),
): Promise<string> {
  await expect(row).toHaveAttribute('data-status', new RegExp(`^(${statuses.join('|')})$`), {
    timeout,
  });
  return (await row.getAttribute('data-status')) ?? '';
}

/** The transcript as the editor shows it, one string per segment. */
export async function transcriptTexts(page: Page): Promise<string[]> {
  return page
    .getByTestId('transcript')
    .locator('textarea')
    .evaluateAll((areas) => areas.map((area) => (area as HTMLTextAreaElement).value));
}

/** Lowercase words only, for comparing speech text regardless of punctuation. */
export function words(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
