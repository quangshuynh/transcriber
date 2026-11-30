import { describe, expect, it } from 'vitest';
import {
  bestAttempt,
  compressionRatio,
  findTrailingRepetition,
  isNoSpeech,
  needsFallback,
  repetitionRatio,
  trimRepetition,
} from './quality';
import { segmentWindow } from './segments';

// Token layout used in these tests: text tokens < 100, EOT = 100, timestamps start at 1000
// with 0.02 s per step (so 1000 + 50 = 1.00 s).
const EOT = 100;
const TS = 1000;
const t = (seconds: number) => TS + Math.round(seconds / 0.02);
const options = (isLast = false, windowSec = 30) => ({
  timestampBegin: TS,
  eotId: EOT,
  windowSec,
  isLast,
});

describe('segmentWindow', () => {
  it('splits a fully closed window into segments and consumes it', () => {
    const tokens = [t(0), 1, 2, t(4.2), t(4.2), 3, t(9), EOT];
    const result = segmentWindow(tokens, options());
    expect(result.segments.map((segment) => [segment.start, segment.end, segment.tokens])).toEqual([
      [0, 4.2, [1, 2]],
      [4.2, 9, [3]],
    ]);
    // A single timestamp before EOT means no speech after it: the whole window is consumed.
    expect(result.advanceSec).toBe(30);
    expect(result.complete).toBe(true);
  });

  it('drops an unfinished last segment and resumes at the last closing timestamp', () => {
    const tokens = [t(0), 1, 2, t(12.5), t(12.5), 3, 4, 5, EOT];
    const result = segmentWindow(tokens, options());
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]).toMatchObject({ start: 0, end: 12.5, tokens: [1, 2] });
    expect(result.advanceSec).toBeCloseTo(12.5, 9);
  });

  it('keeps the unfinished segment on the last window of the recording', () => {
    const tokens = [t(0), 1, t(3), t(3), 2, 3, EOT];
    const result = segmentWindow(tokens, options(true, 7.5));
    expect(result.segments.map((segment) => [segment.start, segment.end])).toEqual([
      [0, 3],
      [3, 7.5],
    ]);
    expect(result.advanceSec).toBe(7.5);
  });

  it('treats output without boundaries as one segment covering the window', () => {
    expect(segmentWindow([t(0), 1, 2, 3, EOT], options()).segments[0]).toMatchObject({
      start: 0,
      end: 30,
      tokens: [1, 2, 3],
    });
    expect(segmentWindow([t(0.4), 1, t(6), EOT], options()).segments[0]).toMatchObject({
      start: 0.4,
      end: 6,
    });
    expect(segmentWindow([1, 2, EOT], options()).advanceSec).toBe(30);
  });

  it('always makes progress on degenerate output', () => {
    const result = segmentWindow([t(0), t(0), 1, EOT], options());
    expect(result.advanceSec).toBe(30);
  });

  it('returns nothing for an empty window', () => {
    expect(segmentWindow([EOT], options())).toEqual({
      segments: [],
      advanceSec: 30,
      complete: false,
    });
  });

  it('clamps timestamps to the window and keeps end >= start', () => {
    const result = segmentWindow([t(29), 1, t(40), EOT], options(true, 20));
    expect(result.segments[0]?.start).toBe(20);
    expect(result.segments[0]?.end).toBe(20);
  });

  it('records where each segment’s text tokens sit in the generated output', () => {
    const tokens = [t(0), 1, 2, t(2), t(2), 3, 4, t(5), EOT];
    const [first, second] = segmentWindow(tokens, options()).segments;
    expect(first?.tokenRange).toEqual([1, 3]);
    expect(second?.tokenRange).toEqual([5, 7]);
  });
});

describe('quality checks', () => {
  it('keeps the most confident attempt when every temperature fails', () => {
    const greedy = { temperature: 0, compressionRatio: 2.5, avgLogprob: -0.15 };
    const sampled = { temperature: 0.6, compressionRatio: 2.45, avgLogprob: -0.6 };
    // Repeated speech is "repetitive" at every temperature: the greedy decode is best.
    expect(bestAttempt([greedy, sampled])).toBe(greedy);
    // An attempt that is not repetitive wins over more confident repetitive ones.
    const varied = { temperature: 0.4, compressionRatio: 1.8, avgLogprob: -1.2 };
    expect(bestAttempt([greedy, varied, sampled])).toBe(varied);
  });

  it('measures compression ratio like zlib', async () => {
    const normal = 'And so my fellow Americans, ask not what your country can do for you.';
    const looped = 'Thank you. '.repeat(40);
    expect(await compressionRatio(normal)).toBeLessThan(1.6);
    expect(await compressionRatio(looped)).toBeGreaterThan(2.4);
    expect(await compressionRatio('')).toBe(0);
    expect(repetitionRatio(looped)).toBeGreaterThan(repetitionRatio(normal));
  });

  it('flags low confidence or repetitive output for a retry', () => {
    expect(needsFallback({ avgLogprob: -0.3, compressionRatio: 1.4, noSpeechProb: 0.1 })).toBe(
      false,
    );
    expect(needsFallback({ avgLogprob: -1.3, compressionRatio: 1.4, noSpeechProb: 0.1 })).toBe(
      true,
    );
    expect(needsFallback({ avgLogprob: -0.2, compressionRatio: 3.1, noSpeechProb: 0.1 })).toBe(
      true,
    );
  });

  it('treats a window as silence only when the model also has low confidence', () => {
    expect(isNoSpeech({ avgLogprob: -1.2, compressionRatio: 1, noSpeechProb: 0.9 })).toBe(true);
    expect(isNoSpeech({ avgLogprob: -0.4, compressionRatio: 1, noSpeechProb: 0.9 })).toBe(false);
    expect(isNoSpeech({ avgLogprob: -1.2, compressionRatio: 1, noSpeechProb: null })).toBe(false);
  });

  it('finds decoding loops but leaves ordinary repetition alone', () => {
    expect(findTrailingRepetition('No, no, no, I said no.')).toBeNull();
    expect(findTrailingRepetition('It was very very good.')).toBeNull();

    const loop = findTrailingRepetition(`We went home. ${'and then '.repeat(12)}`.trim());
    expect(loop).not.toBeNull();
    expect(loop?.phrase).toBe('and then');
    expect(trimRepetition(`We went home. ${'and then '.repeat(12)}`.trim(), loop!)).toBe(
      'We went home. and then and then',
    );

    const single = findTrailingRepetition(`okay ${'the '.repeat(20)}`.trim());
    expect(single?.repeats).toBe(20);
  });
});
