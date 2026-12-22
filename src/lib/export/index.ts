import { strToU8, zipSync } from 'fflate';
import { formatTimestamp } from '../format/time';
import type { SourceDetails } from '../import/types';
import {
  emptyTranscriptNote,
  joinTexts,
  languageLabel,
  paragraphs,
  sourceCredits,
  sourceUrl,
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
  /**
   * Name an imported recording's link as its source (never with credentials, access tokens or
   * signatures, which are removed before a link is kept). On unless turned off.
   */
  includeSourceUrl?: boolean;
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
  includeSourceUrl = true,
): string {
  const header: string[] = [];
  header.push(`Source: ${sourceUrl(document, includeSourceUrl) ?? document.sourceName}`);
  for (const { label, value } of sourceCredits(document, includeSourceUrl))
    header.push(`${label}: ${value}`);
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

/** The JSON export's description of the source: the file, and for an import, its origin. */
function jsonSource(document: ExportDocument, includeSourceUrl: boolean) {
  const origin = document.origin;
  const base = { name: document.sourceName, durationSec: document.durationSec };
  if (!origin) return { ...base, type: 'file' };
  return {
    ...base,
    type: 'url',
    // The link (already without access parameters) only when links are exported.
    ...(includeSourceUrl
      ? {
          url: origin.url,
          host: origin.host,
          urlRedacted: origin.redacted,
          ...(origin.finalUrl ? { finalUrl: origin.finalUrl } : {}),
        }
      : {}),
    contentType: origin.contentType,
    sizeBytes: origin.sizeBytes,
    container: origin.container,
    importedAt: origin.importedAt ? new Date(origin.importedAt).toISOString() : null,
    ...(origin.details ? companionSource(origin.details, includeSourceUrl) : {}),
  };
}

/** Added for media the companion retrieved: the original apart from the audio made of it. */
function companionSource(details: SourceDetails, includeSourceUrl: boolean) {
  return {
    provider: 'companion',
    original: {
      title: details.title,
      ...(includeSourceUrl
        ? { platform: details.platform, creator: details.creator, webpageUrl: details.webpageUrl }
        : {}),
      durationSec: details.durationSeconds,
    },
    audio: { codec: details.codec, preparation: details.preparation },
  };
}

export function toJson(document: ExportDocument, includeSourceUrl = true): string {
  return `${JSON.stringify(
    {
      format: 'transcriber-transcript',
      version: 1,
      source: jsonSource(document, includeSourceUrl),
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
  const includeSourceUrl = options.includeSourceUrl !== false;
  const content =
    format === 'md'
      ? toMarkdown(document, { ...options.markdown, includeSourceUrl })
      : format === 'txt'
        ? toPlainText(
            document,
            options.textTimestamps,
            options.markdown.intervalSec,
            includeSourceUrl,
          )
        : format === 'srt'
          ? toSrt(document)
          : format === 'vtt'
            ? toVtt(document)
            : toJson(document, includeSourceUrl);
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
