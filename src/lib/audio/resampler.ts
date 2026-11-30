/**
 * Streaming sample-rate converter (polyphase windowed sinc, Kaiser window).
 *
 * Whisper expects 16 kHz mono input. Media is usually 44.1 or 48 kHz, so audio is low-pass
 * filtered and decimated here. The converter is stateful: feeding a stream in chunks of any size
 * produces the same output as converting it in one go, and memory use is a short history of
 * input samples rather than the whole recording.
 *
 * Output sample n is aligned with input position n * inRate / outRate (no group delay), so
 * timestamps stay exact.
 */

export interface ResamplerOptions {
  /** Zero crossings of the sinc on each side, at the lower of the two rates. Default 12. */
  zeroCrossings?: number;
  /** Cutoff as a fraction of the lower Nyquist frequency. Default 0.94. */
  rolloff?: number;
  /** Kaiser window shape. Default 8.5 (about 80 dB stop-band attenuation). */
  kaiserBeta?: number;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) [x, y] = [y, x % y];
  return x;
}

/** Zeroth-order modified Bessel function of the first kind (series expansion). */
function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const half = x / 2;
  for (let k = 1; k < 64; k++) {
    term *= (half / k) * (half / k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

/** Largest number of polyphase coefficients kept in memory (about 8 MB). */
const MAX_COEFFICIENTS = 2_000_000;

export class StreamingResampler {
  readonly inRate: number;
  readonly outRate: number;
  private readonly passthrough: boolean;
  /** Phases per input sample (L) and input step per output sample (M); ratio = M / L. */
  private readonly phases: number;
  private readonly step: number;
  /** Taps on each side of the centre (K); each output uses 2K inputs. */
  private readonly halfTaps: number;
  private readonly coefficients: Float32Array;

  /** Input samples with absolute indices [historyStart, historyStart + historyLength). */
  private history: Float32Array;
  private historyStart = 0;
  private historyLength = 0;
  private totalIn = 0;
  private outputs = 0;
  /** Position of the next output in input samples: base + phase / L. */
  private base = 0;
  private phase = 0;
  private flushed = false;

  constructor(inRate: number, outRate: number, options: ResamplerOptions = {}) {
    if (
      !(inRate > 0) ||
      !(outRate > 0) ||
      !Number.isInteger(inRate) ||
      !Number.isInteger(outRate)
    ) {
      throw new RangeError(`Invalid sample rates ${inRate} -> ${outRate}`);
    }
    this.inRate = inRate;
    this.outRate = outRate;
    this.passthrough = inRate === outRate;

    const divisor = gcd(inRate, outRate);
    this.phases = outRate / divisor;
    this.step = inRate / divisor;

    const zeroCrossings = options.zeroCrossings ?? 12;
    const rolloff = options.rolloff ?? 0.94;
    const beta = options.kaiserBeta ?? 8.5;
    // Cutoff relative to the input rate: below both Nyquist frequencies.
    const scale = Math.min(1, outRate / inRate) * rolloff;
    const halfWidth = zeroCrossings / scale;
    this.halfTaps = Math.ceil(halfWidth);
    const taps = 2 * this.halfTaps;

    if (this.passthrough) {
      this.coefficients = new Float32Array(0);
      this.history = new Float32Array(0);
      return;
    }
    if (this.phases * taps > MAX_COEFFICIENTS) {
      throw new RangeError(`Sample rate ${inRate} Hz needs too many filter phases`);
    }

    this.coefficients = new Float32Array(this.phases * taps);
    const i0Beta = besselI0(beta);
    for (let p = 0; p < this.phases; p++) {
      const frac = p / this.phases;
      let sum = 0;
      for (let j = 0; j < taps; j++) {
        // Input index base - (K - 1) + j lies at distance (K - 1 - j) + frac from the output.
        const distance = this.halfTaps - 1 - j + frac;
        let value = 0;
        if (Math.abs(distance) < halfWidth) {
          const x = scale * distance;
          const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
          const r = distance / halfWidth;
          const window = besselI0(beta * Math.sqrt(1 - r * r)) / i0Beta;
          value = scale * sinc * window;
        }
        this.coefficients[p * taps + j] = value;
        sum += value;
      }
      // Normalize every phase to unity DC gain.
      if (sum !== 0) {
        for (let j = 0; j < taps; j++) this.coefficients[p * taps + j]! /= sum;
      }
    }
    this.history = new Float32Array(8192);
  }

  /** Number of input samples received so far. */
  get inputCount(): number {
    return this.totalIn;
  }

  /** Number of output samples produced so far. */
  get outputCount(): number {
    return this.outputs;
  }

  /** Bytes held by the converter (history and coefficients). */
  get memoryBytes(): number {
    return this.history.byteLength + this.coefficients.byteLength;
  }

  /**
   * Total outputs for `inputCount` inputs: every output n whose position n * in / out lies
   * inside the input. Uses integer arithmetic so long recordings never round up by one.
   */
  static outputLength(inputCount: number, inRate: number, outRate: number): number {
    if (inputCount <= 0) return 0;
    return Math.floor((inputCount * outRate - 1) / inRate) + 1;
  }

  /** Converts the next chunk of input. Returns the newly available output samples. */
  process(input: Float32Array): Float32Array {
    if (this.flushed) throw new Error('Resampler was already flushed');
    if (this.passthrough) {
      this.totalIn += input.length;
      this.outputs += input.length;
      return input.slice();
    }
    this.append(input);
    return this.produce(false);
  }

  /** Ends the stream, zero-padding the tail, and returns the remaining output samples. */
  flush(): Float32Array {
    if (this.flushed || this.passthrough) {
      this.flushed = true;
      return new Float32Array(0);
    }
    this.flushed = true;
    return this.produce(true);
  }

  private append(input: Float32Array): void {
    const needed = this.historyLength + input.length;
    if (needed > this.history.length) {
      const next = new Float32Array(Math.max(needed, this.history.length * 2));
      next.set(this.history.subarray(0, this.historyLength));
      this.history = next;
    }
    this.history.set(input, this.historyLength);
    this.historyLength += input.length;
    this.totalIn += input.length;
  }

  private produce(final: boolean): Float32Array {
    const K = this.halfTaps;
    const taps = 2 * K;
    const L = this.phases;
    const M = this.step;

    let count: number;
    if (final) {
      count = Math.max(
        0,
        StreamingResampler.outputLength(this.totalIn, this.inRate, this.outRate) - this.outputs,
      );
    } else {
      // Output n needs inputs up to base_n + K, so base_n <= totalIn - 1 - K.
      const room = this.totalIn - 1 - K - this.base;
      count = room < 0 ? 0 : Math.max(0, Math.ceil(((room + 1) * L - this.phase) / M));
    }

    const out = new Float32Array(count);
    const history = this.history;
    const historyStart = this.historyStart;
    const historyEnd = historyStart + this.historyLength;
    const coefficients = this.coefficients;
    for (let n = 0; n < count; n++) {
      const first = this.base - (K - 1);
      const offset = this.phase * taps;
      let acc = 0;
      if (first >= historyStart && first + taps <= historyEnd) {
        const h = first - historyStart;
        for (let j = 0; j < taps; j++) acc += history[h + j]! * coefficients[offset + j]!;
      } else {
        // Edges: samples before the stream start or after its end count as zero.
        for (let j = 0; j < taps; j++) {
          const index = first + j;
          if (index < historyStart || index >= historyEnd) continue;
          acc += history[index - historyStart]! * coefficients[offset + j]!;
        }
      }
      out[n] = acc;
      this.phase += M;
      this.base += Math.floor(this.phase / L);
      this.phase %= L;
    }
    this.outputs += count;

    // Drop history that no future output can use.
    const keepFrom = Math.max(historyStart, this.base - (K - 1));
    const drop = Math.min(this.historyLength, keepFrom - historyStart);
    if (drop > 0) {
      this.history.copyWithin(0, drop, this.historyLength);
      this.historyStart += drop;
      this.historyLength -= drop;
    }
    return out;
  }
}
