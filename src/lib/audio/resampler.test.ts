import { describe, expect, it } from 'vitest';
import { StreamingResampler } from './resampler';

function sine(rate: number, freq: number, seconds: number, amplitude = 0.5): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++)
    out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

function resampleAll(input: Float32Array, inRate: number, outRate: number, chunk = input.length) {
  const resampler = new StreamingResampler(inRate, outRate);
  const parts: Float32Array[] = [];
  for (let i = 0; i < input.length; i += chunk)
    parts.push(resampler.process(input.subarray(i, i + chunk)));
  parts.push(resampler.flush());
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Largest deviation from an ideal sine, ignoring the filter's edge transients. */
function maxSineError(output: Float32Array, rate: number, freq: number, amplitude = 0.5): number {
  const margin = Math.round(rate * 0.01);
  let max = 0;
  for (let n = margin; n < output.length - margin; n++) {
    const ideal = amplitude * Math.sin((2 * Math.PI * freq * n) / rate);
    max = Math.max(max, Math.abs((output[n] ?? 0) - ideal));
  }
  return max;
}

function rms(data: Float32Array, from = 0, to = data.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += (data[i] ?? 0) ** 2;
  return Math.sqrt(sum / Math.max(1, to - from));
}

describe('StreamingResampler', () => {
  it.each([
    [48000, 1000],
    [44100, 440],
    [44100, 3000],
    [22050, 2500],
    [96000, 6000],
    [8000, 1000],
    [11025, 3000],
  ])('converts %i Hz to 16 kHz accurately (%i Hz tone)', (inRate, freq) => {
    const output = resampleAll(sine(inRate, freq, 0.5), inRate, 16000);
    // -60 dB relative to full scale.
    expect(maxSineError(output, 16000, freq)).toBeLessThan(1e-3);
  });

  it('produces exactly ceil(n * out / in) samples', () => {
    for (const [inRate, frames] of [
      [48000, 48000],
      [44100, 44100],
      [44100, 12345],
      [22050, 7],
      [8000, 3],
    ] as const) {
      const output = resampleAll(new Float32Array(frames), inRate, 16000);
      expect(output.length).toBe(Math.ceil((frames * 16000) / inRate));
      expect(StreamingResampler.outputLength(frames, inRate, 16000)).toBe(output.length);
    }
  });

  it('gives identical output regardless of chunk size', () => {
    const input = sine(44100, 523.25, 0.3);
    const whole = resampleAll(input, 44100, 16000);
    for (const chunk of [1, 7, 1024, 4097]) {
      const chunked = resampleAll(input, 44100, 16000, chunk);
      expect(chunked.length).toBe(whole.length);
      let max = 0;
      for (let i = 0; i < whole.length; i++) max = Math.max(max, Math.abs(whole[i]! - chunked[i]!));
      expect(max).toBeLessThan(1e-6);
    }
  });

  it('removes content above the new Nyquist frequency instead of aliasing it', () => {
    // A 12 kHz tone would fold down to 4 kHz if the signal were decimated without filtering.
    const output = resampleAll(sine(48000, 12000, 0.5), 48000, 16000);
    const margin = 160;
    expect(rms(output, margin, output.length - margin)).toBeLessThan(0.5 * 10 ** (-60 / 20));
  });

  it('keeps timing exact: an impulse lands at its scaled position', () => {
    const input = new Float32Array(44100);
    input[22050] = 1; // 0.5 s
    const output = resampleAll(input, 44100, 16000);
    let peak = 0;
    for (let i = 1; i < output.length; i++) if (output[i]! > output[peak]!) peak = i;
    expect(peak).toBe(8000);
  });

  it('preserves DC level', () => {
    const output = resampleAll(new Float32Array(48000).fill(0.25), 48000, 16000);
    for (const value of output.subarray(200, output.length - 200))
      expect(value).toBeCloseTo(0.25, 5);
  });

  it('passes audio through untouched at 16 kHz', () => {
    const input = sine(16000, 440, 0.1);
    const resampler = new StreamingResampler(16000, 16000);
    expect(Array.from(resampler.process(input))).toEqual(Array.from(input));
    expect(resampler.flush().length).toBe(0);
  });

  it('keeps its history bounded while streaming', () => {
    const resampler = new StreamingResampler(48000, 16000);
    const chunk = new Float32Array(1024);
    for (let i = 0; i < 2000; i++) resampler.process(chunk);
    expect(resampler.memoryBytes).toBeLessThan(256 * 1024);
    expect(resampler.inputCount).toBe(2000 * 1024);
  });

  it('rejects invalid rates and use after flush', () => {
    expect(() => new StreamingResampler(0, 16000)).toThrow(RangeError);
    expect(() => new StreamingResampler(44100.5, 16000)).toThrow(RangeError);
    const resampler = new StreamingResampler(48000, 16000);
    resampler.flush();
    expect(() => resampler.process(new Float32Array(4))).toThrow();
  });
});
