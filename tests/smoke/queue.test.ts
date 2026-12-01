/**
 * Genuine multi-file transcription in Node, no mocked results: three recordings are queued and
 * the queue is started once. The real queue scheduler, window runner, engine manager, audio
 * decoding, and storage (IndexedDB) run with the real Whisper Tiny model. The model runs in
 * this process instead of in the inference worker; the browser tests (tests/e2e/queue.spec.ts)
 * run the same queue with the real workers.
 *
 *   npm run test:real-model
 */
import 'fake-indexeddb/auto';
import { join } from 'node:path';
import { env } from '@huggingface/transformers';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { WhisperEngine } from '../../src/engine/whisper-engine';
import type { Capabilities } from '../../src/lib/gpu/capabilities';
import { probeMedia } from '../../src/lib/media/probe';
import { loadJob } from '../../src/lib/storage/jobs-repo';
import type { InferenceClientLike } from '../../src/services/engine-manager';
import { ACTIVE_STATUSES, createJobState } from '../../src/state/job';
import { useAppStore } from '../../src/state/store';
import type { QueueItem } from '../../src/state/types';
import { fixturePath } from '../helpers/fixtures';
import { makeWavBlob, readPcm16Wav } from '../helpers/wav';

env.cacheDir = join(process.cwd(), '.cache', 'transformers');

const shared = vi.hoisted(() => ({ manager: null as unknown }));

// Audio is decoded in this process, as the media worker does it.
vi.mock('../../src/services/extraction-client', async () => {
  const { ExtractionSession } = await import('../../src/lib/audio/extraction');
  return {
    ExtractionClient: {
      open: async (file: Blob, trackId: number, options: { startSec: number; endSec?: number }) => {
        const session = await ExtractionSession.open(file, trackId, options);
        return {
          read: (start: number, length: number) => session.read(start, length),
          close: () => session.close(),
        };
      },
    },
  };
});

vi.mock('../../src/services/engine', () => ({
  getEngineManager: () => shared.manager,
  effectiveModelId: () => 'tiny',
}));

const { EngineManager } = await import('../../src/services/engine-manager');
const { TranscriptionController } = await import('../../src/services/transcription-controller');
const { getDb } = await import('../../src/services/persistence');

/** Stands in for the inference worker: the same requests, answered by the model in-process. */
let engine: WhisperEngine | null = null;
let loads = 0;
const inProcess: InferenceClientLike = {
  isTerminated: false,
  load: async (request) => {
    loads += 1;
    engine ??= await WhisperEngine.load({
      repo: request.repo,
      revision: request.revision,
      // Node runs the CPU model with ONNX Runtime for Node instead of WebAssembly.
      device: 'cpu',
      dtype: request.dtype,
    });
    return { device: request.device, reused: loads > 1, loadMs: 0, warmUpMs: 0 };
  },
  encodePrompt: async (text) => engine!.encodePrompt(text),
  transcribe: async (pcm, options, hooks) =>
    engine!.transcribe(pcm, {
      ...options,
      ...(hooks?.onPartial ? { onPartial: hooks.onPartial } : {}),
    }),
  terminate: () => undefined,
};
shared.manager = new EngineManager(
  () => inProcess,
  () => undefined,
);

const CAPS = {
  webgpu: { available: false, reason: 'none', shaderF16: false, isFallbackAdapter: false },
  cpuThreads: 1,
} as unknown as Capabilities;

const speech = readPcm16Wav(fixturePath('speech.wav'));

/** The speech clip `times` times, each followed by four seconds of silence, as a WAV file. */
function recording(times: number): File {
  const silence = new Float32Array(4 * speech.sampleRate);
  const parts = Array.from({ length: times }, () => [speech.samples, silence]).flat();
  const samples = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    samples.set(part, offset);
    offset += part.length;
  }
  const blob = makeWavBlob([samples], speech.sampleRate);
  return new File([blob], `speech-x${times}.wav`, { type: 'audio/wav', lastModified: times });
}

async function queued(file: File): Promise<QueueItem> {
  const probe = await probeMedia(file);
  if (!probe.ok) throw new Error(`${file.name} could not be read`);
  return {
    id: file.name,
    file,
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    mimeType: file.type,
    kind: 'audio',
    addedAt: 0,
    probe: { status: 'ready', info: probe.info },
    selectedTrackId: probe.info.defaultAudioTrackId,
    job: createJobState(),
  };
}

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

let disconnect: (() => void) | null = null;
afterAll(() => disconnect?.());

describe('the queue with a real model', () => {
  // Loading the model and transcribing three recordings can take longer than the 20 s the
  // default test run allows (npm test includes this file); it gets the real-model run's limit.
  it('transcribes three recordings one after another after a single start', async () => {
    const items = await Promise.all([1, 2, 3].map((times) => queued(recording(times))));
    useAppStore.setState({ items, capabilities: CAPS, selectedItemId: null });
    useAppStore.getState().updateSettings({ language: 'en', persistHistory: true });

    // When each file started and completed, in store updates.
    const events: string[] = [];
    let maxActive = 0;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      const active = state.items.filter((item) => ACTIVE_STATUSES.includes(item.job.status));
      maxActive = Math.max(maxActive, active.length);
      state.items.forEach((item, index) => {
        const before = previous.items[index]?.job.status;
        if (before === item.job.status) return;
        if (item.job.status === 'preparing') events.push(`start ${item.id}`);
        if (item.job.status === 'completed') events.push(`complete ${item.id}`);
      });
    });

    const controller = new TranscriptionController();
    disconnect = controller.connect();
    controller.startQueue();
    const started = Date.now();
    while (useAppStore.getState().queue.status !== 'idle') {
      if (Date.now() - started > 280_000) throw new Error('The queue did not finish in time');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    unsubscribe();
    console.log(
      `Three recordings (86 s of audio) in ${((Date.now() - started) / 1000).toFixed(1)} s`,
    );

    expect(events).toEqual([
      'start speech-x1.wav',
      'complete speech-x1.wav',
      'start speech-x2.wav',
      'complete speech-x2.wav',
      'start speech-x3.wav',
      'complete speech-x3.wav',
    ]);
    expect(maxActive).toBe(1);
    // The model was loaded for the first file and reused for the others.
    expect(loads).toBe(1);
    expect(useAppStore.getState().queue.lastRun).toMatchObject({ completed: 3, failed: 0 });

    const db = await getDb();
    for (const [index, item] of useAppStore.getState().items.entries()) {
      const text = words(item.job.segments.map((segment) => segment.text).join(' '));
      console.log(`${item.name}: ${text}`);
      expect(item.job.status).toBe('completed');
      expect(item.job.gaps).toEqual([]);
      // The speech of this recording, not another's. Whisper Tiny's exact wording differs between
      // machines (on Linux it hears "asked not what are your country"), so only the phrases it
      // always gets right are checked, as in real-model.test.ts.
      expect(text).toContain('my fellow americans');
      expect(text).toContain('your country');
      expect(text).toContain('can do for');
      // Whisper Tiny can merge a repeated sentence into one segment, never invent more.
      const openings = text.split('fellow americans').length - 1;
      expect(openings).toBeGreaterThanOrEqual(Math.max(1, index));
      expect(openings).toBeLessThanOrEqual(index + 1);
      // Each finished transcript was stored as completed.
      expect((await loadJob(db!, item.id))?.status).toBe('completed');
    }
  }, 300_000);
});
