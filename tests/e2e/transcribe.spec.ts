import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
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
 * These tests run the real Whisper Tiny model on the CPU (WebAssembly) inside the production
 * build. Nothing about inference is mocked.
 */

test.describe.configure({ timeout: 240_000 });

const JFK = 'ask not what your country can do for you';

async function transcribe(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Transcribe', exact: true }).click();
}

async function startTimes(page: Page): Promise<number[]> {
  const labels = await page.locator('.editor-row__time').allTextContents();
  return labels.map((label) => {
    const [h, m, s] = label.split(':').map(Number);
    return (h ?? 0) * 3600 + (m ?? 0) * 60 + (s ?? 0);
  });
}

test('transcribes a video with the real model, then edits and downloads Markdown', async ({
  page,
  network,
}) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.goto('./');
  await addFiles(page, 'speech.mp4');
  await transcribe(page);
  await waitForStatus(page, ['completed']);

  // The speech was recognized by the model.
  const texts = await transcriptTexts(page);
  expect(words(texts.join(' '))).toContain(JFK);

  // The model files came through the app's normal download path, and the worker scripts and
  // WebAssembly runtime were loaded from the site itself under /transcriber/.
  expect(network.served).toEqual(
    expect.arrayContaining([
      'config.json',
      'tokenizer.json',
      'onnx/encoder_model_quantized.onnx',
      'onnx/decoder_model_merged_quantized.onnx',
    ]),
  );
  expect(requests.some((url) => /\/transcriber\/assets\/[^/]+\.wasm$/.test(url))).toBe(true);
  // One media worker inspects files and each job gets its own, so count distinct scripts.
  const workers = new Set(
    requests.filter((url) => /\/transcriber\/assets\/[^/]*worker[^/]*\.js$/.test(url)),
  );
  expect([...workers].map((url) => url.replace(/^.*\/assets\/([a-z]+)\..*$/, '$1')).sort()).toEqual(
    ['inference', 'media'],
  );

  // Edit the first segment and download Markdown named after the video.
  const first = page.getByTestId('transcript').locator('textarea').first();
  const original = await first.inputValue();
  await first.fill(`Edited: ${original}`);
  await expect(page.getByTestId('editor-stats')).toContainText('1 edited');

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('speech.md');
  const markdown = readFileSync(await download.path(), 'utf8');
  expect(markdown).toMatch(/^# speech\n\n- Source: speech\.mp4\n- Duration: 00:00:11\n/);
  expect(markdown).toContain('- Language: English');
  expect(markdown).toContain('## Transcript');
  expect(markdown).toContain('[00:00:00]\nEdited: ');
  expect(markdown).not.toContain('Partial');

  // The same transcript as subtitles.
  await page.getByLabel('Format').selectOption('srt');
  const [subtitles] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  expect(subtitles.suggestedFilename()).toBe('speech.srt');
  expect(readFileSync(await subtitles.path(), 'utf8')).toMatch(
    /^1\n00:00:0\d,\d{3} --> 00:00:\d\d,\d{3}\nEdited: /,
  );
});

test('works offline once the model has been downloaded', async ({ page, context }) => {
  await page.goto('./');
  await addFiles(page, 'speech.mp4');
  await transcribe(page);
  await waitForStatus(page, ['completed']);

  // From now on the model host is unreachable.
  const attempts: string[] = [];
  await context.route('https://huggingface.co/**', async (route) => {
    attempts.push(route.request().url());
    await route.abort('internetdisconnected');
  });
  await page.reload();
  await expect(page.getByText('Downloaded. Works offline.')).toBeVisible();
  // The transcript finished before the reload is still in the queue.
  await expect(queueRows(page).first()).toHaveAttribute('data-status', 'completed');
  await addFiles(page, 'speech.m4a');
  await transcribe(page);
  const added = queueRows(page).nth(1);
  await expect(added).toContainText('speech.m4a');
  await waitForStatus(page, ['completed'], 150_000, added);
  await expect(page.getByTestId('job-progress')).toContainText('speech.m4a');
  expect(words((await transcriptTexts(page)).join(' '))).toContain(JFK);
  expect(attempts).toEqual([]);
});

test('shows progress and can be cancelled, keeping a partial transcript', async ({ page }) => {
  await page.goto('./');
  await page.locator('#file-input').setInputFiles(longRecording());
  await transcribe(page);
  await expect(page.getByTestId('transcript').locator('textarea').first()).toBeVisible({
    timeout: 120_000,
  });
  await expect(page.getByTestId('job-progress')).toContainText('Transcribing');

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  // Stopping work in progress is confirmed first.
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel transcription' }).click();
  await waitForStatus(page, ['cancelled'], 10_000);
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download partial transcript' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('speech-90s (partial).md');
  expect(readFileSync(await download.path(), 'utf8')).toMatch(
    /- Status: Partial, transcribed up to 00:0\d:\d\d of 00:01:30/,
  );
});

test('pauses and resumes without repeating or losing text', async ({ page }) => {
  await page.goto('./');
  await page.locator('#file-input').setInputFiles(longRecording());
  await transcribe(page);
  await expect(page.getByTestId('transcript').locator('textarea').first()).toBeVisible({
    timeout: 120_000,
  });
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const status = await waitForStatus(page, ['paused', 'completed'], 60_000);
  test.skip(status === 'completed', 'The recording finished before the pause took effect.');

  const before = await transcriptTexts(page);
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await waitForStatus(page, ['completed']);
  const after = await transcriptTexts(page);
  expect(after.slice(0, before.length)).toEqual(before);
  await expectCompleteWithoutRepeats(page, after);
});

test('recovers an unfinished transcription after the page is reloaded', async ({ page }) => {
  await page.goto('./');
  await page.locator('#file-input').setInputFiles(longRecording());
  await transcribe(page);
  await expect(page.getByTestId('transcript').locator('textarea').first()).toBeVisible({
    timeout: 120_000,
  });
  const saved = await transcriptTexts(page);

  // Closing or reloading the tab interrupts the job; its progress is in IndexedDB.
  await page.reload();
  const banner = page.getByTestId('recovery');
  await expect(banner).toContainText('Unfinished transcription recovered');
  await expect(banner).toContainText('speech-90s.wav');

  // The original file has to be selected again and is verified before work continues.
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    banner.getByRole('button', { name: 'Select file and resume' }).click(),
  ]);
  await chooser.setFiles(longRecording());
  await waitForStatus(page, ['completed']);

  const texts = await transcriptTexts(page);
  expect(texts.slice(0, saved.length)).toEqual(saved);
  await expectCompleteWithoutRepeats(page, texts);
  await expect(queueRows(page)).toHaveCount(1);
});

test('leaves a transcription that is open in another tab alone', async ({ page, context }) => {
  await page.goto('./');
  await page.locator('#file-input').setInputFiles(longRecording());
  await transcribe(page);
  await expect(page.getByTestId('transcript').locator('textarea').first()).toBeVisible({
    timeout: 120_000,
  });
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const status = await waitForStatus(page, ['paused', 'completed'], 60_000);
  test.skip(status === 'completed', 'The recording finished before the pause took effect.');

  // A second tab does not take over the paused job, open it, or delete it.
  const other = await context.newPage();
  await other.goto('./');
  await other.getByRole('button', { name: 'Settings' }).click();
  const row = other
    .getByTestId('history-list')
    .getByRole('listitem')
    .filter({ hasText: 'speech-90s.wav' });
  await expect(row).toContainText('Open in another tab');
  await expect(row.getByRole('button', { name: 'Open' })).toBeDisabled();
  await expect(row.getByRole('button', { name: 'Delete' })).toBeDisabled();
  // Recovery waits briefly for a reloading page to let go, then leaves the job alone.
  await other.waitForTimeout(2500);
  await expect(other.getByTestId('recovery')).toHaveCount(0);
  await other.close();

  // The first tab still owns the job and finishes it.
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await waitForStatus(page, ['completed']);
});

/**
 * The long recording speaks the same sentence six times, every 15 seconds. After a pause or a
 * reload the job must reach the end without repeating anything: never more than six openings,
 * in time order, with the last sentence present. Whisper Tiny sometimes merges two of these
 * identical sentences into one segment, and occasionally leaves one out (a known limitation of
 * small models with verbatim repetition); the pipeline's own guarantees are covered exactly by
 * the integration tests.
 */
async function expectCompleteWithoutRepeats(page: Page, texts: string[]): Promise<void> {
  const starts = await startTimes(page);
  const detail = JSON.stringify(starts.map((start, index) => [start, texts[index]]));
  const openings = words(texts.join(' ')).split('fellow americans').length - 1;
  expect(openings, detail).toBeLessThanOrEqual(6);
  expect(openings, detail).toBeGreaterThanOrEqual(5);
  for (let index = 1; index < starts.length; index++) {
    expect(starts[index]!, detail).toBeGreaterThanOrEqual(starts[index - 1]!);
  }
  expect(starts.at(-1)!, detail).toBeGreaterThanOrEqual(59);
}
