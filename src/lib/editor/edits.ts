import type { TranscriptSegment } from '../transcript/types';

/** Edited text per segment id. Segments without an entry show the model's original text. */
export type Edits = Readonly<Record<string, string>>;

export interface TextChange {
  id: string;
  /** Edited text before the change (undefined: original text). */
  before: string | undefined;
  /** Edited text after the change (undefined: back to the original text). */
  after: string | undefined;
}

export interface EditOperation {
  changes: TextChange[];
  /** Typing in the same segment within a short time is merged into one undo step. */
  coalesceKey?: string;
  at: number;
}

export function displayText(segment: TranscriptSegment, edits: Edits): string {
  return edits[segment.id] ?? segment.text;
}

export function isEdited(segment: TranscriptSegment, edits: Edits): boolean {
  return segment.id in edits;
}

/**
 * Builds the change for setting a segment's text. Setting it back to exactly the original
 * removes the edit, so the segment is no longer marked as edited.
 */
export function setTextChange(segment: TranscriptSegment, edits: Edits, text: string): TextChange {
  return {
    id: segment.id,
    before: edits[segment.id],
    after: text === segment.text ? undefined : text,
  };
}

export function applyChanges(edits: Edits, changes: readonly TextChange[], undo = false): Edits {
  const next: Record<string, string> = { ...edits };
  for (const change of undo ? [...changes].reverse() : changes) {
    const value = undo ? change.before : change.after;
    if (value === undefined) delete next[change.id];
    else next[change.id] = value;
  }
  return next;
}

export interface EditHistory {
  past: EditOperation[];
  future: EditOperation[];
}

export const EMPTY_HISTORY: EditHistory = { past: [], future: [] };
const COALESCE_MS = 1200;
const MAX_HISTORY = 500;

/** Records an operation, merging rapid typing in one segment into a single undo step. */
export function recordOperation(history: EditHistory, operation: EditOperation): EditHistory {
  const last = history.past[history.past.length - 1];
  if (
    last &&
    operation.coalesceKey &&
    last.coalesceKey === operation.coalesceKey &&
    operation.at - last.at < COALESCE_MS
  ) {
    const merged: EditOperation = {
      ...operation,
      // Keep the text from before the first keystroke of the group, even when that was the
      // original text (before === undefined).
      changes: operation.changes.map((change) => {
        const previous = last.changes.find((candidate) => candidate.id === change.id);
        return previous ? { ...change, before: previous.before } : change;
      }),
    };
    return { past: [...history.past.slice(0, -1), merged], future: [] };
  }
  return { past: [...history.past, operation].slice(-MAX_HISTORY), future: [] };
}

export function undo(
  edits: Edits,
  history: EditHistory,
): { edits: Edits; history: EditHistory } | null {
  const operation = history.past[history.past.length - 1];
  if (!operation) return null;
  return {
    edits: applyChanges(edits, operation.changes, true),
    history: { past: history.past.slice(0, -1), future: [operation, ...history.future] },
  };
}

export function redo(
  edits: Edits,
  history: EditHistory,
): { edits: Edits; history: EditHistory } | null {
  const [operation, ...rest] = history.future;
  if (!operation) return null;
  return {
    edits: applyChanges(edits, operation.changes),
    history: { past: [...history.past, operation], future: rest },
  };
}

export interface SearchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
}

export interface Match {
  segmentId: string;
  /** Position within the segment's displayed text. */
  index: number;
  length: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function searchPattern(query: string, options: SearchOptions = {}): RegExp | null {
  if (!query) return null;
  const body = escapeRegExp(query);
  const source = options.wholeWord ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : body;
  return new RegExp(source, options.caseSensitive ? 'gu' : 'giu');
}

/** Every occurrence of `query` in the displayed transcript, in reading order. */
export function findMatches(
  segments: readonly TranscriptSegment[],
  edits: Edits,
  query: string,
  options: SearchOptions = {},
): Match[] {
  const pattern = searchPattern(query, options);
  if (!pattern) return [];
  const matches: Match[] = [];
  for (const segment of segments) {
    const text = displayText(segment, edits);
    for (const match of text.matchAll(pattern)) {
      if (match[0].length === 0) continue;
      matches.push({ segmentId: segment.id, index: match.index, length: match[0].length });
    }
  }
  return matches;
}

/** Replaces one match; returns null if the match no longer fits the current text. */
export function replaceMatch(
  segments: readonly TranscriptSegment[],
  edits: Edits,
  match: Match,
  replacement: string,
): EditOperation | null {
  const segment = segments.find((candidate) => candidate.id === match.segmentId);
  if (!segment) return null;
  const text = displayText(segment, edits);
  if (match.index + match.length > text.length) return null;
  const next = text.slice(0, match.index) + replacement + text.slice(match.index + match.length);
  return { changes: [setTextChange(segment, edits, next)], at: Date.now() };
}

/** Replaces every match as one undoable operation. */
export function replaceAll(
  segments: readonly TranscriptSegment[],
  edits: Edits,
  query: string,
  replacement: string,
  options: SearchOptions = {},
): EditOperation | null {
  const pattern = searchPattern(query, options);
  if (!pattern) return null;
  const changes: TextChange[] = [];
  for (const segment of segments) {
    const text = displayText(segment, edits);
    pattern.lastIndex = 0;
    if (!pattern.test(text)) continue;
    pattern.lastIndex = 0;
    changes.push(
      setTextChange(
        segment,
        edits,
        text.replace(pattern, () => replacement),
      ),
    );
  }
  return changes.length > 0 ? { changes, at: Date.now() } : null;
}

const wordSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null;

/**
 * Counts words with the platform's Unicode word segmentation, which also handles languages
 * written without spaces (Chinese, Japanese, Thai). Falls back to whitespace splitting.
 */
export function countWords(text: string): number {
  if (!text.trim()) return 0;
  if (wordSegmenter) {
    let count = 0;
    for (const part of wordSegmenter.segment(text)) if (part.isWordLike) count += 1;
    return count;
  }
  return text.trim().split(/\s+/).length;
}

/** Counts user-perceived characters (grapheme clusters), so emoji and accents count once. */
export function countCharacters(text: string): number {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    let count = 0;
    for (const _ of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text))
      count++;
    return count;
  }
  return Array.from(text).length;
}
