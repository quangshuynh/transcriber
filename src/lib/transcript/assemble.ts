import type { TranscriptSegment, TranscriptWord } from './types';

export interface WindowSegment {
  /** Seconds from the window start. */
  start: number;
  end: number;
  text: string;
  words?: TranscriptWord[];
}

/** Rounds to milliseconds so floating-point noise never reaches exports. */
export function roundTime(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

/**
 * Converts window-relative segments to absolute media time, keeping every segment inside the
 * window and after the end of the transcript so far (timestamps never go backwards).
 */
export function toAbsoluteSegments(
  segments: readonly WindowSegment[],
  windowStartSec: number,
  windowEndSec: number,
  previousEndSec: number,
  makeId: () => string,
  language?: string,
): TranscriptSegment[] {
  const result: TranscriptSegment[] = [];
  let floor = previousEndSec;
  for (const segment of segments) {
    const text = segment.text.replace(/^\s+/, '').replace(/\s+$/, '');
    if (!text) continue;
    let start = Math.max(windowStartSec + segment.start, windowStartSec);
    let end = Math.min(windowStartSec + segment.end, windowEndSec);
    start = Math.max(start, floor);
    end = Math.max(end, start);
    const words = segment.words
      ?.map((word) => {
        const wordStart = Math.min(Math.max(windowStartSec + word.start, start), end);
        const wordEnd = Math.min(Math.max(windowStartSec + word.end, wordStart), end);
        return { text: word.text, start: roundTime(wordStart), end: roundTime(wordEnd) };
      })
      .filter((word) => word.text.trim().length > 0);
    result.push({
      id: makeId(),
      start: roundTime(start),
      end: roundTime(end),
      text,
      ...(words && words.length > 0 ? { words } : {}),
      ...(language ? { language } : {}),
    });
    floor = end;
  }
  return result;
}

/** Lower-cased word with surrounding punctuation removed, for comparisons only. */
export function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

function words(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

/**
 * Number of leading words of `next` that repeat the last words of `previous`. Requires at least
 * `minWords` matching words so that genuine repetition ("very, very") is kept.
 */
export function overlappingWordCount(previous: string, next: string, minWords = 3): number {
  const tail = words(previous).slice(-30).map(normalizeWord);
  const head = words(next).slice(0, 30).map(normalizeWord);
  const max = Math.min(tail.length, head.length);
  for (let length = max; length >= minWords; length--) {
    let match = true;
    for (let i = 0; i < length; i++) {
      if (tail[tail.length - length + i] !== head[i] || head[i] === '') {
        match = false;
        break;
      }
    }
    if (match) return length;
  }
  return 0;
}

/** Removes the first `count` words of a segment (and their word timings). */
export function dropLeadingWords(
  segment: TranscriptSegment,
  count: number,
): TranscriptSegment | null {
  if (count <= 0) return segment;
  const parts = segment.text.split(/(\s+)/);
  let removed = 0;
  let index = 0;
  while (index < parts.length && removed < count) {
    if ((parts[index] ?? '').trim()) removed += 1;
    index += 1;
  }
  const text = parts.slice(index).join('').trim();
  if (!text) return null;
  const remainingWords = segment.words?.slice(count);
  const start = remainingWords?.[0]?.start ?? segment.start;
  return {
    ...segment,
    text,
    start,
    ...(remainingWords ? { words: remainingWords } : {}),
  };
}

/**
 * Guards window boundaries against duplicated speech. Windows start where the previous one's
 * last complete segment ended, but timestamps are approximate, so the first words of a new
 * window can repeat the end of the previous one. Those repeated words are removed.
 *
 * This can only happen when the window starts in the middle of sound (`startsInSound`). A window
 * that starts in silence holds new speech, even if it repeats the previous words exactly, as
 * when a speaker repeats a sentence.
 */
export function reconcileBoundary(
  previous: readonly TranscriptSegment[],
  next: readonly TranscriptSegment[],
  startsInSound = true,
): TranscriptSegment[] {
  const last = previous[previous.length - 1];
  const [first, ...rest] = next;
  if (!last || !first || !startsInSound) return [...next];
  const recentText = previous
    .slice(-3)
    .map((segment) => segment.text)
    .join(' ');
  // Close in time and textually repeated: at least two words when the times overlap, three
  // otherwise.
  const close = first.start - last.end < 2;
  if (!close) return [...next];
  const minWords = first.start < last.end ? 2 : 3;
  const overlap = overlappingWordCount(recentText, first.text, minWords);
  if (overlap === 0) return [...next];
  const trimmed = dropLeadingWords(first, overlap);
  return trimmed ? [trimmed, ...rest] : rest;
}

/**
 * Inserts segments into a transcript kept in time order. Used both for appending new windows
 * and for placing retried ranges between existing segments.
 */
export function insertSegments(
  transcript: readonly TranscriptSegment[],
  segments: readonly TranscriptSegment[],
): TranscriptSegment[] {
  if (segments.length === 0) return [...transcript];
  const last = transcript[transcript.length - 1];
  const first = segments[0] as TranscriptSegment;
  if (!last || first.start >= last.start) return [...transcript, ...segments];
  return [...transcript, ...segments].sort((a, b) => a.start - b.start || a.end - b.end);
}
