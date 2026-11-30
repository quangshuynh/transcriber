/**
 * Long-recording benchmark for everything except the model: real file reading, decoding,
 * downmixing, resampling to 16 kHz, silence analysis, windowing, and transcript assembly, on a
 * multi-hour file. The model is replaced by a detector that reports each sentence it hears, so the
 * run checks completeness exactly: every 15-second cycle of the fixture must produce exactly one
 * sentence at its true start time.
 *
 *   node scripts/make-long-fixture.mjs --minutes 240 --format wav     (2.8 GB, once)
 *   npm run bench:long                         (defaults to .cache/long/speech-240m.wav)
 *   BENCH_FILE=.cache/long/other.wav npm run bench:long
 *
 * Results are printed and written to bench-results/ (ignored by git).
 */
import { existsSync, mkdirSync, openAsBlob, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cpus, totalmem } from 'node:os';
import { expect, it } from 'vitest';
import type { EngineWindowResult } from '../src/engine/whisper-engine';
import { WindowRunner, type EngineLike } from '../src/lib/jobs/runner';
import { insertSegments } from '../src/lib/transcript/assemble';
import type { TranscriptSegment } from '../src/lib/transcript/types';
import { openRealExtraction } from '../tests/helpers/pipeline';

const FILE = resolve(process.env.BENCH_FILE ?? join('.cache', 'long', 'speech-240m.wav'));
const CYCLE_SEC = 15;
const RATE = 16000;

/**
 * Reports one segment per stretch of sound (pauses under a second belong to the same sentence),
 * leaving a sentence that runs into the window edge for the next window, as Whisper does.
 */
function sentenceDetector(windowStart: () => number): EngineLike & { calls: number } {
  const detector = {
    calls: 0,
    transcribe: async (
      pcm: Float32Array,
      options: { isLast: boolean },
    ): Promise<EngineWindowResult> => {
      detector.calls += 1;
      const startSec = windowStart() / RATE;
      const windowSec = pcm.length / RATE;
      const step = RATE / 10;
      const runs: [number, number][] = [];
      let runStart = -1;
      let lastLoud = -Infinity;
      for (let i = 0; i < pcm.length; i += step) {
        let peak = 0;
        for (let j = i; j < Math.min(pcm.length, i + step); j++) {
          peak = Math.max(peak, Math.abs(pcm[j] ?? 0));
        }
        const t = i / RATE;
        if (peak > 0.02) {
          if (runStart < 0) runStart = t;
          lastLoud = t + 0.1;
        } else if (runStart >= 0 && t - lastLoud >= 1) {
          runs.push([runStart, lastLoud]);
          runStart = -1;
        }
      }
      if (runStart >= 0) runs.push([runStart, Math.min(windowSec, lastLoud)]);

      const segments: { start: number; end: number; text: string }[] = [];
      let advanceSec = windowSec;
      let complete = true;
      for (const [start, end] of runs) {
        if (!options.isLast && end >= windowSec - 0.3) {
          advanceSec = Math.max(start, 0.5);
          complete = false;
          break;
        }
        segments.push({ start, end, text: ` Sentence at ${(startSec + start).toFixed(1)}` });
      }
      return {
        language: 'en',
        languageProbability: 1,
        segments,
        advanceSec,
        complete,
        noSpeech: segments.length === 0,
        noSpeechProb: segments.length === 0 ? 0.9 : 0.01,
        avgLogprob: -0.2,
        compressionRatio: 1.1,
        temperature: 0,
        attempts: 1,
        repetitionTrimmed: false,
        textTokens: [1, 2, 3],
        generatedTokens: 3,
        decodeMs: 0,
      };
    },
  };
  return detector;
}

it('processes a multi-hour recording with bounded memory and nothing lost', async () => {
  if (!existsSync(FILE)) {
    console.warn(`Skipping: ${FILE} not found. Generate it with scripts/make-long-fixture.mjs.`);
    return;
  }
  const blob = await openAsBlob(FILE);
  const extraction = await openRealExtraction(blob);
  const engine = sentenceDetector(extraction.lastStart);

  let transcript: TranscriptSegment[] = [];
  let peakBuffer = 0;
  let windows = 0;
  const memory = { rss: 0, heapUsed: 0, arrayBuffers: 0 };
  const sample = () => {
    const usage = process.memoryUsage();
    memory.rss = Math.max(memory.rss, usage.rss);
    memory.heapUsed = Math.max(memory.heapUsed, usage.heapUsed);
    memory.arrayBuffers = Math.max(memory.arrayBuffers, usage.arrayBuffers);
  };
  const timer = setInterval(sample, 200);
  const heapByHour: number[] = [];

  const started = performance.now();
  const runner = new WindowRunner(
    extraction,
    engine,
    {
      durationSec: null,
      startSec: 0,
      language: null,
      detectLanguagePerWindow: false,
      task: 'transcribe',
      promptTokens: [],
      conditionOnPreviousText: true,
      wordTimestamps: false,
    },
    {
      onWindow: (report) => {
        windows += 1;
        peakBuffer = Math.max(peakBuffer, report.memoryBytes);
        transcript = insertSegments(transcript, report.segments);
        const hour = Math.floor(report.processedSec / 3600);
        if (heapByHour[hour] === undefined) {
          sample();
          heapByHour[hour] = process.memoryUsage().heapUsed;
        }
      },
    },
  );
  const outcome = await runner.run();
  const elapsedSec = (performance.now() - started) / 1000;
  clearInterval(timer);
  sample();
  extraction.close();

  const durationSec = outcome.processedSec;
  const cycles = Math.round(durationSec / CYCLE_SEC);
  const misplaced = transcript.filter(
    (segment, index) => Math.abs(segment.start - index * CYCLE_SEC) > 0.25,
  );
  const mb = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;
  const result = {
    file: FILE.split(/[\\/]/).pop(),
    fileSizeMB: mb(statSync(FILE).size),
    durationHours: Math.round((durationSec / 3600) * 100) / 100,
    status: outcome.status,
    elapsedSec: Math.round(elapsedSec * 10) / 10,
    realtimeFactor: Math.round(durationSec / elapsedSec),
    windows,
    modelCalls: engine.calls,
    sentencesExpected: cycles,
    sentencesFound: transcript.length,
    sentencesMisplaced: misplaced.length,
    maxStartErrorMs: Math.round(
      Math.max(...transcript.map((s, i) => Math.abs(s.start - i * CYCLE_SEC))) * 1000,
    ),
    peakAudioBufferMB: mb(peakBuffer),
    peakRssMB: mb(memory.rss),
    peakHeapUsedMB: mb(memory.heapUsed),
    peakArrayBuffersMB: mb(memory.arrayBuffers),
    heapUsedAtEachHourMB: heapByHour.map(mb),
    node: process.version,
    cpu: cpus()[0]?.model ?? 'unknown',
    cores: cpus().length,
    totalMemoryGB: Math.round(totalmem() / 1024 ** 3),
  };
  console.log(JSON.stringify(result, null, 2));
  mkdirSync('bench-results', { recursive: true });
  writeFileSync(
    join('bench-results', `long-recording-${new Date().toISOString().replace(/[:.]/g, '-')}.json`),
    `${JSON.stringify(result, null, 2)}\n`,
  );

  expect(outcome.status).toBe('completed');
  expect(transcript.length).toBe(cycles);
  expect(misplaced).toEqual([]);
});
