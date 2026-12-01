import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, queueRows, test, transcriptTexts, words } from './support/fixtures';

/*
 * The reported workflow with long recordings: several long MP4 files are added at once,
 * Transcribe is selected once, and every file must reach Completed on its own, each starting
 * only after the one before it was finalized. Real inference (the real model and workers), so
 * it takes as long as transcribing the recordings does; run it on request with the recordings
 * to use, separated by semicolons:
 *
 *   E2E_LONG_MEDIA="C:\media\talk.mp4;C:\media\lecture.mp4" npx playwright test queue-long
 *
 * Add E2E_GPU=1 to run it on the GPU as well. The test logs, for every file, how long it took
 * and how long the queue took to start the next file.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MEDIA = (process.env.E2E_LONG_MEDIA ?? '').split(';').filter(Boolean);
const ACTIVE = ['preparing', 'loading-model', 'transcribing', 'pausing', 'finalizing'];

test.skip(MEDIA.length === 0, 'Set E2E_LONG_MEDIA to the recordings to transcribe.');
test.describe.configure({ timeout: 6 * 60 * 60_000 });

/** The recordings under distinct names (the queue skips a file added twice). */
function inputs(project: string): string[] {
  const dir = join(ROOT, '.cache', 'e2e-media', `long-${project}`);
  mkdirSync(dir, { recursive: true });
  return MEDIA.map((source, index) => {
    const target = join(dir, `${index + 1}-${basename(source, extname(source))}${extname(source)}`);
    if (!existsSync(target) || statSync(target).size !== statSync(source).size) {
      copyFileSync(source, target);
    }
    return target;
  });
}

test('transcribes a queue of long recordings after a single click', async ({ page }, info) => {
  const files = inputs(info.project.name);
  await page.goto('./');
  await page.locator('#file-input').setInputFiles(files);
  await expect(queueRows(page)).toHaveCount(files.length);
  await expect(page.locator('[data-primary-action]')).toHaveText(
    files.length === 1 ? 'Transcribe' : `Transcribe ${files.length} files`,
  );

  // Every status change of every row, with the time it happened.
  await page.evaluate(() => {
    const log: { at: number; statuses: string[] }[] = [];
    new MutationObserver(() =>
      log.push({
        at: performance.now(),
        statuses: [...document.querySelectorAll('[data-testid="queue-row"]')].map(
          (row) => row.getAttribute('data-status') ?? '',
        ),
      }),
    ).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['data-status'] });
    (window as unknown as { statusLog: typeof log }).statusLog = log;
  });
  await page.locator('[data-primary-action]').click();

  for (let index = 0; index < files.length; index++) {
    await expect(queueRows(page).nth(index)).toHaveAttribute('data-status', 'completed', {
      timeout: 3 * 60 * 60_000,
    });
  }
  await expect(page.getByTestId('queue-finished')).toContainText(
    `Queue finished: ${files.length} ${files.length === 1 ? 'file' : 'files'} completed`,
  );

  const log = await page.evaluate(
    () => (window as unknown as { statusLog: { at: number; statuses: string[] }[] }).statusLog,
  );
  for (const entry of log) {
    expect(entry.statuses.filter((status) => ACTIVE.includes(status)).length).toBeLessThanOrEqual(
      1,
    );
  }
  const first = (index: number, match: (status: string) => boolean) =>
    log.find((entry) => match(entry.statuses[index] ?? ''))?.at ?? NaN;
  const lines: string[] = [];
  for (let index = 0; index < files.length; index++) {
    const started = first(index, (status) => ACTIVE.includes(status));
    const completed = first(index, (status) => status === 'completed');
    const gap = index === 0 ? null : started - first(index - 1, (status) => status === 'completed');
    if (gap !== null) expect(gap).toBeGreaterThanOrEqual(0);
    lines.push(
      `${basename(files[index]!)}: ${((completed - started) / 1000).toFixed(1)} s` +
        (gap === null ? '' : `, started ${gap.toFixed(0)} ms after the previous file completed`),
    );
  }
  console.log(`[${info.project.name}] ${lines.join('\n')}`);

  // Every file has a transcript of its own.
  for (let index = 0; index < files.length; index++) {
    const row = queueRows(page).nth(index);
    const view = row.getByRole('button', { name: /^View transcript of / });
    if ((await view.count()) > 0) await view.click();
    await expect(row).toHaveAttribute('aria-current', 'true');
    expect(words((await transcriptTexts(page)).join(' ')).split(' ').length).toBeGreaterThan(20);
  }
});
