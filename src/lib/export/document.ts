import { displayText, isEdited, type Edits } from '../editor/edits';
import type { SourceDetails } from '../import/types';
import { NO_SPACE_LANGUAGES, languageName } from '../whisper/languages';
import type { TranscriptGap, TranscriptSegment, TranscriptWord } from '../transcript/types';
import { sanitizeDisplayName, stripUnsafeCharacters } from '../text/sanitize';

export interface ExportSegment {
  id: string;
  start: number;
  end: number;
  text: string;
  /** The model's text when the user edited this segment. */
  originalText?: string;
  words?: TranscriptWord[];
  language?: string;
}

/**
 * Where an imported recording came from (provenance). Only the link as it is shown is kept:
 * credentials, access tokens and signatures are removed before a link is stored or exported.
 */
export interface ExportOrigin {
  type: 'url';
  /** The link without credentials or sensitive parameters. */
  url: string;
  host: string;
  /** True when parameters were removed from the link. */
  redacted: boolean;
  /** Where the link led after redirects (also without sensitive parameters), if elsewhere. */
  finalUrl: string | null;
  /** The type the server reported. */
  contentType: string | null;
  sizeBytes: number | null;
  /** Container recognized from the media itself. */
  container: string | null;
  importedAt: number | null;
  /** What is known about the original and its audio, when the companion retrieved it. */
  details?: SourceDetails | null;
}

/**
 * The canonical transcript every export format is generated from, so Markdown, text, subtitles,
 * and JSON always agree with each other.
 */
export interface ExportDocument {
  /** The source file name with control and bidi-override characters removed. */
  sourceName: string;
  durationSec: number | null;
  /** Spoken language (detected or chosen). */
  language: string | null;
  /** "translate" means the text is an English translation of the spoken language. */
  task: 'transcribe' | 'translate' | null;
  model: string | null;
  createdAt: number | null;
  completedAt: number | null;
  /** False while transcription is running, paused, stopped, or has gaps. */
  complete: boolean;
  /** Media time processed so far (equals the duration when complete). */
  processedSec: number;
  segments: ExportSegment[];
  gaps: TranscriptGap[];
  /** Set for media imported from a link; null for local files. */
  origin: ExportOrigin | null;
}

export interface DocumentInput {
  sourceName: string;
  durationSec: number | null;
  language: string | null;
  task?: 'transcribe' | 'translate' | null;
  model: string | null;
  createdAt: number | null;
  completedAt: number | null;
  complete: boolean;
  processedSec: number;
  segments: readonly TranscriptSegment[];
  edits: Edits;
  gaps: readonly TranscriptGap[];
  /** Export the model's original text instead of the edited text. */
  useOriginal?: boolean;
  origin?: ExportOrigin | null;
}

export function buildExportDocument(input: DocumentInput): ExportDocument {
  const segments: ExportSegment[] = [];
  for (const segment of input.segments) {
    const text = stripUnsafeCharacters(
      input.useOriginal ? segment.text : displayText(segment, input.edits),
    ).trim();
    if (!text) continue;
    const edited = !input.useOriginal && isEdited(segment, input.edits);
    segments.push({
      id: segment.id,
      start: segment.start,
      end: segment.end,
      text,
      ...(edited ? { originalText: segment.text } : {}),
      // Word timings describe the original wording; they are dropped for edited text.
      ...(segment.words && !edited ? { words: segment.words } : {}),
      ...(segment.language ? { language: segment.language } : {}),
    });
  }
  return {
    sourceName: sanitizeDisplayName(input.sourceName, 'Untitled file'),
    durationSec: input.durationSec,
    language: input.language,
    task: input.task ?? null,
    model: input.model,
    createdAt: input.createdAt,
    completedAt: input.completedAt,
    complete: input.complete && input.gaps.length === 0,
    processedSec: input.processedSec,
    segments,
    gaps: [...input.gaps].sort((a, b) => a.start - b.start),
    origin: input.origin ? cleanOrigin(input.origin) : null,
  };
}

function cleanOrigin(origin: ExportOrigin): ExportOrigin {
  return {
    ...origin,
    url: stripUnsafeCharacters(origin.url),
    host: stripUnsafeCharacters(origin.host),
    finalUrl: origin.finalUrl === null ? null : stripUnsafeCharacters(origin.finalUrl),
    contentType: origin.contentType === null ? null : stripUnsafeCharacters(origin.contentType),
    container: origin.container === null ? null : stripUnsafeCharacters(origin.container),
    details: origin.details ? cleanDetails(origin.details) : null,
  };
}

/** Text from a website: one line, without invisible characters. */
function cleanDetails(details: SourceDetails): SourceDetails {
  const clean = (value: string | null) =>
    value === null ? null : sanitizeDisplayName(value, '') || null;
  return {
    ...details,
    platform: clean(details.platform),
    title: clean(details.title),
    creator: clean(details.creator),
    webpageUrl: clean(details.webpageUrl),
    codec: clean(details.codec),
  };
}

/**
 * The link to name as the source, or null to name the file: links are left out when the user
 * turned them off, and local files have none.
 */
export function sourceUrl(document: ExportDocument, includeSourceUrl: boolean): string | null {
  return includeSourceUrl && document.origin ? document.origin.url : null;
}

/** The website and the creator of an imported recording, where known: left out like its link. */
export function sourceCredits(
  document: ExportDocument,
  includeSourceUrl: boolean,
): { label: string; value: string }[] {
  const details = includeSourceUrl ? document.origin?.details : null;
  return [
    { label: 'Website', value: details?.platform },
    { label: 'Creator', value: details?.creator },
  ].filter((credit): credit is { label: string; value: string } => Boolean(credit.value));
}

export function languageLabel(document: ExportDocument): string | null {
  if (document.task === 'translate') {
    return document.language && document.language !== 'en'
      ? `English (translated from ${languageName(document.language)})`
      : 'English';
  }
  return document.language ? languageName(document.language) : null;
}

/**
 * True when processing went all the way through the recording: what is missing, if anything, is
 * recorded as gaps (for example, a file that ends before its stated length).
 */
export function reachedEnd(document: ExportDocument): boolean {
  if (document.durationSec === null) return false;
  const covered = Math.max(document.processedSec, ...document.gaps.map((gap) => gap.end));
  return covered >= document.durationSec - 0.5;
}

/** Said in place of the transcript when there is no text at all, so an empty file is explained. */
export function emptyTranscriptNote(document: ExportDocument): string | null {
  if (document.segments.length > 0 || document.gaps.length > 0) return null;
  return document.complete ? 'No speech was detected.' : 'Nothing has been transcribed yet.';
}

/** The language the text is written in: English for translations, else the spoken language. */
export function writtenLanguage(document: ExportDocument, segment?: ExportSegment): string {
  if (document.task === 'translate') return 'en';
  return segment?.language ?? document.language ?? '';
}

/** True for scripts written without spaces between words (Chinese, Japanese, Thai, ...). */
export function isUnspaced(document: ExportDocument, segment?: ExportSegment): boolean {
  return NO_SPACE_LANGUAGES.has(writtenLanguage(document, segment));
}

/** Joins segment texts, without spaces for languages that do not use them. */
export function joinTexts(segments: readonly ExportSegment[], document: ExportDocument): string {
  let result = '';
  for (const segment of segments) {
    if (!result) {
      result = segment.text;
      continue;
    }
    result += isUnspaced(document, segment) ? segment.text : ` ${segment.text}`;
  }
  return result;
}

const SENTENCE_END = /[.!?。！？…]["'”’)\]]*$/u;

/**
 * Groups segments into readable paragraphs: a new paragraph starts after a pause of at least
 * `pauseSec`, or once a paragraph is long and the previous segment ends a sentence. Only
 * whitespace changes; the words are never altered.
 */
export function paragraphs(
  segments: readonly ExportSegment[],
  { pauseSec = 2, maxCharacters = 700 } = {},
): ExportSegment[][] {
  const result: ExportSegment[][] = [];
  let current: ExportSegment[] = [];
  let length = 0;
  for (const segment of segments) {
    const previous = current[current.length - 1];
    const pause = previous ? segment.start - previous.end : 0;
    const longEnough = length >= maxCharacters && previous && SENTENCE_END.test(previous.text);
    if (previous && (pause >= pauseSec || longEnough)) {
      result.push(current);
      current = [];
      length = 0;
    }
    current.push(segment);
    length += segment.text.length + 1;
  }
  if (current.length > 0) result.push(current);
  return result;
}

/**
 * Groups segments into timestamped blocks. With an interval of 0 every segment is its own
 * block; otherwise the recording is divided into fixed intervals (00:00:00-00:00:15,
 * 00:00:15-00:00:30, ...) and a block starts with the first segment of each interval. Block
 * labels therefore never drift from the segments' own timestamps. Whole seconds are compared the
 * same way timestamps are printed (truncated), so a segment shown at 00:00:30 is never filed
 * under 00:00:15.
 */
export function timeBlocks(
  segments: readonly ExportSegment[],
  intervalSec: number,
): { start: number; segments: ExportSegment[] }[] {
  const interval = (seconds: number) =>
    Math.floor(Math.floor(Math.round(seconds * 1000) / 1000) / intervalSec);
  const blocks: { start: number; segments: ExportSegment[] }[] = [];
  for (const segment of segments) {
    const block = blocks[blocks.length - 1];
    if (!block || intervalSec <= 0 || interval(segment.start) > interval(block.start)) {
      blocks.push({ start: segment.start, segments: [segment] });
    } else {
      block.segments.push(segment);
    }
  }
  return blocks;
}
