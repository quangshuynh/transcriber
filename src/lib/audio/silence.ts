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

/** One flag per 20 ms frame: 1 when the frame is audible (above the activity threshold). */
export function activityProfile(pcm: Float32Array, options: SilenceOptions = {}): Uint8Array {
  const sampleRate = options.sampleRate ?? 16000;
  const threshold = options.activityThresholdDb ?? -50;
  const frameSize = Math.max(1, Math.round(sampleRate * FRAME_SEC));
  const frames = Math.ceil(pcm.length / frameSize);
  const profile = new Uint8Array(frames);
  for (let f = 0; f < frames; f++) {
    const from = f * frameSize;
    const to = Math.min(pcm.length, from + frameSize);
    let squares = 0;
    for (let i = from; i < to; i++) {
      const value = pcm[i] as number;
      squares += value * value;
    }
    profile[f] = toDb(Math.sqrt(squares / (to - from))) > threshold ? 1 : 0;
  }
  return profile;
}

/** Level of each 20 ms frame in dBFS (digital silence is reported as -100 dB). */
export function frameLevels(pcm: Float32Array, sampleRate = 16000): Float32Array {
  const frameSize = Math.max(1, Math.round(sampleRate * FRAME_SEC));
  const frames = Math.ceil(pcm.length / frameSize);
  const levels = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const from = f * frameSize;
    const to = Math.min(pcm.length, from + frameSize);
    let squares = 0;
    for (let i = from; i < to; i++) {
      const value = pcm[i] as number;
      squares += value * value;
    }
    levels[f] = Math.max(-100, toDb(Math.sqrt(squares / (to - from))));
  }
  return levels;
}

/**
 * The middle of the latest pause of at least `minPauseSec` between `fromSec` and `toSec`, or
 * null. A pause is a run of frames near the quietest level of the audio, judged relative to its
 * own noise floor so background noise does not hide pauses. Audio without a clear difference
 * between quiet and loud parts (steady noise or music) has no pauses.
 */
export function pauseNear(
  levels: Float32Array,
  fromSec: number,
  toSec: number,
  minPauseSec = 0.24,
): number | null {
  if (levels.length === 0) return null;
  const sorted = Float32Array.from(levels).sort();
  // The quietest 2% (0.6 s of a 30 s window) is the noise floor; pauses can be that rare.
  const floor = sorted[Math.floor((sorted.length - 1) * 0.02)] as number;
  const loud = sorted[Math.floor((sorted.length - 1) * 0.9)] as number;
  if (loud - floor < 20) return null;
  const quiet = floor + Math.min(10, (loud - floor) / 3);
  const minFrames = Math.ceil(minPauseSec / FRAME_SEC);
  const first = Math.max(0, Math.floor(fromSec / FRAME_SEC));
  let runEnd = -1;
  for (let f = Math.min(levels.length, Math.floor(toSec / FRAME_SEC)) - 1; f >= first - 1; f--) {
    const isQuiet = f >= first && (levels[f] as number) <= quiet;
    if (isQuiet) {
      if (runEnd < 0) runEnd = f;
      continue;
    }
    if (runEnd >= 0 && runEnd - f >= minFrames) return ((f + 1 + runEnd + 1) / 2) * FRAME_SEC;
    runEnd = -1;
  }
  return null;
}

/** Seconds of audible audio between two offsets (seconds from the start of the profile). */
export function audibleSeconds(profile: Uint8Array, fromSec: number, toSec: number): number {
  const first = Math.max(0, Math.floor(fromSec / FRAME_SEC));
  const last = Math.min(profile.length, Math.ceil(toSec / FRAME_SEC));
  let count = 0;
  for (let f = first; f < last; f++) count += profile[f] as number;
  return count * FRAME_SEC;
}

/**
 * Describes a short burst of sound at the very start of a profile: where it ends and where the
 * next sound begins (null when the rest is silent). Returns null when the profile does not
 * start with sound.
 */
export function leadingFragment(
  profile: Uint8Array,
): { endSec: number; nextSoundSec: number | null } | null {
  if (profile[0] !== 1) return null;
  let f = 0;
  while (f < profile.length && profile[f] === 1) f++;
  const end = f;
  while (f < profile.length && profile[f] === 0) f++;
  return { endSec: end * FRAME_SEC, nextSoundSec: f < profile.length ? f * FRAME_SEC : null };
}

/**
 * Where the first real sound after `fromSec` begins: a run of audible frames followed by at least
 * `minAudibleSec` of sound within the next three seconds, so clicks and breaths are ignored.
 * Returns null when there is none.
 */
export function nextSoundAfter(
  profile: Uint8Array,
  fromSec: number,
  minAudibleSec = 1,
): number | null {
  let f = Math.max(0, Math.ceil(fromSec / FRAME_SEC));
  while (f < profile.length) {
    while (f < profile.length && profile[f] === 0) f++;
    if (f >= profile.length) return null;
    const startSec = f * FRAME_SEC;
    if (audibleSeconds(profile, startSec, startSec + 3) >= minAudibleSec) return startSec;
    while (f < profile.length && profile[f] === 1) f++;
  }
  return null;
}

/**
 * True when text attributed to [startSec, endSec] cannot be speech because the audio there is
 * silent: Whisper's best-known hallucination. Deliberately conservative: a segment is only
 * rejected when its first two seconds are silent *and* it contains almost no sound at all, so
 * real words with stretched timestamps are kept.
 */
export function isSilentSegment(profile: Uint8Array, startSec: number, endSec: number): boolean {
  const head = audibleSeconds(profile, startSec, Math.min(endSec, startSec + 2));
  const whole = audibleSeconds(profile, startSec, Math.max(endSec, startSec + 0.5));
  return head < 0.1 && whole < 0.3;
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
