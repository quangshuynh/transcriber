import AxeBuilder from '@axe-core/playwright';
import { addFiles, expect, queueRows, test } from './support/fixtures';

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
