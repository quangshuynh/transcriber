import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineWindowResult } from '../engine/whisper-engine';
import type { ReadResult } from '../lib/audio/extraction';
import type { Capabilities } from '../lib/gpu/capabilities';
import type { MediaInfo } from '../lib/media/types';
import { clearHistory, loadJob, loadJobs } from '../lib/storage/jobs-repo';
import { nextJob } from '../state/selectors';
import { createJobState } from '../state/job';
import { INITIAL_QUEUE_STATE } from '../state/queue';
import { DEFAULT_SETTINGS } from '../state/settings';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';

/*
 * Reloading the page in the middle of a queue: the real controller and real storage
 * (IndexedDB), with the model and audio decoding replaced. A "reload" drops everything in
 * memory while the old page's work stops where it is, then restores the queue from storage.
 */

const opened: { name: string; startSec: number }[] = [];
let hold: ((name: string, startSec: number) => Promise<void>) | null = null;
let windowStart = 0;

vi.mock('./extraction-client', () => ({
  ExtractionClient: {
    open: async (file: File, _track: number, options: { startSec: number }) => {
      opened.push({ name: file.name, startSec: options.startSec });
      return {
        close: () => undefined,
        read: async (start: number, length: number): Promise<ReadResult> => {
          windowStart = start / 16000;
          const end = Math.min(90 * 16000, start + length);
          const pcm = new Float32Array(Math.max(0, end - start)).fill(0.1);
          return {
            start,
            pcm,
            eof: end >= 90 * 16000,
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
    },
  },
}));

let currentFile = '';
const engine = {
  ensure: async () => 'wasm' as const,
  needsLoad: () => false,
  encodePrompt: async () => [],
  device: 'wasm' as const,
  transcribe: async (pcm: Float32Array): Promise<EngineWindowResult> => {
    const startSec = windowStart;
    const name = currentFile;
    if (hold) await hold(name, startSec);
    const windowSec = pcm.length / 16000;
    return {
      language: 'en',
      languageProbability: 0.9,
      segments: [{ start: 0.5, end: windowSec - 0.5, text: ` ${name} at ${startSec}` }],
      advanceSec: windowSec,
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
  },
};

vi.mock('./engine', () => ({
  getEngineManager: () => engine,
  effectiveModelId: () => 'tiny',
}));

const { ExtractionClient } = await import('./extraction-client');
const originalOpen = ExtractionClient.open;
ExtractionClient.open = (async (file: File, ...rest: unknown[]) => {
  currentFile = file.name;
  return (originalOpen as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
}) as typeof ExtractionClient.open;

const { TranscriptionController } = await import('./transcription-controller');
const { getDb, persistence } = await import('./persistence');

const CAPS = {
  webgpu: { available: false, reason: 'none', shaderF16: false, isFallbackAdapter: false },
  cpuThreads: 1,
} as unknown as Capabilities;

function info(): MediaInfo {
  return {
    container: 'mp4',
    containerName: 'MP4',
    mimeType: 'video/mp4',
    durationSec: 90,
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
        durationSec: 90,
      },
    ],
    defaultAudioTrackId: 1,
    encrypted: false,
    truncatedAtSec: null,
  };
}

const files = new Map<string, File>();

function item(id: string): QueueItem {
  const file = new File([`recording ${id}`], `${id}.mp4`, { type: 'video/mp4', lastModified: 7 });
  files.set(id, file);
  return {
    id,
    file,
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    mimeType: file.type,
    kind: 'video',
    addedAt: 0,
    probe: { status: 'ready', info: info() },
    selectedTrackId: 1,
    job: createJobState(),
  };
}

const job = (id: string) => useAppStore.getState().items.find((entry) => entry.id === id)!.job;
const texts = (id: string) => job(id).segments.map((segment) => segment.text);

async function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) {
      const jobs = useAppStore.getState().items.map((entry) => `${entry.id}=${entry.job.status}`);
      throw new Error(`Timed out (${jobs.join(' ')})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Waits until exactly these jobs are stored as part of the queue. */
async function stored(ids: string[]): Promise<void> {
  const db = (await getDb())!;
  const started = Date.now();
  for (;;) {
    const queued = (await loadJobs(db))
      .filter((record) => typeof record.queueIndex === 'number')
      .map((record) => record.id)
      .sort();
    if (JSON.stringify(queued) === JSON.stringify(ids)) return;
    if (Date.now() - started > 3000) throw new Error(`The stored queue is ${queued.join(', ')}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const connections: (() => void)[] = [];

/** Opens "the page": a controller and the stored queue, connected to the store. */
function openPage() {
  const controller = new TranscriptionController();
  connections.push(controller.connect(), persistence.connectQueue());
  return controller;
}

/** Closes the page abruptly and opens it again: memory is lost, storage is kept. */
async function reload(): Promise<QueueItem[]> {
  for (const disconnect of connections.splice(0)) disconnect();
  // Let the last saves of the old page finish, as they would before it unloads.
  await new Promise((resolve) => setTimeout(resolve, 50));
  useAppStore.setState({ items: [], queue: INITIAL_QUEUE_STATE, selectedItemId: null });
  const restored = await persistence.restoreQueue();
  useAppStore.getState().restoreItems(restored);
  return restored;
}

beforeEach(async () => {
  opened.length = 0;
  hold = null;
  const db = await getDb();
  await clearHistory(db!);
  useAppStore.setState({
    items: [],
    queue: INITIAL_QUEUE_STATE,
    capabilities: CAPS,
    selectedItemId: null,
    settings: { ...DEFAULT_SETTINGS, persistHistory: true },
  });
});

afterEach(() => {
  for (const disconnect of connections.splice(0)) disconnect();
});

describe('reloading the page', () => {
  it('keeps completed transcripts completed after a reload', async () => {
    useAppStore.setState({ items: [item('r1'), item('r2')] });
    openPage().startQueue();
    await waitFor(() => useAppStore.getState().queue.status === 'idle');

    const restored = await reload();
    expect(restored.map((entry) => `${entry.id}:${entry.job.status}`)).toEqual([
      'r1:completed',
      'r2:completed',
    ]);
    expect(texts('r1')).toEqual(['r1.mp4 at 0', 'r1.mp4 at 30', 'r1.mp4 at 60']);
    expect(texts('r2')).toEqual(['r2.mp4 at 0', 'r2.mp4 at 30', 'r2.mp4 at 60']);
    // Nothing is left to do, so starting the queue transcribes nothing again.
    expect(nextJob(useAppStore.getState().items)).toBeNull();
    const before = opened.length;
    openPage().startQueue();
    expect(useAppStore.getState().queue.status).toBe('idle');
    expect(opened.length).toBe(before);
  });

  it('continues the interrupted file from its checkpoint, then the waiting ones', async () => {
    useAppStore.setState({ items: [item('s1'), item('s2'), item('s3')] });
    let stuck = false;
    // The page closes while s2's second window is being transcribed.
    hold = (name, startSec) =>
      name === 's2.mp4' && startSec === 30
        ? new Promise(() => {
            stuck = true;
          })
        : Promise.resolve();
    openPage().startQueue();
    await waitFor(() => stuck);

    const restored = await reload();
    expect(restored.map((entry) => `${entry.id}:${entry.job.status}`)).toEqual([
      's1:completed',
      's2:interrupted',
      's3:waiting',
    ]);
    expect(job('s2').progress.processedSec).toBe(30);
    expect(texts('s2')).toEqual(['s2.mp4 at 0']);
    expect(texts('s1')).toHaveLength(3);
    expect((await loadJob((await getDb())!, 's2'))?.status).toBe('interrupted');

    // The original files are selected again; the queue continues where it stopped.
    hold = null;
    for (const id of ['s2', 's3']) useAppStore.getState().attachFile(id, files.get(id)!);
    openPage().startQueue();
    await waitFor(() => job('s3').status === 'completed');
    expect(job('s2').status).toBe('completed');
    expect(texts('s2')).toEqual(['s2.mp4 at 0', 's2.mp4 at 30', 's2.mp4 at 60']);
    expect(opened.slice(-2)).toEqual([
      { name: 's2.mp4', startSec: 30 },
      { name: 's3.mp4', startSec: 0 },
    ]);
    // The completed file was not transcribed again.
    expect(opened.filter((entry) => entry.name === 's1.mp4')).toHaveLength(1);
  });

  it('keeps the order of the waiting files and forgets files taken out', async () => {
    useAppStore.setState({ items: [item('t1'), item('t2'), item('t3'), item('t4')] });
    const controller = openPage();
    await stored(['t1', 't2', 't3', 't4']);
    controller.removeJob('t2');
    await stored(['t1', 't3', 't4']);
    const restored = await reload();
    expect(restored.map((entry) => `${entry.id}:${entry.job.status}`)).toEqual([
      't1:waiting',
      't3:waiting',
      't4:waiting',
    ]);
    expect(await loadJob((await getDb())!, 't2')).toBeUndefined();
  });
});
