import { describe, expect, it } from 'vitest';
import { computeProgress, formatSpeed } from '../jobs/progress';
import {
  dropLeadingWords,
  insertSegments,
  overlappingWordCount,
  reconcileBoundary,
  toAbsoluteSegments,
} from './assemble';
import type { TranscriptSegment } from './types';

let counter = 0;
const id = () => `s${++counter}`;
const seg = (start: number, end: number, text: string): TranscriptSegment => ({
  id: id(),
  start,
  end,
  text,
});

describe('toAbsoluteSegments', () => {
  it('offsets window-relative times and trims whitespace', () => {
    const result = toAbsoluteSegments(
      [{ start: 1.25, end: 4, text: ' Hello there. ' }],
      600,
      630,
      0,
      id,
      'en',
    );
    expect(result).toEqual([
      { id: expect.any(String), start: 601.25, end: 604, text: 'Hello there.', language: 'en' },
    ]);
  });

  it('keeps timestamps monotonic and inside the window', () => {
    const result = toAbsoluteSegments(
      [
        { start: -2, end: 3, text: 'a' },
        { start: 2, end: 2.5, text: 'b' },
        { start: 29, end: 40, text: 'c' },
      ],
      100,
      130,
      101,
      id,
    );
    expect(result.map((segment) => [segment.start, segment.end])).toEqual([
      [101, 103],
      [103, 103],
      [129, 130],
    ]);
  });

  it('drops empty segments and offsets word timings', () => {
    const result = toAbsoluteSegments(
      [
        { start: 0, end: 1, text: '   ' },
        {
          start: 1,
          end: 2,
          text: 'Hi you',
          words: [
            { text: ' Hi', start: 1, end: 1.4 },
            { text: ' you', start: 1.4, end: 2.6 },
          ],
        },
      ],
      10,
      40,
      0,
      id,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.words).toEqual([
      { text: ' Hi', start: 11, end: 11.4 },
      { text: ' you', start: 11.4, end: 12 },
    ]);
  });

  it('preserves Unicode text exactly', () => {
    const text = '¿Qué tal? 日本語のテキスト، مرحبا — naïve façade';
    const [result] = toAbsoluteSegments([{ start: 0, end: 1, text: ` ${text}` }], 0, 30, 0, id);
    expect(result?.text).toBe(text);
  });
});

describe('boundary de-duplication', () => {
  it('counts words repeated across a boundary, ignoring case and punctuation', () => {
    expect(overlappingWordCount('we went to the market', 'To the market, then home', 2)).toBe(3);
    expect(overlappingWordCount('we went to the market', 'then home', 2)).toBe(0);
  });

  it('removes words a new window repeats from the previous one', () => {
    const previous = [seg(10, 14.5, 'ask what you can do for your country')];
    const next = [seg(14.2, 16, 'for your country. And the rest'), seg(16, 18, 'Next part.')];
    const result = reconcileBoundary(previous, next);
    expect(result.map((segment) => segment.text)).toEqual(['And the rest', 'Next part.']);
  });

  it('keeps genuine repetition and distant matches', () => {
    const previous = [seg(0, 2, 'I said no no')];
    // Only two matching words without a time overlap: not enough evidence of duplication.
    expect(reconcileBoundary(previous, [seg(2.5, 3, 'no no, really')])[0]?.text).toBe(
      'no no, really',
    );
    // Same words much later are new speech.
    const later = reconcileBoundary(
      [seg(0, 2, 'thank you very much')],
      [seg(40, 42, 'thank you very much')],
    );
    expect(later[0]?.text).toBe('thank you very much');
  });

  it('keeps a repeated sentence when the new window starts in silence', () => {
    // Whisper stretched the first end time into the pause, so the repeat looks close in time.
    const previous = [seg(0, 14, 'ask not what your country can do for you')];
    const repeat = [seg(15, 26, 'ask not what your country can do for you')];
    expect(reconcileBoundary(previous, repeat, false)).toEqual(repeat);
    // Starting mid-sound, the same words would be the previous window heard again.
    expect(reconcileBoundary(previous, [seg(14, 16, 'can do for you')], true)).toEqual([]);
  });

  it('drops a segment that is entirely a repeat', () => {
    const previous = [seg(0, 5, 'the quick brown fox')];
    expect(reconcileBoundary(previous, [seg(4.5, 5, 'quick brown fox')])).toEqual([]);
  });

  it('removes word timings together with the words', () => {
    const trimmed = dropLeadingWords(
      {
        id: 'x',
        start: 1,
        end: 3,
        text: 'one two three',
        words: [
          { text: 'one', start: 1, end: 1.5 },
          { text: 'two', start: 1.5, end: 2 },
          { text: 'three', start: 2, end: 3 },
        ],
      },
      2,
    );
    expect(trimmed).toMatchObject({ text: 'three', start: 2, words: [{ text: 'three' }] });
  });
});

describe('insertSegments', () => {
  it('appends in order and places retried ranges between existing segments', () => {
    const transcript = [seg(0, 5, 'a'), seg(60, 65, 'c')];
    expect(insertSegments(transcript, [seg(70, 71, 'd')]).map((s) => s.text)).toEqual([
      'a',
      'c',
      'd',
    ]);
    expect(insertSegments(transcript, [seg(30, 35, 'b')]).map((s) => s.text)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });
});

describe('computeProgress', () => {
  it('reports measured fraction and withholds estimates until enough work is done', () => {
    const early = computeProgress({
      startSec: 0,
      processedSec: 30,
      totalSec: 3600,
      activeMs: 4000,
      windowsDone: 1,
    });
    expect(early.fraction).toBeCloseTo(30 / 3600, 6);
    expect(early.speed).toBeNull();
    expect(early.etaSec).toBeNull();
  });

  it('estimates speed and remaining time from active processing time', () => {
    const later = computeProgress({
      startSec: 0,
      processedSec: 600,
      totalSec: 3600,
      activeMs: 60_000,
      windowsDone: 20,
    });
    expect(later.speed).toBeCloseTo(10, 6);
    expect(later.etaSec).toBeCloseTo(300, 6);
  });

  it('measures speed from the resume point, not from zero', () => {
    const resumed = computeProgress({
      startSec: 1800,
      processedSec: 2400,
      totalSec: 3600,
      activeMs: 120_000,
      windowsDone: 20,
    });
    expect(resumed.speed).toBeCloseTo(5, 6);
    expect(resumed.fraction).toBeCloseTo(2 / 3, 6);
  });

  it('handles unknown totals and formats speed', () => {
    const unknown = computeProgress({
      startSec: 0,
      processedSec: 100,
      totalSec: null,
      activeMs: 10_000,
      windowsDone: 4,
    });
    expect(unknown.fraction).toBeNull();
    expect(unknown.etaSec).toBeNull();
    expect(formatSpeed(12.34)).toBe('12x');
    expect(formatSpeed(0.84)).toBe('0.8x');
  });
});
