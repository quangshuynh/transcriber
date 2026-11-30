import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocks } from '../../tests/helpers/locks';
import type { EngineWindowResult } from '../engine/whisper-engine';
import type { ReadResult } from '../lib/audio/extraction';
import type { Capabilities } from '../lib/gpu/capabilities';
import type { MediaInfo } from '../lib/media/types';
import { createJobState } from '../state/job';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';

// ---- Test doubles for the two workers ------------------------------------------------------

interface FakeExtraction {
  startSec: number;
  endSec: number | undefined;
  closed: boolean;
}
const extractions: FakeExtraction[] = [];
const RECORDING_SEC = 90;

vi.mock('./extraction-client', () => ({
  ExtractionClient: {
    open: vi.fn(
      async (_file: File, _track: number, options: { startSec: number; endSec?: number }) => {
        const record: FakeExtraction = {
          startSec: options.startSec,
          endSec: options.endSec,
          closed: false,
        };
        extractions.push(record);
        return {
          close: () => {
            record.closed = true;
          },
          read: async (start: number, length: number): Promise<ReadResult> => {
            const end = Math.min((options.endSec ?? RECORDING_SEC) * 16000, start + length);
            const pcm = new Float32Array(Math.max(0, end - start)).fill(0.1);
            return {
              start,
              pcm,
              eof: end >= (options.endSec ?? RECORDING_SEC) * 16000,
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
    ),
  },
}));

type TranscribeImpl = (pcm: Float32Array, startSec: number) => Promise<EngineWindowResult>;
let transcribeImpl: TranscribeImpl;
let lastWindowStart = 0;
const engine = {
  ensure: vi.fn(async () => 'wasm' as const),
  encodePrompt: vi.fn(async () => []),
  transcribe: vi.fn(async (pcm: Float32Array) => transcribeImpl(pcm, lastWindowStart)),
};

vi.mock('./engine', () => ({
  getEngineManager: () => engine,
  effectiveModelId: () => 'tiny',
}));

// Track window start times by wrapping reads through the runner's extraction interface.
const { ExtractionClient } = await import('./extraction-client');
const originalOpen = vi.mocked(ExtractionClient.open).getMockImplementation()!;
vi.mocked(ExtractionClient.open).mockImplementation(async (...args) => {
  const client = await originalOpen(...args);
  return {
    ...client,
    read: async (start: number, length: number) => {
      lastWindowStart = start / 16000;
      return client.read(start, length);
    },
  } as never;
});

const { TranscriptionController } = await import('./transcription-controller');
const { persistence } = await import('./persistence');

// ---- Helpers ----------------------------------------------------------------------------------

function result(windowSec: number, text: string): EngineWindowResult {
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

const okEngine: TranscribeImpl = async (pcm, startSec) =>
  result(pcm.length / 16000, `window at ${startSec}`);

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

function job(id: string) {
  const found = useAppStore.getState().items.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`missing ${id}`);
  return found.job;
}

/** Changes what the next opened extraction returns, for files that are partly damaged. */
function nextExtraction(
  read: (
    original: (start: number, length: number) => Promise<ReadResult>,
    start: number,
    length: number,
  ) => Promise<ReadResult>,
) {
  const open = vi.mocked(ExtractionClient.open);
  const openNormally = open.getMockImplementation()!;
  open.mockImplementationOnce(async (...args) => {
    const client = (await openNormally(...args)) as unknown as {
      read: (start: number, length: number) => Promise<ReadResult>;
    };
    return {
      ...client,
      read: (start: number, length: number) =>
        read((from, count) => client.read(from, count), start, length),
    } as never;
  });
}

const finished = (id: string) => !['queued', 'preparing', 'running'].includes(job(id).status);

async function waitFor(predicate: () => boolean, timeout = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  extractions.length = 0;
  transcribeImpl = okEngine;
  engine.transcribe.mockClear();
  useAppStore.setState({ items: [item('a'), item('b')], capabilities: CAPS, selectedItemId: null });
});

describe('TranscriptionController', () => {
  it('processes queued files one after another', async () => {
    const controller = new TranscriptionController();
    controller.start();
    await waitFor(() => job('b').status === 'completed');
    expect(job('a').status).toBe('completed');
    expect(job('a').segments.map((segment) => segment.text)).toEqual([
      'window at 0',
      'window at 30',
      'window at 60',
    ]);
    // File b only started after file a finished, and each run released its worker.
    expect(extractions.map((extraction) => extraction.startSec)).toEqual([0, 0]);
    expect(extractions.every((extraction) => extraction.closed)).toBe(true);
  });

  it('pauses at a window boundary and resumes without repeating work', async () => {
    const controller = new TranscriptionController();
    let windows = 0;
    transcribeImpl = async (pcm, startSec) => {
      windows += 1;
      if (windows === 1) controller.pause('a');
      return okEngine(pcm, startSec);
    };
    useAppStore.setState({ items: [item('a')] });
    controller.start();
    await waitFor(() => job('a').status === 'paused');
    expect(job('a').progress.processedSec).toBe(30);
    expect(job('a').segments).toHaveLength(1);

    controller.resume('a');
    await waitFor(() => job('a').status === 'completed');
    expect(extractions.map((extraction) => extraction.startSec)).toEqual([0, 30]);
    expect(job('a').segments.map((segment) => segment.text)).toEqual([
      'window at 0',
      'window at 30',
      'window at 60',
    ]);
  });

  it('honours a pause requested before the first window starts', async () => {
    const controller = new TranscriptionController();
    // Hold the file open step, the moment the job already shows as running but has no runner.
    let openFile: () => void = () => {};
    const opened = new Promise<void>((resolve) => {
      openFile = resolve;
    });
    const open = vi.mocked(ExtractionClient.open);
    const openNormally = open.getMockImplementation()!;
    open.mockImplementationOnce(async (...args) => {
      await opened;
      return openNormally(...args);
    });
    useAppStore.setState({ items: [item('a')] });
    controller.start();
    await waitFor(() => job('a').status === 'running');
    controller.pause('a');
    expect(job('a').status).toBe('pausing');

    openFile();
    await waitFor(() => job('a').status === 'paused');
    expect(engine.transcribe).not.toHaveBeenCalled();
    expect(job('a').progress.processedSec).toBe(0);

    controller.resume('a');
    await waitFor(() => job('a').status === 'completed');
    expect(job('a').segments).toHaveLength(3);
  });

  it('cancels immediately, releases the worker, and ignores a late result', async () => {
    const controller = new TranscriptionController();
    let release: () => void = () => {};
    transcribeImpl = (pcm, startSec) =>
      new Promise((resolve) => {
        release = () => resolve(result(pcm.length / 16000, `late ${startSec}`));
      });
    useAppStore.setState({ items: [item('a')] });
    controller.start();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    controller.cancel('a');
    expect(job('a').status).toBe('cancelled');
    expect(extractions[0]?.closed).toBe(true);
    // The model answers after the cancellation: nothing may change.
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(job('a').status).toBe('cancelled');
    expect(job('a').segments).toEqual([]);
  });

  it('retries only the failed part and places it in order', async () => {
    const controller = new TranscriptionController();
    transcribeImpl = async (pcm, startSec) => {
      if (startSec === 30)
        throw Object.assign(new Error('bad output'), { code: 'malformed-result' });
      return okEngine(pcm, startSec);
    };
    useAppStore.setState({ items: [item('a')] });
    controller.start();
    await waitFor(() => job('a').status === 'incomplete');
    expect(job('a').gaps).toMatchObject([{ kind: 'failed', start: 30, end: 60 }]);
    expect(job('a').segments.map((segment) => segment.text)).toEqual([
      'window at 0',
      'window at 60',
    ]);

    transcribeImpl = okEngine;
    controller.retryFailed('a');
    await waitFor(() => job('a').status === 'completed');
    expect(extractions.at(-1)).toMatchObject({ startSec: 30, endSec: 60 });
    expect(job('a').gaps).toEqual([]);
    expect(job('a').segments.map((segment) => segment.text)).toEqual([
      'window at 0',
      'window at 30',
      'window at 60',
    ]);
  });

  it('keeps a retried gap until its audio is transcribed, even when paused', async () => {
    const controller = new TranscriptionController();
    const base = createJobState(RECORDING_SEC);
    const failed = item('a');
    failed.job = {
      ...base,
      status: 'incomplete',
      gaps: [{ start: 0, end: 90, kind: 'failed', reason: 'model error' }],
      progress: { ...base.progress, processedSec: 90, totalSec: 90 },
    };
    useAppStore.setState({ items: [failed] });
    let windows = 0;
    transcribeImpl = async (pcm, startSec) => {
      windows += 1;
      if (windows === 1) controller.pause('a');
      return okEngine(pcm, startSec);
    };
    controller.retryFailed('a');
    await waitFor(() => job('a').status === 'paused');
    // One window was transcribed; the rest of the gap is still recorded as missing.
    expect(job('a').segments.map((segment) => segment.text)).toEqual(['window at 0']);
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 90, kind: 'failed' }]);

    transcribeImpl = okEngine;
    controller.resume('a');
    await waitFor(() => job('a').status === 'completed');
    expect(job('a').gaps).toEqual([]);
    expect(job('a').segments.map((segment) => segment.text)).toEqual([
      'window at 0',
      'window at 30',
      'window at 60',
    ]);
  });

  it('keeps the gap when a retry is cancelled', async () => {
    const controller = new TranscriptionController();
    const base = createJobState(RECORDING_SEC);
    const failed = item('a');
    failed.job = {
      ...base,
      status: 'incomplete',
      gaps: [{ start: 30, end: 60, kind: 'failed', reason: 'model error' }],
      progress: { ...base.progress, processedSec: 90, totalSec: 90 },
    };
    useAppStore.setState({ items: [failed] });
    transcribeImpl = () => new Promise(() => undefined);
    controller.retryFailed('a');
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    controller.cancel('a');
    expect(job('a').status).toBe('cancelled');
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60 }]);
  });

  it('does not run a job that another tab has open', async () => {
    const shared = createLocks();
    vi.stubGlobal('navigator', { locks: shared.locks });
    const release = shared.holdElsewhere('transcriber-job-elsewhere');
    // Ids no other test has used: this tab keeps the jobs it has claimed.
    useAppStore.setState({ items: [item('elsewhere'), item('free')] });
    const saveStatus = vi.spyOn(persistence, 'saveStatus');
    try {
      const controller = new TranscriptionController();
      controller.start();
      await waitFor(() => job('free').status === 'completed');
      expect(job('elsewhere').status).toBe('failed');
      expect(job('elsewhere').error).toMatch(/open in another tab/);
      // The other tab's saved copy is not written.
      expect(saveStatus).not.toHaveBeenCalledWith('elsewhere', expect.anything());
      // Only the other file was transcribed.
      expect(engine.transcribe).toHaveBeenCalledTimes(3);
    } finally {
      release();
      vi.unstubAllGlobals();
    }
  });

  it.each(['resume', 'continueJob'] as const)(
    'finishes an interrupted retry of the end of a file without repeating it (%s)',
    async (action) => {
      // Decoding failed from 60 s on, and the retry of that part stopped before its first
      // window: the job is at 60 s with the rest of the file recorded as missing.
      const controller = new TranscriptionController();
      const base = createJobState(RECORDING_SEC);
      const stopped = item('a');
      stopped.job = {
        ...base,
        status: action === 'resume' ? 'paused' : 'cancelled',
        gaps: [{ start: 60, end: 90, kind: 'damaged', reason: 'could not be decoded' }],
        progress: { ...base.progress, processedSec: 60, totalSec: 90 },
      };
      useAppStore.setState({ items: [stopped] });
      controller[action]('a');
      await waitFor(() => finished('a'));
      expect(job('a').status).toBe('completed');
      expect(job('a').gaps).toEqual([]);
      expect(job('a').segments.map((segment) => segment.text)).toEqual(['window at 60']);
    },
  );

  it('keeps one gap when the end of a file still cannot be decoded on retry', async () => {
    const controller = new TranscriptionController();
    const base = createJobState(RECORDING_SEC);
    const failed = item('a');
    failed.job = {
      ...base,
      status: 'incomplete',
      gaps: [{ start: 60, end: 90, kind: 'damaged', reason: 'could not be decoded' }],
      progress: { ...base.progress, processedSec: 60, totalSec: 90 },
    };
    useAppStore.setState({ items: [failed] });
    nextExtraction((read, start, length) => {
      if (start >= 60 * 16000) return Promise.reject(new Error('bad packet'));
      return read(start, length);
    });
    controller.retryFailed('a');
    await waitFor(() => finished('a'));
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toHaveLength(1);
    expect(job('a').gaps).toMatchObject([{ start: 60, end: 90, kind: 'damaged' }]);
  });

  it('records damaged audio once when a resumed run finds it again', async () => {
    // The decoder reads ahead, so damage can be recorded before the job pauses earlier on.
    const controller = new TranscriptionController();
    const base = createJobState(RECORDING_SEC);
    const paused = item('a');
    paused.job = {
      ...base,
      status: 'paused',
      gaps: [{ start: 70, end: 71, kind: 'damaged', reason: 'skipped' }],
      progress: { ...base.progress, processedSec: 30, totalSec: 90 },
    };
    useAppStore.setState({ items: [paused] });
    nextExtraction(async (read, start, length) => ({
      ...(await read(start, length)),
      damagedRanges: [{ startSec: 70, endSec: 71 }],
    }));
    controller.resume('a');
    await waitFor(() => finished('a'));
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toHaveLength(1);
  });

  it('keeps a retried part that fails again recorded as missing', async () => {
    const controller = new TranscriptionController();
    const base = createJobState(RECORDING_SEC);
    const failed = item('a');
    failed.job = {
      ...base,
      status: 'incomplete',
      gaps: [{ start: 30, end: 60, kind: 'failed', reason: 'model error' }],
      progress: { ...base.progress, processedSec: 90, totalSec: 90 },
    };
    useAppStore.setState({ items: [failed] });
    transcribeImpl = async () => {
      throw Object.assign(new Error('bad output'), { code: 'malformed-result' });
    };
    controller.retryFailed('a');
    await waitFor(() => !['queued', 'preparing', 'running'].includes(job('a').status));
    // The failure is reported as a new gap with the same times; it must not be removed with
    // the gap being retried, or the transcript would be called complete with audio missing.
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toHaveLength(1);
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60, kind: 'failed' }]);
  });

  it('keeps only the windows that fail again when a long part is retried', async () => {
    const controller = new TranscriptionController();
    const base = createJobState(RECORDING_SEC);
    const failed = item('a');
    failed.job = {
      ...base,
      status: 'incomplete',
      gaps: [{ start: 0, end: 90, kind: 'failed', reason: 'model error' }],
      progress: { ...base.progress, processedSec: 90, totalSec: 90 },
    };
    useAppStore.setState({ items: [failed] });
    transcribeImpl = async (pcm, startSec) => {
      if (startSec === 30)
        throw Object.assign(new Error('bad output'), { code: 'malformed-result' });
      return okEngine(pcm, startSec);
    };
    controller.retryFailed('a');
    await waitFor(() => !['queued', 'preparing', 'running'].includes(job('a').status));
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toHaveLength(1);
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60, kind: 'failed' }]);
    expect(job('a').segments.map((segment) => segment.text)).toEqual([
      'window at 0',
      'window at 60',
    ]);
  });

  it('does not call a job complete while parts from an earlier run are missing', async () => {
    const controller = new TranscriptionController();
    let paused = false;
    transcribeImpl = async (pcm, startSec) => {
      if (startSec === 30) {
        if (!paused) {
          paused = true;
          controller.pause('a');
        }
        throw Object.assign(new Error('bad output'), { code: 'malformed-result' });
      }
      return okEngine(pcm, startSec);
    };
    useAppStore.setState({ items: [item('a')] });
    controller.start();
    await waitFor(() => job('a').status === 'paused');
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60 }]);
    controller.resume('a');
    await waitFor(() => !['queued', 'preparing', 'running'].includes(job('a').status));
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60 }]);
  });

  it('stores nothing as running when cancelled while the prompt is prepared', async () => {
    const controller = new TranscriptionController();
    const startJob = vi.spyOn(persistence, 'startJob');
    let releasePrompt: () => void = () => undefined;
    engine.encodePrompt.mockImplementationOnce(
      () => new Promise((resolve) => (releasePrompt = () => resolve([]))),
    );
    useAppStore.setState({ items: [item('a')] });
    controller.start();
    await waitFor(() => engine.encodePrompt.mock.calls.length > 0);
    controller.cancel('a');
    releasePrompt();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(job('a').status).toBe('cancelled');
    expect(startJob).not.toHaveBeenCalled();
    startJob.mockRestore();
  });

  it('starts over from a clean state', async () => {
    const controller = new TranscriptionController();
    useAppStore.setState({ items: [item('a')] });
    controller.start();
    await waitFor(() => job('a').status === 'completed');
    controller.reset('a');
    expect(job('a').status).toBe('idle');
    expect(job('a').segments).toEqual([]);
    expect(job('a').progress.processedSec).toBe(0);
  });

  it('clears the queue after stopping running work', async () => {
    const controller = new TranscriptionController();
    transcribeImpl = () => new Promise(() => {});
    controller.start();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    controller.clearQueue();
    expect(useAppStore.getState().items).toEqual([]);
    expect(extractions[0]?.closed).toBe(true);
  });
});
