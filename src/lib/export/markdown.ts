import { formatTimestamp } from '../format/time';
import {
  emptyTranscriptNote,
  reachedEnd,
  joinTexts,
  languageLabel,
  paragraphs,
  sourceCredits,
  sourceUrl,
  timeBlocks,
  type ExportDocument,
  type ExportSegment,
} from './document';
import { escapeMarkdownBlock, escapeMarkdownInline } from './escape';
import { baseName } from './filename';

export type MarkdownPreset = 'clean' | 'timestamped' | 'minimal';

export interface MarkdownOptions {
  preset: MarkdownPreset;
  /** Title, source, duration, and language at the top. */
  includeMetadata: boolean;
  /** A [HH:MM:SS] marker before each block of text. */
  includeTimestamps: boolean;
  /** Seconds between timestamps; 0 puts a timestamp on every segment. */
  intervalSec: number;
  /** Name an imported recording's link (without its access parameters) as the source. */
  includeSourceUrl?: boolean;
}

/** Characters that never start Markdown syntax: a link made only of them is written as is. */
const BARE_URL = /^https?:\/\/[A-Za-z0-9\-.:/?#@!&'+,;=%]+$/;
const ENTITY = /&#?[a-z0-9]+;/i;

/**
 * A link written so Markdown shows it exactly: as is when it is plain, otherwise as an autolink
 * (<...>), inside which nothing is interpreted. A serialized URL never contains spaces, < or >.
 */
export function markdownUrl(url: string): string {
  if (BARE_URL.test(url) && !ENTITY.test(url)) return url;
  return /[\s<>]/.test(url) ? escapeMarkdownInline(url) : `<${url}>`;
}

export function markdownPreset(preset: MarkdownPreset): MarkdownOptions {
  switch (preset) {
    case 'clean':
      return { preset, includeMetadata: true, includeTimestamps: false, intervalSec: 15 };
    case 'timestamped':
      return { preset, includeMetadata: true, includeTimestamps: true, intervalSec: 15 };
    case 'minimal':
      return { preset, includeMetadata: false, includeTimestamps: false, intervalSec: 15 };
  }
}

/** Human-readable status line for transcripts that are not finished or have gaps. */
export function partialStatus(document: ExportDocument): string | null {
  if (document.complete) return null;
  const count = document.gaps.length;
  const gaps = count > 0 ? `${count} part${count === 1 ? '' : 's'} could not be transcribed` : null;
  if (reachedEnd(document)) return gaps ? `Partial; ${gaps}` : 'Partial';
  let progress = `Partial, transcribed up to ${formatTimestamp(document.processedSec)}`;
  if (document.durationSec) progress += ` of ${formatTimestamp(document.durationSec)}`;
  return gaps ? `${progress}; ${gaps}` : progress;
}

function gapNote(start: number, end: number, plain: boolean): string {
  const note = `[Not transcribed: ${formatTimestamp(start)}–${formatTimestamp(end)}]`;
  return plain ? note : `*${note.replace(/[[\]]/g, '\\$&')}*`;
}

/**
 * Interleaves text blocks with notes for the parts of the recording that have no transcript, so
 * a partial transcript is never mistaken for a complete one.
 */
function withGaps<T extends { start: number }>(
  blocks: T[],
  document: ExportDocument,
  render: (block: T) => string,
  plain: boolean,
): string[] {
  const out: string[] = [];
  const gaps = document.gaps.filter((gap) => gap.end > gap.start);
  let next = 0;
  for (const block of blocks) {
    while (next < gaps.length && (gaps[next] as { start: number }).start <= block.start) {
      const gap = gaps[next++]!;
      out.push(gapNote(gap.start, gap.end, plain));
    }
    out.push(render(block));
  }
  while (next < gaps.length) {
    const gap = gaps[next++]!;
    out.push(gapNote(gap.start, gap.end, plain));
  }
  return out;
}

export function toMarkdown(document: ExportDocument, options: MarkdownOptions): string {
  const lines: string[] = [];
  const plain = options.preset === 'minimal';
  if (options.includeMetadata) {
    // A recording's title, where one is known; its file name lacks what file names cannot have.
    const title = document.origin?.details?.title ?? baseName(document.sourceName);
    const includeSourceUrl = options.includeSourceUrl !== false;
    lines.push(`# ${escapeMarkdownBlock(title) || 'Transcript'}`, '');
    const url = sourceUrl(document, includeSourceUrl);
    lines.push(`- Source: ${url ? markdownUrl(url) : escapeMarkdownInline(document.sourceName)}`);
    for (const { label, value } of sourceCredits(document, includeSourceUrl))
      lines.push(`- ${label}: ${escapeMarkdownInline(value)}`);
    if (document.durationSec !== null)
      lines.push(`- Duration: ${formatTimestamp(document.durationSec)}`);
    const language = languageLabel(document);
    if (language) lines.push(`- Language: ${language}`);
    const status = partialStatus(document);
    if (status) lines.push(`- Status: ${status}`);
    lines.push('', '## Transcript', '');
  }

  const textOf = (segments: ExportSegment[]) => escapeMarkdownBlock(joinTexts(segments, document));

  const empty = emptyTranscriptNote(document);
  let blocks: string[];
  if (empty) {
    blocks = [plain ? empty : `*${empty}*`];
  } else if (options.includeTimestamps) {
    blocks = withGaps(
      timeBlocks(document.segments, options.intervalSec),
      document,
      (block) => `[${formatTimestamp(block.start)}]\n${textOf(block.segments)}`,
      plain,
    );
  } else {
    blocks = withGaps(
      paragraphs(document.segments).map((group) => ({ start: group[0]!.start, group })),
      document,
      (block) => textOf(block.group),
      plain,
    );
  }
  lines.push(blocks.join('\n\n'));
  return `${lines.join('\n').trim()}\n`;
}
