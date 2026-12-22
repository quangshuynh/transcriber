import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test as base } from './fixtures';

/*
 * The real companion, started from this repository, for the tests in companion.spec.ts. The page
 * is served from its production address: requests to it are answered from the local production
 * build, so the browser applies the rules of a public https website (secure context, content
 * security policy, permission for local network access) while nothing leaves this computer.
 */

export const PRODUCTION_ORIGIN = 'https://quangshuynh.github.io';
export const MEDIA_ADDRESS = `127.0.0.1:${process.env.MEDIA_SERVER_PORT ?? 4321}`;

const FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'companion');
const INSTALLED = join(
  FOLDER,
  '.venv',
  ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']),
);
/** A Python with the companion's dependencies: where the start script installs them. */
const PYTHON = process.env.COMPANION_PYTHON ?? INSTALLED;

export class RealCompanion {
  readonly workspace = mkdtempSync(join(tmpdir(), 'transcriber-companion-e2e-'));
  /** What its window shows. */
  output = '';
  private process: ChildProcess | null = null;
  private codesUsed = 0;

  constructor(readonly port: number) {}

  /**
   * Starts it as a user would, but allowed to retrieve from the local media server. Without
   * --origin, it accepts requests from the production address only.
   */
  async start(): Promise<void> {
    if (!process.env.COMPANION_PYTHON && !existsSync(INSTALLED)) {
      throw new Error(
        'These tests need the companion: run companion/start.sh (or start.cmd) once, or set COMPANION_PYTHON to a Python that has its dependencies.',
      );
    }
    const args = ['-m', 'transcriber_companion', 'run', '--port', String(this.port)];
    args.push('--workspace', this.workspace, '--dev-media-host', MEDIA_ADDRESS);
    args.push('--log-level', 'info');
    const child = spawn(PYTHON, args, {
      env: { ...process.env, PYTHONPATH: join(FOLDER, 'src'), PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.process = child;
    this.output = '';
    this.codesUsed = 0;
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk: Buffer) => (this.output += chunk.toString()));
    }
    await expect.poll(() => this.state(), { timeout: 30_000 }).not.toBe('starting');
    expect(await this.state()).toBe('running');
  }

  private async state(): Promise<string> {
    if (this.process?.exitCode !== null) return `stopped: ${this.output}`;
    try {
      const { ok } = await fetch(`http://127.0.0.1:${this.port}/health`);
      return ok ? 'running' : 'unwell';
    } catch {
      return 'starting';
    }
  }

  /** The next pairing code that its window shows. */
  async code(): Promise<string> {
    const codes = () =>
      [...this.output.matchAll(/Pairing code: (\S+)/g)]
        .slice(this.codesUsed)
        .map(([, code]) => code);
    await expect.poll(() => codes().length).toBeGreaterThan(0);
    const code = codes().at(-1)!;
    this.codesUsed += codes().length;
    return code;
  }

  /** Imports it still has files of. */
  files(): string[] {
    const imports = join(this.workspace, 'imports');
    return existsSync(imports) ? readdirSync(imports) : [];
  }

  async stop(): Promise<void> {
    const child = this.process;
    this.process = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const ended = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await ended;
  }

  async remove(): Promise<void> {
    await this.stop();
    // Windows may take a moment to release the files of a process that has ended.
    await rm(this.workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

export const test = base.extend<{
  companion: RealCompanion;
  /** Whether the user allowed the page to access apps on this device. */
  localAccess: boolean;
  production: undefined;
}>({
  localAccess: [true, { option: true }],
  companion: async ({ companionPort }, use, testInfo) => {
    const companion = new RealCompanion(companionPort!);
    try {
      await companion.start();
      await use(companion);
    } finally {
      await companion.remove();
      const log = { body: companion.output, contentType: 'text/plain' };
      await testInfo.attach('companion.log', log);
    }
  },
  production: [
    async ({ context, browserName, network, previewUrl, companionPort, localAccess }, use) => {
      void network; // Set up first, so that the routes added here are tried before its own.
      await context.route(`${PRODUCTION_ORIGIN}/**`, async (route) => {
        const { pathname, search } = new URL(route.request().url());
        // The local server only answers requests to itself.
        const { host: _host, ...headers } = route.request().headers();
        const url = new URL(pathname + search, previewUrl).href;
        // It closes a connection that was idle for six seconds, maybe just as it is used again.
        await route.fulfill({ response: await route.fetch({ url, headers, maxRetries: 3 }) });
      });
      // Firefox is started with this permission instead (see playwright.config.ts).
      if (localAccess && browserName === 'chromium') {
        await context.grantPermissions(['local-network-access'], { origin: PRODUCTION_ORIGIN });
      }
      await context.addInitScript((port) => {
        const key = 'transcriber.settings';
        const stored = JSON.parse(localStorage.getItem(key) ?? '{"version":1,"settings":{}}') as {
          settings: Record<string, unknown>;
        };
        // The media server is on this device, where links lead only when they are allowed to.
        const settings = { companionPort: port, allowLocalNetworkImports: true };
        stored.settings = { ...stored.settings, ...settings };
        localStorage.setItem(key, JSON.stringify(stored));
      }, companionPort);
      await use(undefined);
    },
    { auto: true },
  ],
});

export { expect };

export const panel = (page: Page) => page.getByRole('region', { name: 'Companion' });

/** Connects the page to the companion the way a user does: with the code from its window. */
export async function connect(page: Page, companion: RealCompanion): Promise<void> {
  await panel(page).getByRole('button', { name: 'Connect companion' }).click();
  await enterCode(page, companion);
}

/** Types the code, once the page asks for it. */
export async function enterCode(page: Page, companion: RealCompanion): Promise<void> {
  await expect(panel(page).getByRole('textbox', { name: 'Code' })).toBeFocused();
  await page.keyboard.type(await companion.code());
  await page.keyboard.press('Enter');
  await expect(panel(page)).toHaveAttribute('data-companion', 'connected');
}
