import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { expect } from './fixtures';

/* The Import from URL form and the local media server, as the specs about links use them. */

/** The local media server (media-server.mjs). */
export const MEDIA = `http://127.0.0.1:${process.env.MEDIA_SERVER_PORT ?? 4321}`;
/** What the speech fixtures say, in part. */
export const JFK = 'ask not what your country can do for you';
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export interface ServerRequest {
  method: string;
  path: string;
  range: string | null;
}

/** Keeps a test's links, and the server's record of them, apart from other tests'. */
export function runToken(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Turns on "Allow links to this device and the local network" before the app starts. */
export async function allowLocalLinks(page: Page): Promise<void> {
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
export async function serverRequests(page: Page, token: string): Promise<ServerRequest[]> {
  const response = await page.request.get(`${MEDIA}/__requests`);
  const requests = (await response.json()) as ServerRequest[];
  return requests.filter((request) => request.path.includes(token));
}

export function linkField(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Link to a video or audio file' });
}

export async function openUrlImport(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Import from URL' }).click();
  await expect(linkField(page)).toBeVisible();
}

export async function importLink(page: Page, url: string, transcribe = false): Promise<void> {
  await linkField(page).fill(url);
  await page
    .getByRole('button', { name: transcribe ? 'Import and transcribe' : 'Import', exact: true })
    .click();
}

export async function auditAccessibility(page: Page): Promise<void> {
  const browserName = page.context().browser()?.browserType().name();
  // Playwright's Firefox reports a crashed tab when axe runs in it after the import worker has
  // started (Playwright 1.65.1). The same pages are checked in Chromium.
  if (browserName === 'firefox') return;
  // In WebKit, axe measures transparent (ghost) buttons against white in the dark theme, although
  // the elements under them report the dark background they are drawn on; the same styles are
  // checked for contrast in Chromium.
  const webkit = browserName === 'webkit';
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
