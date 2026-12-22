import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeCompanion } from '../../tests/helpers/fake-companion';
import { chunked, fakeServer, mediaReply, type Step } from '../../tests/helpers/fake-fetch';
import { fixturePath } from '../../tests/helpers/fixtures';
import { createLocks } from '../../tests/helpers/locks';
import { createFakeStorage, type FakeStorage } from '../../tests/helpers/opfs';
import type { EngineWindowResult } from '../engine/whisper-engine';
import type { ReadResult } from '../lib/audio/extraction';
import { DEFAULT_COMPANION_PORT } from '../lib/companion/protocol';
import type { Capabilities } from '../lib/gpu/capabilities';
import { createImportHandlers } from '../lib/import/download-handlers';
import type {
  ImportState,
  ImportStatus,
  MediaSourceDescriptor,
  RemoteMediaMetadata,
} from '../lib/import/types';
import { checkMediaUrl } from '../lib/import/url';
import type { MediaInfo } from '../lib/media/types';
import { createJobState, type JobStatus } from '../state/job';
import { INITIAL_QUEUE_STATE } from '../state/queue';
import { DEFAULT_SETTINGS } from '../state/settings';
import { createRemoteItem, useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { createLocalImportBackend } from './import-backend';

/*
 * Imports end to end through the real queue: links are downloaded by the real import handlers
 * (into an in-memory private file system, from a scripted server), attached to their queue items,
 * and transcribed by the real transcription controller. Only the model and audio extraction are
 * replaced, as in the controller's own tests.
 */

const MP4 = new Uint8Array(readFileSync(fixturePath('speech.mp4')));
const RECORDING_SEC = 60;

const extractions: { itemName: string; closed: boolean }[] = [];

vi.mock('./extraction-client', () => ({
  ExtractionClient: {
    open: vi.fn(async (file: File) => {
      const record = { itemName: file.name, closed: false };
      extractions.push(record);
      return {
        close: () => {
          record.closed = true;
        },
        read: async (start: number, length: number): Promise<ReadResult> => {
          const end = Math.min(RECORDING_SEC * 16000, start + length);
          const pcm = new Float32Array(Math.max(0, end - start)).fill(0.1);
          return {
            start,
            pcm,
            eof: end >= RECORDING_SEC * 16000,
            analysis: {
              rmsDb: -20,
              peakFrameDb: -20,
              activeRatio: 1,
              firstActiveSec: 0,
              lastActiveSec: pcm.length / 16000,
              silent: false,
            },
            decodedUntilSec: end / 16000,
            bufferedSamples: pcm.length,
            memoryBytes: 1000,
            damagedRanges: [],
            discontinuities: [],
          };
        },
      };
    }),
  },
}));

let windowGate: Promise<void> = Promise.resolve();
const engine = {
  ensure: vi.fn(async () => 'wasm' as const),
  needsLoad: vi.fn(() => false),
  encodePrompt: vi.fn(async () => []),
  transcribe: vi.fn(async (pcm: Float32Array): Promise<EngineWindowResult> => {
    await windowGate;
    const seconds = pcm.length / 16000;
    return {
      language: 'en',
      languageProbability: 0.9,
      segments: [{ start: 0.5, end: seconds - 0.5, text: ' words' }],
      advanceSec: seconds,
      complete: true,
      noSpeech: false,
      noSpeechProb: 0.01,
      avgLogprob: -0.2,
      compressionRatio: 1.2,
      temperature: 0,
      attempts: 1,
      repetitionTrimmed: false,
      textTokens: [1, 2, 3],
      generatedTokens: 5,
      decodeMs: 1,
    };
  }),
  device: 'wasm' as const,
};

vi.mock('./engine', () => ({
  getEngineManager: () => engine,
  effectiveModelId: () => 'tiny',
}));

const { TranscriptionController } = await import('./transcription-controller');
const { ImportManager } = await import('./import-manager');

const CAPS = {
  webgpu: { available: false, reason: 'none', shaderF16: false, isFallbackAdapter: false },
  cpuThreads: 1,
} as unknown as Capabilities;

function info(): MediaInfo {
  return {
    container: 'mp4',
    containerName: 'MP4',
    mimeType: 'video/mp4',
    durationSec: RECORDING_SEC,
    hasVideo: true,
    videoCodec: 'avc',
    audioTracks: [
      {
        id: 1,
        number: 1,
        codec: 'aac',
        internalCodec: 'mp4a',
        channels: 2,
        sampleRate: 48000,
        language: null,
        name: null,
        isDefault: true,
        decodable: true,
        durationSec: RECORDING_SEC,
      },
    ],
    defaultAudioTrackId: 1,
    encrypted: false,
    truncatedAtSec: null,
  };
}

function localItem(id: string): QueueItem {
  return {
    id,
    file: new File(['x'], `${id}.mp4`),
    name: `${id}.mp4`,
    size: 1,
    lastModified: 1,
    mimeType: 'video/mp4',
    kind: 'video',
    addedAt: 0,
    probe: { status: 'ready', info: info() },
    selectedTrackId: 1,
    job: createJobState(),
  };
}

function link(url: string): MediaSourceDescriptor {
  const check = checkMediaUrl(url, { allowPrivateNetwork: false, pageProtocol: 'https:' });
  if (!check.ok) throw new Error(check.error.message);
  return check.descriptor;
}

const disconnects: (() => void)[] = [];
let storage: FakeStorage;
let server: ReturnType<typeof fakeServer>;
/** Names whose inspection fails, as for a file the browser cannot decode. */
const unreadable = new Set<string>();

/** Inspects attached files the way the app's probe queue does, with a scripted result. */
function inspectAttachedFiles() {
  const unsubscribe = useAppStore.subscribe((state) => {
    for (const item of state.items) {
      if (item.file && item.probe.status === 'pending') {
        const id = item.id;
        const name = item.name;
        queueMicrotask(() => {
          const current = useAppStore.getState().items.find((entry) => entry.id === id);
          if (current?.probe.status !== 'pending' || !current.file) return;
          useAppStore.getState().setProbeResult(
            id,
            unreadable.has(name)
              ? {
                  ok: false,
                  problem: {
                    code: 'unsupported-codec',
                    severity: 'error',
                    message: 'This audio codec is not supported.',
                  },
                }
              : { ok: true, info: info() },
          );
        });
      }
    }
  });
  disconnects.push(unsubscribe);
}

function setup(...replies: Step[]) {
  return setupWith({}, ...replies);
}

function setupWith(storageOptions: { quota?: number; syncHandles?: boolean }, ...replies: Step[]) {
  storage = createFakeStorage(storageOptions);
  server = fakeServer(...replies);
  const companion = fakeCompanion({ paired: true, elsewhere: server.fetch });
  const controller = new TranscriptionController();
  disconnects.push(controller.connect());
  const manager = new ImportManager({
    queue: controller,
    companion: {
      access: () => ({ port: DEFAULT_COMPANION_PORT, token: companion.token }),
      noticeLoss: () => undefined,
    },
    createBackend: () =>
      createLocalImportBackend(
        createImportHandlers({
          getDirectory: async () => storage.root,
          estimate: storage.estimate,
          fetch: companion.fetch,
          progressIntervalMs: 0,
          companionPollMs: 1,
        }),
      ),
  });
  disconnects.push(manager.connect());
  inspectAttachedFiles();
  return { controller, manager, companion };
}

function find(id: string): QueueItem {
  const item = useAppStore.getState().items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`missing ${id}`);
  return item;
}

const importStatus = (id: string) => find(id).source?.import.status;
const jobStatus = (id: string) => find(id).job.status;
const queueStatus = () => useAppStore.getState().queue.status;

/** Records every import and job status the first imported item goes through. */
function watchFirstImport() {
  const imports: ImportStatus[] = [];
  const jobs: JobStatus[] = [];
  const unsubscribe = useAppStore.subscribe((state) => {
    const item = state.items.find((candidate) => candidate.source !== undefined);
    if (!item?.source) return;
    if (imports.at(-1) !== item.source.import.status) imports.push(item.source.import.status);
    if (jobs.at(-1) !== item.job.status) jobs.push(item.job.status);
  });
  disconnects.push(unsubscribe);
  return { imports, jobs };
}

async function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) {
      const states = useAppStore
        .getState()
        .items.map(
          (item) => `${item.name}=${item.job.status}/${item.source?.import.status ?? 'local'}`,
        )
        .join(' ');
      throw new Error(`Timed out (${states}, queue ${queueStatus()})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function hanging(bytes = MP4, chunks = 2): Step {
  return { ...mediaReply(bytes), chunks: chunked(bytes).slice(0, chunks), hang: true };
}

beforeEach(() => {
  extractions.length = 0;
  unreadable.clear();
  windowGate = Promise.resolve();
  engine.transcribe.mockClear();
  useAppStore.setState({
    items: [],
    queue: INITIAL_QUEUE_STATE,
    capabilities: CAPS,
    selectedItemId: null,
    settings: { ...DEFAULT_SETTINGS },
  });
});

afterEach(() => {
  for (const disconnect of disconnects.splice(0)) disconnect();
});

describe('URL imports in the transcription queue', () => {
  it('imports a link and transcribes it when asked to', async () => {
    const { manager } = setup(mediaReply(MP4));
    const seen = watchFirstImport();

    const summary = manager.importUrls([link('https://media.example.com/talks/keynote.mp4')], true);
    expect(summary.duplicates).toEqual([]);
    expect(queueStatus()).toBe('running');
    const id = summary.added[0]!.id;
    await waitFor(() => jobStatus(id) === 'completed');

    expect(seen.imports).toEqual(['queued', 'connecting', 'downloading', 'validating', 'ready']);
    expect(seen.jobs).toEqual(
      expect.arrayContaining(['waiting', 'preparing', 'transcribing', 'finalizing', 'completed']),
    );
    const item = find(id);
    expect(item.name).toBe('keynote.mp4');
    expect(item.size).toBe(MP4.byteLength);
    expect(new Uint8Array(await item.file!.arrayBuffer())).toEqual(MP4);
    expect(item.source).toMatchObject({
      displayUrl: 'https://media.example.com/talks/keynote.mp4',
      metadata: { container: 'mp4', totalBytes: MP4.byteLength, contentType: 'video/mp4' },
      import: { status: 'ready', receivedBytes: MP4.byteLength, storage: 'opfs', attempts: 1 },
    });
    expect(item.source?.importedAt).toEqual(expect.any(Number));
    expect(item.job.segments.length).toBeGreaterThan(0);
    // The finished transcript keeps its media for this session (playback while editing).
    expect(storage.stored(id)?.data.byteLength).toBe(MP4.byteLength);
    await waitFor(() => queueStatus() === 'idle');
  });

  it('only adds the link to the queue when not asked to transcribe', async () => {
    const { manager, controller } = setup(mediaReply(MP4));
    const id = manager.importUrls([link('https://media.example.com/a.mp3')], false).added[0]!.id;

    await waitFor(() => importStatus(id) === 'ready');
    expect(queueStatus()).toBe('idle');
    expect(jobStatus(id)).toBe('waiting');
    expect(engine.transcribe).not.toHaveBeenCalled();

    controller.startQueue();
    await waitFor(() => jobStatus(id) === 'completed');
  });

  it('transcribes local files while links download, in queue order', async () => {
    let openWindow: () => void = () => undefined;
    windowGate = new Promise<void>((resolve) => (openWindow = resolve));
    const { manager, controller } = setup(mediaReply(MP4), mediaReply(MP4));
    useAppStore.setState({ items: [localItem('a'), localItem('b')] });
    controller.startQueue();
    await waitFor(() => jobStatus('a') === 'transcribing');

    const added = manager.importUrls(
      [link('https://media.example.com/one.mp4'), link('https://media.example.com/two.mp4')],
      true,
    ).added;
    // Both links are downloaded while the first local file is still being transcribed.
    await waitFor(() => added.every((entry) => importStatus(entry.id) === 'ready'));
    expect(jobStatus('a')).toBe('transcribing');
    openWindow();
    await waitFor(() => added.every((entry) => jobStatus(entry.id) === 'completed'));

    expect(jobStatus('b')).toBe('completed');
    // One file at a time, in the order of the queue.
    expect(extractions.map((entry) => entry.itemName)).toEqual([
      'a.mp4',
      'b.mp4',
      'one.mp4',
      'two.mp4',
    ]);
    expect(extractions.every((entry) => entry.closed)).toBe(true);
    await waitFor(() => queueStatus() === 'idle');
  });

  it('downloads the next link while the current one is transcribed', async () => {
    let openWindow: () => void = () => undefined;
    windowGate = new Promise<void>((resolve) => (openWindow = resolve));
    const { manager } = setup(mediaReply(MP4), mediaReply(MP4));
    const [first, second] = manager.importUrls(
      [link('https://media.example.com/one.mp4'), link('https://media.example.com/two.mp4')],
      true,
    ).added;

    await waitFor(() => jobStatus(first!.id) === 'transcribing');
    // The second link is fetched and ready while the first is still being transcribed.
    await waitFor(() => importStatus(second!.id) === 'ready');
    expect(jobStatus(first!.id)).toBe('transcribing');
    openWindow();
    await waitFor(() => jobStatus(second!.id) === 'completed');
  });

  it('downloads no more links at once than the concurrency setting allows', async () => {
    const { manager } = setup(hanging(), hanging(), hanging());
    useAppStore.getState().updateSettings({ importConcurrency: 2 });
    const added = manager.importUrls(
      [
        link('https://media.example.com/1.mp4'),
        link('https://media.example.com/2.mp4'),
        link('https://media.example.com/3.mp4'),
      ],
      false,
    ).added;

    await waitFor(() => server.calls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.calls).toHaveLength(2);
    expect(importStatus(added[2]!.id)).toBe('queued');

    manager.cancel(added[0]!.id);
    await waitFor(() => server.calls.length === 3);
    expect(importStatus(added[0]!.id)).toBe('cancelled');
    manager.cancelAll();
    await waitFor(() => added.every((entry) => importStatus(entry.id) === 'cancelled'));
  });

  it('transcribes local files, direct links, and recordings from the companion in turn', async () => {
    const page = 'https://archive.org/details/town-hall';
    const missing = 'https://archive.org/details/not-there';
    const { manager, controller, companion } = setup(mediaReply(MP4));
    companion.publish(page, {
      states: ['checking', 'retrieving'],
      metadata: { title: 'Town hall' },
      audio: MP4,
      audioInfo: { extension: 'mp4', contentType: 'audio/mp4' },
    });
    companion.publish(missing, { states: ['checking'], error: { code: 'unavailable' } });
    useAppStore.setState({ items: [localItem('a')] });
    controller.startQueue();
    const added = manager.importUrls(
      [link(missing), link(page), link('https://media.example.com/talk.mp4')],
      true,
    ).added;
    const [broken, fromPage, direct] = added.map((item) => item.id) as [string, string, string];
    await waitFor(() => queueStatus() === 'idle');

    expect([jobStatus('a'), jobStatus(fromPage), jobStatus(direct)]).toEqual([
      'completed',
      'completed',
      'completed',
    ]);
    expect(jobStatus(broken)).toBe('failed');
    expect(extractions.map((entry) => entry.itemName).sort()).toEqual([
      'Town hall.mp4',
      'a.mp4',
      'talk.mp4',
    ]);
    // Loaded once for all three.
    expect(engine.needsLoad).toHaveBeenCalled();
    expect(find(fromPage).job.segments.length).toBeGreaterThan(0);
    expect(companion.imports.size).toBe(0);
  });

  it('fails only the link that cannot be imported, and the queue carries on', async () => {
    const { manager } = setup({ status: 404, chunks: [] }, mediaReply(MP4));
    const [broken, working] = manager.importUrls(
      [link('https://media.example.com/missing.mp4'), link('https://media.example.com/ok.mp4')],
      true,
    ).added;

    await waitFor(() => jobStatus(working!.id) === 'completed');
    expect(jobStatus(broken!.id)).toBe('failed');
    expect(find(broken!.id).job.error).toContain('Nothing was found');
    expect(find(broken!.id).source?.import).toMatchObject({
      status: 'failed',
      error: { code: 'not-found', status: 404 },
      storage: null,
    });
    expect(storage.stored(broken!.id)).toBeUndefined();
    await waitFor(() => queueStatus() === 'idle');
  });

  it('retries every failed import at once, but not cancelled ones', async () => {
    const { manager } = setup({ status: 503, chunks: [] }, { status: 503, chunks: [] }, hanging());
    const [first, second, third] = manager.importUrls(
      [
        link('https://media.example.com/a.mp4'),
        link('https://media.example.com/b.mp4'),
        link('https://media.example.com/c.mp4'),
      ],
      false,
    ).added;
    await waitFor(
      () => importStatus(first!.id) === 'failed' && importStatus(second!.id) === 'failed',
    );
    await waitFor(() => importStatus(third!.id) === 'downloading');
    manager.cancel(third!.id);
    await waitFor(() => importStatus(third!.id) === 'cancelled');

    server.queue(mediaReply(MP4), mediaReply(MP4));
    expect(manager.retryAll()).toBe(2);
    await waitFor(
      () => importStatus(first!.id) === 'ready' && importStatus(second!.id) === 'ready',
    );
    expect(importStatus(third!.id)).toBe('cancelled');
    expect(manager.retryAll()).toBe(0);
  });

  it('cancels a download, releases what it stored, and can import it again', async () => {
    const { manager } = setup(hanging());
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], false).added[0]!.id;
    await waitFor(() => (storage.stored(id)?.data.byteLength ?? 0) > 0);

    manager.cancel(id);
    await waitFor(() => storage.stored(id) === undefined);
    expect(jobStatus(id)).toBe('cancelled');
    expect(find(id).source?.import).toMatchObject({ status: 'cancelled', storage: null });
    expect(find(id).file).toBeNull();

    server.queue(mediaReply(MP4));
    expect(manager.retry(id)).toBe(true);
    expect(jobStatus(id)).toBe('waiting');
    await waitFor(() => importStatus(id) === 'ready');
    // A cancelled download starts over.
    expect(server.calls[1]!.init.headers).toBeUndefined();
  });

  it('stops the download and deletes stored media when the item is removed', async () => {
    const { manager, controller } = setup(hanging());
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], false).added[0]!.id;
    await waitFor(() => (storage.stored(id)?.data.byteLength ?? 0) > 0);

    controller.removeJob(id);
    await waitFor(() => storage.stored(id) === undefined);
    expect(useAppStore.getState().items).toEqual([]);
  });

  it('cancels downloads when the whole queue is cancelled', async () => {
    const { manager, controller } = setup(hanging());
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], true).added[0]!.id;
    await waitFor(() => (storage.stored(id)?.data.byteLength ?? 0) > 0);

    controller.cancelQueue();
    await waitFor(() => storage.stored(id) === undefined);
    expect(jobStatus(id)).toBe('cancelled');
    expect(queueStatus()).toBe('idle');
  });

  it('releases the media of a transcription that is cancelled', async () => {
    let openWindow: () => void = () => undefined;
    windowGate = new Promise<void>((resolve) => (openWindow = resolve));
    const { manager, controller } = setup(mediaReply(MP4));
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], true).added[0]!.id;
    await waitFor(() => jobStatus(id) === 'transcribing');

    controller.cancelJob(id);
    openWindow();
    await waitFor(() => storage.stored(id) === undefined);
    expect(find(id).file).toBeNull();
    expect(jobStatus(id)).toBe('cancelled');
  });

  it('continues an interrupted download when retried', async () => {
    const { manager } = setup({ ...mediaReply(MP4), failAfter: 5 });
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], false).added[0]!.id;
    await waitFor(() => importStatus(id) === 'failed');

    const failed = find(id);
    expect(failed.job.status).toBe('failed');
    expect(failed.source?.import).toMatchObject({
      error: { code: 'interrupted', retryable: true },
      receivedBytes: 81_920,
      storage: 'opfs',
    });
    const offset = 81_920 - 64 * 1024;
    server.queue({
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(MP4.byteLength - offset),
        'content-range': `bytes ${offset}-${MP4.byteLength - 1}/${MP4.byteLength}`,
      },
      chunks: chunked(MP4.slice(offset)),
    });
    manager.retry(id);
    await waitFor(() => importStatus(id) === 'ready');

    expect(server.calls[1]!.init.headers).toEqual({ Range: `bytes=${offset}-` });
    expect(new Uint8Array(await find(id).file!.arrayBuffer())).toEqual(MP4);
    expect(find(id).source?.import.attempts).toBe(2);
  });

  it('discards what was stored when the link does not lead to media', async () => {
    const page = new TextEncoder().encode(`<!doctype html><html>${' '.repeat(600)}`);
    const { manager } = setup({ headers: { 'content-type': 'text/html' }, chunks: [page] });
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], false).added[0]!.id;
    await waitFor(() => importStatus(id) === 'failed');

    expect(find(id).source?.import.error?.code).toBe('webpage');
    await waitFor(() => storage.stored(id) === undefined);
  });

  it('skips links that are already in the queue', () => {
    const { manager } = setup(hanging());
    manager.importUrls([link('https://media.example.com/a.mp4')], false);
    const again = manager.importUrls(
      [link('https://media.example.com/a.mp4'), link('https://media.example.com/a.mp4#t=10')],
      false,
    );

    expect(again.added).toEqual([]);
    expect(again.duplicates).toHaveLength(2);
    expect(useAppStore.getState().items).toHaveLength(1);
    manager.cancelAll();
  });

  it('imports from a replacement link after the first one expired', async () => {
    const { manager } = setup({ status: 403, chunks: [] }, mediaReply(MP4));
    const id = manager.importUrls(
      [link('https://cdn.example.com/a.mp4?X-Amz-Signature=old&X-Amz-Expires=60')],
      false,
    ).added[0]!.id;
    await waitFor(() => importStatus(id) === 'failed');
    expect(find(id).source?.import.error?.code).toBe('expired');
    expect(find(id).source?.displayUrl).not.toContain('old');

    expect(
      await manager.replaceUrl(id, link('https://cdn.example.com/a.mp4?X-Amz-Signature=new')),
    ).toBe(true);
    await waitFor(() => importStatus(id) === 'ready');
    expect(server.calls[1]!.url).toContain('Signature=new');
    expect(find(id).source?.import.attempts).toBe(2);
  });

  it('leaves a paused queue paused when asked to import and transcribe', async () => {
    let openWindow: () => void = () => undefined;
    windowGate = new Promise<void>((resolve) => (openWindow = resolve));
    const { manager, controller } = setup(mediaReply(MP4));
    useAppStore.setState({ items: [localItem('a')] });
    controller.startQueue();
    await waitFor(() => jobStatus('a') === 'transcribing');
    controller.pauseQueue();
    openWindow();
    await waitFor(() => jobStatus('a') === 'paused');

    const id = manager.importUrls([link('https://media.example.com/b.mp4')], true).added[0]!.id;
    await waitFor(() => importStatus(id) === 'ready');
    expect(queueStatus()).toBe('paused');
    expect(jobStatus(id)).toBe('waiting');
  });

  it('refuses a replacement that is not the recording that was partly transcribed', async () => {
    const shorter = MP4.slice(0, 50_000);
    const { manager } = setup({ status: 404, chunks: [] }, mediaReply(shorter));
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], false).added[0]!.id;
    await waitFor(() => importStatus(id) === 'failed');
    // As if part of it had been transcribed from a copy of a known size.
    useAppStore.getState().updateItem(id, (item) => ({
      ...item,
      size: MP4.byteLength,
      job: { ...item.job, progress: { ...item.job.progress, processedSec: 30 } },
    }));

    await manager.replaceUrl(id, link('https://media.example.com/other.mp4'));
    await waitFor(() => find(id).source?.import.error?.code === 'changed');
    expect(find(id).file).toBeNull();
    await waitFor(() => storage.stored(id) === undefined);
  });

  it('frees media kept for playback when a new download needs the space', async () => {
    const { manager } = setupWith(
      { quota: MP4.byteLength * 1.5 },
      mediaReply(MP4),
      mediaReply(MP4),
      mediaReply(MP4),
    );
    const first = manager.importUrls([link('https://media.example.com/1.mp4')], true).added[0]!;
    await waitFor(() => jobStatus(first.id) === 'completed');
    // Finished, but kept for playback while editing.
    expect(find(first.id).file).not.toBeNull();
    expect(storage.stored(first.id)).toBeDefined();

    const second = manager.importUrls([link('https://media.example.com/2.mp4')], false).added[0]!;
    await waitFor(() => importStatus(second.id) === 'ready');

    expect(storage.stored(first.id)).toBeUndefined();
    expect(find(first.id).file).toBeNull();
    expect(find(first.id).source?.import.storage).toBeNull();
    // The transcript is not touched.
    expect(jobStatus(first.id)).toBe('completed');
    expect(find(first.id).job.segments.length).toBeGreaterThan(0);
    expect(storage.stored(second.id)?.data.byteLength).toBe(MP4.byteLength);
    // Refused before anything was written, then fetched again once space was freed.
    expect(server.calls).toHaveLength(3);
  });

  it('reports a full storage when nothing can be freed', async () => {
    const { manager } = setupWith({ quota: MP4.byteLength / 2 }, mediaReply(MP4));
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], false).added[0]!.id;
    await waitFor(() => importStatus(id) === 'failed');

    expect(find(id).source?.import.error).toMatchObject({ code: 'storage-full', retryable: true });
    expect(find(id).job.error).toContain('not enough browser storage');
    expect(server.calls).toHaveLength(1);
  });

  it('keeps media in memory only until its transcript is finished', async () => {
    const { manager, controller } = setupWith({ syncHandles: false }, mediaReply(MP4));
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], false).added[0]!.id;
    await waitFor(() => importStatus(id) === 'ready');
    expect(find(id).source?.import.storage).toBe('memory');
    expect(find(id).file?.size).toBe(MP4.byteLength);

    controller.startQueue();
    await waitFor(() => jobStatus(id) === 'completed');
    await waitFor(() => find(id).file === null);
    expect(find(id).source?.import).toMatchObject({ status: 'ready', storage: null });
    expect(storage.stored(id)).toBeUndefined();
  });

  it('marks an import whose media cannot be read as imported, with the problem shown', async () => {
    unreadable.add('a.mp4');
    const { manager } = setup(mediaReply(MP4));
    const id = manager.importUrls([link('https://media.example.com/a.mp4')], true).added[0]!.id;

    await waitFor(() => importStatus(id) === 'ready');
    expect(find(id).probe.status).toBe('failed');
    await waitFor(() => queueStatus() === 'idle');
    expect(engine.transcribe).not.toHaveBeenCalled();
  });
});

describe('imports after a reload', () => {
  const METADATA: RemoteMediaMetadata = {
    filename: 'a.mp4',
    contentType: 'video/mp4',
    totalBytes: MP4.byteLength,
    lastModified: null,
    finalDisplayUrl: null,
    container: 'mp4',
  };

  /** A link as the saved queue gives it back after a reload: nothing attached yet. */
  function restoredLink(id: string, state: Partial<ImportState>, extra: Partial<QueueItem> = {}) {
    const item = createRemoteItem(link(`https://media.example.com/${id}.mp4`), false);
    const restored: QueueItem = {
      ...item,
      id,
      name: `${id}.mp4`,
      recovered: true,
      ...extra,
      source: {
        ...item.source!,
        metadata: METADATA,
        importedAt: 1,
        import: { ...item.source!.import, ...state },
      },
    };
    useAppStore.setState({ items: [...useAppStore.getState().items, restored] });
    return id;
  }

  async function storeFile(itemId: string, bytes: Uint8Array) {
    const folder = await storage.root.getDirectoryHandle('transcriber-imports', { create: true });
    const file = await folder.getFileHandle(itemId, { create: true });
    file.data = bytes.slice();
  }

  it('attaches stored media again and checks it before it is used', async () => {
    const { manager } = setup();
    const id = restoredLink(
      'stored',
      { status: 'ready', storage: 'opfs', receivedBytes: MP4.byteLength },
      { size: MP4.byteLength, probe: { status: 'ready', info: info() } },
    );
    await storeFile(id, MP4);
    const statuses: ImportStatus[] = [];
    disconnects.push(
      useAppStore.subscribe((state) => {
        const status = state.items.find((item) => item.id === id)?.source?.import.status;
        if (status && statuses.at(-1) !== status) statuses.push(status);
      }),
    );

    await manager.recover();
    await waitFor(() => importStatus(id) === 'ready' && find(id).probe.status === 'ready');
    expect(statuses).toEqual(['validating', 'ready']);
    expect(new Uint8Array(await find(id).file!.arrayBuffer())).toEqual(MP4);
    expect(find(id).file!.name).toBe('stored.mp4');
    // Nothing was downloaded again.
    expect(server.calls).toHaveLength(0);
  });

  it('explains media that is no longer stored, and imports it again on retry', async () => {
    const { manager } = setup(mediaReply(MP4));
    const kept = restoredLink('memory', { status: 'ready', storage: null });
    const changed = restoredLink(
      'changed',
      { status: 'ready', storage: 'opfs' },
      { size: MP4.byteLength },
    );
    // Not the same media as before: it is not used.
    await storeFile(changed, MP4.slice(0, 1000));

    await manager.recover();
    expect(find(kept).source?.import).toMatchObject({
      status: 'failed',
      storage: null,
      error: { code: 'media-missing', retryable: true },
    });
    expect(find(changed).source?.import.error?.message).toMatch(/no longer stored/);
    expect(storage.stored(changed)).toBeUndefined();

    expect(manager.retry(kept)).toBe(true);
    await waitFor(() => importStatus(kept) === 'ready');
    expect(find(kept).file?.size).toBe(MP4.byteLength);
  });

  it('continues a download that stopped when the page closed from what was stored', async () => {
    const { manager } = setup();
    const id = restoredLink('partial', {
      status: 'interrupted',
      storage: 'opfs',
      receivedBytes: 10,
    });
    await storeFile(id, MP4.slice(0, 81_920));

    await manager.recover();
    expect(find(id).source?.import).toMatchObject({
      status: 'interrupted',
      receivedBytes: 81_920,
      storage: 'opfs',
    });

    const offset = 81_920 - 64 * 1024;
    server.queue({
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(MP4.byteLength - offset),
        'content-range': `bytes ${offset}-${MP4.byteLength - 1}/${MP4.byteLength}`,
      },
      chunks: chunked(MP4.slice(offset)),
    });
    expect(manager.retry(id)).toBe(true);
    await waitFor(() => importStatus(id) === 'ready');
    expect(server.calls[0]!.init.headers).toEqual({ Range: `bytes=${offset}-` });
    expect(new Uint8Array(await find(id).file!.arrayBuffer())).toEqual(MP4);
  });

  it('deletes stored media nothing needs any more', async () => {
    const { manager } = setup();
    const done = restoredLink(
      'done',
      { status: 'ready', storage: 'opfs' },
      { job: { ...createJobState(RECORDING_SEC), status: 'completed' } },
    );
    await storeFile(done, MP4);
    // Left by an item that is in no queue.
    await storeFile('orphan', MP4);

    await manager.recover();
    expect(storage.stored(done)).toBeUndefined();
    expect(storage.stored('orphan')).toBeUndefined();
    expect(find(done).source?.import.storage).toBeNull();
    expect(importStatus(done)).toBe('ready');
  });

  it('leaves stored media of a queue open in another tab alone', async () => {
    const shared = createLocks();
    vi.stubGlobal('navigator', { locks: shared.locks });
    try {
      const { manager } = setup();
      const release = shared.holdElsewhere('transcriber-job-item-elsewhere');
      await storeFile('item-elsewhere', MP4);
      await manager.recover();
      expect(storage.stored('item-elsewhere')).toBeDefined();
      release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not start the import worker when nothing can be stored', async () => {
    const createBackend = vi.fn();
    const manager = new ImportManager({
      queue: new TranscriptionController(),
      createBackend,
      storedMediaMayExist: async () => false,
    });
    await manager.recover();
    expect(createBackend).not.toHaveBeenCalled();
  });
});
