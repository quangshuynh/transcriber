import type { EngineWindowResult } from '../../src/engine/whisper-engine';
import { ExtractionSession, type ReadResult } from '../../src/lib/audio/extraction';
import type { EngineLike, ExtractionLike, WindowOptions } from '../../src/lib/jobs/runner';
import { probeMedia } from '../../src/lib/media/probe';

/** Real extraction (Mediabunny decode, resampling, ring buffer) behind the runner's interface. */
export async function openRealExtraction(
  blob: Blob,
  startSec = 0,
  endSec?: number,
): Promise<
  ExtractionLike & { session: ExtractionSession; lastStart: () => number; close: () => void }
> {
  const probe = await probeMedia(blob);
  if (!probe.ok || probe.info.defaultAudioTrackId === null) throw new Error('probe failed');
  const session = await ExtractionSession.open(blob, probe.info.defaultAudioTrackId, {
    startSec,
    ...(endSec !== undefined ? { endSec } : {}),
  });
  let lastStart = 0;
  return {
    session,
    lastStart: () => lastStart,
    read: async (start: number, length: number): Promise<ReadResult> => {
      lastStart = start;
      return session.read(start, length);
    },
    close: () => session.close(),
  };
}

export interface FakeCall {
  windowStartSec: number;
  windowSec: number;
  options: WindowOptions;
}

/**
 * A deterministic stand-in for Whisper: for every window it reports one segment per stretch of
 * sound it finds in the PCM (amplitude above a threshold), labelled with its absolute start time.
 * When `cutAtSec` is set, a segment that would continue past that point in the window is left
 * unfinished, like Whisper does at a window edge.
 */
export function fakeEngine(
  windowStart: () => number,
  options: {
    failAtSec?: Set<number>;
    cutAtSec?: number;
    /**
     * Report only the first stretch of sound and claim the whole window, like Whisper when it
     * ends its output early ("<|0.00|> text <|6.00|><|endoftext|>").
     */
    stopAfterFirst?: boolean;
    /** Use this text for every segment instead of describing the sound. */
    text?: string;
    /** Extend each end time into the following pause, as Whisper often does. */
    stretchEndSec?: number;
    /**
     * Drop a sentence cut off by the end of the window and stretch the previous segment to the
     * edge, as small Whisper models sometimes do: the timestamps cover the whole window, but the
     * cut sentence's words are missing, so nothing in the timing reveals the loss.
     */
    dropCutSentence?: boolean;
  } = {},
): EngineLike & { calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  return {
    calls,
    transcribe: async (pcm, windowOptions): Promise<EngineWindowResult> => {
      const startSec = windowStart() / 16000;
      const windowSec = pcm.length / 16000;
      calls.push({ windowStartSec: startSec, windowSec, options: windowOptions });
      if (options.failAtSec?.has(Math.round(startSec))) {
        throw Object.assign(new Error('Simulated model failure'), { code: 'malformed-result' });
      }
      // Find runs of sound at 0.1 s resolution.
      const step = 1600;
      const runs: [number, number][] = [];
      let runStart = -1;
      for (let i = 0; i < pcm.length; i += step) {
        let peak = 0;
        for (let j = i; j < Math.min(pcm.length, i + step); j++)
          peak = Math.max(peak, Math.abs(pcm[j] ?? 0));
        const loud = peak > 0.05;
        if (loud && runStart < 0) runStart = i;
        if (!loud && runStart >= 0) {
          runs.push([runStart / 16000, i / 16000]);
          runStart = -1;
        }
      }
      if (runStart >= 0) runs.push([runStart / 16000, windowSec]);

      // Like Whisper, close segments every few seconds; a segment still open at the window
      // edge is left unfinished so the next window starts at its beginning.
      const pieces: [number, number][] = [];
      for (const [start, end] of options.stopAfterFirst ? runs.slice(0, 1) : runs) {
        for (let from = start; from < end - 1e-6; from += 10)
          pieces.push([from, Math.min(end, from + 10)]);
      }
      const cut = options.cutAtSec;
      const segments = [];
      let advanceSec = windowSec;
      let complete = true;
      for (const [start, end] of pieces) {
        const reachesEdge = end >= windowSec - 0.05 && !windowOptions.isLast;
        if (reachesEdge && options.dropCutSentence) {
          // The words are lost and the previous segment is stretched over them to the edge.
          const previous = segments[segments.length - 1];
          if (previous) previous.end = windowSec;
          break;
        }
        if ((cut !== undefined && end > cut && !windowOptions.isLast) || reachesEdge) {
          advanceSec = Math.max(start, 0.5);
          complete = false;
          break;
        }
        segments.push({
          start,
          end: Math.min(windowSec, end + (options.stretchEndSec ?? 0)),
          text: options.text ? ` ${options.text}` : ` sound at ${(startSec + start).toFixed(1)}`,
        });
      }
      return {
        language: windowOptions.language ?? 'en',
        languageProbability: windowOptions.language ? null : 0.99,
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
        textTokens: segments.map((_, index) => index + 1),
        generatedTokens: segments.length * 3,
        decodeMs: 1,
      };
    },
  };
}

/** Builds a mono signal from (seconds, loud?) parts: loud parts are a 300 Hz tone. */
export function toneSchedule(parts: [number, boolean][], sampleRate = 16000): Float32Array {
  const total = parts.reduce((sum, [seconds]) => sum + Math.round(seconds * sampleRate), 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const [seconds, loud] of parts) {
    const count = Math.round(seconds * sampleRate);
    if (loud) {
      for (let i = 0; i < count; i++)
        out[offset + i] = 0.4 * Math.sin((2 * Math.PI * 300 * i) / sampleRate);
    }
    offset += count;
  }
  return out;
}
