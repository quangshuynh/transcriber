import { formatTimestamp } from '../format/time';
import { isUnspaced, type ExportDocument, type ExportSegment } from './document';
import { escapeVttText, sanitizeSrtText } from './escape';

export interface Cue {
  start: number;
  end: number;
  lines: string[];
}

const MAX_LINE = 42;
const MAX_LINES = 2;
const MIN_CUE_SEC = 0.5;

/** Splits text into tokens that can be wrapped: words, or characters for unspaced scripts. */
function tokens(text: string, unspaced: boolean): string[] {
  return unspaced ? Array.from(text.replace(/\s+/g, '')) : text.split(/\s+/).filter(Boolean);
}

/** Greedy line wrapping at `width` characters. */
export function wrapLines(text: string, width = MAX_LINE, unspaced = false): string[] {
  const separator = unspaced ? '' : ' ';
  const lines: string[] = [];
  let line = '';
  for (const token of tokens(text, unspaced)) {
    const candidate = line ? `${line}${separator}${token}` : token;
    if (Array.from(candidate).length > width && line) {
      lines.push(line);
      line = token;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Turns segments into subtitle cues of at most two lines of 42 characters. Long segments are
 * split at word boundaries; each piece gets the time of its words when word timings exist, and
 * otherwise a share of the segment proportional to its length. Text is never changed, only
 * divided.
 */
export function buildCues(document: ExportDocument): Cue[] {
  const cues: Cue[] = [];
  for (const segment of document.segments) {
    const unspaced = isUnspaced(document, segment);
    const lines = wrapLines(segment.text, MAX_LINE, unspaced);
    const groups: string[][] = [];
    for (let i = 0; i < lines.length; i += MAX_LINES) groups.push(lines.slice(i, i + MAX_LINES));
    cues.push(...timeGroups(segment, groups, unspaced));
  }
  // Keep cues ordered and non-overlapping.
  for (let i = 1; i < cues.length; i++) {
    const previous = cues[i - 1]!;
    const cue = cues[i]!;
    if (cue.start < previous.end) previous.end = Math.max(previous.start, cue.start);
  }
  return cues.filter((cue) => cue.lines.length > 0);
}

function timeGroups(segment: ExportSegment, groups: string[][], unspaced: boolean): Cue[] {
  const duration = Math.max(segment.end - segment.start, MIN_CUE_SEC);
  if (groups.length <= 1) {
    return [{ start: segment.start, end: segment.start + duration, lines: groups[0] ?? [] }];
  }
  const words = segment.words;
  const totalLength = groups.reduce((sum, group) => sum + group.join(' ').length, 0);
  const cues: Cue[] = [];
  let cursor = segment.start;
  let wordIndex = 0;
  groups.forEach((group, index) => {
    const isLast = index === groups.length - 1;
    let end: number;
    if (words && words.length > 0 && !unspaced) {
      const count = group.join(' ').split(/\s+/).filter(Boolean).length;
      wordIndex = Math.min(words.length, wordIndex + count);
      end = isLast ? segment.end : (words[wordIndex - 1]?.end ?? cursor);
    } else {
      end = isLast
        ? segment.start + duration
        : cursor + (duration * group.join(' ').length) / Math.max(1, totalLength);
    }
    end = Math.max(end, cursor + 0.01);
    cues.push({ start: cursor, end, lines: group });
    cursor = end;
  });
  return cues;
}

export function toSrt(document: ExportDocument): string {
  return `${buildCues(document)
    .map((cue, index) => {
      const start = formatTimestamp(cue.start, { milliseconds: true, millisecondSeparator: ',' });
      const end = formatTimestamp(cue.end, { milliseconds: true, millisecondSeparator: ',' });
      return `${index + 1}\n${start} --> ${end}\n${sanitizeSrtText(cue.lines.join('\n'))}`;
    })
    .join('\n\n')}\n`;
}

export function toVtt(document: ExportDocument): string {
  const header = ['WEBVTT', ''];
  if (!document.complete) {
    header.push('NOTE', 'Partial transcript: parts of the recording are not transcribed yet.', '');
  }
  const cues = buildCues(document).map((cue) => {
    const start = formatTimestamp(cue.start, { milliseconds: true });
    const end = formatTimestamp(cue.end, { milliseconds: true });
    return `${start} --> ${end}\n${cue.lines.map(escapeVttText).join('\n')}`;
  });
  return `${[...header, cues.join('\n\n')].join('\n').trim()}\n`;
}
