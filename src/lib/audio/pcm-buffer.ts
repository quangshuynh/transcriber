/**
 * Fixed-capacity ring buffer of mono PCM samples addressed by absolute sample index.
 *
 * The extraction stage writes decoded 16 kHz audio at the end; the transcription stage reads
 * windows and then discards everything before its next start position. Because capacity is
 * fixed, a full buffer pushes back on the decoder instead of growing, which bounds memory for
 * recordings of any length.
 */
export class PcmRingBuffer {
  readonly capacity: number;
  private readonly data: Float32Array;
  private startIndex = 0;
  private length = 0;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError('Capacity must be a positive integer');
    }
    this.capacity = capacity;
    this.data = new Float32Array(capacity);
  }

  /** Absolute index of the oldest retained sample. */
  get start(): number {
    return this.startIndex;
  }

  /** Absolute index one past the newest sample. */
  get end(): number {
    return this.startIndex + this.length;
  }

  get size(): number {
    return this.length;
  }

  get free(): number {
    return this.capacity - this.length;
  }

  get byteLength(): number {
    return this.data.byteLength;
  }

  /** Clears the buffer and positions it so the next write lands at `index`. */
  reset(index: number): void {
    this.startIndex = index;
    this.length = 0;
  }

  /** Appends as many samples as fit and returns how many were written. */
  write(samples: Float32Array): number {
    const count = Math.min(samples.length, this.free);
    if (count === 0) return 0;
    const writeAt = (this.startIndex + this.length) % this.capacity;
    const first = Math.min(count, this.capacity - writeAt);
    this.data.set(samples.subarray(0, first), writeAt);
    if (count > first) this.data.set(samples.subarray(first, count), 0);
    this.length += count;
    return count;
  }

  /** Appends up to `count` zero samples and returns how many were written. */
  writeSilence(count: number): number {
    const n = Math.min(Math.max(0, Math.floor(count)), this.free);
    if (n === 0) return 0;
    const writeAt = (this.startIndex + this.length) % this.capacity;
    const first = Math.min(n, this.capacity - writeAt);
    this.data.fill(0, writeAt, writeAt + first);
    if (n > first) this.data.fill(0, 0, n - first);
    this.length += n;
    return n;
  }

  /**
   * Copies samples [from, from + count) into a new array. The range must be buffered; reading
   * past the end returns only the samples that exist.
   */
  read(from: number, count: number): Float32Array {
    if (from < this.startIndex) {
      throw new RangeError(
        `Sample ${from} was already discarded (buffer starts at ${this.startIndex})`,
      );
    }
    const available = Math.max(0, Math.min(count, this.end - from));
    const out = new Float32Array(available);
    if (available === 0) return out;
    const readAt = ((from % this.capacity) + this.capacity) % this.capacity;
    const first = Math.min(available, this.capacity - readAt);
    out.set(this.data.subarray(readAt, readAt + first));
    if (available > first) out.set(this.data.subarray(0, available - first), first);
    return out;
  }

  /**
   * Releases every sample before `index` (clamped to the buffered range, so later writes keep
   * their positions). Use reset() to jump ahead of the written data.
   */
  discardBefore(index: number): void {
    const target = Math.min(index, this.end);
    if (target <= this.startIndex) return;
    const drop = target - this.startIndex;
    this.startIndex += drop;
    this.length -= drop;
  }
}
