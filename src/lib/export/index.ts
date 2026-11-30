import { strToU8, zipSync } from 'fflate';
import { formatTimestamp } from '../format/time';
import {
  emptyTranscriptNote,
  joinTexts,
  languageLabel,
  paragraphs,
  timeBlocks,
  type ExportDocument,
} from './document';
import { outputFileName, uniqueNames } from './filename';
import { partialStatus, toMarkdown, type MarkdownOptions } from './markdown';
import { toSrt, toVtt } from './subtitles';

export type ExportFormat = 'md' | 'txt' | 'srt' | 'vtt' | 'json';

export interface ExportOptions {
  markdown: MarkdownOptions;
  /** For plain text: put [HH:MM:SS] before each block. */
  textTimestamps: boolean;
}

export interface ExportFile {
  filename: string;
  mimeType: string;
  content: string;
}

export const FORMAT_LABELS: Record<ExportFormat, string> = {
  md: 'Markdown (.md)',
  txt: 'Plain text (.txt)',
  srt: 'SubRip subtitles (.srt)',
  vtt: 'WebVTT subtitles (.vtt)',
  json: 'JSON (.json)',
};

const MIME_TYPES: Record<ExportFormat, string> = {
  md: 'text/markdown;charset=utf-8',
  txt: 'text/plain;charset=utf-8',
  srt: 'application/x-subrip;charset=utf-8',
  vtt: 'text/vtt;charset=utf-8',
  json: 'application/json;charset=utf-8',
};

export function toPlainText(
  document: ExportDocument,
  timestamps: boolean,
  intervalSec = 15,
): string {
  const header: string[] = [];
  header.push(`Source: ${document.sourceName}`);
  if (document.durationSec !== null)
    header.push(`Duration: ${formatTimestamp(document.durationSec)}`);
  const language = languageLabel(document);
  if (language) header.push(`Language: ${language}`);
  const status = partialStatus(document);
  if (status) header.push(`Status: ${status}`);
  const empty = emptyTranscriptNote(document);
  const body = empty
    ? [empty]
    : timestamps
      ? timeBlocks(document.segments, intervalSec).map(
          (block) => `[${formatTimestamp(block.start)}] ${joinTexts(block.segments, document)}`,
        )
      : paragraphs(document.segments).map((group) => joinTexts(group, document));
  return `${[header.join('\n'), ...body].join('\n\n').trim()}\n`;
}

export function toJson(document: ExportDocument): string {
  return `${JSON.stringify(
    {
      format: 'transcriber-transcript',
      version: 1,
      source: { name: document.sourceName, durationSec: document.durationSec },
      language: document.language,
      task: document.task,
      model: document.model,
      createdAt: document.createdAt ? new Date(document.createdAt).toISOString() : null,
      completedAt: document.completedAt ? new Date(document.completedAt).toISOString() : null,
      complete: document.complete,
      processedSec: document.processedSec,
      segments: document.segments.map((segment) => ({
        id: segment.id,
        start: segment.start,
        end: segment.end,
        text: segment.text,
        edited: segment.originalText !== undefined,
        ...(segment.originalText !== undefined ? { originalText: segment.originalText } : {}),
        ...(segment.language ? { language: segment.language } : {}),
        ...(segment.words ? { words: segment.words } : {}),
      })),
      gaps: document.gaps,
    },
    null,
    2,
  )}\n`;
}

/** Renders one transcript in one format. Every format reads the same document. */
export function exportTranscript(
  document: ExportDocument,
  format: ExportFormat,
  options: ExportOptions,
): ExportFile {
  const content =
    format === 'md'
      ? toMarkdown(document, options.markdown)
      : format === 'txt'
        ? toPlainText(document, options.textTimestamps, options.markdown.intervalSec)
        : format === 'srt'
          ? toSrt(document)
          : format === 'vtt'
            ? toVtt(document)
            : toJson(document);
  return {
    filename: outputFileName(document.sourceName, format, !document.complete),
    mimeType: MIME_TYPES[format],
    content,
  };
}

/** Packs several exported transcripts into one ZIP archive with unique file names. */
export function zipTranscripts(files: readonly ExportFile[]): Uint8Array {
  const names = uniqueNames(files.map((file) => file.filename));
  const entries: Record<string, Uint8Array> = {};
  files.forEach((file, index) => {
    entries[names[index] as string] = strToU8(file.content);
  });
  return zipSync(entries, { level: 6, mtime: new Date() });
}

export type { MarkdownOptions } from './markdown';
export { markdownPreset } from './markdown';
