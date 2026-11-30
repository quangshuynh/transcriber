import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineLike } from '../../src/lib/jobs/runner';
import { exportTranscript, markdownPreset, type ExportOptions } from '../../src/lib/export';
import type { Capabilities } from '../../src/lib/gpu/capabilities';
import { probeMedia } from '../../src/lib/media/probe';
import { itemDocument } from '../../src/services/exports';
import { createJobState } from '../../src/state/job';
import { useAppStore } from '../../src/state/store';
import type { QueueItem } from '../../src/state/types';
import { fakeEngine, toneSchedule, type FakeCall } from '../helpers/pipeline';
import { makeWavBlob } from '../helpers/wav';

/*
 * The whole job pipeline in one process: the real transcription controller and window runner,
 * real decoding and resampling of a WAV file (instead of the worker), the app store, and the
 * export formats. Only the model is replaced by a deterministic stand-in that reports each
 * stretch of sound with its absolute start time.
 */

const shared = vi.hoisted(() => ({
  lastStart: 0,
  engine: null as EngineLike | null,
}));

vi.mock('../../src/services/extraction-client', async () => {
  const { ExtractionSession } = await import('../../src/lib/audio/extraction');
  return {
    ExtractionClient: {
      open: async (file: Blob, trackId: number, options: { startSec: number; endSec?: number }) => {
        const session = await ExtractionSession.open(file, trackId, options);
        return {
          read: (start: number, length: number) => {
            shared.lastStart = start;
            return session.read(start, length);
          },
          close: () => session.close(),
        };
      },
    },
  };
});

vi.mock('../../src/services/engine', () => ({
  getEngineManager: () => ({
    ensure: async () => 'wasm' as const,
    needsLoad: () => false,
    encodePrompt: async () => [],
    // Same order as EngineManager.transcribe: pcm, options, capabilities, hooks.
    transcribe: (
      pcm: Float32Array,
      options: Parameters<EngineLike['transcribe']>[1],
      _caps: unknown,
      hooks: Parameters<EngineLike['transcribe']>[2] = {},
    ) => shared.engine!.transcribe(pcm, options, hooks),
  }),
  effectiveModelId: () => 'tiny',
}));

const { TranscriptionController } = await import('../../src/services/transcription-controller');

const CAPS = {
  webgpu: { available: false, reason: 'none', shaderF16: false, isFallbackAdapter: false },
  cpuThreads: 1,
} as unknown as Capabilities;

const OPTIONS: ExportOptions = {
  markdown: markdownPreset('timestamped'),
  textTimestamps: false,
};

/** 70 s: sound at 5-12 s and 40-52 s, silence elsewhere (including a silent final window). */
const SCHEDULE: [number, boolean][] = [
  [5, false],
  [7, true],
  [28, false],
  [12, true],
  [18, false],
];

let calls: FakeCall[] = [];

async function queueRecording(declaredDurationSec?: number): Promise<QueueItem> {
  const blob = makeWavBlob([toneSchedule(SCHEDULE, 22050)], 22050);
  const file = new File([blob], 'lecture.wav', { type: 'audio/wav' });
  const probe = await probeMedia(file);
  if (!probe.ok) throw new Error('probe failed');
  let info = probe.info;
  if (declaredDurationSec !== undefined) {
    // A recording whose header promises more audio than the file contains.
    info = {
      ...info,
      durationSec: declaredDurationSec,
      audioTracks: info.audioTracks.map((track) => ({
        ...track,
        durationSec: declaredDurationSec,
      })),
    };
  }
  const item: QueueItem = {
    id: 'lecture',
    file,
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    mimeType: file.type,
    kind: 'audio',
    addedAt: 0,
    probe: { status: 'ready', info },
    selectedTrackId: info.defaultAudioTrackId,
    job: createJobState(),
  };
  useAppStore.setState({ items: [item], capabilities: CAPS, selectedItemId: null });
  return item;
}

function current(): QueueItem {
  const item = useAppStore.getState().items[0];
  if (!item) throw new Error('no item');
  return item;
}

async function waitForStatus(statuses: string[], timeout = 20_000): Promise<void> {
  const started = Date.now();
  while (!statuses.includes(current().job.status)) {
    if (Date.now() - started > timeout) {
      throw new Error(`Timed out in status ${current().job.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  const engine = fakeEngine(() => shared.lastStart);
  calls = engine.calls;
  shared.engine = engine;
});

describe('file to transcript to exports', () => {
  it('transcribes sound at its true time, skips silence, and exports matching files', async () => {
    await queueRecording();
    const controller = new TranscriptionController();
    controller.startQueue();
    await waitForStatus(['completed', 'incomplete', 'failed']);

    const job = current().job;
    expect(job.status).toBe('completed');
    expect(job.gaps).toEqual([]);
    expect(job.segments.map((segment) => segment.text)).toEqual([
      'sound at 5.0',
      'sound at 40.0',
      'sound at 50.0',
    ]);
    expect(job.segments[0]?.start).toBeCloseTo(5, 0);
    expect(job.segments[1]?.start).toBeCloseTo(40, 0);
    // The silent end of the recording was never sent to the model.
    expect(calls.every((call) => call.windowStartSec < 55)).toBe(true);
    expect(job.silentRanges.at(-1)?.[1]).toBeCloseTo(70, 0);

    const document = itemDocument(current());
    expect(document.complete).toBe(true);

    const markdown = exportTranscript(document, 'md', OPTIONS);
    expect(markdown.filename).toBe('lecture.md');
    expect(markdown.content).toContain('- Duration: 00:01:10');
    expect(markdown.content).toContain('[00:00:05]\nsound at 5.0');
    expect(markdown.content).toContain('[00:00:40]\nsound at 40.0');
    expect(markdown.content).toContain('[00:00:50]\nsound at 50.0');
    expect(markdown.content).not.toContain('Partial');

    const srt = exportTranscript(document, 'srt', OPTIONS).content;
    const cueStarts = [...srt.matchAll(/^(\d\d:\d\d:\d\d,\d{3}) -->/gm)].map((match) => match[1]);
    expect(cueStarts).toHaveLength(3);
    expect(cueStarts[0]?.startsWith('00:00:05')).toBe(true);
    expect(cueStarts[1]?.startsWith('00:00:40')).toBe(true);

    const json = JSON.parse(exportTranscript(document, 'json', OPTIONS).content);
    expect(json.complete).toBe(true);
    expect(json.segments.map((segment: { text: string }) => segment.text)).toEqual(
      job.segments.map((segment) => segment.text),
    );
  });

  it('marks audio missing from a truncated file as a gap and exports a labelled partial', async () => {
    await queueRecording(100);
    const controller = new TranscriptionController();
    controller.startQueue();
    await waitForStatus(['completed', 'incomplete', 'failed']);

    const job = current().job;
    expect(job.status).toBe('incomplete');
    expect(job.gaps).toHaveLength(1);
    expect(job.gaps[0]).toMatchObject({ kind: 'truncated' });
    expect(job.gaps[0]?.start).toBeCloseTo(70, 0);
    expect(job.gaps[0]?.end).toBeCloseTo(100, 0);
    // Everything that was in the file is still there.
    expect(job.segments).toHaveLength(3);

    const document = itemDocument(current());
    expect(document.complete).toBe(false);
    const markdown = exportTranscript(document, 'md', OPTIONS);
    expect(markdown.filename).toBe('lecture (partial).md');
    expect(markdown.content).toContain('- Status: Partial; 1 part could not be transcribed');
    expect(markdown.content).toContain('*\\[Not transcribed: 00:01:10–00:01:40\\]*');
    expect(exportTranscript(document, 'vtt', OPTIONS).content).toContain('NOTE\nPartial');
  });

  it('exports what is done when paused, and finishes the rest after resuming', async () => {
    await queueRecording();
    const controller = new TranscriptionController();
    const engine = shared.engine!;
    let paused = false;
    shared.engine = {
      transcribe: async (pcm, options, hooks) => {
        const result = await engine.transcribe(pcm, options, hooks);
        if (!paused) {
          paused = true;
          controller.pauseQueue();
        }
        return result;
      },
    };
    controller.startQueue();
    await waitForStatus(['paused']);

    const partial = itemDocument(current());
    expect(partial.complete).toBe(false);
    expect(partial.segments.map((segment) => segment.text)).toEqual(['sound at 5.0']);
    const markdown = exportTranscript(partial, 'md', OPTIONS);
    expect(markdown.filename).toBe('lecture (partial).md');
    expect(markdown.content).toMatch(/- Status: Partial, transcribed up to 00:00:\d\d of 00:01:10/);

    controller.resumeQueue();
    await waitForStatus(['completed']);
    expect(current().job.segments.map((segment) => segment.text)).toEqual([
      'sound at 5.0',
      'sound at 40.0',
      'sound at 50.0',
    ]);
    expect(exportTranscript(itemDocument(current()), 'md', OPTIONS).filename).toBe('lecture.md');
  });
});
