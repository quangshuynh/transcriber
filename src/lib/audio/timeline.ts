/**
 * Places decoded audio chunks on a continuous media-time timeline.
 *
 * Containers can contain gaps (missing audio), overlaps, negative start times (encoder priming),
 * timestamp jitter, and sample-rate changes. Transcript timestamps must match what a video
 * player shows, so the aligner fills gaps with silence and trims overlapping audio, producing
 * one gap-free stream whose first sample sits at `startSec`.
 */

export type AlignedPiece =
  /** Audio at `sampleRate` whose first sample plays at `atSec`. */
  | { kind: 'audio'; atSec: number; sampleRate: number; data: Float32Array }
  /** `frames` samples of silence (at the current rate) starting at `atSec`. */
  | { kind: 'silence'; atSec: number; frames: number }
  /** The sample rate changed; downstream resamplers must be flushed and restarted. */
  | { kind: 'rate-change'; sampleRate: number; atSec: number };

export interface Discontinuity {
  kind: 'gap' | 'overlap' | 'jump';
  atSec: number;
  durationSec: number;
}

export interface TimelineOptions {
  /** Media time (seconds) where the output stream starts. */
  startSec: number;
  /** Differences smaller than this are treated as timestamp jitter. Default 20 ms. */
  toleranceSec?: number;
  /**
   * Largest gap that is filled with silence. Larger jumps are treated as broken timestamps and
   * skipped without inserting silence, so a corrupt timestamp cannot produce hours of zeros.
   */
  maxGapSec?: number;
}

export class TimelineAligner {
  private rate = 0;
  /** Media time where the current continuous run at `rate` begins. */
  private runStartSec: number;
  /** Frames emitted in the current run. */
  private runFrames = 0;
  private readonly tolerance: number;
  private readonly maxGap: number;
  /** False until the first chunk has been placed; the start is aligned exactly. */
  private started = false;
  readonly discontinuities: Discontinuity[] = [];

  constructor(options: TimelineOptions) {
    this.runStartSec = Math.max(0, options.startSec);
    this.tolerance = options.toleranceSec ?? 0.02;
    this.maxGap = options.maxGapSec ?? 6 * 3600;
  }

  /** Media time just after the last emitted sample. */
  get positionSec(): number {
    return this.rate > 0 ? this.runStartSec + this.runFrames / this.rate : this.runStartSec;
  }

  get sampleRate(): number {
    return this.rate;
  }

  /**
   * Aligns one decoded mono chunk. `data` may be returned as a subarray view, so callers must
   * consume the pieces before reusing the buffer.
   */
  push(timestampSec: number, data: Float32Array, sampleRate: number): AlignedPiece[] {
    if (!(sampleRate > 0) || data.length === 0 || !Number.isFinite(timestampSec)) return [];
    const pieces: AlignedPiece[] = [];

    if (sampleRate !== this.rate) {
      const at = this.positionSec;
      if (this.rate > 0) pieces.push({ kind: 'rate-change', sampleRate, atSec: at });
      this.rate = sampleRate;
      this.runStartSec = at;
      this.runFrames = 0;
    }

    const expected = this.positionSec;
    const delta = timestampSec - expected;
    // The first chunk is aligned to the frame so a resumed stream starts exactly at startSec;
    // later chunks tolerate small timestamp jitter.
    const tolerance = this.started ? this.tolerance : 0.5 / this.rate;

    if (delta > tolerance) {
      if (delta > this.maxGap) {
        // Implausible jump: continue right after the previous audio instead of inserting silence.
        this.discontinuities.push({ kind: 'jump', atSec: expected, durationSec: delta });
      } else {
        const frames = Math.round(delta * this.rate);
        if (frames > 0) {
          pieces.push({ kind: 'silence', atSec: expected, frames });
          this.runFrames += frames;
          this.discontinuities.push({ kind: 'gap', atSec: expected, durationSec: delta });
        }
      }
    }

    let chunk = data;
    if (delta < -tolerance) {
      const skip = Math.round(-delta * this.rate);
      if (skip >= chunk.length) return pieces;
      chunk = chunk.subarray(skip);
      // Leading samples before the requested start (decoder pre-roll or encoder priming) are
      // expected; only overlaps later in the stream are worth reporting.
      if (this.runFrames > 0) {
        this.discontinuities.push({ kind: 'overlap', atSec: expected, durationSec: -delta });
      }
    }

    pieces.push({ kind: 'audio', atSec: this.positionSec, sampleRate: this.rate, data: chunk });
    this.runFrames += chunk.length;
    this.started = true;
    return pieces;
  }
}
