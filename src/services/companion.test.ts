import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAKE_CODE,
  fakeCompanion,
  type FakeCompanion,
  type FakeCompanionOptions,
} from '../../tests/helpers/fake-companion';
import { fakeServer } from '../../tests/helpers/fake-fetch';
import type { LoopbackPermission } from '../lib/companion/permission';
import { DEFAULT_COMPANION_PORT } from '../lib/companion/protocol';
import { createImportHandlers } from '../lib/import/download-handlers';
import { useCompanion, type CompanionStatus } from '../state/companion';
import { CompanionService } from './companion';
import { createLocalImportBackend } from './import-backend';

/*
 * The connection service against the fake companion, through the real worker handlers. What the
 * browser would do (ask for permission, keep storage) is played by the test.
 */

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

interface World {
  companion?: FakeCompanionOptions;
  permission?: LoopbackPermission;
  fetch?: typeof fetch;
}

function setup(world: World = {}) {
  const fake = fakeCompanion(world.companion);
  const browser = {
    permission: world.permission ?? ('granted' as LoopbackPermission),
    port: DEFAULT_COMPANION_PORT,
    tab: memoryStorage(),
    local: memoryStorage(),
  };
  const backend = createLocalImportBackend(
    createImportHandlers({ getDirectory: async () => null, fetch: world.fetch ?? fake.fetch }),
  );
  /** The service of a page; called again, that of the same tab after a reload. */
  const load = () =>
    new CompanionService({
      backend: () => backend.companion,
      port: () => browser.port,
      permission: async () => browser.permission,
      tabStorage: browser.tab,
      browserStorage: browser.local,
    });
  return { fake, browser, load, service: load() };
}

const status = (): CompanionStatus => useCompanion.getState().status;

async function pair(service: CompanionService): Promise<void> {
  await service.connect();
  await service.confirm(FAKE_CODE);
  expect(status().phase).toBe('connected');
}

/** Only the requests that ask for something, without the look whether the companion runs. */
const beyondHealth = (fake: FakeCompanion) =>
  fake.routes().filter((route) => route !== 'GET /health');

describe('CompanionService', () => {
  beforeEach(() => {
    useCompanion.setState({ status: { phase: 'idle' }, seen: false });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('connecting', () => {
    it('finds the companion, asks for its code, and connects', async () => {
      const { service, fake, browser } = setup();
      const phases: string[] = [];
      const unsubscribe = useCompanion.subscribe((state) => phases.push(state.status.phase));
      expect(service.access()).toBeNull();

      await service.connect();
      expect(status()).toEqual({
        phase: 'pairing',
        version: '2.1.0',
        pairingId: 'pairing-1',
        confirming: false,
        problem: null,
      });
      expect(service.access()).toBeNull();

      await service.confirm(FAKE_CODE);
      unsubscribe();
      expect(status()).toEqual({ phase: 'connected', version: '2.1.0', ffmpeg: true });
      expect(phases.filter((phase, index) => phase !== phases[index - 1])).toEqual([
        'checking',
        'pairing',
        'connected',
      ]);
      expect(service.access()).toEqual({
        port: DEFAULT_COMPANION_PORT,
        token: 'fake-session-token-1',
      });
      expect(fake.routes()).toEqual([
        'GET /health',
        'POST /v1/pairing',
        'POST /v1/pairing/confirm',
        'GET /v1/capabilities',
      ]);
      // The token stays in this tab; the browser only remembers that there is a companion.
      expect([...browser.local.values.values()]).toEqual(['1']);
      expect(useCompanion.getState().seen).toBe(true);
    });

    it('accepts the code however it is typed', async () => {
      const { service, fake } = setup();
      await service.connect();
      await service.confirm(' abcd efgh ');
      expect(status().phase).toBe('connected');
      expect(fake.requests.find((request) => request.path.endsWith('confirm'))?.body).toEqual({
        pairingId: 'pairing-1',
        code: 'ABCDEFGH',
      });
    });

    it('does not spend an attempt on something that cannot be a code', async () => {
      const { service, fake } = setup();
      await service.connect();
      for (const typed of ['', 'ABCD', 'ABCD-EFG0', 'ABCD-EFGHJ', '<b>ABCDE</b>']) {
        await service.confirm(typed);
        expect(status()).toMatchObject({
          phase: 'pairing',
          problem: { message: 'The code has 8 letters and digits, such as ABCD-2345.' },
        });
      }
      expect(beyondHealth(fake)).toEqual(['POST /v1/pairing']);
    });

    it('counts down the attempts, then needs a new code', async () => {
      const { service } = setup();
      await service.connect();
      for (const hint of [/ 4 attempts left\.$/, / 3 /, / 2 /, / 1 attempt left\.$/]) {
        await service.confirm('WRNG-CDEE');
        expect(status()).toMatchObject({
          phase: 'pairing',
          confirming: false,
          problem: { message: 'That code is not right.', hint: expect.stringMatching(hint) },
        });
      }
      await service.confirm('WRNG-CDEE');
      expect(status()).toMatchObject({
        phase: 'available',
        problem: { message: 'This code no longer works.' },
      });
      await pair(service);
    });

    it('notices a companion without FFmpeg', async () => {
      const { service } = setup({ companion: { ffmpeg: false } });
      await pair(service);
      expect(status()).toMatchObject({ phase: 'connected', ffmpeg: false });
    });

    it('does not need a second code while its session lasts', async () => {
      const { service, fake } = setup();
      await pair(service);
      await service.connect();
      expect(status().phase).toBe('connected');
      expect(fake.routes().filter((route) => route === 'POST /v1/pairing')).toHaveLength(1);
    });

    it('asks for a new code after the companion was restarted', async () => {
      const { service, fake } = setup();
      await pair(service);
      fake.stop();
      fake.start();
      await service.connect();
      expect(status().phase).toBe('pairing');
      expect(service.access()).toBeNull();
      await service.confirm(FAKE_CODE);
      expect(service.access()?.token).toBe('fake-session-token-2');
    });
  });

  describe('when it cannot connect', () => {
    it('says that nothing answered', async () => {
      const { service, fake } = setup();
      fake.stop();
      await service.connect();
      expect(status()).toEqual({ phase: 'absent' });
    });

    it('stops waiting for a companion that hangs', async () => {
      vi.useFakeTimers();
      const { service, fake } = setup();
      fake.hold();
      const connecting = service.connect();
      await vi.advanceTimersByTimeAsync(4900);
      expect(status()).toEqual({ phase: 'checking', asking: false });
      await vi.advanceTimersByTimeAsync(200);
      await connecting;
      expect(status()).toEqual({ phase: 'absent' });
    });

    it('waits patiently while the browser asks for permission', async () => {
      vi.useFakeTimers();
      const { service, fake, browser } = setup({ permission: 'prompt' });
      fake.hold();
      const connecting = service.connect();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(status()).toEqual({ phase: 'checking', asking: true });

      browser.permission = 'granted';
      fake.release();
      await connecting;
      expect(status().phase).toBe('pairing');
    });

    it('tells a refused permission from one that was never given', async () => {
      const { service, fake, browser } = setup({ permission: 'denied' });
      await service.connect();
      expect(status()).toEqual({ phase: 'blocked', reason: 'denied' });
      expect(fake.requests).toHaveLength(0);

      browser.permission = 'prompt';
      fake.stop();
      await service.connect();
      expect(status()).toEqual({ phase: 'blocked', reason: 'unanswered' });
    });

    it('says which side needs an update', async () => {
      const old = setup({ companion: { version: '1.0.0', protocol: { current: 0, minimum: 0 } } });
      await old.service.connect();
      expect(status()).toEqual({ phase: 'outdated', version: '1.0.0', update: 'companion' });
      expect(beyondHealth(old.fake)).toEqual([]);

      const future = setup({
        companion: { version: '9.0.0', protocol: { current: 9, minimum: 2 } },
      });
      await future.service.connect();
      expect(status()).toEqual({ phase: 'outdated', version: '9.0.0', update: 'website' });
      expect(beyondHealth(future.fake)).toEqual([]);
    });

    it('recognizes another program on its port', async () => {
      const page = { chunks: [new TextEncoder().encode('<html>Printer</html>')] };
      const { service } = setup({ fetch: fakeServer(page).fetch });
      await service.connect();
      expect(status()).toMatchObject({
        phase: 'failed',
        problem: { message: 'Something other than the companion answered on port 28726.' },
      });
    });

    it('explains other refusals', async () => {
      const { service, fake } = setup();
      fake.refuseNext(/pairing/, 429, 'rate-limited', { retryable: true, retryAfterSeconds: 60 });
      await service.connect();
      expect(status()).toMatchObject({
        phase: 'failed',
        problem: { message: 'The companion is getting too many requests.' },
      });
    });

    it('can be cancelled at every step', async () => {
      const { service, fake } = setup();
      fake.hold();
      const connecting = service.connect();
      expect(status().phase).toBe('checking');
      service.cancel();
      await connecting;
      expect(status()).toEqual({ phase: 'idle' });

      fake.release();
      await service.connect();
      expect(status().phase).toBe('pairing');
      fake.hold();
      const confirming = service.confirm(FAKE_CODE);
      expect(status()).toMatchObject({ phase: 'pairing', confirming: true });
      service.cancel();
      await confirming;
      expect(status()).toEqual({ phase: 'idle' });
      expect(service.access()).toBeNull();
    });
  });

  describe('looking on its own', () => {
    it.each(['prompt', 'denied', 'unknown'] as const)(
      'contacts nothing while the permission is %s',
      async (permission) => {
        const { service, fake } = setup({ permission });
        await service.detect();
        expect(status()).toEqual({ phase: 'idle' });
        expect(fake.requests).toHaveLength(0);
      },
    );

    it('finds a companion that runs, without starting to pair', async () => {
      const { service, fake } = setup();
      await service.detect();
      expect(status()).toEqual({ phase: 'available', version: '2.1.0', problem: null });
      expect(beyondHealth(fake)).toEqual([]);
    });

    it('stays quiet about a missing companion, unless there was one before', async () => {
      const { service, fake, browser, load } = setup();
      fake.stop();
      await service.detect();
      expect(status()).toEqual({ phase: 'idle' });

      browser.local.setItem('transcriber.companion.seen', '1');
      await load().detect();
      expect(status()).toEqual({ phase: 'absent' });
    });

    it('continues the session after a reload', async () => {
      const { service, load } = setup();
      await pair(service);
      useCompanion.setState({ status: { phase: 'idle' }, seen: false });

      const reloaded = load();
      expect(useCompanion.getState().seen).toBe(true);
      expect(reloaded.access()).toEqual(service.access());
      await reloaded.detect();
      expect(status().phase).toBe('connected');
    });

    it('continues it too where the browser knows no permission', async () => {
      const { service, load } = setup({ permission: 'unknown' });
      await pair(service);
      useCompanion.setState({ status: { phase: 'idle' } });
      await load().detect();
      expect(status().phase).toBe('connected');
    });

    describe('where the browser does not say that access was allowed before', () => {
      /** A page that was connected, reloaded in a browser that may ask again. */
      const reloaded = async () => {
        const world = setup({ permission: 'prompt' });
        await pair(world.service);
        useCompanion.setState({ status: { phase: 'idle' } });
        return { ...world, service: world.load() };
      };

      it('continues the session, and says why the browser may ask', async () => {
        const { service, fake } = await reloaded();
        fake.hold();
        const looking = service.detect();
        await vi.waitFor(() => expect(status()).toEqual({ phase: 'checking', asking: true }));
        fake.release();
        await looking;
        expect(status().phase).toBe('connected');
        expect(fake.routes().filter((route) => route.includes('pairing'))).toHaveLength(2);
      });

      it('tries that once, so that a refusal is not followed by another question', async () => {
        const { service, fake } = await reloaded();
        fake.stop();
        await service.detect();
        expect(status()).toEqual({ phase: 'blocked', reason: 'unanswered' });
        const { length } = fake.requests;
        await service.detect();
        expect(fake.requests).toHaveLength(length);
      });

      it('goes back to the offer when the companion has forgotten the session', async () => {
        const { service, fake } = await reloaded();
        fake.start();
        await service.detect();
        expect(status()).toEqual({ phase: 'idle' });
        expect(service.access()).toBeNull();
      });

      it('leaves it at that when the user cancels', async () => {
        const { service, fake } = await reloaded();
        fake.hold();
        const looking = service.detect();
        await vi.waitFor(() => expect(status().phase).toBe('checking'));
        service.cancel();
        fake.release();
        await looking;
        await service.detect();
        expect(status()).toEqual({ phase: 'idle' });
      });
    });

    it('leaves the pairing alone when the user comes back with the code', async () => {
      const { service, fake } = setup();
      await service.connect();
      const pairing = status();
      await service.detect();
      expect(status()).toBe(pairing);
      expect(fake.routes()).toEqual(['GET /health', 'POST /v1/pairing']);
    });

    it('keeps the explanation why a code did not work', async () => {
      const { service, fake } = setup();
      await service.connect();
      fake.refuseNext(/confirm/, 410, 'pairing-expired');
      await service.confirm(FAKE_CODE);
      const explained = status();
      expect(explained).toMatchObject({
        phase: 'available',
        problem: { hint: expect.any(String) },
      });
      await service.detect();
      expect(status()).toBe(explained);
    });

    it('notices when the companion stops, comes back, and forgets the session', async () => {
      const { service, fake } = setup();
      await pair(service);
      const connected = status();
      await service.detect();
      expect(status()).toBe(connected);

      fake.stop();
      await service.detect();
      expect(status()).toEqual({ phase: 'absent' });
      fake.resume();
      await service.detect();
      expect(status()).toEqual(connected);

      fake.start();
      await service.detect();
      expect(status()).toEqual({ phase: 'available', version: '2.1.0', problem: null });
      expect(service.access()).toBeNull();
    });

    it('gives way when the user connects', async () => {
      const { service, fake } = setup();
      fake.hold();
      const looking = service.detect();
      const connecting = service.connect();
      fake.release();
      await Promise.all([looking, connecting]);
      expect(status().phase).toBe('pairing');
    });
  });

  describe('the session', () => {
    it('ends on both sides with Disconnect', async () => {
      const { service, fake, browser, load } = setup();
      await pair(service);
      await service.disconnect();
      expect(status()).toEqual({ phase: 'idle' });
      expect(fake.routes().at(-1)).toBe('DELETE /v1/session');
      expect(service.access()).toBeNull();
      expect(browser.tab.values.size).toBe(0);
      expect(load().access()).toBeNull();
    });

    it('ends here even when the companion cannot be told', async () => {
      const { service, fake } = setup();
      await pair(service);
      fake.stop();
      await service.disconnect();
      expect(status()).toEqual({ phase: 'idle' });
      expect(service.access()).toBeNull();
    });

    it('is not used after its end, or on another port', async () => {
      const { service, browser } = setup();
      await pair(service);
      vi.useFakeTimers({ now: Date.now() + 13 * 3_600_000 });
      expect(service.access()).toBeNull();
      vi.useRealTimers();
      expect(service.access()).not.toBeNull();

      browser.port = 28800;
      expect(service.access()).toBeNull();
      service.portChanged();
      expect(status()).toEqual({ phase: 'idle' });
      browser.port = DEFAULT_COMPANION_PORT;
      expect(service.access()).toBeNull();
    });

    it('follows what imports find out', async () => {
      const { service } = setup();
      await pair(service);
      service.noticeLoss('companion-unavailable');
      expect(status().phase).toBe('connected');
      service.noticeLoss('companion-no-answer');
      expect(status()).toEqual({ phase: 'absent' });
      // It may only have been asleep.
      expect(service.access()).not.toBeNull();
      await service.detect();
      expect(status().phase).toBe('connected');
      service.noticeLoss('companion-not-paired');
      expect(status().phase).toBe('available');
      expect(service.access()).toBeNull();
    });

    it('ignores stored sessions that make no sense', () => {
      for (const stored of [
        'not json',
        '[]',
        '{"port":28726}',
        '{"port":"28726","token":"0123456789abcdef","expiresAt":9999999999999}',
        '{"port":28726,"token":"line\\nbreak-line-break","expiresAt":9999999999999}',
      ]) {
        const { browser, load } = setup();
        browser.tab.setItem('transcriber.companion.session', stored);
        expect(load().access()).toBeNull();
      }
    });

    it('works for as long as the page is open when storage is turned off', async () => {
      const refuse = () => {
        throw new DOMException('Denied', 'SecurityError');
      };
      const blocked = { getItem: refuse, setItem: refuse, removeItem: refuse };
      const fake = fakeCompanion();
      const backend = createLocalImportBackend(
        createImportHandlers({ getDirectory: async () => null, fetch: fake.fetch }),
      );
      const service = new CompanionService({
        backend: () => backend.companion,
        port: () => DEFAULT_COMPANION_PORT,
        permission: async () => 'granted',
        tabStorage: blocked,
        browserStorage: blocked,
      });
      await pair(service);
      expect(service.access()).not.toBeNull();
      await service.disconnect();
      expect(service.access()).toBeNull();
    });
  });
});
