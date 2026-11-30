/**
 * Conservative level analysis used to skip stretches with no audible sound.
 *
 * Whisper tends to invent text ("Thank you.", "Subtitles by...") when given silence. Skipping
 * windows that are near-silent avoids most of that, but a mistake here would drop real speech,
 * so only absolute quietness counts: frames above -50 dBFS (very quiet speech is still well
 * above that) are treated as sound. Background music or noise is never considered silent.
 */

export interface WindowAnalysis {
  /** Overall RMS level in dBFS (-Infinity for digital silence). */
  rmsDb: number;
  /** Loudest 20 ms frame in dBFS. */
  peakFrameDb: number;
  /** Fraction of 20 ms frames above the activity threshold. */
  activeRatio: number;
  /** Offset (seconds from the window start) of the first active frame, or null. */
  firstActiveSec: number | null;
  /** Offset (seconds from the window start) of the end of the last active frame, or null. */
  lastActiveSec: number | null;
  /** True when the window contains no meaningful sound. */
  silent: boolean;
}

export interface SilenceOptions {
  sampleRate?: number;
  /** Frames louder than this (dBFS) count as sound. Default -50. */
  activityThresholdDb?: number;
  /** A window is silent when less than this much of it is active. Default 0.5 s worth. */
  minActiveSec?: number;
}

const FRAME_SEC = 0.02;

export function toDb(rms: number): number {
  return rms > 0 ? 20 * Math.log10(rms) : Number.NEGATIVE_INFINITY;
}

export function analyzeWindow(pcm: Float32Array, options: SilenceOptions = {}): WindowAnalysis {
  const sampleRate = options.sampleRate ?? 16000;
  const threshold = options.activityThresholdDb ?? -50;
  const minActiveSec = options.minActiveSec ?? 0.5;
  const frameSize = Math.max(1, Math.round(sampleRate * FRAME_SEC));
  const frames = Math.ceil(pcm.length / frameSize);

  let totalSquares = 0;
  let peak = Number.NEGATIVE_INFINITY;
  let active = 0;
  let first: number | null = null;
  let last: number | null = null;

  for (let f = 0; f < frames; f++) {
    const from = f * frameSize;
    const to = Math.min(pcm.length, from + frameSize);
    let squares = 0;
    for (let i = from; i < to; i++) {
      const value = pcm[i] as number;
      squares += value * value;
    }
    totalSquares += squares;
    const db = toDb(Math.sqrt(squares / (to - from)));
    if (db > peak) peak = db;
    if (db > threshold) {
      active += 1;
      if (first === null) first = from / sampleRate;
      last = to / sampleRate;
    }
  }

  const activeSeconds = active * FRAME_SEC;
  return {
    rmsDb: pcm.length > 0 ? toDb(Math.sqrt(totalSquares / pcm.length)) : Number.NEGATIVE_INFINITY,
    peakFrameDb: peak,
    activeRatio: frames > 0 ? active / frames : 0,
    firstActiveSec: first,
    lastActiveSec: last,
    silent: activeSeconds < minActiveSec,
  };
}
