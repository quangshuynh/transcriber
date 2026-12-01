import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import {
  addFiles,
  expect,
  longRecording,
  queueRows,
  test,
  transcriptTexts,
  waitForStatus,
  words,
} from './support/fixtures';

/*
 * The queue with the real Whisper Tiny model on the CPU, in the production build: the real
 * media and inference workers, nothing mocked. Several files are transcribed one after another
 * after a single click, including files added while the queue is running.
 */

test.describe.configure({ timeout: 300_000 });

const JFK = 'ask not what your country can do for you';
/** Three MP4-family recordings of the same speech. */
const FILES = ['speech.mp4', 'speech.m4v', 'speech.mov'];
const ACTIVE = ['preparing', 'loading-model', 'transcribing', 'pausing', 'finalizing'];

function startButton(page: Page) {
  return page.locator('[data-primary-action]');
}

/** Records every row's status each time one changes, from now on. */
async function recordStatuses(page: Page): Promise<() => Promise<string[][]>> {
  await page.evaluate(() => {
    const log: string[][] = [];
    const snapshot = () =>
      [...document.querySelectorAll('[data-testid="queue-row"]')].map(
        (row) => row.getAttribute('data-status') ?? '',
      );
    new MutationObserver(() => log.push(snapshot())).observe(document.body, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-status'],
    });
    (window as unknown as { statusLog: string[][] }).statusLog = log;
  });
  return () => page.evaluate(() => (window as unknown as { statusLog: string[][] }).statusLog);
}

async function waitForAll(page: Page, count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    await waitForStatus(page, ['completed'], 180_000, queueRows(page).nth(index));
  }
}

/** Shows a file's transcript and returns its words. */
async function transcriptOf(page: Page, name: string, index: number): Promise<string> {
  const row = queueRows(page).nth(index);
  await expect(row).toContainText(name);
  const view = row.getByRole('button', { name: `View transcript of ${name}` });
  // The file shown already has no View button.
  if ((await view.count()) > 0) await view.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
  return words((await transcriptTexts(page)).join(' '));
}

test('transcribes every file in the queue after a single click', async ({ page, device }) => {
  await page.goto('./');
  await addFiles(page, ...FILES);
  await expect(queueRows(page)).toHaveCount(3);
  await expect(startButton(page)).toHaveText('Transcribe 3 files');
  const statuses = await recordStatuses(page);
  await startButton(page).click();

  await waitForAll(page, 3);
  await expect(page.getByTestId('queue-finished')).toContainText(
    'Queue finished: 3 files completed',
  );
  // The model ran on the device this project asked for, without falling back.
  await expect(page.getByTestId('job-progress')).toContainText(
    device === 'webgpu' ? 'GPU (WebGPU)' : 'CPU (WebAssembly)',
  );

  // Never more than one file at a time, and each one started after the one before it completed.
  const log = await statuses();
  for (const snapshot of log) {
    expect(snapshot.filter((status) => ACTIVE.includes(status)).length).toBeLessThanOrEqual(1);
  }
  const started = FILES.map((_, index) =>
    log.findIndex((snapshot) => ACTIVE.includes(snapshot[index] ?? '')),
  );
  const completed = FILES.map((_, index) =>
    log.findIndex((snapshot) => snapshot[index] === 'completed'),
  );
  for (let index = 1; index < FILES.length; index++) {
    expect(started[index]).toBeGreaterThan(completed[index - 1]!);
  }

  // Each file kept its own complete transcript, marked as completed.
  for (const [index, name] of FILES.entries()) {
    const row = queueRows(page).nth(index);
    await expect(row.getByTestId('queue-status')).toContainText('Completed');
    await expect(row.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    expect(await transcriptOf(page, name, index)).toContain(JFK);
  }
});

test('transcribes files added while the queue is running, without another click', async ({
  page,
}) => {
  await page.goto('./');
  await addFiles(page, 'speech.mp4');
  await startButton(page).click();
  await expect(queueRows(page).first()).toHaveAttribute(
    'data-status',
    /preparing|loading-model|transcribing|finalizing|completed/,
  );
  await addFiles(page, 'speech.m4v', 'speech.mov');
  // Nothing has to be started again: the queue picks the new files up.
  await expect(startButton(page)).toBeDisabled();
  await waitForAll(page, 3);
  expect(await transcriptOf(page, 'speech.mov', 2)).toContain(JFK);
});

test('downloads a finished transcript while the next file is being transcribed', async ({
  page,
}) => {
  await page.goto('./');
  await addFiles(page, 'speech.mp4');
  await page.locator('#file-input').setInputFiles(longRecording());
  await startButton(page).click();
  await waitForStatus(page, ['completed'], 180_000, queueRows(page).first());
  await expect(queueRows(page).nth(1)).toHaveAttribute('data-status', /preparing|transcribing/);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download Markdown transcript of speech.mp4' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('speech.md');
  const markdown = readFileSync(await download.path(), 'utf8');
  expect(words(markdown)).toContain(JFK);
  expect(markdown).not.toContain('Partial');
  // The second file is still being transcribed meanwhile.
  await expect(queueRows(page).nth(1)).toHaveAttribute('data-status', /transcribing|finalizing/);
  await waitForStatus(page, ['completed'], 180_000, queueRows(page).nth(1));
});

test('downloads every completed transcript as one ZIP of Markdown files', async ({ page }) => {
  await page.goto('./');
  await addFiles(page, 'speech.mp4', 'speech.m4a');
  await startButton(page).click();
  await waitForAll(page, 2);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download 2 transcripts as ZIP' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('transcripts.zip');
  const entries = unzipSync(readFileSync(await download.path()));
  const names = Object.keys(entries);
  expect(names).toHaveLength(2);
  for (const name of names) {
    expect(name).toMatch(/\.md$/);
    expect(words(strFromU8(entries[name]!))).toContain(JFK);
  }
});

test('pauses the whole queue and resumes where it stopped', async ({ page }) => {
  await page.goto('./');
  await page.locator('#file-input').setInputFiles(longRecording());
  await addFiles(page, 'speech.mp4');
  await startButton(page).click();
  await expect(page.getByTestId('transcript').locator('textarea').first()).toBeVisible({
    timeout: 120_000,
  });
  await page.getByRole('button', { name: 'Pause queue' }).click();
  const status = await waitForStatus(page, ['paused', 'completed'], 60_000);
  test.skip(status === 'completed', 'The recording finished before the pause took effect.');

  // Paused: the next file does not start.
  await page.waitForTimeout(2000);
  await expect(queueRows(page).nth(1)).toHaveAttribute('data-status', 'waiting');
  await page.getByRole('button', { name: 'Resume queue' }).click();
  await waitForAll(page, 2);
  expect(await transcriptOf(page, 'speech.mp4', 1)).toContain(JFK);
});

test('keeps completed transcripts in the queue after a reload', async ({ page }) => {
  await page.goto('./');
  await addFiles(page, 'speech.mp4', 'speech.m4a');
  await startButton(page).click();
  await waitForAll(page, 2);

  await page.reload();
  await expect(queueRows(page)).toHaveCount(2);
  for (const [index, name] of ['speech.mp4', 'speech.m4a'].entries()) {
    await expect(queueRows(page).nth(index)).toHaveAttribute('data-status', 'completed');
    expect(await transcriptOf(page, name, index)).toContain(JFK);
  }
  // Nothing is left to transcribe, so nothing starts again.
  await expect(startButton(page)).toBeDisabled();
});
