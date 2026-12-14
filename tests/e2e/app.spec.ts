import AxeBuilder from '@axe-core/playwright';
import { addFiles, expect, fixtureBytes, queueRows, test } from './support/fixtures';

test.describe('production build', () => {
  test('loads under /transcriber/ with every asset', async ({ page }) => {
    const failed: string[] = [];
    page.on('response', (response) => {
      if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`);
    });
    await page.goto('./');
    await expect(page).toHaveTitle(/Transcriber/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Video to text, privately.');
    await expect(
      page.getByText('Runs entirely on this device. Nothing is uploaded.'),
    ).toBeVisible();

    expect(failed).toEqual([]);
    const assets = await page.evaluate(() =>
      performance.getEntriesByType('resource').map((entry) => entry.name),
    );
    const local = assets.filter((url) => url.startsWith('http://localhost'));
    expect(local.length).toBeGreaterThan(0);
    for (const url of local) expect(new URL(url).pathname).toMatch(/^\/transcriber\//);
  });

  test('restricts what the page may load and contact', async ({ page, request }) => {
    await page.goto('./');
    const policy = await page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute('content');
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");
    // The page contacts only the site and the model host. Imports from links are downloaded in a
    // worker, which this meta-tag policy does not cover, so they need no exception here.
    expect(policy).toContain("connect-src 'self' https://huggingface.co");
    expect(policy).not.toMatch(/connect-src[^;]*\shttps?:(\s|;|$)/);
    expect(policy).not.toMatch(/connect-src[^;]*(localhost|127\.0\.0\.1)/);
    expect(policy).toContain("object-src 'none'");
    // The third-party notices ship with the site and the footer links to them.
    const notices = await request.get('third-party-notices.txt');
    expect(notices.ok()).toBe(true);
    expect(await notices.text()).toContain('mediabunny');
    await expect(page.getByRole('link', { name: 'Third-party notices' })).toHaveAttribute(
      'href',
      '/transcriber/third-party-notices.txt',
    );
  });

  test('has no detectable accessibility violations', async ({ page }) => {
    await page.goto('./');
    await addFiles(page, 'speech.mp3', 'not-media.mp4');
    await expect(queueRows(page)).toHaveCount(2);
    // Audit settled states, not frames of a fade between them.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });
});

test.describe('adding files', () => {
  test('describes a file it can read', async ({ page }) => {
    await page.goto('./');
    await addFiles(page, 'speech.mp4');
    const row = queueRows(page).first();
    await expect(row).toContainText('speech.mp4');
    await expect(row).toContainText('00:00:11');
    await expect(row).toContainText('MP4');
    await expect(row).toContainText('AAC, 44.1 kHz, stereo');
    await expect(page.getByRole('button', { name: 'Transcribe', exact: true })).toBeEnabled();
  });

  test('explains files it cannot transcribe', async ({ page }) => {
    await page.goto('./');
    await addFiles(page, 'not-media.mp4', 'sample.avi', 'no-audio.mp4', 'encrypted.mp4');
    await expect(queueRows(page)).toHaveCount(4);
    const rows = queueRows(page);
    await expect(rows.nth(0)).toContainText("doesn't look like a video or audio file");
    await expect(rows.nth(1)).toContainText("AVI files can't be opened in the browser.");
    await expect(rows.nth(2)).toContainText('This video has no audio track');
    await expect(rows.nth(3)).toContainText('This file is encrypted (DRM protected)');
    await expect(page.getByRole('button', { name: 'Transcribe', exact: true })).toBeDisabled();
  });

  test('accepts files dropped anywhere on the page', async ({ page }) => {
    await page.goto('./');
    const drop = (base64: string) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], 'dropped.mp3', { type: 'audio/mpeg', lastModified: 1 }));
      for (const type of ['dragenter', 'dragover', 'drop']) {
        document.body.dispatchEvent(
          new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }),
        );
      }
    };
    // The page starts listening for drops a moment after it loads, so the file is dropped until
    // it arrives (dropping the same file again is ignored).
    await expect(async () => {
      await page.evaluate(drop, fixtureBytes('speech.mp3'));
      await expect(queueRows(page)).toHaveCount(1, { timeout: 1000 });
    }).toPass({ timeout: 15_000 });
    await expect(queueRows(page).first()).toContainText('dropped.mp3');
  });

  test('opens the file picker from the keyboard', async ({ page }) => {
    await page.goto('./');
    await page.getByRole('button', { name: 'Choose files' }).focus();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.keyboard.press('Enter'),
    ]);
    expect(chooser.isMultiple()).toBe(true);
    await chooser.setFiles([]);
  });

  test('does not add the same file twice', async ({ page }) => {
    await page.goto('./');
    await addFiles(page, 'speech.m4a');
    await addFiles(page, 'speech.m4a');
    await expect(queueRows(page)).toHaveCount(1);
    await expect(page.getByRole('status').first()).toContainText('already in the queue');
  });
});

test('remembers the chosen theme', async ({ page }) => {
  await page.goto('./');
  const toggle = page.getByRole('button', { name: /^Theme:/ });
  for (let i = 0; i < 3; i++) {
    if ((await toggle.getAttribute('aria-label'))?.startsWith('Theme: Dark')) break;
    await toggle.click();
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
