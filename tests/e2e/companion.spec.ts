import { readFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { connect, enterCode, expect, panel, PRODUCTION_ORIGIN, test } from './support/companion';
import { addFiles, queueRows, transcriptTexts, waitForStatus, words } from './support/fixtures';
import {
  JFK,
  MEDIA,
  auditAccessibility,
  importLink,
  linkField,
  openUrlImport,
  runToken,
  serverRequests,
} from './support/links';
import { memoryProbe, storedImports, watchImport } from './support/memory';

/*
 * The page and the real companion together (on request: E2E_COMPANION=1). The page has its
 * production address and the browser enforces its rules for public websites; the companion is the
 * one in this repository, with yt-dlp and FFmpeg, and retrieves the committed fixtures from the
 * local media server. That server does not allow downloads by websites at these links, so only
 * the companion can get them. The transcripts come from the real Whisper Tiny model.
 */

test.describe.configure({ timeout: 240_000 });

const row = (page: Page, index = 0) => queueRows(page).nth(index);

/** Imports a link that the browser itself cannot download, so that the companion is offered. */
async function importBlockedLink(page: Page, url: string, transcribe = false): Promise<Locator> {
  const index = await queueRows(page).count();
  await importLink(page, url, transcribe);
  await expect(row(page, index)).toContainText('Your browser could not retrieve this media.', {
    timeout: 30_000,
  });
  return row(page, index);
}

const retryWithCompanion = (item: Locator) =>
  item.getByRole('button', { name: /^Retry with companion/ }).click();

/** Messages the browser logs for downloads that the media server does not allow. */
function allowBlockedDownloads(errors: string[]): void {
  const expected = [/blocked by CORS policy/, /Failed to load resource: net::ERR_FAILED/];
  errors.splice(
    0,
    errors.length,
    ...errors.filter((error) => !expected.some((pattern) => pattern.test(error))),
  );
}

test('retrieves, transcribes and exports a recording that only the companion can get', async ({
  page,
  browserName,
  companion,
  network,
  consoleErrors,
}) => {
  const run = runToken();
  const url = `${MEDIA}/no-cors/speech.mp4?run=${run}`;
  await page.goto('./');
  expect(await page.evaluate(() => [location.origin, isSecureContext])).toEqual([
    PRODUCTION_ORIGIN,
    true,
  ]);
  await openUrlImport(page);
  // Found without being asked for, as Chromium tells the page that the user allowed it before.
  const found = browserName === 'chromium' ? 'available' : 'idle';
  await expect(panel(page)).toHaveAttribute('data-companion', found);

  // The browser is refused; the companion is offered, connected, and the import goes on by itself.
  const item = await importBlockedLink(page, url, true);
  await retryWithCompanion(item);
  await enterCode(page, companion);
  await waitForStatus(page, ['completed']);
  expect(words((await transcriptTexts(page)).join(' '))).toContain(JFK);

  // Only the sound of the video was handed over, copied out of it without converting it.
  await expect(item).toContainText('speech.m4a');
  await expect(item).toContainText('AAC');
  expect(companion.output).toContain('Audio: extracted');
  // The companion's own copy is deleted once the browser has it.
  await expect.poll(() => companion.files()).toEqual([]);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('speech.md');
  const markdown = readFileSync(await download.path(), 'utf8');
  expect(markdown).toMatch(/^# speech\n\n- Source: /);
  expect(markdown).toContain(`- Source: ${url}\n`);
  expect(markdown).toMatch(/- Duration: 00:00:1\d\n- Language: English\n\n## Transcript\n/);
  expect(words(markdown)).toContain(JFK);

  // The page sent the companion a code and a link: never the recording, or its transcript.
  const sent = network.companion.filter((request) => request.body !== null);
  expect(sent.map((request) => request.route.replace(/item_[\w-]+/, 'ID'))).toEqual([
    'POST /v1/pairing',
    'POST /v1/pairing/confirm',
    'PUT /v1/imports/ID',
  ]);
  expect(JSON.parse(sent[2]!.body!)).toEqual({ url });
  // The key to the companion is kept for this tab only, and is in no export.
  const kept = await page.evaluate(async () => {
    const session = sessionStorage.getItem('transcriber.companion.session');
    const databases: unknown[] = [];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name!);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const store of db.objectStoreNames) {
        databases.push(
          await new Promise((resolve) => {
            const all = db.transaction(store).objectStore(store).getAll();
            all.onsuccess = () => resolve(all.result);
          }),
        );
      }
      db.close();
    }
    const token = (JSON.parse(session ?? '{}') as { token?: string }).token;
    return { token, lasting: JSON.stringify([{ ...localStorage }, databases]) };
  });
  expect(kept.token).toMatch(/^[\w-]{43}$/);
  expect(kept.lasting).toContain('speech.m4a');
  expect(kept.lasting).not.toContain(kept.token!);
  expect(markdown).not.toContain(kept.token!);
  expect(companion.output).not.toContain(kept.token!);
  allowBlockedDownloads(consoleErrors);
});

test('transcribes files, links and companion imports in one queue, past one that fails', async ({
  page,
  companion,
  consoleErrors,
}) => {
  const run = runToken();
  await page.goto('./');
  await openUrlImport(page);
  await connect(page, companion);
  await auditAccessibility(page);

  const silent = await importBlockedLink(page, `${MEDIA}/no-cors/no-audio.mp4?run=${run}`);
  const flac = await importBlockedLink(page, `${MEDIA}/no-cors/speech.flac?run=${run}`);
  await page.getByRole('tab', { name: 'Upload files' }).click();
  await addFiles(page, 'speech.wav');
  await openUrlImport(page);
  await retryWithCompanion(silent);
  await retryWithCompanion(flac);
  // The last one starts the queue, which then takes them in turn.
  await importLink(page, `${MEDIA}/media/speech.m4a?run=${run}`, true);

  for (const index of [1, 2, 3]) {
    await waitForStatus(page, ['completed'], 200_000, row(page, index));
  }
  await expect(silent).toHaveAttribute('data-status', 'failed');
  await expect(silent).toContainText('This media has no sound, so there is nothing to transcribe.');
  await expect(silent.getByRole('button', { name: /companion/ })).toHaveCount(0);
  for (const [index, name] of ['speech.flac', 'speech.wav', 'speech.m4a'].entries()) {
    const view = row(page, index + 1).getByRole('button', { name: `View transcript of ${name}` });
    if ((await view.count()) > 0) await view.click();
    await expect(row(page, index + 1)).toHaveAttribute('aria-current', 'true');
    expect(words((await transcriptTexts(page)).join(' '))).toContain(JFK);
  }
  await expect(page.getByTestId('queue-finished')).toContainText('3 files completed');
  // The direct link was downloaded by the browser, once, as without a companion.
  const direct = (await serverRequests(page, run)).filter(({ path }) => path.startsWith('/media/'));
  expect(direct).toHaveLength(1);
  expect(companion.files()).toEqual([]);
  await auditAccessibility(page);
  allowBlockedDownloads(consoleErrors);
});

test('stops retrieving when cancelled, and deletes what there was', async ({
  page,
  companion,
  consoleErrors,
}) => {
  await page.goto('./');
  await openUrlImport(page);
  await connect(page, companion);
  const slow = `${MEDIA}/slow/speech.wav?kbps=40&cors=0&run=${runToken()}`;
  const item = await importBlockedLink(page, slow);
  await retryWithCompanion(item);
  await expect(item.getByTestId('queue-status')).toHaveText('Retrieving audio');
  // Real numbers from the companion, against the size the server announced.
  await expect(item).toContainText(/\d+(\.\d+)? KB of \d+ KB/);
  expect(companion.files()).toHaveLength(1);

  await item.getByRole('button', { name: /^Cancel import/ }).click();
  await expect(item).toHaveAttribute('data-import-status', 'cancelled');
  await expect.poll(() => companion.files()).toEqual([]);
  allowBlockedDownloads(consoleErrors);
});

test('survives a companion that is closed and started again', async ({
  page,
  companion,
  consoleErrors,
}) => {
  await page.goto('./');
  await addFiles(page, 'speech.wav');
  await page.getByRole('button', { name: 'Transcribe', exact: true }).click();
  await waitForStatus(page, ['completed']);
  const before = await transcriptTexts(page);

  await openUrlImport(page);
  await connect(page, companion);
  const slow = `${MEDIA}/slow/speech.wav?kbps=90&cors=0&run=${runToken()}`;
  await importBlockedLink(page, slow);
  await retryWithCompanion(row(page, 1));
  await expect(row(page, 1).getByTestId('queue-status')).toHaveText('Retrieving audio');
  await companion.stop();

  await expect(row(page, 1)).toContainText('The companion stopped answering.', { timeout: 20_000 });
  await expect(panel(page)).toHaveAttribute('data-companion', 'absent');
  await expect(panel(page)).toContainText('Companion not running');
  // Nothing that was finished is affected.
  await expect(row(page, 0)).toHaveAttribute('data-status', 'completed');
  expect(await transcriptTexts(page)).toEqual(before);

  // It starts without the sessions of its last run, so a new code is asked for.
  await companion.start();
  await row(page, 1)
    .getByRole('button', { name: /^Connect companion to import/ })
    .click();
  await enterCode(page, companion);
  await expect(row(page, 1)).toHaveAttribute('data-import-status', 'ready', { timeout: 60_000 });
  await expect.poll(() => companion.files()).toEqual([]);
  allowBlockedDownloads(consoleErrors);
});

test('stays connected when the tab reloads, until it is disconnected', async ({
  page,
  companion,
}) => {
  await page.goto('./');
  await openUrlImport(page);
  await panel(page).getByRole('button', { name: 'Connect companion' }).click();
  const field = panel(page).getByRole('textbox', { name: 'Code' });
  await field.fill('AAAA-AAAA');
  await field.press('Enter');
  await expect(panel(page).getByRole('alert')).toContainText('That code is not right.');
  await expect(field).toBeFocused();
  await auditAccessibility(page);
  await field.fill((await companion.code()).toLowerCase().replace('-', ' '));
  await field.press('Enter');
  await expect(panel(page)).toHaveAttribute('data-companion', 'connected');
  await expect(linkField(page)).toBeFocused();

  await page.reload();
  await openUrlImport(page);
  await expect(panel(page)).toHaveAttribute('data-companion', 'connected');
  const token = await page.evaluate(
    () =>
      (JSON.parse(sessionStorage.getItem('transcriber.companion.session')!) as { token: string })
        .token,
  );
  const ask = async () => {
    const headers = {
      authorization: `Bearer ${token}`,
      origin: PRODUCTION_ORIGIN,
      'sec-fetch-mode': 'cors',
    };
    const url = `http://127.0.0.1:${companion.port}/v1/capabilities`;
    return (await page.request.get(url, { headers })).status();
  };
  expect(await ask()).toBe(200);
  await panel(page).getByRole('button', { name: 'Disconnect' }).click();
  await expect(panel(page)).toHaveAttribute('data-companion', /idle|available/);
  // The companion has forgotten it too.
  expect(await ask()).toBe(401);
});

test('asks for an update when the companion speaks a newer protocol', async ({
  page,
  context,
  browserName,
  companion,
}) => {
  await context.route(`http://127.0.0.1:${companion.port}/health`, async (route) => {
    const headers = { 'access-control-allow-origin': PRODUCTION_ORIGIN };
    const protocol = { current: 99, minimum: 99 };
    const json = { service: 'transcriber-companion', version: '9.0.0', protocol };
    await route.fulfill({ headers, json });
  });
  await page.goto('./');
  await openUrlImport(page);
  if (browserName !== 'chromium') {
    await panel(page).getByRole('button', { name: 'Connect companion' }).click();
  }
  await expect(panel(page)).toHaveAttribute('data-companion', 'outdated');
  await expect(panel(page)).toContainText('Update required');
  await expect(panel(page).getByRole('button', { name: 'Reload page' })).toBeVisible();
  // Everything that needs no companion works as before.
  await importLink(page, `${MEDIA}/media/speech.mp3?run=${runToken()}`);
  await expect(row(page)).toHaveAttribute('data-import-status', 'ready', { timeout: 30_000 });
});

test('hands over a recording of three hours without holding it in memory', async ({
  page,
  browserName,
  companion,
  consoleErrors,
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'Memory is read through the Chrome DevTools Protocol.');
  // E2E_IMPORT_SECONDS measures another length (the media server makes up to six hours).
  const seconds = Number(process.env.E2E_IMPORT_SECONDS ?? 3 * 3600);
  const bytes = 44 + seconds * 16_000 * 2;
  await page.goto('./');
  await openUrlImport(page);
  await connect(page, companion);
  const url = `${MEDIA}/generated/long.wav?seconds=${seconds}&mbps=100&cors=0&run=${runToken()}`;
  const item = await importBlockedLink(page, url);
  const memory = await memoryProbe(page);
  const pageBefore = await memory.page();
  const started = Date.now();
  await retryWithCompanion(item);
  const { pagePeak, workerPeak, workerSamples } = await watchImport(item, memory);
  const elapsed = Date.now() - started;
  await expect(item).toHaveAttribute('data-import-status', 'ready');
  await expect(item).toContainText(new Date(seconds * 1000).toISOString().slice(11, 19));

  // It is in the browser's private storage, once and whole, and nowhere else.
  expect(await storedImports(page)).toEqual([bytes]);
  await expect.poll(() => companion.files()).toEqual([]);
  expect(workerSamples).toBeGreaterThan(5);
  const pageGrowth = pagePeak - pageBefore;
  expect(pageGrowth).toBeLessThan(bytes / 10);
  expect(workerPeak).toBeLessThan(bytes / 10);
  const mb = (value: number) => (value / 1e6).toFixed(1);
  testInfo.annotations.push({
    type: 'measurement',
    description: `Imported ${mb(bytes)} MB through the companion in ${(elapsed / 1000).toFixed(1)} s. Peak memory retained after garbage collection: page ${mb(pagePeak)} MB (${mb(pageGrowth)} MB more than before), import worker ${mb(workerPeak)} MB (${workerSamples} samples).`,
  });
  console.log(`[measurement] ${testInfo.annotations.at(-1)!.description}`);
  allowBlockedDownloads(consoleErrors);
});

test.describe('without permission to access apps on this device', () => {
  test.use({ localAccess: false });
  test.skip(({ browserName }) => browserName !== 'chromium', 'Set through the DevTools Protocol.');

  test('says that the browser blocks it, and leaves everything else working', async ({
    page,
    context,
    companion,
    network,
  }) => {
    await page.goto('./');
    await openUrlImport(page);
    await expect(panel(page)).toHaveAttribute('data-companion', 'idle');
    // Nothing is asked of the browser, or of the companion, before the user wants it.
    expect(network.companion).toEqual([]);
    // Without a window there is nobody to ask, so the browser refuses.
    await panel(page).getByRole('button', { name: 'Connect companion' }).click();
    await expect(panel(page)).toHaveAttribute('data-companion', 'blocked');

    // The user chose Block.
    const devtools = await context.newCDPSession(page);
    const { targetInfo } = await devtools.send('Target.getTargetInfo');
    await devtools.send('Browser.setPermission', {
      permission: { name: 'loopback-network' },
      setting: 'denied',
      origin: PRODUCTION_ORIGIN,
      browserContextId: targetInfo.browserContextId,
    });
    await panel(page).getByRole('button', { name: 'Try again' }).click();
    await expect(panel(page)).toContainText('Blocked by your browser');
    await expect(panel(page)).toContainText('Select the icon to the left of the address');
    expect(companion.output).not.toContain('Pairing code');
    await auditAccessibility(page);

    await page.getByRole('tab', { name: 'Upload files' }).click();
    await addFiles(page, 'speech.mp3');
    await expect(row(page)).toHaveAttribute('data-status', 'waiting');
    await expect(row(page)).toContainText('00:00:11');
  });
});
