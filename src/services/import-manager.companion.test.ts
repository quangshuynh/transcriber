import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAKE_CODE,
  fakeCompanion,
  type FakeCompanion,
  type FakeCompanionOptions,
} from '../../tests/helpers/fake-companion';
import { fakeServer, mediaReply, type Step } from '../../tests/helpers/fake-fetch';
import { createFakeStorage, type FakeStorage } from '../../tests/helpers/opfs';
import { DEFAULT_COMPANION_PORT } from '../lib/companion/protocol';
import { createImportHandlers } from '../lib/import/download-handlers';
import type { ImportState, MediaSourceDescriptor } from '../lib/import/types';
import { checkMediaUrl } from '../lib/import/url';
import type { MediaInfo } from '../lib/media/types';
import { useCompanion } from '../state/companion';
import { createJobState } from '../state/job';
import { INITIAL_QUEUE_STATE } from '../state/queue';
import { DEFAULT_SETTINGS } from '../state/settings';
import { createRemoteItem, useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { CompanionService } from './companion';
import { createLocalImportBackend } from './import-backend';
import { ImportManager, type QueueControl } from './import-manager';

/*
 * Imports through the companion: the real import manager, connection service, and worker
 * handlers, against a companion that follows the protocol. The transcription queue is replaced
 * by a record of what it was asked; import-manager.test.ts runs both together.
 */

const PAGE = 'https://archive.org/details/town-hall';
const OTHER_PAGE = 'https://commons.wikimedia.org/wiki/File:Speech.ogg';
const FILE = 'https://media.example.com/talk.mp4';
/** More than one chunk past the part that is always downloaded again. */
const AUDIO = new Uint8Array(200_000).map((_, index) => (index * 7) % 251);
AUDIO.set([0x49, 0x44, 0x33, 4]); // An MP3 file with a tag.

const INFO: MediaInfo = {
  container: 'mp3',
  containerName: 'MP3',
  mimeType: 'audio/mpeg',
  durationSec: 11,
  hasVideo: false,
  videoCodec: null,
  audioTracks: [
    {
      id: 1,
      number: 1,
      codec: 'mp3',
      internalCodec: null,
      channels: 1,
      sampleRate: 44_100,
      language: null,
      name: null,
      isDefault: true,
      decodable: true,
      durationSec: 11,
    },
  ],
  defaultAudioTrackId: 1,
  encrypted: false,
  truncatedAtSec: null,
};

/** A retrieval that takes longer than any test. */
const LONG = Array.from({ length: 10_000 }, () => 'retrieving' as const);

const RECORDING = {
  states: ['queued', 'checking', 'retrieving', 'preparing'] as const,
  metadata: {
    source: { id: 'internet-archive', name: 'Internet Archive', kind: 'page' as const },
    title: 'Town hall, first evening',
    creator: 'City of Example',
    webpageUrl: PAGE,
    durationSeconds: 11,
  },
};

const disconnects: (() => void)[] = [];
let storage: FakeStorage;

function link(url: string): MediaSourceDescriptor {
  const check = checkMediaUrl(url, { allowPrivateNetwork: false, pageProtocol: 'https:' });
  if (!check.ok) throw new Error(check.error.message);
  return check.descriptor;
}

function find(id: string): QueueItem {
  const item = useAppStore.getState().items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`missing ${id}`);
  return item;
}
const importOf = (id: string): ImportState => find(id).source!.import;

async function until(predicate: () => boolean): Promise<void> {
  await vi.waitFor(() => {
    if (!predicate()) {
      throw new Error(
        useAppStore
          .getState()
          .items.map((item) => `${item.name}: ${item.source?.import.status} ${item.job.error}`)
          .join('\n'),
      );
    }
  });
}

/** Everything as in the app, connected to the companion unless told otherwise. */
async function setup(
  options: FakeCompanionOptions & { connected?: boolean; replies?: Step[] } = {},
) {
  storage = createFakeStorage();
  const server = fakeServer(...(options.replies ?? []));
  const fake = fakeCompanion({ elsewhere: server.fetch, ...options });
  fake.publish(PAGE, { ...RECORDING, states: [...RECORDING.states], audio: AUDIO });
  fake.publish(OTHER_PAGE, { audio: AUDIO });
  const backend = createLocalImportBackend(
    createImportHandlers({
      getDirectory: async () => storage.root,
      fetch: fake.fetch,
      progressIntervalMs: 0,
      companionPollMs: 1,
    }),
  );
  const service = new CompanionService({
    backend: () => backend.companion,
    port: () => DEFAULT_COMPANION_PORT,
    permission: async () => 'granted',
  });
  const queue = {
    startIfIdle: vi.fn(),
    cancelJob: vi.fn((id: string) =>
      useAppStore.getState().updateJob(id, (job) => ({ ...job, status: 'cancelled' })),
    ),
  } satisfies QueueControl;
  const manager = new ImportManager({ queue, companion: service, createBackend: () => backend });
  disconnects.push(manager.connect(), inspectAttachedFiles());
  const pair = async () => {
    await service.connect();
    await service.confirm(FAKE_CODE);
    expect(useCompanion.getState().status.phase).toBe('connected');
  };
  if (options.connected !== false) await pair();
  fake.requests.length = 0;
  return { fake, server, service, manager, queue, pair };
}

function inspectAttachedFiles(): () => void {
  return useAppStore.subscribe((state) => {
    for (const item of state.items) {
      if (item.file && item.probe.status === 'pending') {
        queueMicrotask(() =>
          useAppStore.getState().setProbeResult(item.id, { ok: true, info: INFO }),
        );
      }
    }
  });
}

const add = (manager: ImportManager, ...urls: string[]) =>
  manager.importUrls(urls.map(link), true).added.map((item) => item.id);

/** Imports the companion still holds for this website. */
const held = (fake: FakeCompanion) => [...fake.imports.keys()];

describe('imports through the companion', () => {
  beforeEach(() => {
    useAppStore.setState({
      items: [],
      queue: INITIAL_QUEUE_STATE,
      selectedItemId: null,
      settings: { ...DEFAULT_SETTINGS },
    });
    useCompanion.setState({ status: { phase: 'idle' }, seen: false });
  });
  afterEach(() => {
    for (const disconnect of disconnects.splice(0)) disconnect();
  });

  it('retrieves the recording of a page and hands it to the queue', async () => {
    const { manager, fake, queue, server } = await setup();
    const stages: string[] = [];
    const names: string[] = [];
    disconnects.push(
      useAppStore.subscribe(({ items: [item] }) => {
        const state = item?.source?.import;
        if (!item || !state) return;
        const stage = state.companion ? `${state.status}:${state.companion.stage}` : state.status;
        if (stages.at(-1) !== stage) stages.push(stage);
        if (names.at(-1) !== item.name) names.push(item.name);
      }),
    );
    const [id] = add(manager, PAGE) as [string];
    expect(queue.startIfIdle).toHaveBeenCalledTimes(1);
    await until(() => importOf(id).status === 'ready');

    expect(stages).toEqual([
      'queued',
      'connecting',
      'retrieving:waiting',
      'retrieving:checking',
      'retrieving:retrieving',
      'retrieving:preparing',
      'downloading',
      'validating',
      'ready',
    ]);
    // Named after the link at first, then after the recording.
    expect(names).toEqual([
      'town-hall',
      'Town hall, first evening',
      'Town hall, first evening.mp3',
    ]);
    const item = find(id);
    expect(new Uint8Array(await item.file!.arrayBuffer())).toEqual(AUDIO);
    expect(item.source).toMatchObject({
      provider: 'companion',
      metadata: {
        details: { platform: 'Internet Archive', creator: 'City of Example', webpageUrl: PAGE },
      },
      import: { status: 'ready', receivedBytes: AUDIO.byteLength, storage: 'opfs' },
    });
    // The companion's copy is gone, and nothing else was contacted.
    expect(held(fake)).toEqual([]);
    expect(server.calls).toEqual([]);
    expect(JSON.stringify(item)).not.toContain('fake-session-token');
  });

  it('shows real progress of the companion, apart from what the browser received', async () => {
    const { manager } = await setup();
    const seen: [number, number | null | undefined, number | null | undefined][] = [];
    disconnects.push(
      useAppStore.subscribe(({ items: [item] }) => {
        const state = item?.source?.import;
        if (state?.companion?.stage === 'retrieving' || state?.companion?.stage === 'preparing') {
          const { receivedBytes, preparedSeconds } = state.companion;
          seen.push([state.receivedBytes, receivedBytes, preparedSeconds]);
        }
      }),
    );
    const [id] = add(manager, PAGE) as [string];
    await until(() => importOf(id).status === 'ready');
    expect(seen).toEqual([
      [0, 3000, null],
      [0, 4000, 5],
    ]);
  });

  it('fails alone: the other imports go on', async () => {
    const { manager, fake } = await setup({
      replies: [mediaReply(AUDIO, { 'content-type': 'audio/mpeg' })],
    });
    fake.publish(PAGE, { states: ['checking'], error: { code: 'sign-in-required' } });
    const [broken, direct, page] = add(manager, PAGE, FILE, OTHER_PAGE) as [string, string, string];
    await until(() => importOf(direct).status === 'ready' && importOf(page).status === 'ready');
    await until(() => importOf(broken).status === 'failed');
    expect(importOf(broken)).toMatchObject({
      status: 'failed',
      companion: null,
      error: { code: 'companion-sign-in-required', retryable: false },
    });
    expect(find(broken).job.status).toBe('failed');
    expect(held(fake)).toEqual([]);
  });

  it('cancels a retrieval in the companion too, and starts over when asked to', async () => {
    const { manager, fake } = await setup();
    fake.publish(PAGE, { states: LONG, audio: AUDIO });
    const [id] = add(manager, PAGE) as [string];
    await until(() => importOf(id).companion?.stage === 'retrieving');
    expect(held(fake)).toEqual([id]);

    manager.cancel(id);
    await until(() => importOf(id).status === 'cancelled' && held(fake).length === 0);
    expect(importOf(id).companion).toBeNull();
    fake.publish(PAGE, { audio: AUDIO });
    expect(manager.retry(id)).toBe(true);
    await until(() => find(id).file !== null);
  });

  it('deletes what the companion still has of an item that is removed', async () => {
    const { manager, fake } = await setup();
    fake.publish(PAGE, { audio: AUDIO, dropAfterBytes: 100_000 });
    const [id] = add(manager, PAGE) as [string];
    await until(() => importOf(id).status === 'failed');
    // Kept for a retry until then.
    expect(held(fake)).toEqual([id]);
    useAppStore.getState().removeItem(id);
    await vi.waitFor(() => expect(held(fake)).toEqual([]));
    expect(storage.stored(id)).toBeUndefined();
  });

  it('continues a transfer that broke off where it stopped', async () => {
    const { manager, fake } = await setup();
    fake.publish(PAGE, { audio: AUDIO, dropAfterBytes: 100_000 });
    const [id] = add(manager, PAGE) as [string];
    await until(() => importOf(id).status === 'failed');
    const stored = importOf(id).receivedBytes;
    expect(stored).toBeGreaterThan(64 * 1024);
    manager.retry(id);
    await until(() => importOf(id).status === 'ready');
    expect(new Uint8Array(await find(id).file!.arrayBuffer())).toEqual(AUDIO);
    expect(
      fake.requests.findLast((request) => request.path.endsWith('/audio'))?.headers.get('range'),
    ).toBe(`bytes=${stored - 64 * 1024}-`);
  });

  describe('when the companion goes away', () => {
    it('says so, and continues once it is back', async () => {
      const { manager, fake, service } = await setup();
      fake.publish(PAGE, { states: LONG, audio: AUDIO });
      const [id] = add(manager, PAGE) as [string];
      await until(() => importOf(id).status === 'retrieving');
      fake.stop();
      await until(() => importOf(id).status === 'failed');
      expect(importOf(id).error).toMatchObject({ code: 'companion-no-answer', retryable: true });
      expect(useCompanion.getState().status).toEqual({ phase: 'absent' });

      // It carried on meanwhile, and is done.
      fake.resume();
      fake.imports.get(id)!.step = LONG.length;
      await service.detect();
      expect(useCompanion.getState().status.phase).toBe('connected');
      await until(() => importOf(id).status === 'ready');
    });

    it('needs a new code after it was restarted, and then continues', async () => {
      const { manager, fake, pair } = await setup();
      fake.start();
      const [id] = add(manager, PAGE) as [string];
      await until(() => importOf(id).status === 'failed');
      expect(importOf(id).error?.code).toBe('companion-not-paired');
      expect(useCompanion.getState().status.phase).toBe('available');
      await pair();
      await until(() => importOf(id).status === 'ready');
    });

    it('waits for a connection instead of asking a companion that is not connected', async () => {
      const { manager, fake, pair } = await setup({ connected: false });
      const [id] = add(manager, PAGE) as [string];
      await until(() => importOf(id).status === 'failed');
      expect(importOf(id).error).toMatchObject({
        code: 'companion-required',
        message: expect.stringContaining('Internet Archive'),
      });
      expect(fake.requests).toEqual([]);
      await pair();
      await until(() => importOf(id).status === 'ready');
    });

    it('starts nothing by itself that was cancelled or removed while it waited', async () => {
      const { manager, fake, pair } = await setup({ connected: false });
      const [cancelled, removed] = add(manager, PAGE, OTHER_PAGE) as [string, string];
      await until(() => [cancelled, removed].every((id) => importOf(id).status === 'failed'));
      useAppStore.getState().updateJob(cancelled, (job) => ({ ...job, status: 'cancelled' }));
      useAppStore.getState().removeItem(removed);
      await pair();
      fake.requests.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fake.requests).toEqual([]);
      expect(find(cancelled).job.status).toBe('cancelled');
    });

    it('starts nothing by itself that failed before the page was reloaded', async () => {
      const { manager, pair } = await setup({ connected: false });
      const item = createRemoteItem(link(PAGE), true);
      const error = { code: 'companion-no-answer' as const, message: 'Gone.', retryable: true };
      useAppStore.getState().restoreItems([
        {
          ...item,
          job: { ...item.job, status: 'failed' },
          source: {
            ...item.source!,
            import: { ...item.source!.import, status: 'failed', error },
          },
        },
      ]);
      await pair();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(importOf(item.id).status).toBe('failed');
      expect(await manager.importWithCompanion(item.id)).toBe('started');
      await until(() => importOf(item.id).status === 'ready');
    });
  });

  describe('for a link the browser could not download', () => {
    /** All a page gets to see of a server that does not allow downloads from other websites. */
    const REFUSED: Step = new TypeError('Failed to fetch');

    async function failedDirectly(options: Parameters<typeof setup>[0] = {}) {
      const world = await setup({ replies: [REFUSED], ...options });
      world.fake.publish(FILE, { audio: AUDIO });
      const [id] = add(world.manager, FILE) as [string];
      await until(() => importOf(id).status === 'failed');
      expect(importOf(id).error).toMatchObject({ code: 'network', companionMayHelp: true });
      return { ...world, id };
    }

    it('retrieves it instead', async () => {
      const { manager, fake, id } = await failedDirectly();
      expect(fake.requests).toEqual([]);
      expect(await manager.importWithCompanion(id)).toBe('started');
      await until(() => importOf(id).status === 'ready');
      expect(find(id).source?.provider).toBe('companion');
      expect(importOf(id).attempts).toBe(2);
      expect(new Uint8Array(await find(id).file!.arrayBuffer())).toEqual(AUDIO);
    });

    it('does that as soon as it is connected, and changes nothing until then', async () => {
      const { manager, id, pair } = await failedDirectly({ connected: false });
      const before = find(id);
      expect(await manager.importWithCompanion(id)).toBe('waiting');
      expect(find(id)).toBe(before);
      await pair();
      await until(() => importOf(id).status === 'ready');
      expect(find(id).source?.provider).toBe('companion');
    });

    it('is not used for failures it cannot change, or to continue a transcript', async () => {
      const { manager, id } = await failedDirectly();
      useAppStore.getState().updateJob(id, (job) => ({
        ...job,
        segments: [{ id: 's1', start: 0, end: 1, text: 'Started' }],
      }));
      expect(await manager.importWithCompanion(id)).toBeNull();
      useAppStore.getState().updateItem(id, (item) => ({
        ...item,
        job: createJobState(),
        source: {
          ...item.source!,
          import: {
            ...item.source!.import,
            error: { code: 'not-found', message: 'Gone.', retryable: false },
          },
        },
      }));
      expect(await manager.importWithCompanion(id)).toBeNull();
    });
  });

  it('imports a replacement link the way that link needs', async () => {
    const { manager, fake } = await setup({
      replies: [mediaReply(AUDIO, { 'content-type': 'audio/mpeg' })],
    });
    fake.publish(PAGE, { error: { code: 'unavailable' } });
    const [id] = add(manager, PAGE) as [string];
    await until(() => importOf(id).status === 'failed');
    expect(await manager.replaceUrl(id, link(FILE))).toBe(true);
    await until(() => importOf(id).status === 'ready');
    expect(find(id).source).toMatchObject({ provider: 'direct', host: 'media.example.com' });
  });
});
