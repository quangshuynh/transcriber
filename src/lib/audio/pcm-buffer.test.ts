import { describe, expect, it } from 'vitest';
import { PcmAssembler } from './assembler';
import { PcmRingBuffer } from './pcm-buffer';
import {
  activityProfile,
  analyzeWindow,
  audibleSeconds,
  isSilentSegment,
  leadingFragment,
  toDb,
  frameLevels,
  pauseNear,
} from './silence';

const ramp = (from: number, count: number) =>
  Float32Array.from({ length: count }, (_, i) => from + i);

describe('PcmRingBuffer', () => {
  it('stores samples by absolute index and wraps around', () => {
    const buffer = new PcmRingBuffer(8);
    buffer.reset(100);
    expect(buffer.write(ramp(0, 6))).toBe(6);
    buffer.discardBefore(104);
    expect(buffer.write(ramp(6, 6))).toBe(6);
    expect(buffer.start).toBe(104);
    expect(buffer.end).toBe(112);
    expect(Array.from(buffer.read(104, 8))).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('applies backpressure instead of growing', () => {
    const buffer = new PcmRingBuffer(4);
    expect(buffer.write(ramp(0, 10))).toBe(4);
    expect(buffer.free).toBe(0);
    expect(buffer.writeSilence(3)).toBe(0);
    expect(buffer.byteLength).toBe(16);
  });

  it('writes silence and returns partial reads at the end', () => {
    const buffer = new PcmRingBuffer(10);
    buffer.write(ramp(1, 2));
    expect(buffer.writeSilence(3)).toBe(3);
    expect(Array.from(buffer.read(0, 99))).toEqual([1, 2, 0, 0, 0]);
  });

  it('refuses to read released samples', () => {
    const buffer = new PcmRingBuffer(10);
    buffer.write(ramp(0, 5));
    buffer.discardBefore(3);
    expect(() => buffer.read(2, 1)).toThrow(RangeError);
  });

  it('never releases past the written end', () => {
    const buffer = new PcmRingBuffer(10);
    buffer.write(ramp(0, 5));
    buffer.discardBefore(50);
    expect(buffer.start).toBe(5);
    expect(buffer.end).toBe(5);
    buffer.write(ramp(5, 1));
    expect(Array.from(buffer.read(5, 1))).toEqual([5]);
  });
});

describe('PcmAssembler', () => {
  const audio = (atSec: number, sampleRate: number, data: Float32Array) =>
    ({ kind: 'audio', atSec, sampleRate, data }) as const;

  function total(outputs: (Float32Array | number)[]): number {
    return outputs.reduce<number>(
      (sum, item) => sum + (typeof item === 'number' ? item : item.length),
      0,
    );
  }

  it('places runs at their media time, padding gaps with silence', () => {
    const assembler = new PcmAssembler(16000, 0);
    const first = [
      ...assembler.push(audio(0, 16000, new Float32Array(16000).fill(1))),
      ...assembler.push(audio(2, 16000, new Float32Array(16000).fill(1))),
      ...assembler.finish(),
    ];
    expect(first[1]).toBe(16000); // one second of silence between the runs
    expect(total(first)).toBe(48000);
    expect(assembler.position).toBe(48000);
  });

  it('keeps long recordings aligned across many resampled runs', () => {
    const assembler = new PcmAssembler(16000, 0);
    let produced = 0;
    // 100 runs of 0.9 s at 44.1 kHz separated by 0.1 s gaps.
    for (let i = 0; i < 100; i++) {
      produced += total(assembler.push(audio(i, 44100, new Float32Array(39690))));
    }
    produced += total(assembler.finish());
    expect(assembler.position).toBe(produced);
    // Ends at 99.9 s exactly (to within one output sample).
    expect(Math.abs(produced - 99.9 * 16000)).toBeLessThanOrEqual(1);
  });

  it('starts at the requested offset when resuming', () => {
    const assembler = new PcmAssembler(16000, 30);
    expect(assembler.position).toBe(480000);
    const outputs = assembler.push(audio(30, 16000, new Float32Array(10)));
    expect(outputs).toHaveLength(1);
    expect(assembler.position).toBe(480010);
  });
});

describe('analyzeWindow', () => {
  it('marks digital silence and very quiet noise as silent', () => {
    expect(analyzeWindow(new Float32Array(16000 * 30)).silent).toBe(true);
    const hiss = Float32Array.from({ length: 16000 * 5 }, () => (Math.random() - 0.5) * 0.001);
    const result = analyzeWindow(hiss);
    expect(result.silent).toBe(true);
    expect(result.rmsDb).toBeLessThan(-55);
  });

  it('never treats audible content as silent', () => {
    const tone = Float32Array.from({ length: 16000 * 30 }, (_, i) =>
      i > 16000 * 12 && i < 16000 * 13 ? 0.05 * Math.sin(i / 3) : 0,
    );
    const result = analyzeWindow(tone);
    expect(result.silent).toBe(false);
    expect(result.firstActiveSec).toBeCloseTo(12, 1);
    expect(result.lastActiveSec).toBeCloseTo(13, 1);
  });

  it('converts levels to dBFS', () => {
    expect(toDb(1)).toBe(0);
    expect(toDb(0.1)).toBeCloseTo(-20, 6);
    expect(toDb(0)).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe('silent segment detection', () => {
  // 30 s window: speech 0-11 s, digital silence 11-21 s, speech 21-30 s.
  const pcm = Float32Array.from({ length: 16000 * 30 }, (_, i) =>
    i < 16000 * 11 || i >= 16000 * 21 ? 0.2 * Math.sin(i / 5) : 0,
  );
  const profile = activityProfile(pcm);

  it('measures audible time within a range', () => {
    expect(audibleSeconds(profile, 0, 11)).toBeCloseTo(11, 1);
    expect(audibleSeconds(profile, 11, 21)).toBe(0);
    expect(audibleSeconds(profile, 20, 22)).toBeCloseTo(1, 1);
  });

  it('rejects text placed entirely over silence, even if it touches speech at the end', () => {
    expect(isSilentSegment(profile, 11.5, 21.2)).toBe(true);
  });

  it('keeps real speech, including short words with stretched timestamps', () => {
    expect(isSilentSegment(profile, 0, 11)).toBe(false);
    // A short word at the start of a segment whose end runs into the silence.
    expect(isSilentSegment(profile, 10.6, 20)).toBe(false);
    // A segment whose start is early but which mostly covers speech.
    expect(isSilentSegment(profile, 19, 30)).toBe(false);
  });
});

describe('leadingFragment', () => {
  const profileOf = (parts: [number, boolean][]) =>
    activityProfile(
      Float32Array.from(
        parts.flatMap(([seconds, loud]) =>
          Array.from({ length: Math.round(seconds * 16000) }, (_, i) =>
            loud ? 0.3 * Math.sin(i / 4) : 0,
          ),
        ),
      ),
    );

  it('describes a short burst of sound at the start and the silence after it', () => {
    const fragment = leadingFragment(
      profileOf([
        [0.34, true],
        [10, false],
        [2, true],
      ]),
    );
    expect(fragment?.endSec).toBeCloseTo(0.34, 1);
    expect(fragment?.nextSoundSec).toBeCloseTo(10.34, 1);
  });

  it('returns null when the window starts silent and null next sound for trailing silence', () => {
    expect(
      leadingFragment(
        profileOf([
          [1, false],
          [1, true],
        ]),
      ),
    ).toBeNull();
    expect(
      leadingFragment(
        profileOf([
          [0.5, true],
          [3, false],
        ]),
      )?.nextSoundSec,
    ).toBeNull();
  });
});

describe('pauseNear', () => {
  const RATE = 16000;
  // Builds audio from (seconds, level) parts: a 300 Hz tone at the given amplitude, 0 for silence.
  function audio(parts: [number, number][], noise = 0): Float32Array {
    const total = parts.reduce((sum, [seconds]) => sum + Math.round(seconds * RATE), 0);
    const out = new Float32Array(total);
    let offset = 0;
    let seed = 1;
    for (const [seconds, amplitude] of parts) {
      for (let i = 0; i < Math.round(seconds * RATE); i++) {
        seed = (seed * 16807) % 2147483647;
        const hiss = noise * ((seed / 2147483647) * 2 - 1);
        out[offset + i] = amplitude * Math.sin((2 * Math.PI * 300 * i) / RATE) + hiss;
      }
      offset += Math.round(seconds * RATE);
    }
    return out;
  }

  it('finds the middle of the latest pause in the search range', () => {
    const pcm = audio([
      [20, 0.3],
      [0.5, 0],
      [5, 0.3],
      [0.4, 0],
      [4.1, 0.3],
    ]);
    // Pauses at 20.0-20.5 s and 25.5-25.9 s; the later one wins.
    expect(pauseNear(frameLevels(pcm), 20, 29.6)).toBeCloseTo(25.7, 1);
    expect(pauseNear(frameLevels(pcm), 15, 25)).toBeCloseTo(20.25, 1);
  });

  it('ignores gaps shorter than a pause', () => {
    const pcm = audio([
      [20, 0.3],
      [0.1, 0],
      [9.9, 0.3],
    ]);
    expect(pauseNear(frameLevels(pcm), 15, 29.6)).toBeNull();
  });

  it('finds pauses above a steady background noise', () => {
    const pcm = audio(
      [
        [20, 0.3],
        [0.6, 0],
        [9.4, 0.3],
      ],
      0.003,
    );
    expect(pauseNear(frameLevels(pcm), 15, 29.6)).toBeCloseTo(20.3, 1);
  });

  it('finds no pause in audio without quiet moments', () => {
    expect(pauseNear(frameLevels(audio([[30, 0.3]], 0.01)), 15, 29.6)).toBeNull();
  });
});
