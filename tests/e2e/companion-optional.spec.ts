import { addFiles, expect, queueRows, test } from './support/fixtures';
import { auditAccessibility, importLink, linkField, openUrlImport } from './support/links';

/*
 * The page on a computer without the companion, which most people never need: nobody is bothered
 * with it, and those who could use it learn how. The companion's address refuses connections
 * here, as it does where none is running. The tests with a real one are in companion.spec.ts.
 */

const PAGE = 'https://commons.wikimedia.org/wiki/File:Kennedy_berliner.ogg';

test('leaves people who only use files alone', async ({ page, network }) => {
  await page.goto('./');
  await addFiles(page, 'speech.wav');
  await expect(queueRows(page).first()).toContainText('00:00:11');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'Companion' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /companion/i })).toHaveCount(0);
  expect(network.companion).toEqual([]);
});

test('explains how to set the companion up when there is none', async ({ page }) => {
  await page.goto('./');
  await openUrlImport(page);
  const companion = page.getByRole('region', { name: 'Companion' });
  // An offer of one line, which stays out of the way.
  await expect(companion).toContainText('Companion (optional)');
  await expect(companion.getByRole('listitem').first()).toBeHidden();
  await auditAccessibility(page);

  await companion.getByRole('button', { name: 'Connect companion' }).click();
  await expect(companion).toContainText('Companion not found');
  await expect(companion).toContainText('It is not installed, or not running.');
  await expect(companion.getByRole('button', { name: 'Try again' })).toBeFocused();
  // The steps are what is needed next, so they are open now.
  await expect(companion.getByRole('listitem').first()).toBeVisible();
  // This copy of the page has an address that a companion does not accept unless told to.
  await expect(companion).toContainText(`--origin ${new URL(page.url()).origin}`);
  await auditAccessibility(page);
});

test('asks for the companion only for links that need it', async ({ page, network }) => {
  await page.goto('./');
  await openUrlImport(page);
  await importLink(page, PAGE);
  const form = page.getByRole('form', { name: 'Import from URL' });
  await expect(form.getByRole('alert')).toContainText(
    'Recordings on Wikimedia Commons pages are imported through the companion, which is not connected.',
  );
  // The link stays where it is, for when the companion is connected. Nothing opened the page.
  await expect(linkField(page)).toHaveValue(PAGE);
  await expect(linkField(page)).toBeFocused();
  await expect(queueRows(page)).toHaveCount(0);
  expect(network.blocked).toEqual([]);
  await auditAccessibility(page);

  // The way there leads to the panel, with the keyboard on it.
  await form.getByRole('button', { name: 'Connect companion' }).click();
  const companion = page.getByRole('region', { name: 'Companion' });
  await expect(companion).toContainText('Companion not found');
  await expect(companion.getByRole('button', { name: 'Try again' })).toBeFocused();

  // Files are added as ever.
  await page.getByRole('tab', { name: 'Upload files' }).click();
  await addFiles(page, 'speech.wav');
  await expect(queueRows(page).first()).toHaveAttribute('data-status', 'waiting');
  await expect(page.getByRole('button', { name: 'Transcribe', exact: true })).toBeEnabled();
});
