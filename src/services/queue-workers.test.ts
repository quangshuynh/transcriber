import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineWindowResult } from '../engine/whisper-engine';
import type { ReadResult } from '../lib/audio/extraction';
import type { Capabilities } from '../lib/gpu/capabilities';
import type { MediaInfo } from '../lib/media/types';
import { ACTIVE_STATUSES, createJobState } from '../state/job';
import { INITIAL_QUEUE_STATE } from '../state/queue';
import { DEFAULT_SETTINGS } from '../state/settings';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';

/*
 * The queue with the real engine manager, inference client, and worker request protocol. Only
 * the inference worker itself is scripted, so tests can make it misbehave the way a real worker
 * can: answer twice, or answer late for a file the queue has already left behind.
 */

const shared = vi.hoisted(() => {
  interface Request {
    kind: 'request';
    id: string;
    type: string;
    payload: unknown;
    /** The file and window being read when the request was sent. */
    itemName: string;
    startSec: number;
  }
  type Listener = (event: { data: unknown }) => void;

  class ScriptedWorker {
    readonly requests: Request[] = [];
    readonly cancelled: string[] = [];
    terminated = false;
    private readonly listeners: Listener[] = [];
    /** Decides how each request is answered. */
    onRequest: (request: Request) => void = () => undefined;

    addEventListener(type: string, listener: Listener): void {
      if (type === 'message') this.listeners.push(listener);
    }

    postMessage(message: { kind: string; id: string; type?: string; payload?: unknown }): void {
      if (message.kind === 'cancel') {
        this.cancelled.push(message.id);
        return;
      }
      const request: Request = {
        kind: 'request',
        id: message.id,
        type: message.type ?? '',
        payload: message.payload,
        itemName: state.itemName,
        startSec: state.windowStartSec,
      };
      this.requests.push(request);
      this.onRequest(request);
    }

    terminate(): void {
      this.terminated = true;
    }

    respond(id: string, result: unknown): void {
      this.send({ kind: 'response', id, ok: true, result });
    }

    event(requestId: string, type: string, payload: unknown): void {
      this.send({ kind: 'event', requestId, type, payload });
    }

    private send(data: unknown): void {
      for (const listener of this.listeners) listener({ data });
    }
  }

  const state = {
    itemName: '',
    windowStartSec: 0,
    worker: null as ScriptedWorker | null,
    manager: null as unknown,
    ScriptedWorker,
  };
  return state;
});

vi.mock('./extraction-client', () => ({
  ExtractionClient: {
    open: async (file: File, _track: number, options: { startSec: number; endSec?: number }) => ({
      close: () => undefined,
      read: async (start: number, length: number): Promise<ReadResult> => {
        shared.itemName = file.name;
        shared.windowStartSec = start / 16000;
        const end = Math.min((options.endSec ?? 90) * 16000, start + length);
        const pcm = new Float32Array(Math.max(0, end - start)).fill(0.1);
        return {
          start,
          pcm,
          eof: end >= (options.endSec ?? 90) * 16000,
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
    }),
  },
}));

vi.mock('./engine', () => ({
  getEngineManager: () => shared.manager,
  effectiveModelId: () => 'tiny',
}));

const { EngineManager } = await import('./engine-manager');
const { InferenceClient } = await import('./inference-client');
const { TranscriptionController } = await import('./transcription-controller');

type Request = (typeof shared.worker & object)['requests'][number];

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

function item(id: string): QueueItem {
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

function windowResult(windowSec: number, text: string): EngineWindowResult {
  return {
    language: 'en',
    languageProbability: 0.9,
    segments: [{ start: 0.5, end: windowSec - 0.5, text: ` ${text}` }],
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
}

/** What a well-behaved inference worker answers. */
function answer(request: Request): unknown {
  if (request.type === 'load') return { device: 'wasm', reused: false, loadMs: 1, warmUpMs: 0 };
  if (request.type === 'encode-prompt') return [];
  const { pcm } = request.payload as { pcm: Float32Array };
  return windowResult(pcm.length / 16000, `${request.itemName} at ${request.startSec}`);
}

const job = (id: string) => useAppStore.getState().items.find((entry) => entry.id === id)!.job;
const texts = (id: string) => job(id).segments.map((segment) => segment.text);
const transcribes = () => worker.requests.filter((request) => request.type === 'transcribe');

async function waitFor(predicate: () => boolean, timeout = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) {
      const jobs = useAppStore
        .getState()
        .items.map((entry) => `${entry.id}=${entry.job.status}/${entry.job.segments.length}`);
      const sent = worker.requests.map((r) => `${r.type}:${r.itemName}@${r.startSec}`);
      throw new Error(`Timed out (jobs ${jobs.join(' ')}; requests ${sent.join(', ')})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

let worker: InstanceType<typeof shared.ScriptedWorker>;
let maxActive = 0;
const cleanups: (() => void)[] = [];

beforeEach(() => {
  worker = new shared.ScriptedWorker();
  shared.worker = worker;
  shared.manager = new EngineManager(
    () => new InferenceClient(() => worker as unknown as Worker),
    (state) => useAppStore.getState().setEngineState(state),
  );
  useAppStore.setState({
    items: [item('a'), item('b'), item('c')],
    queue: INITIAL_QUEUE_STATE,
    capabilities: CAPS,
    selectedItemId: null,
    settings: { ...DEFAULT_SETTINGS },
  });
  maxActive = 0;
  cleanups.push(
    useAppStore.subscribe((state) => {
      const active = state.items.filter((entry) => ACTIVE_STATUSES.includes(entry.job.status));
      maxActive = Math.max(maxActive, active.length);
    }),
  );
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function startQueue() {
  const controller = new TranscriptionController();
  cleanups.push(controller.connect());
  controller.startQueue();
  return controller;
}

describe('queue with the inference worker', () => {
  it('loads the model once and transcribes every file in turn', async () => {
    worker.onRequest = (request) =>
      queueMicrotask(() => worker.respond(request.id, answer(request)));
    startQueue();
    await waitFor(() => job('c').status === 'completed');
    for (const id of ['a', 'b', 'c']) {
      expect(texts(id)).toEqual([`${id}.mp4 at 0`, `${id}.mp4 at 30`, `${id}.mp4 at 60`]);
    }
    expect(worker.requests.filter((request) => request.type === 'load')).toHaveLength(1);
    expect(transcribes()).toHaveLength(9);
    expect(maxActive).toBe(1);
  });

  it('ignores duplicate completion messages, including ones repeated after the queue moved on', async () => {
    const answered: Request[] = [];
    worker.onRequest = (request) =>
      queueMicrotask(() => {
        // When the next file starts, every earlier window's completion arrives yet again,
        // while that file's first window is still waiting for its answer.
        if (request.type === 'transcribe' && request.startSec === 0) {
          for (const earlier of answered) {
            if (earlier.itemName !== request.itemName) worker.respond(earlier.id, answer(earlier));
          }
        }
        // Every request is answered twice.
        const result = answer(request);
        worker.respond(request.id, result);
        worker.respond(request.id, result);
        answered.push(request);
      });
    startQueue();
    await waitFor(() => job('c').status === 'completed');
    await waitFor(() => useAppStore.getState().queue.status === 'idle');
    for (const id of ['a', 'b', 'c']) {
      expect(job(id).status).toBe('completed');
      expect(texts(id)).toEqual([`${id}.mp4 at 0`, `${id}.mp4 at 30`, `${id}.mp4 at 60`]);
    }
    // No window was sent twice, and no second job ever started alongside the first.
    expect(transcribes()).toHaveLength(9);
    expect(maxActive).toBe(1);
    expect(useAppStore.getState().queue.lastRun).toMatchObject({ completed: 3, failed: 0 });
  });

  it('ignores late messages from a cancelled file while the next one runs', async () => {
    let held: Request | null = null;
    let nextFile: Request | null = null;
    worker.onRequest = (request) => {
      if (request.type === 'transcribe' && request.startSec === 30) {
        // File a's second window never answers in time; file b's waits for the test.
        if (request.itemName === 'a.mp4') held = request;
        if (request.itemName === 'b.mp4') nextFile = request;
        if (request.itemName !== 'c.mp4') return;
      }
      queueMicrotask(() => worker.respond(request.id, answer(request)));
    };
    const partials: string[] = [];
    cleanups.push(
      useAppStore.subscribe((state) => {
        for (const entry of state.items) {
          if (entry.job.partial) partials.push(`${entry.id}: ${entry.job.partial.text}`);
        }
      }),
    );
    const controller = startQueue();
    await waitFor(() => held !== null);
    controller.cancelJob('a');
    // The worker is told to stop that window, and the queue moves on without waiting for it.
    expect(worker.cancelled).toContain(held!.id);
    await waitFor(() => nextFile !== null);
    expect(job('b').status).toBe('transcribing');

    // While file b is being transcribed, file a's window reports progress and finishes, long
    // after it was cancelled.
    worker.event(held!.id, 'partial', { text: 'late words from a' });
    worker.respond(held!.id, answer(held!));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(texts('b')).toEqual(['b.mp4 at 0']);
    worker.respond(nextFile!.id, answer(nextFile!));
    await waitFor(() => job('c').status === 'completed');

    expect(job('a').status).toBe('cancelled');
    expect(texts('a')).toEqual(['a.mp4 at 0']);
    expect(texts('b')).toEqual(['b.mp4 at 0', 'b.mp4 at 30', 'b.mp4 at 60']);
    expect(partials.filter((text) => text.includes('late words'))).toEqual([]);
    expect(maxActive).toBe(1);
  });
});
