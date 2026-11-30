import { describe, expect, it } from 'vitest';
import { downmixToMono } from './downmix';
import { TimelineAligner, type AlignedPiece } from './timeline';

const RATE = 1000; // 1 kHz keeps the arithmetic readable: 1 frame = 1 ms.

function frames(n: number, value = 1): Float32Array {
  return new Float32Array(n).fill(value);
}

/** Flattens pieces into the samples a consumer would append. */
function render(pieces: AlignedPiece[]): number[] {
  const out: number[] = [];
  for (const piece of pieces) {
    if (piece.kind === 'audio') out.push(...piece.data);
    if (piece.kind === 'silence') out.push(...new Array<number>(piece.frames).fill(0));
  }
  return out;
}

describe('TimelineAligner', () => {
  it('passes contiguous chunks through unchanged', () => {
    const aligner = new TimelineAligner({ startSec: 0 });
    expect(render(aligner.push(0, frames(100), RATE))).toHaveLength(100);
    expect(render(aligner.push(0.1, frames(100), RATE))).toHaveLength(100);
    expect(aligner.positionSec).toBeCloseTo(0.2, 9);
    expect(aligner.discontinuities).toEqual([]);
  });

  it('fills gaps with silence so later audio keeps its true timestamp', () => {
    const aligner = new TimelineAligner({ startSec: 0 });
    aligner.push(0, frames(100), RATE);
    const out = render(aligner.push(0.5, frames(100), RATE));
    expect(out).toHaveLength(500);
    expect(out.slice(0, 400).every((value) => value === 0)).toBe(true);
    expect(out.slice(400).every((value) => value === 1)).toBe(true);
    expect(aligner.positionSec).toBeCloseTo(0.6, 9);
    expect(aligner.discontinuities).toEqual([{ kind: 'gap', atSec: 0.1, durationSec: 0.4 }]);
  });

  it('labels every piece with the media time where it starts', () => {
    const aligner = new TimelineAligner({ startSec: 10 });
    const pieces = aligner.push(10.5, frames(100), RATE);
    expect(pieces.map((piece) => [piece.kind, piece.atSec])).toEqual([
      ['silence', 10],
      ['audio', 10.5],
    ]);
  });

  it('inserts leading silence when audio starts after the media start', () => {
    const aligner = new TimelineAligner({ startSec: 0 });
    expect(render(aligner.push(2, frames(10), RATE))).toHaveLength(2010);
  });

  it('trims overlapping audio instead of duplicating it', () => {
    const aligner = new TimelineAligner({ startSec: 0 });
    aligner.push(0, frames(100, 1), RATE);
    const out = render(aligner.push(0.05, frames(100, 2), RATE));
    expect(out).toEqual(new Array(50).fill(2));
    expect(aligner.discontinuities[0]?.kind).toBe('overlap');
  });

  it('drops audio before the start time (encoder priming or resume pre-roll)', () => {
    const primed = new TimelineAligner({ startSec: 0 });
    expect(render(primed.push(-0.021, frames(1024), RATE))).toHaveLength(1024 - 21);

    const resumed = new TimelineAligner({ startSec: 30 });
    expect(render(resumed.push(29.5, frames(400), RATE))).toEqual([]);
    // Still exact while nothing has been emitted: 10 ms early is trimmed, not treated as jitter.
    expect(render(resumed.push(29.99, frames(400), RATE))).toHaveLength(390);
    expect(resumed.positionSec).toBeCloseTo(30.39, 9);
    expect(resumed.discontinuities).toEqual([]);
  });

  it('ignores timestamp jitter within the tolerance', () => {
    const aligner = new TimelineAligner({ startSec: 0 });
    aligner.push(0, frames(100), RATE);
    expect(render(aligner.push(0.1004, frames(100), RATE))).toHaveLength(100);
    expect(render(aligner.push(0.1995, frames(100), RATE))).toHaveLength(100);
    expect(aligner.discontinuities).toEqual([]);
  });

  it('skips implausible timestamp jumps without generating silence', () => {
    const aligner = new TimelineAligner({ startSec: 0, maxGapSec: 60 });
    aligner.push(0, frames(10), RATE);
    expect(render(aligner.push(1e9, frames(10), RATE))).toHaveLength(10);
    expect(aligner.discontinuities[0]?.kind).toBe('jump');
  });

  it('reports sample-rate changes and keeps the timeline continuous', () => {
    const aligner = new TimelineAligner({ startSec: 0 });
    aligner.push(0, frames(1000), 1000);
    const pieces = aligner.push(1, frames(2000), 2000);
    expect(pieces[0]).toEqual({ kind: 'rate-change', sampleRate: 2000, atSec: 1 });
    expect(aligner.positionSec).toBeCloseTo(2, 9);
  });

  it('ignores empty or invalid chunks', () => {
    const aligner = new TimelineAligner({ startSec: 0 });
    expect(aligner.push(0, new Float32Array(0), RATE)).toEqual([]);
    expect(aligner.push(Number.NaN, frames(5), RATE)).toEqual([]);
    expect(aligner.push(0, frames(5), 0)).toEqual([]);
  });
});

describe('downmixToMono', () => {
  it('averages channels', () => {
    const left = new Float32Array([1, 0.5, -1]);
    const right = new Float32Array([0, 0.5, 1]);
    expect(Array.from(downmixToMono([left, right], 3))).toEqual([0.5, 0.5, 0]);
  });

  it('copies a single channel and handles silence', () => {
    expect(Array.from(downmixToMono([new Float32Array([0.25, -0.25])], 2))).toEqual([0.25, -0.25]);
    expect(Array.from(downmixToMono([], 2))).toEqual([0, 0]);
  });

  it('reuses the provided output buffer when it is large enough', () => {
    const out = new Float32Array(8);
    const result = downmixToMono([new Float32Array([1, 1]), new Float32Array([0, 0])], 2, out);
    expect(result.buffer).toBe(out.buffer);
    expect(result.length).toBe(2);
  });
});
