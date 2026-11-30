export interface ProgressInput {
  /** Media time where processing started (non-zero when resuming). */
  startSec: number;
  /** Media time processed so far. */
  processedSec: number;
  /** Recording length, or null when unknown. */
  totalSec: number | null;
  /** Time spent actively processing (pauses excluded), in milliseconds. */
  activeMs: number;
  /** Windows sent to the model so far in this run. */
  windowsDone: number;
}

export interface ProgressMetrics {
  /** 0 to 1, or null when the total is unknown. */
  fraction: number | null;
  /** Seconds of recording processed per second of work, or null until it can be measured. */
  speed: number | null;
  /** Estimated seconds remaining, or null until enough work has been measured. */
  etaSec: number | null;
}

/** Minimum measured work before showing a speed or time estimate. */
const MIN_WINDOWS_FOR_ESTIMATE = 2;
const MIN_AUDIO_FOR_ESTIMATE = 45;
const MIN_ACTIVE_MS = 5000;

/**
 * Computes progress from measured work only. Speed and remaining time are withheld until at
 * least two windows and 45 seconds of audio have been processed, because early windows include
 * model warm-up and would give misleading estimates.
 */
export function computeProgress(input: ProgressInput): ProgressMetrics {
  const total = input.totalSec !== null && input.totalSec > 0 ? input.totalSec : null;
  const processed = Math.max(input.startSec, input.processedSec);
  const fraction = total === null ? null : Math.min(1, Math.max(0, processed / total));
  const audioDone = processed - input.startSec;
  const enough =
    input.windowsDone >= MIN_WINDOWS_FOR_ESTIMATE &&
    audioDone >= MIN_AUDIO_FOR_ESTIMATE &&
    input.activeMs >= MIN_ACTIVE_MS;
  const speed = enough ? audioDone / (input.activeMs / 1000) : null;
  const etaSec =
    speed !== null && speed > 0 && total !== null ? Math.max(0, (total - processed) / speed) : null;
  return { fraction, speed, etaSec };
}

/** "12.4x" style speed label; below 1x means slower than real time. */
export function formatSpeed(speed: number): string {
  if (speed >= 10) return `${Math.round(speed)}x`;
  return `${speed.toFixed(1)}x`;
}
