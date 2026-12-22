import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import {
  addFiles,
  expect,
  queueRows,
  test,
  transcriptTexts,
  waitForStatus,
  words,
} from './support/fixtures';

/*
 * Imports from links, against the local media server (tests/e2e/support/media-server.mjs), which
 * serves the committed fixtures and misbehaves on request. Nothing is fetched from the internet.
 * Links to this device are blocked by default, so most tests first allow them, as someone
 * importing from a server of their own would; the smoke test does it through Settings.
 *
 * The smoke and mixed-queue tests run the real Whisper Tiny model; nothing about inference is
 * mocked. The hour-long import measures what it uses but transcribes nothing (it is a tone).
 */

test.describe.configure({ timeout: 240_000 });

const MEDIA = `http://127.0.0.1:${process.env.MEDIA_SERVER_PORT ?? 4321}`;
const JFK = 'ask not what your country can do for you';
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

interface ServerRequest {
  method: string;
  path: string;
  range: string | null;
}

/** Keeps a test's links, and the server's record of them, apart from other tests'. */
function runToken(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Turns on "Allow links to this device and the local network" before the app starts. */
async function allowLocalLinks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const key = 'transcriber.settings';
    let stored: { version: number; settings: Record<string, unknown> } = {
      version: 1,
      settings: {},
    };
    try {
      stored = JSON.parse(localStorage.getItem(key) ?? '') as typeof stored;
    } catch {
      // Nothing saved yet.
    }
    stored.settings = { ...stored.settings, allowLocalNetworkImports: true };
    localStorage.setItem(key, JSON.stringify(stored));
  });
}

/** The requests the media server received for this test's links. */
async function serverRequests(page: Page, token: string): Promise<ServerRequest[]> {
  const response = await page.request.get(`${MEDIA}/__requests`);
  const requests = (await response.json()) as ServerRequest[];
  return requests.filter((request) => request.path.includes(token));
}

function linkField(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Link to a video or audio file' });
}

/** The import form's own error notice (the page also has an alert region for announcements). */
function formAlert(page: Page): Locator {
  return page.getByRole('form', { name: 'Import from URL' }).getByRole('alert');
}

async function openUrlImport(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Import from URL' }).click();
  await expect(linkField(page)).toBeVisible();
}

async function importLink(page: Page, url: string, transcribe = false): Promise<void> {
  await linkField(page).fill(url);
  await page
    .getByRole('button', { name: transcribe ? 'Import and transcribe' : 'Import', exact: true })
    .click();
}

async function importBatch(page: Page, lines: string[], count: number): Promise<Locator> {
  const box = page.getByRole('textbox', { name: 'Links, one per line' });
  if (!(await box.isVisible())) await page.getByText('Import several links').click();
  await box.fill(lines.join('\n'));
  await page.getByRole('button', { name: `Import ${count} links`, exact: true }).click();
  return box;
}

/** Bytes downloaded so far, as a row shows them ("123 KB of 494 KB"). */
async function receivedKilobytes(row: Locator): Promise<number> {
  const text = (await row.textContent()) ?? '';
  const match = /([\d.]+) KB of/.exec(text);
  return match ? Number(match[1]) : 0;
}

/** Network errors the browser logs itself for links that fail on purpose. */
function allowNetworkErrors(errors: string[]): void {
  const expected = [
    // Chromium
    /blocked by CORS policy/,
    /Failed to load resource/,
    // Firefox and WebKit, in the opt-in runs on all browsers
    /Cross-Origin Request Blocked/,
    /not allowed by Access-Control-Allow-Origin/,
    /due to access control checks/,
  ];
  const others = errors.filter((error) => !expected.some((pattern) => pattern.test(error)));
  errors.splice(0, errors.length, ...others);
}

interface HeapUsage {
  usedSize: number;
  embedderHeapUsedSize?: number;
  backingStorageSize?: number;
}

/** Memory in use: the JavaScript heap, the embedder's heap, and array buffer contents. */
function memoryInUse(usage: HeapUsage): number {
  return usage.usedSize + (usage.embedderHeapUsedSize ?? 0) + (usage.backingStorageSize ?? 0);
}

/**
 * Reads the memory retained by the page and by the import worker through DevTools, each time
 * after a garbage collection, so garbage that is merely waiting to be collected does not count.
 * Workers are attached as they start, and asked through the page's session.
 */
async function memoryProbe(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const workers = new Map<string, string>();
  const replies = new Map<number, (message: { result?: HeapUsage }) => void>();
  let nextId = 1;
  cdp.on('Target.attachedToTarget', (event: { sessionId: string; targetInfo: { url: string } }) =>
    workers.set(event.sessionId, event.targetInfo.url),
  );
  cdp.on('Target.receivedMessageFromTarget', (event: { message: string }) => {
    const message = JSON.parse(event.message) as { id?: number; result?: HeapUsage };
    if (message.id === undefined) return;
    replies.get(message.id)?.(message);
    replies.delete(message.id);
  });
  await cdp.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: false,
  });
  await cdp.send('HeapProfiler.enable');
  /** Sends a DevTools command to a worker and waits for its answer. */
  const inWorker = async (sessionId: string, method: string) => {
    const id = nextId++;
    const reply = new Promise<{ result?: HeapUsage }>((resolve) => replies.set(id, resolve));
    await cdp.send('Target.sendMessageToTarget', {
      sessionId,
      message: JSON.stringify({ id, method }),
    });
    return reply;
  };
  return {
    page: async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      return memoryInUse((await cdp.send('Runtime.getHeapUsage')) as HeapUsage);
    },
    /** Null until the import worker has started. */
    importWorker: async (): Promise<number | null> => {
      const sessionId = [...workers].find(([, url]) => /import\.worker/.test(url))?.[0];
      if (!sessionId) return null;
      await inWorker(sessionId, 'HeapProfiler.collectGarbage');
      const message = await inWorker(sessionId, 'Runtime.getHeapUsage');
      return message.result ? memoryInUse(message.result) : null;
    },
  };
}

async function auditAccessibility(page: Page): Promise<void> {
  // In WebKit, axe measures transparent (ghost) buttons against white in the dark theme, although
  // the elements under them report the dark background they are drawn on; the same styles are
  // checked for contrast in Chromium and Firefox.
  const webkit = page.context().browser()?.browserType().name() === 'webkit';
  // Audit settled states, not frames of a fade between them, in both themes.
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme });
    const audit = new AxeBuilder({ page }).withTags(AXE_TAGS);
    if (webkit) audit.disableRules(['color-contrast']);
    const results = await audit.analyze();
    expect(
      results.violations.map((violation) => violation.id),
      `${colorScheme} theme`,
    ).toEqual([]);
  }
}

test('imports a video from a link, transcribes it with the real model, and downloads Markdown', async ({
  page,
}) => {
  const run = runToken();
  const url = `${MEDIA}/media/speech.mp4?run=${run}`;
  await page.goto('./');
  await openUrlImport(page);

  // A link to this device is refused until the user allows such links.
  await importLink(page, url, true);
  await expect(formAlert(page)).toContainText(
    'This link points to this device or your local network, which is blocked by default.',
  );
  await expect(queueRows(page)).toHaveCount(0);
  expect(await serverRequests(page, run)).toEqual([]);

  await page.getByRole('button', { name: 'Settings' }).click();
  await page
    .getByRole('checkbox', { name: 'Allow links to this device and the local network' })
    .check();
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Import and transcribe' }).click();

  const row = queueRows(page).first();
  await expect(row).toContainText('speech.mp4');
  await expect(row).toContainText(url);
  await waitForStatus(page, ['completed']);
  expect(words((await transcriptTexts(page)).join(' '))).toContain(JFK);

  // One plain download straight from the host: no preflight, no second request.
  expect(await serverRequests(page, run)).toEqual([
    { method: 'GET', path: `/media/speech.mp4?run=${run}`, range: null },
  ]);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('speech.md');
  const markdown = readFileSync(await download.path(), 'utf8');
  const [header] = markdown.split('## Transcript');
  expect(header).toMatch(/^# speech\n/);
  expect(header).toContain(`- Source: ${url}\n`);
  expect(header).toMatch(/- Duration: 00:00:1\d\n/);
  expect(header).toContain('- Language: English\n');
  expect(markdown).toMatch(/## Transcript\n\n\[00:00:00\]/);
  expect(words(markdown)).toContain(JFK);
});

test('imports a batch of links in order, keeping the line that cannot be imported', async ({
  page,
}) => {
  const run = runToken();
  await allowLocalLinks(page);
  await page.goto('./');
  await openUrlImport(page);
  const box = await importBatch(
    page,
    [
      `${MEDIA}/media/speech.webm?run=${run}`,
      'javascript:alert(1)',
      // Served as application/octet-stream and text/plain: the contents decide, not the type.
      `${MEDIA}/octet/speech.flac?run=${run}`,
      `${MEDIA}/wrong-type/speech.ogg?run=${run}`,
      // The same link twice is imported once.
      `${MEDIA}/media/speech.webm?run=${run}`,
    ],
    3,
  );

  // As shown in the form; the same words also go to the page's region for screen readers.
  const form = page.getByRole('region', { name: 'Add media' });
  await expect(form.getByRole('status').filter({ hasText: 'Added 3 links' })).toHaveText(
    'Added 3 links to the queue. 1 link could not be imported and is still in the box.',
  );
  await expect(box).toHaveValue('javascript:alert(1)');
  await expect(page.getByRole('list', { name: 'Links that cannot be imported' })).toContainText(
    'Line 1: javascript:alert(1)',
  );

  await expect(queueRows(page)).toHaveCount(3);
  const expected = [
    ['speech.webm', 'WebM'],
    ['speech.flac', 'FLAC'],
    ['speech.ogg', 'Ogg'],
  ] as const;
  for (const [index, [name, container]] of expected.entries()) {
    const row = queueRows(page).nth(index);
    await expect(row).toContainText(name);
    await expect(row).toHaveAttribute('data-import-status', 'ready', { timeout: 30_000 });
    await expect(row).toContainText('Waiting to transcribe');
    await expect(row).toContainText(container);
  }
  // Each link was downloaded once, in one request.
  const requests = await serverRequests(page, run);
  expect(requests.map((request) => request.path.split('?')[0]).sort()).toEqual([
    '/media/speech.webm',
    '/octet/speech.flac',
    '/wrong-type/speech.ogg',
  ]);
  await auditAccessibility(page);
});

test('explains links that cannot be imported, without showing their access tokens', async ({
  page,
  consoleErrors,
}) => {
  const run = runToken();
  await allowLocalLinks(page);
  await page.goto('./');
  await openUrlImport(page);

  // A video page is recognized before anything is requested.
  await importLink(page, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  await expect(formAlert(page)).toContainText('This is a YouTube video page');
  await expect(queueRows(page)).toHaveCount(0);

  const signature = `secret${run}`;
  await importBatch(
    page,
    [
      `${MEDIA}/no-cors/speech.mp4?run=${run}`,
      `${MEDIA}/page.html?run=${run}`,
      `${MEDIA}/status/404/speech.mp3?run=${run}`,
      `${MEDIA}/expired/speech.m4a?run=${run}&X-Amz-Signature=${signature}&X-Amz-Expires=60`,
      `${MEDIA}/media/sample.avi?run=${run}`,
    ],
    5,
  );
  const failures = [
    'Your browser could not retrieve this media.',
    'This link opened a web page, not a video or audio file.',
    'Nothing was found at this link (HTTP 404).',
    'This link has expired or is no longer valid (HTTP 403).',
    'a format Transcriber cannot read.',
  ];
  for (const [index, message] of failures.entries()) {
    const row = queueRows(page).nth(index);
    await expect(row).toHaveAttribute('data-import-status', 'failed', { timeout: 30_000 });
    await expect(row).toContainText(message);
  }
  // The signed link is shown, and kept, without its signature.
  const expired = queueRows(page).nth(3);
  await expect(expired).toContainText(`${MEDIA}/expired/speech.m4a`);
  await expect(expired.getByRole('button', { name: 'Replace link of speech.m4a' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(signature);
  // Nothing was stored for links that failed (and nothing can be, without a private file system).
  const stored = await page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('transcriber-imports');
      const names: string[] = [];
      for await (const name of (folder as unknown as { keys(): AsyncIterable<string> }).keys()) {
        names.push(name);
      }
      return names;
    } catch {
      return [];
    }
  });
  expect(stored).toEqual([]);
  await auditAccessibility(page);
  allowNetworkErrors(consoleErrors);
});

test('cancels a download, and continues one that broke off from where it stopped', async ({
  page,
  consoleErrors,
}) => {
  const run = runToken();
  await allowLocalLinks(page);
  await page.goto('./');
  await openUrlImport(page);

  await importLink(page, `${MEDIA}/slow/speech.flac?kbps=32&run=${run}`);
  const slow = queueRows(page).first();
  await expect(slow).toHaveAttribute('data-import-status', 'downloading');
  await expect.poll(() => receivedKilobytes(slow)).toBeGreaterThan(0);
  // From the keyboard, focus moves on to the button that replaces Cancel.
  await slow.getByRole('button', { name: 'Cancel import of speech.flac' }).focus();
  await page.keyboard.press('Enter');
  await expect(slow).toHaveAttribute('data-import-status', 'cancelled');
  await expect(slow.getByRole('button', { name: 'Retry import of speech.flac' })).toBeFocused();

  // The server breaks the first response off half-way through.
  await importLink(page, `${MEDIA}/flaky/speech.wav?run=${run}`);
  const flaky = queueRows(page).nth(1);
  await expect(flaky).toHaveAttribute('data-import-status', 'failed', { timeout: 30_000 });
  await expect(flaky).toContainText('The download was interrupted after');
  await flaky.getByRole('button', { name: 'Resume download of speech.wav' }).click();
  await expect(flaky).toHaveAttribute('data-import-status', 'ready', { timeout: 30_000 });
  await expect(flaky).toContainText('Waiting to transcribe');

  const resumed = (await serverRequests(page, run)).filter((request) =>
    request.path.startsWith('/flaky/'),
  );
  expect(resumed.map((request) => request.range?.replace(/\d+/, 'N') ?? null)).toEqual([
    null,
    'bytes=N-',
  ]);
  // The second request continued past the bytes already stored.
  expect(Number(/bytes=(\d+)-/.exec(resumed[1]!.range!)![1])).toBeGreaterThan(0);
  allowNetworkErrors(consoleErrors);
});

test('restores links after a reload, keeping what was downloaded', async ({
  page,
  consoleErrors,
}) => {
  const run = runToken();
  await allowLocalLinks(page);
  await page.goto('./');
  await openUrlImport(page);
  await importBatch(
    page,
    [`${MEDIA}/media/speech.mp4?run=${run}`, `${MEDIA}/slow/speech.flac?kbps=24&run=${run}`],
    2,
  );
  const finished = queueRows(page).first();
  const partial = queueRows(page).nth(1);
  await expect(finished).toHaveAttribute('data-import-status', 'ready');
  test.skip(
    await finished.locator('[data-memory-note]').isVisible(),
    'This browser keeps downloads in memory, which a reload clears.',
  );
  // More than the 64 KiB a resumed download fetches again.
  await expect.poll(() => receivedKilobytes(partial), { timeout: 20_000 }).toBeGreaterThan(90);

  await page.reload();
  await expect(queueRows(page)).toHaveCount(2);
  // The finished download is attached again from storage and checked, not downloaded again.
  await expect(finished).toHaveAttribute('data-import-status', 'ready');
  await expect(finished).toContainText('Waiting to transcribe');
  await expect(finished).toContainText('MP4');
  await expect(partial).toHaveAttribute('data-import-status', 'interrupted');
  await expect(partial).toContainText('The import stopped when the page closed, after');
  await partial.getByRole('button', { name: 'Resume download of speech.flac' }).click();
  await expect(partial).toHaveAttribute('data-import-status', 'ready', { timeout: 60_000 });

  const requests = await serverRequests(page, run);
  expect(requests.filter((request) => request.path.startsWith('/media/'))).toHaveLength(1);
  const flac = requests.filter((request) => request.path.startsWith('/slow/'));
  expect(flac).toHaveLength(2);
  expect(flac[0]!.range).toBeNull();
  expect(flac[1]!.range).toMatch(/^bytes=\d+-$/);
  allowNetworkErrors(consoleErrors);
});

test('transcribes a local file and a link in one queue with the real model', async ({ page }) => {
  const run = runToken();
  await allowLocalLinks(page);
  await page.goto('./');
  await addFiles(page, 'speech.wav');
  await openUrlImport(page);
  // Through a redirect to the file.
  await importLink(page, `${MEDIA}/redirect/speech.m4a?run=${run}`, true);
  await expect(queueRows(page)).toHaveCount(2);

  for (const index of [0, 1]) {
    await waitForStatus(page, ['completed'], 180_000, queueRows(page).nth(index));
  }
  for (const [index, name] of ['speech.wav', 'speech.m4a'].entries()) {
    const row = queueRows(page).nth(index);
    const view = row.getByRole('button', { name: `View transcript of ${name}` });
    if ((await view.count()) > 0) await view.click();
    await expect(row).toHaveAttribute('aria-current', 'true');
    expect(words((await transcriptTexts(page)).join(' '))).toContain(JFK);
  }
  await expect(page.getByTestId('queue-finished')).toContainText(
    'Queue finished: 2 files completed',
  );
});

test('imports an hour-long recording to storage without holding it in memory', async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'Memory is read through the Chrome DevTools Protocol.');
  const run = runToken();
  // E2E_IMPORT_SECONDS measures a longer recording (the media server makes up to six hours).
  const seconds = Number(process.env.E2E_IMPORT_SECONDS ?? 3600);
  const bytes = 44 + seconds * 16000 * 2;
  // Sent at about 40 MB/s, so memory can be sampled while it downloads (over this device's
  // loopback it would take well under a second).
  const mbps = 40;
  await allowLocalLinks(page);
  await page.goto('./');
  await openUrlImport(page);
  const memory = await memoryProbe(page);
  const pageBefore = await memory.page();

  const started = Date.now();
  await importLink(page, `${MEDIA}/generated/long.wav?seconds=${seconds}&mbps=${mbps}&run=${run}`);
  const row = queueRows(page).first();
  let pagePeak = pageBefore;
  let workerPeak = 0;
  let workerSamples = 0;
  let status: string | null = null;
  while (Date.now() - started < 120_000) {
    pagePeak = Math.max(pagePeak, await memory.page());
    const worker = await memory.importWorker();
    if (worker !== null) {
      workerPeak = Math.max(workerPeak, worker);
      workerSamples += 1;
    }
    status = await row.getAttribute('data-import-status');
    if (status === 'ready' || status === 'failed') break;
    await page.waitForTimeout(100);
  }
  const elapsed = Date.now() - started;
  expect(status).toBe('ready');
  await expect(row).toContainText(new Date(seconds * 1000).toISOString().slice(11, 19));

  const stored = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const folder = await root.getDirectoryHandle('transcriber-imports');
    let total = 0;
    for await (const handle of (
      folder as unknown as { values(): AsyncIterable<FileSystemFileHandle> }
    ).values()) {
      total += (await handle.getFile()).size;
    }
    return total;
  });
  // The whole recording is in the private file system, not in memory.
  expect(stored).toBe(bytes);
  expect(workerSamples).toBeGreaterThan(5);
  const pageGrowth = pagePeak - pageBefore;
  expect(pageGrowth).toBeLessThan(bytes / 10);
  expect(workerPeak).toBeLessThan(bytes / 10);
  const mb = (value: number) => (value / 1e6).toFixed(1);
  testInfo.annotations.push({
    type: 'measurement',
    description: `Imported ${mb(bytes)} MB (sent at about ${mbps} MB/s) in ${(elapsed / 1000).toFixed(1)} s. Peak memory retained after garbage collection (heap and array buffers): page ${mb(pagePeak)} MB (${mb(pageGrowth)} MB more than before), import worker ${mb(workerPeak)} MB (${workerSamples} samples).`,
  });
  console.log(`[measurement] ${testInfo.annotations.at(-1)!.description}`);
});
