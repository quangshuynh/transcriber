import { describe, expect, it } from 'vitest';
import { WindowRunner, type RunnerConfig, type WindowReport } from '../../src/lib/jobs/runner';
import type { TranscriptSegment } from '../../src/lib/transcript/types';
import { fakeEngine, openRealExtraction, toneSchedule } from '../helpers/pipeline';
import { makeWavBlob } from '../helpers/wav';

const BASE_CONFIG: RunnerConfig = {
  durationSec: null,
  startSec: 0,
  language: null,
  detectLanguagePerWindow: false,
  task: 'transcribe',
  promptTokens: [],
  conditionOnPreviousText: true,
  wordTimestamps: false,
};

// 5 s silence, 8 s sound, 40 s silence, 6 s sound, 3 s silence = 62 s at 44.1 kHz stereo.
const SCHEDULE: [number, boolean][] = [
  [5, false],
  [8, true],
  [40, false],
  [6, true],
  [3, false],
];

function scheduleWav(): Blob {
  const mono = toneSchedule(SCHEDULE, 44100);
  return makeWavBlob([mono, mono], 44100);
}

async function runAll(config: Partial<RunnerConfig> = {}, engineOptions = {}) {
  const extraction = await openRealExtraction(scheduleWav(), config.startSec ?? 0);
  const engine = fakeEngine(extraction.lastStart, engineOptions);
  const reports: WindowReport[] = [];
  const runner = new WindowRunner(
    extraction,
    engine,
    { ...BASE_CONFIG, durationSec: 62, ...config },
    { onWindow: (report) => void reports.push(report) },
  );
  const outcome = await runner.run();
  extraction.close();
  return { outcome, reports, engine, segments: reports.flatMap((report) => report.segments) };
}

describe('WindowRunner with real audio extraction', () => {
  it('does not skip speech the model leaves out at the end of a window', async () => {
    // Sound at 2-8 s and 15-21 s share the first window; the model only reports the first.
    const mono = toneSchedule(
      [
        [2, false],
        [6, true],
        [7, false],
        [6, true],
        [9, false],
      ],
      16000,
    );
    const extraction = await openRealExtraction(makeWavBlob([mono], 16000));
    const engine = fakeEngine(extraction.lastStart, { stopAfterFirst: true });
    const reports: WindowReport[] = [];
    const runner = new WindowRunner(
      extraction,
      engine,
      { ...BASE_CONFIG, durationSec: 30 },
      { onWindow: (report) => void reports.push(report) },
    );
    const outcome = await runner.run();
    extraction.close();
    const segments = reports.flatMap((report) => report.segments);
    expect(outcome.status).toBe('completed');
    expect(segments.map((segment) => segment.text)).toEqual(['sound at 2.0', 'sound at 15.0']);
    // The second window starts just before the skipped sound, after the first segment.
    expect(engine.calls[1]?.windowStartSec).toBeCloseTo(14.6, 1);
  });

  it('ends windows at a pause so a sentence is never cut at the window edge', async () => {
    // Sentences at 2-9, 9.5-16.5, 17-22 and 22.5-35 s with short pauses between them. A fixed
    // 30 s window would cut the last one, and this model drops a cut sentence.
    const mono = toneSchedule(
      [
        [2, false],
        [7, true],
        [0.5, false],
        [7, true],
        [0.5, false],
        [5, true],
        [0.5, false],
        [12.5, true],
        [5, false],
      ],
      16000,
    );
    const extraction = await openRealExtraction(makeWavBlob([mono], 16000));
    const engine = fakeEngine(extraction.lastStart, { dropCutSentence: true });
    const reports: WindowReport[] = [];
    const runner = new WindowRunner(
      extraction,
      engine,
      { ...BASE_CONFIG, durationSec: 40 },
      { onWindow: (report) => void reports.push(report) },
    );
    await runner.run();
    extraction.close();
    const starts = reports.flatMap((report) => report.segments).map((segment) => segment.start);
    // Every sentence is there, including the long one that crosses the 30-second mark.
    expect(starts).toHaveLength(5);
    [2, 9.5, 17, 22.5, 32.5].forEach((expected, index) => {
      expect(starts[index]).toBeCloseTo(expected, 0);
    });
  });

  it('keeps every repetition of an identical sentence', async () => {
    // The same words three times (6 s each, 4 s apart). The model stretches end times into the
    // pauses and stops after the first sentence of each window.
    const mono = toneSchedule(
      [
        [6, true],
        [4, false],
        [6, true],
        [4, false],
        [6, true],
        [4, false],
      ],
      16000,
    );
    const extraction = await openRealExtraction(makeWavBlob([mono], 16000));
    const engine = fakeEngine(extraction.lastStart, {
      stopAfterFirst: true,
      text: 'the same words every time',
      stretchEndSec: 3,
    });
    const reports: WindowReport[] = [];
    const runner = new WindowRunner(
      extraction,
      engine,
      { ...BASE_CONFIG, durationSec: 30 },
      { onWindow: (report) => void reports.push(report) },
    );
    await runner.run();
    extraction.close();
    const segments = reports.flatMap((report) => report.segments);
    expect(segments.map((segment) => Math.round(segment.start))).toEqual([0, 10, 20]);
    expect(new Set(segments.map((segment) => segment.text))).toEqual(
      new Set(['the same words every time']),
    );
  });

  it('transcribes sound at its true media time and skips silence without inference', async () => {
    const { outcome, segments, engine, reports } = await runAll();
    expect(outcome.status).toBe('completed');
    expect(segments.map((segment) => segment.text)).toEqual(['sound at 5.0', 'sound at 53.0']);
    expect(segments[0]?.start).toBeCloseTo(5, 1);
    expect(segments[0]?.end).toBeCloseTo(13, 1);
    expect(segments[1]?.start).toBeCloseTo(53, 1);
    // Leading silence is trimmed to just before the first sound...
    expect(engine.calls[0]?.windowStartSec).toBeCloseTo(4.6, 2);
    // ...and the 40 s gap needs no model call at all.
    expect(engine.calls).toHaveLength(2);
    expect(reports.some((report) => report.skippedSilence)).toBe(true);
    expect(outcome.processedSec).toBeGreaterThanOrEqual(62);
  });

  it('resumes unfinished segments at the window edge instead of splitting words', async () => {
    // A long continuous sound crosses the first window's edge.
    const mono = toneSchedule([
      [2, false],
      [45, true],
      [2, false],
    ]);
    const extraction = await openRealExtraction(makeWavBlob([mono], 16000));
    const engine = fakeEngine(extraction.lastStart);
    const reports: WindowReport[] = [];
    const outcome = await new WindowRunner(
      extraction,
      engine,
      { ...BASE_CONFIG, durationSec: 49 },
      { onWindow: (report) => void reports.push(report) },
    ).run();
    extraction.close();
    expect(outcome.status).toBe('completed');
    const segments = reports.flatMap((report) => report.segments);
    // The 45 s sound is covered from its true start to its end, with no overlaps, gaps, or
    // duplicated pieces where the first window ended mid-segment.
    expect(segments.map((segment) => segment.text)).toEqual([
      'sound at 2.0',
      'sound at 12.0',
      'sound at 22.0',
      'sound at 32.0',
      'sound at 42.0',
    ]);
    expect(segments[0]?.start).toBeCloseTo(2, 1);
    expect(segments.at(-1)?.end).toBeCloseTo(47, 1);
    for (let i = 1; i < segments.length; i++) {
      expect(segments[i]!.start).toBeGreaterThanOrEqual(segments[i - 1]!.end - 0.001);
      expect(segments[i]!.start - segments[i - 1]!.end).toBeLessThan(0.15);
    }
    // The second window started where the unfinished segment began (22 s), not at 31.6 s.
    expect(engine.calls[1]?.windowStartSec).toBeCloseTo(22, 0);
  });

  it('retries failed windows, then records a gap and keeps going', async () => {
    const { outcome, segments, engine } = await runAll({}, { failAtSec: new Set([5]) });
    expect(outcome.status).toBe('incomplete');
    expect(outcome.gaps).toHaveLength(1);
    expect(outcome.gaps[0]).toMatchObject({ kind: 'failed' });
    expect(outcome.gaps[0]?.start).toBeCloseTo(4.6, 1);
    // Three attempts on the failing window, then the rest of the file is still processed.
    expect(engine.calls.filter((call) => Math.round(call.windowStartSec) === 5)).toHaveLength(3);
    expect(segments.map((segment) => segment.text)).toEqual(['sound at 53.0']);
  });

  it('pauses at a window boundary and resumes without duplicating segments', async () => {
    const extraction = await openRealExtraction(scheduleWav());
    const engine = fakeEngine(extraction.lastStart);
    const segments: TranscriptSegment[] = [];
    const runner = new WindowRunner(
      extraction,
      engine,
      { ...BASE_CONFIG, durationSec: 62 },
      {
        onWindow: (report) => {
          segments.push(...report.segments);
          if (report.segments.length > 0) runner.pause();
        },
      },
    );
    const paused = await runner.run();
    extraction.close();
    expect(paused.status).toBe('paused');
    expect(segments).toHaveLength(1);

    // Resume from the checkpoint with a fresh extraction session, as after a reload.
    const resumed = await openRealExtraction(scheduleWav(), paused.processedSec);
    const engine2 = fakeEngine(resumed.lastStart);
    const outcome = await new WindowRunner(
      resumed,
      engine2,
      {
        ...BASE_CONFIG,
        durationSec: 62,
        startSec: paused.processedSec,
        previousSegments: segments,
        contextTokens: paused.contextTokens,
        detectedLanguage: paused.language,
      },
      { onWindow: (report) => void segments.push(...report.segments) },
    ).run();
    resumed.close();
    expect(outcome.status).toBe('completed');
    expect(segments.map((segment) => segment.text)).toEqual(['sound at 5.0', 'sound at 53.0']);
    // The language detected before the pause is reused instead of detected again.
    expect(engine2.calls[0]?.options.language).toBe('en');
  });

  it('cancels promptly during inference', async () => {
    const extraction = await openRealExtraction(scheduleWav());
    let runner: WindowRunner | null = null;
    const engine = {
      transcribe: (_pcm: Float32Array, _options: unknown, hooks: { signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          hooks.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('stopped'), { code: 'cancelled' })),
          );
          runner?.cancel();
        }),
    };
    runner = new WindowRunner(extraction, engine, { ...BASE_CONFIG }, { onWindow: () => {} });
    const outcome = await runner.run();
    extraction.close();
    expect(outcome.status).toBe('cancelled');
  });

  it('uses the detected language for later windows and passes context forward', async () => {
    const { engine } = await runAll();
    expect(engine.calls[0]?.options.language).toBeNull();
    expect(engine.calls[1]?.options.language).toBe('en');
    expect(engine.calls[1]?.options.contextTokens.length).toBeGreaterThan(0);
  });

  it('flags a recording whose audio ends before its declared length', async () => {
    const { outcome } = await runAll({ durationSec: 90 });
    expect(outcome.status).toBe('incomplete');
    expect(outcome.gaps[0]).toMatchObject({ kind: 'truncated' });
  });

  it('can process just a range of the recording (retrying a failed part)', async () => {
    const extraction = await openRealExtraction(scheduleWav(), 50, 60);
    const engine = fakeEngine(extraction.lastStart);
    const reports: WindowReport[] = [];
    const outcome = await new WindowRunner(
      extraction,
      engine,
      { ...BASE_CONFIG, durationSec: 62, startSec: 50, endSec: 60 },
      { onWindow: (report) => void reports.push(report) },
    ).run();
    extraction.close();
    expect(outcome.status).toBe('completed');
    expect(reports.flatMap((report) => report.segments).map((segment) => segment.text)).toEqual([
      'sound at 53.0',
    ]);
  });
});
