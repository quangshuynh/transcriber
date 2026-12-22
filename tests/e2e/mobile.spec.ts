import AxeBuilder from '@axe-core/playwright';
import { addFiles, expect, queueRows, test } from './support/fixtures';
import { importLink, openUrlImport } from './support/links';

test('fits a phone screen without sideways scrolling', async ({ page }) => {
  await page.goto('./');
  await addFiles(page, 'speech.mp4', 'not-media.mp4');
  await expect(queueRows(page)).toHaveCount(2);
  const width = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(width.scroll).toBeLessThanOrEqual(width.client);

  const transcribe = page.getByRole('button', { name: 'Transcribe', exact: true });
  await transcribe.scrollIntoViewIfNeeded();
  const box = await transcribe.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width.client);
  // Comfortable touch target.
  expect(box!.height).toBeGreaterThanOrEqual(44);

  // Audit settled states, not frames of a fade between them.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(results.violations.map((violation) => violation.id)).toEqual([]);
});

test('imports from a link on a phone screen, keeping long links inside it', async ({ page }) => {
  // Links to this device are blocked by default; the local media server needs them allowed.
  await page.addInitScript(() => {
    const key = 'transcriber.settings';
    const stored = JSON.parse(localStorage.getItem(key) ?? '{"version":1,"settings":{}}') as {
      settings: Record<string, unknown>;
    };
    stored.settings = { ...stored.settings, allowLocalNetworkImports: true };
    localStorage.setItem(key, JSON.stringify(stored));
  });
  await page.goto('./');
  await page.getByRole('tab', { name: 'Import from URL' }).click();
  const media = `http://127.0.0.1:${process.env.MEDIA_SERVER_PORT ?? 4321}`;
  const link = `${media}/media/speech.mp4?note=${'a-long-query-parameter-'.repeat(12)}${Date.now()}`;
  await page.getByRole('textbox', { name: 'Link to a video or audio file' }).fill(link);
  for (const name of ['Paste from clipboard', 'Import and transcribe', 'Import']) {
    const box = await page.getByRole('button', { name, exact: true }).boundingBox();
    expect(box, name).not.toBeNull();
    // Comfortable touch targets.
    expect(box!.height, name).toBeGreaterThanOrEqual(44);
  }
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const row = queueRows(page).first();
  await expect(row).toHaveAttribute('data-import-status', 'ready', { timeout: 30_000 });

  const overflow = () =>
    page.evaluate(() => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      url: (() => {
        const url = document.querySelector('.queue-row__url');
        return url ? url.scrollWidth - url.clientWidth : -1;
      })(),
    }));
  // The link is cut short on screen…
  const short = await overflow();
  expect(short.page).toBeLessThanOrEqual(0);
  expect(short.url).toBeGreaterThan(0);
  // …and shown whole, wrapped inside the screen, once it is tapped.
  await row.locator('.queue-row__source').tap();
  await expect(row.locator('.queue-row__source')).toBeFocused();
  const whole = await overflow();
  expect(whole.page).toBeLessThanOrEqual(0);
  expect(whole.url).toBeLessThanOrEqual(0);
  await expect(row.locator('.queue-row__source')).toHaveAttribute('title', link);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(results.violations.map((violation) => violation.id)).toEqual([]);
});

test('explains that pages for the companion need a computer', async ({ page, network }) => {
  await page.goto('./');
  await openUrlImport(page);
  // There is no companion for phones, so it is not offered.
  await expect(page.getByRole('region', { name: 'Companion' })).toHaveCount(0);
  await importLink(page, 'https://commons.wikimedia.org/wiki/File:Kennedy_berliner.ogg');
  const notice = page.getByRole('form', { name: 'Import from URL' }).getByRole('alert');
  await expect(notice).toContainText('Recordings on Wikimedia Commons pages are imported through');
  await expect(notice).toContainText('an app for computers with Windows, macOS, or Linux');
  await expect(page.getByRole('button', { name: /companion/i })).toHaveCount(0);
  expect(network.companion).toEqual([]);
});
