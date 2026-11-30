import { InputDisposedError } from 'mediabunny';
import { CancelledError } from '../workers/protocol';
import { openInput } from '../media/probe';
import { PcmAssembler, outputLength, type PcmOutput } from './assembler';
import { AudioDecodeStream } from './decode-stream';
import { PcmRingBuffer } from './pcm-buffer';
import { analyzeWindow, type WindowAnalysis } from './silence';
import type { AlignedPiece, Discontinuity } from './timeline';

export const WHISPER_SAMPLE_RATE = 16000;

export interface ExtractionOptions {
  /** Media time to start decoding from (seconds). */
  startSec: number;
  /** Optional media time to stop at (seconds), used when retrying a range. */
  endSec?: number;
  /** Ring buffer capacity in seconds of 16 kHz audio. Default 150 s (9.6 MB). */
  capacitySec?: number;
  /** How far past the last read to keep decoding in the background. Default 45 s. */
  readAheadSec?: number;
  /** Consecutive undecodable packets tolerated before giving up. Default 25. */
  maxDecodeErrors?: number;
}

export interface DamagedRange {
  startSec: number;
  endSec: number;
}

export interface ReadResult {
  /** Absolute 16 kHz sample index of pcm[0]. */
  start: number;
  pcm: Float32Array;
  /** True when the stream ends inside (or before) this window. */
  eof: boolean;
  analysis: WindowAnalysis;
  /** Media time decoded so far. */
  decodedUntilSec: number;
  /** Samples currently held in the ring buffer. */
  bufferedSamples: number;
  /** Bytes held by extraction: ring buffer, pending output, and resampler state. */
  memoryBytes: number;
  /** Ranges replaced by silence because their packets could not be decoded. */
  damagedRanges: DamagedRange[];
  /** Gaps, overlaps, and timestamp jumps found in the file so far. */
  discontinuities: Discontinuity[];
}

export class MediaDecodeError extends Error {
  readonly code = 'decode-failed';

  constructor(message: string) {
    super(message);
    this.name = 'MediaDecodeError';
  }
}

/** The part of AudioDecodeStream the session uses; lets tests inject failing decoders. */
export interface DecoderLike {
  next(): Promise<AlignedPiece[] | null>;
  close(): void;
  readonly positionSec: number;
  readonly discontinuities: readonly Discontinuity[];
}

export type DecoderFactory = (startSec: number, endSec: number | undefined) => Promise<DecoderLike>;

/**
 * Turns one audio track into windows of 16 kHz mono PCM on demand.
 *
 * Memory is bounded by the ring buffer: decoding runs ahead of the reader by at most
 * `readAheadSec` and stops when the buffer is full (backpressure). Samples before the latest read
 * position are released immediately. Undecodable packets are skipped and reported as damaged
 * ranges instead of failing silently or stopping the whole job.
 */
export class ExtractionSession {
  private readonly buffer: PcmRingBuffer;
  private readonly assembler: PcmAssembler;
  private readonly pending: PcmOutput[] = [];
  private readonly readAheadSamples: number;
  private readonly maxDecodeErrors: number;
  private readonly openDecoder: DecoderFactory;
  private readonly onClose: () => void;
  private readonly endSec: number | undefined;
  private decoder: DecoderLike;
  private decoderDone = false;
  private assemblerDone = false;
  private consecutiveErrors = 0;
  private closed = false;
  private chain: Promise<unknown> = Promise.resolve();
  private backgroundError: unknown = null;
  private readonly damaged: DamagedRange[] = [];
  private readonly discontinuityLog: Discontinuity[] = [];

  private constructor(
    decoder: DecoderLike,
    openDecoder: DecoderFactory,
    options: ExtractionOptions,
    onClose: () => void,
  ) {
    this.decoder = decoder;
    this.openDecoder = openDecoder;
    this.onClose = onClose;
    this.endSec = options.endSec;
    const capacity = Math.round((options.capacitySec ?? 150) * WHISPER_SAMPLE_RATE);
    this.buffer = new PcmRingBuffer(capacity);
    this.buffer.reset(Math.round(options.startSec * WHISPER_SAMPLE_RATE));
    this.assembler = new PcmAssembler(WHISPER_SAMPLE_RATE, options.startSec);
    this.readAheadSamples = Math.round((options.readAheadSec ?? 45) * WHISPER_SAMPLE_RATE);
    this.maxDecodeErrors = options.maxDecodeErrors ?? 25;
  }

  /** Opens a track of a media file for extraction. */
  static async open(
    blob: Blob,
    trackId: number,
    options: ExtractionOptions,
  ): Promise<ExtractionSession> {
    const input = openInput(blob);
    const factory: DecoderFactory = (startSec, endSec) =>
      AudioDecodeStream.open(input, trackId, {
        startSec,
        ...(endSec !== undefined ? { endSec } : {}),
      });
    try {
      return await ExtractionSession.fromFactory(factory, options, () => input.dispose());
    } catch (error) {
      input.dispose();
      throw error;
    }
  }

  /** Builds a session around any decoder source (used directly by tests). */
  static async fromFactory(
    factory: DecoderFactory,
    options: ExtractionOptions,
    onClose: () => void = () => undefined,
  ): Promise<ExtractionSession> {
    const decoder = await factory(options.startSec, options.endSec);
    return new ExtractionSession(decoder, factory, options, onClose);
  }

  get memoryBytes(): number {
    let pendingBytes = 0;
    for (const item of this.pending) if (typeof item !== 'number') pendingBytes += item.byteLength;
    return this.buffer.byteLength + pendingBytes + this.assembler.memoryBytes;
  }

  /** Media time up to which audio has been decoded. */
  get decodedUntilSec(): number {
    return this.decoder.positionSec;
  }

  get bufferedRange(): { start: number; end: number } {
    return { start: this.buffer.start, end: this.buffer.end };
  }

  /**
   * Returns up to `length` samples starting at absolute index `start`. Samples before `start`
   * are released. `start` must not move backwards past data that was already released.
   */
  read(start: number, length: number): Promise<ReadResult> {
    return this.serialize(async () => {
      if (this.backgroundError) throw this.backgroundError;
      if (this.closed) throw new CancelledError('Audio extraction was stopped.');
      if (start < this.buffer.start) {
        throw new RangeError(
          `Cannot read sample ${start}; audio before ${this.buffer.start} was already released.`,
        );
      }
      this.buffer.discardBefore(start);
      await this.fill(start + length, start);
      const pcm = this.buffer.read(start, length);
      const eof = this.isExhausted() && this.buffer.end <= start + length;
      const result: ReadResult = {
        start,
        pcm,
        eof,
        analysis: analyzeWindow(pcm, { sampleRate: WHISPER_SAMPLE_RATE }),
        decodedUntilSec: this.decoder.positionSec,
        bufferedSamples: this.buffer.size,
        memoryBytes: this.memoryBytes,
        damagedRanges: this.damaged.map((range) => ({ ...range })),
        discontinuities: this.collectDiscontinuities(),
      };
      if (!eof) this.prefetch(start + length + this.readAheadSamples);
      return result;
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.decoder.close();
    this.pending.length = 0;
    this.onClose();
  }

  private isExhausted(): boolean {
    return this.decoderDone && this.assemblerDone && this.pending.length === 0;
  }

  /** Decodes ahead in the background (serialized with reads) without blocking the caller. */
  private prefetch(targetEnd: number): void {
    void this.serialize(async () => {
      if (this.closed || this.backgroundError) return;
      try {
        await this.fill(targetEnd, this.buffer.start);
      } catch (error) {
        if (!this.closed) this.backgroundError = error;
      }
    });
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Decodes until the buffer reaches `targetEnd`, the stream ends, or the buffer is full.
   * Output before `skipTo` is dropped without being stored (used when jumping ahead).
   */
  private async fill(targetEnd: number, skipTo: number): Promise<void> {
    for (;;) {
      if (this.closed) throw new CancelledError('Audio extraction was stopped.');
      this.drainPending(skipTo);
      if (this.buffer.end >= targetEnd) return;
      if (this.pending.length > 0) return; // Buffer full: wait for the reader (backpressure).

      if (this.decoderDone) {
        if (this.assemblerDone) return;
        this.pending.push(...this.assembler.finish());
        this.assemblerDone = true;
        continue;
      }

      const pieces = await this.decodeNext();
      if (pieces === null) {
        this.decoderDone = true;
        continue;
      }
      for (const piece of pieces) this.pending.push(...this.assembler.push(piece));
    }
  }

  private drainPending(skipTo: number): void {
    while (this.pending.length > 0) {
      let item = this.pending[0] as PcmOutput;
      // Jumping ahead: drop output that lands before the requested position.
      if (this.buffer.end < skipTo) {
        const drop = Math.min(outputLength(item), skipTo - this.buffer.end);
        this.buffer.reset(this.buffer.end + drop);
        item = typeof item === 'number' ? item - drop : item.subarray(drop);
        if (outputLength(item) === 0) {
          this.pending.shift();
          continue;
        }
        this.pending[0] = item;
      }
      if (this.buffer.free === 0) return;
      if (typeof item === 'number') {
        const written = this.buffer.writeSilence(item);
        if (written < item) {
          this.pending[0] = item - written;
          return;
        }
      } else {
        const written = this.buffer.write(item);
        if (written < item.length) {
          // Copy the remainder so the larger chunk it views can be released.
          this.pending[0] = item.slice(written);
          return;
        }
      }
      this.pending.shift();
    }
  }

  private async decodeNext(): Promise<AlignedPiece[] | null> {
    try {
      const pieces = await this.decoder.next();
      this.consecutiveErrors = 0;
      return pieces;
    } catch (error) {
      if (this.closed || error instanceof InputDisposedError) {
        throw new CancelledError('Audio extraction was stopped.');
      }
      this.consecutiveErrors += 1;
      const at = this.decoder.positionSec;
      if (this.consecutiveErrors > this.maxDecodeErrors) {
        throw new MediaDecodeError(
          `The audio could not be decoded near ${at.toFixed(1)} s after ${this.maxDecodeErrors} attempts. The file may be damaged.`,
        );
      }
      // Skip past the damaged packet(s); widen the skip on repeated failures.
      const skip = Math.min(30, 0.5 * 2 ** (this.consecutiveErrors - 1));
      const resumeAt = at + skip;
      this.damaged.push({ startSec: at, endSec: resumeAt });
      this.discontinuityLog.push(...this.decoder.discontinuities);
      this.decoder.close();
      this.decoder = await this.openDecoder(resumeAt, this.endSec);
      return [];
    }
  }

  private collectDiscontinuities(): Discontinuity[] {
    return [...this.discontinuityLog, ...this.decoder.discontinuities].map((entry) => ({
      ...entry,
    }));
  }
}
