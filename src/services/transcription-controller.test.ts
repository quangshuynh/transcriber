import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocks } from '../../tests/helpers/locks';
import type { EngineWindowResult } from '../engine/whisper-engine';
import type { ReadResult } from '../lib/audio/extraction';
import type { Capabilities } from '../lib/gpu/capabilities';
import type { MediaInfo } from '../lib/media/types';
import { ACTIVE_STATUSES, createJobState, type JobStatus } from '../state/job';
import { INITIAL_QUEUE_STATE } from '../state/queue';
import { DEFAULT_SETTINGS } from '../state/settings';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';

// ---- Test doubles for the two workers ------------------------------------------------------

interface FakeExtraction {
  itemName: string;
  startSec: number;
  endSec: number | undefined;
  closed: boolean;
}
const extractions: FakeExtraction[] = [];
const RECORDING_SEC = 90;

vi.mock('./extraction-client', () => ({
  ExtractionClient: {
    open: vi.fn(
      async (file: File, _track: number, options: { startSec: number; endSec?: number }) => {
        const record: FakeExtraction = {
          itemName: file.name,
          startSec: options.startSec,
          endSec: options.endSec,
          closed: false,
        };
        extractions.push(record);
        const totalSec = durations.get(file.name) ?? RECORDING_SEC;
        return {
          close: () => {
            record.closed = true;
          },
          read: async (start: number, length: number): Promise<ReadResult> => {
            const end = Math.min((options.endSec ?? totalSec) * 16000, start + length);
            const pcm = new Float32Array(Math.max(0, end - start)).fill(0.1);
            return {
              start,
              pcm,
              eof: end >= (options.endSec ?? totalSec) * 16000,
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

/** Recording length per file name; files not listed are RECORDING_SEC long. */
const durations = new Map<string, number>();

type TranscribeImpl = (pcm: Float32Array, startSec: number) => Promise<EngineWindowResult>;
let transcribeImpl: TranscribeImpl;
let lastWindowStart = 0;
const engine = {
  ensure: vi.fn(async () => 'wasm' as const),
  needsLoad: vi.fn(() => false),
  encodePrompt: vi.fn(async () => []),
  transcribe: vi.fn(async (pcm: Float32Array, _options: { language: string | null }) =>
    transcribeImpl(pcm, lastWindowStart),
  ),
  device: 'wasm' as const,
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

function info(durationSec = RECORDING_SEC): MediaInfo {
  return {
    container: 'mp4',
    containerName: 'MP4',
    mimeType: 'video/mp4',
    durationSec,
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
        durationSec,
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
    probe: { status: 'ready', info: info(durations.get(`${id}.mp4`) ?? RECORDING_SEC) },
    selectedTrackId: 1,
    job: createJobState(),
  };
}

function job(id: string) {
  const found = useAppStore.getState().items.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`missing ${id}`);
  return found.job;
}

const texts = (id: string) => job(id).segments.map((segment) => segment.text);
const queueStatus = () => useAppStore.getState().queue.status;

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

const finished = (id: string) =>
  !(['waiting', ...ACTIVE_STATUSES] as JobStatus[]).includes(job(id).status);

async function waitFor(predicate: () => boolean, timeout = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) {
      const statuses = useAppStore
        .getState()
        .items.map((entry) => `${entry.id}=${entry.job.status}`)
        .join(' ');
      throw new Error(`Timed out waiting for condition (${statuses}, queue ${queueStatus()})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

/** A gate the fake model waits at, so a test can act while a window is being transcribed. */
function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const disconnects: (() => void)[] = [];

/** A controller connected to the store, as the app runs it. */
function controller() {
  const instance = new TranscriptionController();
  disconnects.push(instance.connect());
  return instance;
}

/** Records the largest number of jobs that were active at the same time. */
function watchConcurrency() {
  let max = 0;
  const unsubscribe = useAppStore.subscribe((state) => {
    const active = state.items.filter((entry) => ACTIVE_STATUSES.includes(entry.job.status));
    max = Math.max(max, active.length);
  });
  disconnects.push(unsubscribe);
  return () => max;
}

beforeEach(() => {
  extractions.length = 0;
  durations.clear();
  transcribeImpl = okEngine;
  engine.transcribe.mockClear();
  engine.ensure.mockClear();
  useAppStore.setState({
    items: [item('a'), item('b')],
    queue: INITIAL_QUEUE_STATE,
    capabilities: CAPS,
    selectedItemId: null,
    settings: { ...DEFAULT_SETTINGS },
  });
});

afterEach(() => {
  for (const disconnect of disconnects.splice(0)) disconnect();
});

// ---- The queue --------------------------------------------------------------------------------

describe('queue', () => {
  it('transcribes three files one after another without further action', async () => {
    const maxActive = watchConcurrency();
    useAppStore.setState({ items: [item('a'), item('b'), item('c')] });
    controller().startQueue();
    await waitFor(() => job('c').status === 'completed');
    for (const id of ['a', 'b', 'c']) {
      expect(job(id).status).toBe('completed');
      expect(texts(id)).toEqual(['window at 0', 'window at 30', 'window at 60']);
    }
    expect(maxActive()).toBe(1);
    // Each file was read once, in order, and every extraction worker was released.
    expect(extractions.map((extraction) => extraction.itemName)).toEqual([
      'a.mp4',
      'b.mp4',
      'c.mp4',
    ]);
    expect(extractions.every((extraction) => extraction.closed)).toBe(true);
    await waitFor(() => queueStatus() === 'idle');
  });

  it('starts the next file only once the previous one is completed', async () => {
    const atStart: Record<string, string> = {};
    const open = vi.mocked(ExtractionClient.open);
    const openNormally = open.getMockImplementation()!;
    open.mockImplementation(async (file, ...rest) => {
      if (file.name === 'b.mp4') atStart.a = `${job('a').status}:${texts('a').length}`;
      return openNormally(file, ...rest);
    });
    try {
      controller().startQueue();
      await waitFor(() => job('b').status === 'completed');
      expect(atStart.a).toBe('completed:3');
    } finally {
      open.mockImplementation(openNormally);
    }
  });

  it('starts a file added while another file is transcribing', async () => {
    const window = gate();
    transcribeImpl = async (pcm, startSec) => {
      await window.opened;
      return okEngine(pcm, startSec);
    };
    useAppStore.setState({ items: [item('a')] });
    controller().startQueue();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    useAppStore.setState((state) => ({ items: [...state.items, item('b')] }));
    window.open();
    await waitFor(() => job('b').status === 'completed');
    expect(job('a').status).toBe('completed');
    expect(texts('b')).toHaveLength(3);
  });

  it('starts a file whose inspection finishes after the queue started', async () => {
    const pending = { ...item('b'), probe: { status: 'pending' as const } };
    useAppStore.setState({ items: [item('a'), pending] });
    controller().startQueue();
    await waitFor(() => job('a').status === 'completed');
    // The queue waits for the file being checked instead of finishing without it.
    expect(queueStatus()).toBe('running');
    useAppStore.getState().setProbeResult('b', { ok: true, info: info() });
    await waitFor(() => job('b').status === 'completed');
    expect(texts('b')).toHaveLength(3);
  });

  it('finishes once nothing is left, and leaves files added later for the next run', async () => {
    controller().startQueue();
    await waitFor(() => queueStatus() === 'idle');
    expect(job('a').status).toBe('completed');
    expect(job('b').status).toBe('completed');
    expect(useAppStore.getState().queue.lastRun).toMatchObject({ completed: 2, failed: 0 });

    useAppStore.setState((state) => ({ items: [...state.items, item('c')] }));
    await tick();
    expect(job('c').status).toBe('waiting');
    expect(engine.transcribe).toHaveBeenCalledTimes(6);
  });

  it('runs only one file at a time when asked to start repeatedly', async () => {
    const maxActive = watchConcurrency();
    const instance = controller();
    instance.startQueue();
    instance.startQueue();
    instance.resumeQueue();
    await waitFor(() => job('b').status === 'completed');
    expect(maxActive()).toBe(1);
    expect(engine.transcribe).toHaveBeenCalledTimes(6);
  });

  it('asks for the same model for every file, so the loaded one is reused', async () => {
    controller().startQueue();
    await waitFor(() => job('b').status === 'completed');
    expect(engine.ensure.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      'tiny',
      'tiny',
    ]);
  });

  it('saves a finished transcript before it counts as completed and the next file starts', async () => {
    const saving = gate();
    const order: string[] = [];
    const finishJob = vi.spyOn(persistence, 'finishJob').mockImplementation(async (id, saved) => {
      order.push(`save ${id} as ${saved.status} with ${saved.segments.length} segments`);
      if (id === 'a') await saving.opened;
      return 'saved';
    });
    const open = vi.mocked(ExtractionClient.open);
    const openNormally = open.getMockImplementation()!;
    open.mockImplementation(async (file, ...rest) => {
      order.push(`open ${file.name}`);
      return openNormally(file, ...rest);
    });
    try {
      controller().startQueue();
      await waitFor(() => order.includes('save a as completed with 3 segments'));
      // Until the transcript is stored, the file is finalizing and nothing else starts.
      await tick();
      expect(job('a').status).toBe('finalizing');
      expect(job('b').status).toBe('waiting');
      saving.open();
      await waitFor(() => job('b').status === 'completed');
      expect(order).toEqual([
        'open a.mp4',
        'save a as completed with 3 segments',
        'open b.mp4',
        'save b as completed with 3 segments',
      ]);
    } finally {
      finishJob.mockRestore();
      open.mockImplementation(openNormally);
    }
  });

  it('keeps going when a transcript cannot be finalized, and keeps its text', async () => {
    const finishJob = vi.spyOn(persistence, 'finishJob').mockImplementation(async (id) => {
      if (id === 'a') throw new Error('The transcript could not be assembled.');
      return 'saved';
    });
    try {
      controller().startQueue();
      await waitFor(() => job('b').status === 'completed');
      expect(job('a')).toMatchObject({
        status: 'failed',
        error: 'The transcript could not be assembled.',
      });
      expect(texts('a')).toEqual(['window at 0', 'window at 30', 'window at 60']);
    } finally {
      finishJob.mockRestore();
    }
  });

  it('marks a transcript that could not be saved, and still moves on', async () => {
    useAppStore.getState().updateSettings({ persistHistory: true });
    const spies = [
      vi.spyOn(persistence, 'startJob').mockResolvedValue('saved'),
      vi.spyOn(persistence, 'saveWindow').mockResolvedValue('saved'),
      vi
        .spyOn(persistence, 'finishJob')
        .mockImplementation(async (id) => (id === 'a' ? 'failed' : 'saved')),
    ];
    try {
      controller().startQueue();
      await waitFor(() => job('b').status === 'completed');
      expect(job('a').status).toBe('completed');
      expect(job('a').saveError).toMatch(/not saved in this browser/);
      expect(job('b').saveError).toBeNull();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('marks a file whose progress could not be saved while it was transcribed', async () => {
    useAppStore.getState().updateSettings({ persistHistory: true });
    const spies = [
      vi.spyOn(persistence, 'startJob').mockResolvedValue('saved'),
      vi
        .spyOn(persistence, 'saveWindow')
        .mockImplementation(async (id, _segments, current) =>
          id === 'a' && current.progress.processedSec === 60 ? 'failed' : 'saved',
        ),
      vi.spyOn(persistence, 'finishJob').mockResolvedValue('saved'),
    ];
    try {
      controller().startQueue();
      await waitFor(() => job('b').status === 'completed');
      // A later successful save does not mean the earlier part was stored.
      expect(job('a').saveError).toMatch(/not saved in this browser/);
      expect(job('b').saveError).toBeNull();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('moves on when a file fails halfway through, and retries just the part that failed', async () => {
    const instance = controller();
    let recovered = false;
    // From the middle of file a on, the model fails every time.
    transcribeImpl = async (pcm, startSec) => {
      if (extractions.at(-1)?.itemName === 'a.mp4' && startSec >= 30 && !recovered) {
        throw Object.assign(new Error('The model crashed.'), { code: 'malformed-result' });
      }
      return okEngine(pcm, startSec);
    };
    instance.startQueue();
    await waitFor(() => job('b').status === 'completed');
    expect(job('a').status).toBe('incomplete');
    expect(texts('a')).toEqual(['window at 0']);
    expect(job('a').gaps).toMatchObject([
      { start: 30, end: 60, kind: 'failed' },
      { start: 60, end: 90, kind: 'failed' },
    ]);
    expect(texts('b')).toHaveLength(3);

    recovered = true;
    instance.retryJob('a');
    await waitFor(() => job('a').status === 'completed');
    expect(texts('a')).toEqual(['window at 0', 'window at 30', 'window at 60']);
    // Only the missing part was transcribed again.
    expect(extractions.slice(2).map((extraction) => extraction.startSec)).toEqual([30, 60]);
  });

  it('keeps going after a file fails', async () => {
    useAppStore.setState({ items: [item('a'), item('b'), item('c')] });
    engine.ensure.mockImplementationOnce(async () => {
      throw new Error('The model could not be loaded.');
    });
    controller().startQueue();
    await waitFor(() => job('c').status === 'completed');
    expect(job('a')).toMatchObject({ status: 'failed', error: 'The model could not be loaded.' });
    expect(job('b').status).toBe('completed');
    expect(useAppStore.getState().queue.lastRun).toMatchObject({ completed: 2, failed: 1 });
  });
});

// ---- Pausing and cancelling ------------------------------------------------------------------

describe('pause and cancel', () => {
  it('pauses the queue at a window boundary and continues the same file on resume', async () => {
    const instance = controller();
    let windows = 0;
    transcribeImpl = async (pcm, startSec) => {
      windows += 1;
      if (windows === 1) instance.pauseQueue();
      return okEngine(pcm, startSec);
    };
    instance.startQueue();
    await waitFor(() => job('a').status === 'paused');
    expect(job('a').progress.processedSec).toBe(30);
    expect(texts('a')).toHaveLength(1);
    // No other file starts while the queue is paused.
    await tick();
    expect(job('b').status).toBe('waiting');
    expect(queueStatus()).toBe('paused');

    instance.resumeQueue();
    await waitFor(() => job('b').status === 'completed');
    expect(extractions.map((extraction) => [extraction.itemName, extraction.startSec])).toEqual([
      ['a.mp4', 0],
      ['a.mp4', 30],
      ['b.mp4', 0],
    ]);
    expect(texts('a')).toEqual(['window at 0', 'window at 30', 'window at 60']);
  });

  it('honours a pause requested before the first window starts', async () => {
    const instance = controller();
    // Hold the file open step, the moment the job is under way but has no window runner yet.
    const opening = gate();
    const open = vi.mocked(ExtractionClient.open);
    const openNormally = open.getMockImplementation()!;
    open.mockImplementationOnce(async (...args) => {
      await opening.opened;
      return openNormally(...args);
    });
    useAppStore.setState({ items: [item('a')] });
    instance.startQueue();
    await waitFor(() => job('a').status === 'transcribing');
    instance.pauseQueue();
    expect(job('a').status).toBe('pausing');

    opening.open();
    await waitFor(() => job('a').status === 'paused');
    expect(engine.transcribe).not.toHaveBeenCalled();
    expect(job('a').progress.processedSec).toBe(0);

    instance.resumeQueue();
    await waitFor(() => job('a').status === 'completed');
    expect(texts('a')).toHaveLength(3);
  });

  it('continues a job with the options it started with', async () => {
    const instance = controller();
    useAppStore.getState().updateSettings({ language: 'en' });
    let windows = 0;
    transcribeImpl = async (pcm, startSec) => {
      windows += 1;
      if (windows === 1) instance.pauseQueue();
      return okEngine(pcm, startSec);
    };
    useAppStore.setState({ items: [item('a')] });
    instance.startQueue();
    await waitFor(() => job('a').status === 'paused');
    useAppStore.getState().updateSettings({ language: 'de' });
    instance.resumeQueue();
    await waitFor(() => job('a').status === 'completed');
    expect(engine.transcribe.mock.calls.map((call) => call[1].language)).toEqual([
      'en',
      'en',
      'en',
    ]);
    expect(job('a').settings).toMatchObject({ modelId: 'tiny', language: 'en' });
  });

  it('cancels the file being transcribed and moves on to the next one', async () => {
    const instance = controller();
    const window = gate();
    transcribeImpl = async (pcm, startSec) => {
      if (lastWindowStart === 0 && !extractions.some((entry) => entry.itemName === 'b.mp4')) {
        await window.opened;
      }
      return okEngine(pcm, startSec);
    };
    instance.startQueue();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    instance.cancelJob('a');
    expect(job('a').status).toBe('cancelled');
    expect(extractions[0]?.closed).toBe(true);
    await waitFor(() => job('b').status === 'completed');
    // The model answers after the cancellation: nothing about the cancelled file changes.
    window.open();
    await tick();
    expect(job('a').status).toBe('cancelled');
    expect(job('a').segments).toEqual([]);
    expect(texts('b')).toEqual(['window at 0', 'window at 30', 'window at 60']);
  });

  it('cancels a waiting file without touching the one being transcribed', async () => {
    const instance = controller();
    const window = gate();
    transcribeImpl = async (pcm, startSec) => {
      await window.opened;
      return okEngine(pcm, startSec);
    };
    instance.startQueue();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    instance.cancelJob('b');
    expect(job('b').status).toBe('cancelled');
    window.open();
    await waitFor(() => job('a').status === 'completed');
    await waitFor(() => queueStatus() === 'idle');
    expect(extractions.map((extraction) => extraction.itemName)).toEqual(['a.mp4']);
  });

  it('stores nothing as running when cancelled while the prompt is prepared', async () => {
    const instance = controller();
    const startJob = vi.spyOn(persistence, 'startJob');
    let releasePrompt: () => void = () => undefined;
    engine.encodePrompt.mockImplementationOnce(
      () => new Promise((resolve) => (releasePrompt = () => resolve([]))),
    );
    useAppStore.setState({ items: [item('a')] });
    instance.startQueue();
    await waitFor(() => engine.encodePrompt.mock.calls.length > 0);
    instance.cancelJob('a');
    releasePrompt();
    await tick();
    expect(job('a').status).toBe('cancelled');
    expect(startJob).not.toHaveBeenCalled();
    startJob.mockRestore();
  });

  it('does not run a job that another tab has open', async () => {
    const shared = createLocks();
    vi.stubGlobal('navigator', { locks: shared.locks });
    const release = shared.holdElsewhere('transcriber-job-elsewhere');
    // Ids no other test has used: this tab keeps the jobs it has claimed.
    useAppStore.setState({ items: [item('elsewhere'), item('free')] });
    const saveStatus = vi.spyOn(persistence, 'saveStatus');
    try {
      controller().startQueue();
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
});

// ---- Stopping, cancelling the queue, and removing files ----------------------------------------

describe('stop, cancel all, and remove', () => {
  /** Holds every window of file a until released; other files run normally. */
  function holdFirstFile() {
    const window = gate();
    transcribeImpl = async (pcm, startSec) => {
      if (extractions.at(-1)?.itemName === 'a.mp4') await window.opened;
      return okEngine(pcm, startSec);
    };
    return window;
  }

  it('stops after the current file and leaves the rest waiting', async () => {
    useAppStore.setState({ items: [item('a'), item('b'), item('c')] });
    const instance = controller();
    const window = holdFirstFile();
    instance.startQueue();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    instance.stopAfterCurrent();
    expect(queueStatus()).toBe('stopping');
    window.open();
    await waitFor(() => queueStatus() === 'idle');
    expect(job('a').status).toBe('completed');
    expect(job('b').status).toBe('waiting');
    expect(job('c').status).toBe('waiting');
    expect(extractions.map((extraction) => extraction.itemName)).toEqual(['a.mp4']);

    // Starting again picks up where the queue stopped.
    instance.startQueue();
    await waitFor(() => job('c').status === 'completed');
    expect(job('b').status).toBe('completed');
  });

  it('keeps going when asked to continue before the current file ends', async () => {
    const instance = controller();
    const window = holdFirstFile();
    instance.startQueue();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    instance.stopAfterCurrent();
    instance.resumeQueue();
    window.open();
    await waitFor(() => job('b').status === 'completed');
    expect(queueStatus()).toBe('idle');
  });

  it('stops at once when no file is being transcribed', async () => {
    const pending = { ...item('a'), probe: { status: 'pending' as const } };
    useAppStore.setState({ items: [pending] });
    const instance = controller();
    instance.startQueue();
    expect(queueStatus()).toBe('running');
    instance.stopAfterCurrent();
    expect(queueStatus()).toBe('idle');
    useAppStore.getState().setProbeResult('a', { ok: true, info: info() });
    await tick();
    expect(job('a').status).toBe('waiting');
  });

  it('cancels the whole queue but keeps what is done', async () => {
    useAppStore.setState({ items: [item('done'), item('a'), item('b')] });
    const instance = controller();
    const window = gate();
    transcribeImpl = async (pcm, startSec) => {
      if (extractions.at(-1)?.itemName === 'a.mp4' && startSec === 30) await window.opened;
      return okEngine(pcm, startSec);
    };
    instance.startQueue();
    await waitFor(() => texts('a').length === 1);
    instance.cancelQueue();
    expect(queueStatus()).toBe('idle');
    expect(job('done').status).toBe('completed');
    expect(job('a').status).toBe('cancelled');
    expect(job('b').status).toBe('cancelled');
    // The text of the file that was interrupted is kept.
    expect(texts('a')).toEqual(['window at 0']);
    window.open();
    await tick();
    expect(job('a').status).toBe('cancelled');
    expect(texts('done')).toHaveLength(3);
    expect(extractions.map((extraction) => extraction.itemName)).toEqual(['done.mp4', 'a.mp4']);
  });

  it('removes a waiting file so it is never transcribed', async () => {
    useAppStore.setState({ items: [item('a'), item('b'), item('c')] });
    const instance = controller();
    const window = holdFirstFile();
    instance.startQueue();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    instance.removeJob('b');
    window.open();
    await waitFor(() => job('c').status === 'completed');
    expect(useAppStore.getState().items.map((entry) => entry.id)).toEqual(['a', 'c']);
    expect(extractions.map((extraction) => extraction.itemName)).toEqual(['a.mp4', 'c.mp4']);
  });

  it('does not remove the file that is being transcribed', async () => {
    const instance = controller();
    const window = holdFirstFile();
    instance.startQueue();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    instance.removeJob('a');
    expect(job('a').status).toBe('transcribing');
    window.open();
    await waitFor(() => job('a').status === 'completed');
  });

  it('removes only completed files', async () => {
    useAppStore.setState({ items: [item('a'), item('b'), item('c')] });
    engine.ensure.mockImplementationOnce(async () => {
      throw new Error('The model could not be loaded.');
    });
    const instance = controller();
    instance.startQueue();
    await waitFor(() => queueStatus() === 'idle');
    useAppStore.setState((state) => ({ items: [...state.items, item('d')] }));
    instance.removeCompleted();
    expect(useAppStore.getState().items.map((entry) => `${entry.id}:${entry.job.status}`)).toEqual([
      'a:failed',
      'd:waiting',
    ]);
  });
});

// ---- Retrying ---------------------------------------------------------------------------------

describe('retry', () => {
  it('retries only the failed part and places it in order', async () => {
    const instance = controller();
    transcribeImpl = async (pcm, startSec) => {
      if (startSec === 30)
        throw Object.assign(new Error('bad output'), { code: 'malformed-result' });
      return okEngine(pcm, startSec);
    };
    useAppStore.setState({ items: [item('a')] });
    instance.startQueue();
    await waitFor(() => job('a').status === 'incomplete');
    expect(job('a').gaps).toMatchObject([{ kind: 'failed', start: 30, end: 60 }]);
    expect(texts('a')).toEqual(['window at 0', 'window at 60']);

    transcribeImpl = okEngine;
    instance.retryJob('a');
    await waitFor(() => job('a').status === 'completed');
    expect(extractions.at(-1)).toMatchObject({ startSec: 30, endSec: 60 });
    expect(job('a').gaps).toEqual([]);
    expect(texts('a')).toEqual(['window at 0', 'window at 30', 'window at 60']);
  });

  it('continues a failed file from where it stopped', async () => {
    const instance = controller();
    let windows = 0;
    transcribeImpl = async (pcm, startSec) => {
      windows += 1;
      if (windows === 1) instance.pauseQueue();
      return okEngine(pcm, startSec);
    };
    useAppStore.setState({ items: [item('a')] });
    instance.startQueue();
    await waitFor(() => job('a').status === 'paused');
    // Continuing fails before any window runs (here: the model cannot be loaded).
    engine.ensure.mockImplementationOnce(async () => {
      throw new Error('The model could not be loaded.');
    });
    instance.resumeQueue();
    await waitFor(() => job('a').status === 'failed');
    expect(job('a').progress.processedSec).toBe(30);

    instance.retryJob('a');
    await waitFor(() => job('a').status === 'completed');
    expect(extractions.map((extraction) => extraction.startSec)).toEqual([0, 30]);
    expect(texts('a')).toEqual(['window at 0', 'window at 30', 'window at 60']);
  });

  it('keeps a retried gap until its audio is transcribed, even when paused', async () => {
    const instance = controller();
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
      if (windows === 1) instance.pauseQueue();
      return okEngine(pcm, startSec);
    };
    instance.retryJob('a');
    await waitFor(() => job('a').status === 'paused');
    // One window was transcribed; the rest of the gap is still recorded as missing.
    expect(texts('a')).toEqual(['window at 0']);
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 90, kind: 'failed' }]);

    transcribeImpl = okEngine;
    instance.resumeQueue();
    await waitFor(() => job('a').status === 'completed');
    expect(job('a').gaps).toEqual([]);
    expect(texts('a')).toEqual(['window at 0', 'window at 30', 'window at 60']);
  });

  it('keeps the gap when a retry is cancelled', async () => {
    const instance = controller();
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
    instance.retryJob('a');
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    instance.cancelJob('a');
    expect(job('a').status).toBe('cancelled');
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60 }]);
  });

  it.each(['paused', 'cancelled'] as const)(
    'finishes an interrupted retry of the end of a file without repeating it (%s)',
    async (status) => {
      // Decoding failed from 60 s on, and the retry of that part stopped before its first
      // window: the job is at 60 s with the rest of the file recorded as missing.
      const instance = controller();
      const base = createJobState(RECORDING_SEC);
      const stopped = item('a');
      stopped.job = {
        ...base,
        status,
        gaps: [{ start: 60, end: 90, kind: 'damaged', reason: 'could not be decoded' }],
        progress: { ...base.progress, processedSec: 60, totalSec: 90 },
      };
      useAppStore.setState({ items: [stopped] });
      if (status === 'paused') instance.startQueue();
      else instance.retryJob('a');
      await waitFor(() => finished('a'));
      expect(job('a').status).toBe('completed');
      expect(job('a').gaps).toEqual([]);
      expect(texts('a')).toEqual(['window at 60']);
    },
  );

  it('keeps one gap when the end of a file still cannot be decoded on retry', async () => {
    const instance = controller();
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
    instance.retryJob('a');
    await waitFor(() => finished('a'));
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toHaveLength(1);
    expect(job('a').gaps).toMatchObject([{ start: 60, end: 90, kind: 'damaged' }]);
  });

  it('records damaged audio once when a resumed run finds it again', async () => {
    // The decoder reads ahead, so damage can be recorded before the job pauses earlier on.
    const instance = controller();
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
    instance.startQueue();
    await waitFor(() => finished('a'));
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toHaveLength(1);
  });

  it('keeps a retried part that fails again recorded as missing', async () => {
    const instance = controller();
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
    instance.retryJob('a');
    await waitFor(() => finished('a'));
    // The failure is reported as a new gap with the same times; it must not be removed with
    // the gap being retried, or the transcript would be called complete with audio missing.
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toHaveLength(1);
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60, kind: 'failed' }]);
  });

  it('keeps only the windows that fail again when a long part is retried', async () => {
    const instance = controller();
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
    instance.retryJob('a');
    await waitFor(() => finished('a'));
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toHaveLength(1);
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60, kind: 'failed' }]);
    expect(texts('a')).toEqual(['window at 0', 'window at 60']);
  });

  it('does not call a job complete while parts from an earlier run are missing', async () => {
    const instance = controller();
    let paused = false;
    transcribeImpl = async (pcm, startSec) => {
      if (startSec === 30) {
        if (!paused) {
          paused = true;
          instance.pauseQueue();
        }
        throw Object.assign(new Error('bad output'), { code: 'malformed-result' });
      }
      return okEngine(pcm, startSec);
    };
    useAppStore.setState({ items: [item('a')] });
    instance.startQueue();
    await waitFor(() => job('a').status === 'paused');
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60 }]);
    instance.resumeQueue();
    await waitFor(() => finished('a'));
    expect(job('a').status).toBe('incomplete');
    expect(job('a').gaps).toMatchObject([{ start: 30, end: 60 }]);
  });
});

// ---- Starting over and clearing ---------------------------------------------------------------

describe('start over and clear', () => {
  it('starts over from a clean state', async () => {
    const instance = controller();
    useAppStore.setState({ items: [item('a')] });
    instance.startQueue();
    await waitFor(() => job('a').status === 'completed');
    instance.resetJob('a');
    expect(job('a').status).toBe('waiting');
    expect(job('a').segments).toEqual([]);
    expect(job('a').settings).toBeNull();
    expect(job('a').progress.processedSec).toBe(0);
  });

  it('clears the queue after stopping running work', async () => {
    const instance = controller();
    transcribeImpl = () => new Promise(() => {});
    instance.startQueue();
    await waitFor(() => engine.transcribe.mock.calls.length === 1);
    instance.clearQueue();
    expect(useAppStore.getState().items).toEqual([]);
    expect(queueStatus()).toBe('idle');
    expect(extractions[0]?.closed).toBe(true);
  });
});
