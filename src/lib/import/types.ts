/**
 * Media that enters the queue from somewhere other than a file the user picked: a direct link to
 * a video or audio file, or a page that the optional companion retrieves the recording of.
 * Retrieving the media (an import) is kept apart from transcribing it: an imported recording
 * becomes an ordinary file in the one transcription queue, and these types describe where it came
 * from and how its retrieval went.
 */

/** Ways an import can be carried out: by the browser itself, or by the local companion. */
export type ImportProviderId = 'direct' | 'companion';

/** Video sites whose page addresses are recognized (their pages are not media files). */
export type PlatformId =
  | 'youtube'
  | 'x'
  | 'instagram'
  | 'tiktok'
  | 'facebook'
  | 'reddit'
  | 'vimeo'
  | 'twitch'
  | 'soundcloud';

/** What a link appears to point at, judged from the address alone (no request is made). */
export type UrlClassification =
  | {
      kind: 'direct';
      /** Extension in the path, lowercased (a hint only: the contents decide). */
      extension: string | null;
      /** Video or audio when the extension says so, otherwise unknown. */
      mediaHint: 'video' | 'audio' | null;
    }
  | {
      /** A page the companion can retrieve the recording of. */
      kind: 'companion-page';
      /** The source's id in the companion's protocol, e.g. "internet-archive". */
      source: string;
      /** The website's name, e.g. "Internet Archive". */
      sourceName: string;
    }
  | {
      kind: 'platform-page';
      platform: PlatformId;
      /** The site's name, e.g. "YouTube". */
      platformName: string;
      /** What the page is, e.g. "YouTube Shorts page". */
      pageLabel: string;
    };

/**
 * A link the user asked to import, after validation: what the import works from. The full URL is
 * needed to download; everything shown, stored for display, or exported uses `displayUrl`.
 */
export interface MediaSourceDescriptor {
  /** The normalized URL, as it is requested. May contain access tokens. */
  url: string;
  /** The URL without credentials or sensitive parameters, safe to show, store, and export. */
  displayUrl: string;
  host: string;
  /** True when parameters were removed from `displayUrl`. */
  redacted: boolean;
  classification: UrlClassification;
  provider: ImportProviderId;
}

/** Where an import is. Once it is `ready`, the transcription queue takes over the item. */
export type ImportStatus =
  /** Waiting for a download slot. */
  | 'queued'
  /** The request was sent; waiting for the server (or the companion) to answer. */
  | 'connecting'
  /** The companion is retrieving the media; `companion` says how far it is. */
  | 'retrieving'
  /** Receiving the media. */
  | 'downloading'
  /** The download finished; checking that it is complete and is media. */
  | 'validating'
  /** Stored and handed to the transcription queue. */
  | 'ready'
  | 'failed'
  | 'cancelled'
  /** Stopped by a reload or crash; can continue. */
  | 'interrupted';

/** Statuses in which an import is still making progress on its own. */
export const IMPORT_IN_PROGRESS: readonly ImportStatus[] = [
  'queued',
  'connecting',
  'retrieving',
  'downloading',
  'validating',
];

export type ImportErrorCode =
  | 'invalid-url'
  | 'unsupported-scheme'
  | 'credentials-in-url'
  | 'private-network'
  | 'insecure-url'
  | 'platform-page'
  /** The server answered with a web page instead of media. */
  | 'webpage'
  /** No response: blocked by the browser (CORS), offline, or the host is unreachable. */
  | 'network'
  | 'auth-required'
  | 'access-denied'
  | 'not-found'
  | 'expired'
  | 'unavailable'
  | 'http-error'
  | 'redirect-blocked'
  | 'unsupported-format'
  | 'empty'
  /** The connection broke while receiving. */
  | 'interrupted'
  /** The server sent fewer bytes than it announced. */
  | 'incomplete'
  | 'storage-full'
  | 'storage-unavailable'
  /** More than the in-memory fallback can hold. */
  | 'too-large'
  /** A continued or repeated download is not the same recording as before. */
  | 'changed'
  /** Imported media that is no longer stored (cleared by the browser, or kept only in memory). */
  | 'media-missing'
  | 'cancelled'
  | 'unknown';

/** A problem with the companion or reported by it; see lib/companion/errors.ts. */
export type CompanionErrorCode = `companion-${string}`;

/** A failed import, explained for the user. */
export interface ImportErrorInfo {
  code: ImportErrorCode | CompanionErrorCode;
  message: string;
  /** What the user can do about it. */
  hint?: string;
  /** The HTTP status, when the server answered. */
  status?: number;
  /** Whether trying the same link again could work. */
  retryable: boolean;
  /** True when the browser cannot retrieve this media, but the companion may be able to. */
  companionMayHelp?: boolean;
}

/** What the companion found out about a recording, beyond the file itself. */
export interface SourceDetails {
  /** The website it came from, e.g. "Internet Archive"; null for a direct link to a file. */
  platform: string | null;
  title: string | null;
  /** Who made or uploaded it. */
  creator: string | null;
  /** The page it was retrieved from; null for a direct link to a file. */
  webpageUrl: string | null;
  durationSeconds: number | null;
  /** Codec of the retrieved audio, e.g. "opus". */
  codec: string | null;
  /** Kept as it was, copied out of a video unchanged, or converted (without loss). */
  preparation: 'original' | 'extracted' | 'converted';
}

/** Facts about the remote media, from the link and the server's answer. */
export interface RemoteMediaMetadata {
  /** Sanitized file name, from the response or the link. */
  filename: string;
  /** The type the server reported; it can be wrong, the contents decide. */
  contentType: string | null;
  /** Size the server reported; null when it did not say. */
  totalBytes: number | null;
  /** The server's Last-Modified, used to check that a continued download is the same file. */
  lastModified: string | null;
  /** Where the link led after redirects, without sensitive parameters; null if it did not move. */
  finalDisplayUrl: string | null;
  /** Container recognized from the first bytes (e.g. "mp4", "webm"), or null. */
  container: string | null;
  /** Only for media the companion retrieved. */
  details?: SourceDetails;
}

/**
 * Bytes downloaded again before a resume point, in case the last write before a crash was torn.
 * A download that stored no more than this starts over instead of continuing.
 */
export const RESUME_OVERLAP = 64 * 1024;

/** True when a stopped download kept enough to continue rather than start over. */
export function canResumeDownload(state: Pick<ImportState, 'receivedBytes' | 'storage'>): boolean {
  return state.storage !== null && state.receivedBytes > RESUME_OVERLAP;
}

/** Download progress in real byte counts. */
export interface ImportProgress {
  receivedBytes: number;
  /** Null while the size is unknown: progress is then shown without a percentage. */
  totalBytes: number | null;
}

/** How far the companion is with retrieving media, before the browser receives any of it. */
export interface CompanionProgress {
  stage: 'waiting' | 'checking' | 'retrieving' | 'preparing';
  /** Bytes the companion received; none of them is in the browser yet. */
  receivedBytes: number;
  totalBytes: number | null;
  /** How much of the recording is converted or copied, while preparing it. */
  preparedSeconds: number | null;
  /** Length of the recording, when the website says. */
  durationSeconds: number | null;
}

/** How a URL import is going. */
export interface ImportState {
  status: ImportStatus;
  /** Bytes received and stored (real counts, never estimated). */
  receivedBytes: number;
  /** Size from the server; null while unknown, so progress is shown without a percentage. */
  totalBytes: number | null;
  error: ImportErrorInfo | null;
  /** Downloads started for this item, including retries. */
  attempts: number;
  /** Start transcribing once the media is ready. */
  autoTranscribe: boolean;
  /** Where the media is kept while it is needed; null when nothing is stored. */
  storage: 'opfs' | 'memory' | null;
  /** Set while the status is `retrieving`. */
  companion?: CompanionProgress | null;
  startedAt: number | null;
  finishedAt: number | null;
}

/**
 * Where a queue item's media came from, kept with its transcript (provenance). Local files have
 * no source record.
 */
export interface RemoteSource {
  type: 'url';
  provider: ImportProviderId;
  /**
   * The link as requested, possibly with access tokens. Kept only while it is needed to download
   * (or download again); null afterwards and in anything restored without it.
   */
  url: string | null;
  displayUrl: string;
  host: string;
  redacted: boolean;
  metadata: RemoteMediaMetadata | null;
  /** When the media finished downloading. */
  importedAt: number | null;
  import: ImportState;
}

export function createImportState(autoTranscribe: boolean): ImportState {
  return {
    status: 'queued',
    receivedBytes: 0,
    totalBytes: null,
    error: null,
    attempts: 0,
    autoTranscribe,
    storage: null,
    startedAt: null,
    finishedAt: null,
  };
}

export function createRemoteSource(
  descriptor: MediaSourceDescriptor,
  autoTranscribe: boolean,
): RemoteSource {
  return {
    type: 'url',
    provider: descriptor.provider,
    url: descriptor.url,
    displayUrl: descriptor.displayUrl,
    host: descriptor.host,
    redacted: descriptor.redacted,
    metadata: null,
    importedAt: null,
    import: createImportState(autoTranscribe),
  };
}

const IMPORT_STATUS_LABELS: Record<ImportStatus, string> = {
  queued: 'Waiting to import',
  connecting: 'Connecting',
  retrieving: 'Retrieving',
  downloading: 'Downloading',
  validating: 'Validating media',
  ready: 'Imported',
  failed: 'Import failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
};

const COMPANION_STAGE_LABELS: Record<CompanionProgress['stage'], string> = {
  waiting: 'Waiting for companion',
  checking: 'Retrieving details',
  retrieving: 'Retrieving audio',
  preparing: 'Preparing audio',
};

/** What an import is doing, as the interface names it. */
export function importStatusLabel(source: Pick<RemoteSource, 'provider' | 'import'>): string {
  const { status, companion } = source.import;
  if (source.provider === 'companion') {
    if (status === 'connecting') return 'Connecting to companion';
    if (status === 'retrieving' && companion) return COMPANION_STAGE_LABELS[companion.stage];
    if (status === 'downloading') return 'Transferring audio';
  }
  return IMPORT_STATUS_LABELS[status];
}
