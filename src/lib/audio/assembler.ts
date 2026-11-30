import { StreamingResampler } from './resampler';
import type { AlignedPiece } from './timeline';

/** A chunk of output audio, or a number meaning "this many samples of silence". */
export type PcmOutput = Float32Array | number;

export function outputLength(item: PcmOutput): number {
  return typeof item === 'number' ? item : item.length;
}

/**
 * Converts aligned audio pieces into a single 16 kHz stream whose sample index matches media
 * time exactly: sample n plays at n / targetRate seconds.
 *
 * Each continuous run of audio (between gaps or sample-rate changes) gets its own resampler.
 * At the start of a run, the output is padded or trimmed so the run's first sample lands at
 * round(atSec * targetRate), so rounding never accumulates over long recordings.
 */
export class PcmAssembler {
  private resampler: StreamingResampler | null = null;
  private runRate = 0;
  private runStartSec = 0;
  private runInput = 0;
  private cursor: number;
  private trim = 0;
  readonly targetRate: number;

  constructor(targetRate: number, startSec: number) {
    this.targetRate = targetRate;
    this.cursor = Math.round(startSec * targetRate);
  }

  /** Absolute index of the next output sample. */
  get position(): number {
    return this.cursor;
  }

  get memoryBytes(): number {
    return this.resampler?.memoryBytes ?? 0;
  }

  push(piece: AlignedPiece): PcmOutput[] {
    // Gaps and rate changes are handled when the next audio arrives: its atSec breaks the run.
    if (piece.kind !== 'audio' || piece.data.length === 0) return [];
    const outputs: PcmOutput[] = [];
    const runEndSec = this.runStartSec + this.runInput / (this.runRate || 1);
    const continuous =
      this.resampler !== null &&
      piece.sampleRate === this.runRate &&
      Math.abs(piece.atSec - runEndSec) <= 1 / piece.sampleRate;

    if (!continuous) {
      this.endRun(outputs);
      this.startRun(piece.atSec, piece.sampleRate, outputs);
    }
    const resampler = this.resampler as StreamingResampler;
    this.emit(resampler.process(piece.data), outputs);
    this.runInput += piece.data.length;
    return outputs;
  }

  /** Flushes the final run. Call once after the last piece. */
  finish(): PcmOutput[] {
    const outputs: PcmOutput[] = [];
    this.endRun(outputs);
    return outputs;
  }

  private startRun(atSec: number, sampleRate: number, outputs: PcmOutput[]): void {
    const target = Math.round(atSec * this.targetRate);
    if (target > this.cursor) {
      outputs.push(target - this.cursor);
      this.cursor = target;
    } else if (target < this.cursor) {
      this.trim += this.cursor - target;
    }
    this.resampler = new StreamingResampler(sampleRate, this.targetRate);
    this.runRate = sampleRate;
    this.runStartSec = atSec;
    this.runInput = 0;
  }

  private endRun(outputs: PcmOutput[]): void {
    if (!this.resampler) return;
    this.emit(this.resampler.flush(), outputs);
    this.resampler = null;
  }

  private emit(samples: Float32Array, outputs: PcmOutput[]): void {
    let data = samples;
    if (this.trim > 0) {
      const drop = Math.min(this.trim, data.length);
      this.trim -= drop;
      data = data.subarray(drop);
    }
    if (data.length === 0) return;
    outputs.push(data);
    this.cursor += data.length;
  }
}
