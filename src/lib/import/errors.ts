import { formatBytes } from '../format/bytes';
import type { ImportErrorCode, ImportErrorInfo } from './types';

/** Details that make an error message specific. None of them is ever a URL. */
export interface ImportErrorContext {
  status?: number;
  platformName?: string;
  pageLabel?: string;
  receivedBytes?: number;
  totalBytes?: number | null;
  /** What the content turned out to be, e.g. "an AVI video" or "an image". */
  formatName?: string;
  /** True when the content is a media container the browser cannot read (not a document). */
  convertible?: boolean;
  limitBytes?: number;
  /** Free storage space, when it is known (with `totalBytes` as the space needed). */
  availableBytes?: number;
  scheme?: string;
  /** Whether the bytes received so far are kept, so a retry continues from them. */
  resumable?: boolean;
  /** The import stopped because the page was closed or reloaded. */
  pageClosed?: boolean;
  /** Where media that is gone was kept. */
  storage?: 'opfs' | 'memory' | null;
}

const UPLOAD_INSTEAD = 'You can download the file yourself and add it with Upload files instead.';

function schemeMessage(scheme: string | undefined): { message: string; hint: string } {
  switch (scheme) {
    case 'javascript:':
      return {
        message: 'Scripts cannot be imported.',
        hint: 'Enter a link to a video or audio file, starting with https://.',
      };
    case 'file:':
      return {
        message: 'Files on this device are added with Upload files, not as a link.',
        hint: 'Switch to Upload files and choose the file.',
      };
    case 'data:':
    case 'blob:':
      return {
        message: 'Data links cannot be imported.',
        hint: 'Use a web link starting with https://, or add the file with Upload files.',
      };
    default:
      return {
        message: `Links starting with ${scheme ?? 'this scheme'} are not supported.`,
        hint: 'Use a link starting with https:// (or http://).',
      };
  }
}

/** Explains a failed import: what happened, and what the user can do about it. */
export function describeImportError(
  code: ImportErrorCode,
  context: ImportErrorContext = {},
): ImportErrorInfo {
  const status = context.status;
  const http = status !== undefined ? ` (HTTP ${status})` : '';
  const withStatus = (info: Omit<ImportErrorInfo, 'code' | 'status'>): ImportErrorInfo => ({
    code,
    ...info,
    ...(status !== undefined ? { status } : {}),
  });
  const received = formatBytes(context.receivedBytes ?? 0);

  switch (code) {
    case 'invalid-url':
      return withStatus({
        message: 'This is not a complete web address.',
        hint: 'Enter a link such as https://example.com/video.mp4.',
        retryable: false,
      });
    case 'unsupported-scheme':
      return withStatus({ ...schemeMessage(context.scheme), retryable: false });
    case 'credentials-in-url':
      return withStatus({
        message: 'Links that contain a user name or password cannot be imported.',
        hint: 'Remove the part before "@" from the address. Transcriber never sends passwords to other sites.',
        retryable: false,
      });
    case 'private-network':
      return withStatus({
        message:
          'This link points to this device or your local network, which is blocked by default.',
        hint: 'If you trust this address, turn on "Allow links to this device and the local network" in Settings, under Imports from links.',
        retryable: false,
      });
    case 'insecure-url':
      return withStatus({
        message:
          'This page uses a secure connection, so the browser blocks insecure http:// downloads.',
        hint: 'Use an https:// link to the file.',
        retryable: false,
      });
    case 'platform-page':
      return withStatus({
        message: `This is a ${context.pageLabel ?? 'video page'}, not a direct media file. Direct ${
          context.platformName ?? 'video site'
        } imports are not currently supported.`,
        hint: 'You can upload an authorized local copy instead.',
        retryable: false,
      });
    case 'webpage':
      return withStatus({
        message: 'This link opened a web page, not a video or audio file.',
        hint: 'Use a direct link to the media file itself, for example one ending in .mp4 or .mp3.',
        retryable: false,
      });
    case 'network':
      return withStatus({
        message:
          'Your browser could not retrieve this media. The host may block cross-origin access, require authentication, or be unavailable.',
        hint: 'You can upload a local copy instead.',
        retryable: true,
        companionMayHelp: true,
      });
    case 'auth-required':
      return withStatus({
        message: `This link requires signing in${http}.`,
        hint: 'Transcriber does not send passwords or cookies to other sites. Download the file while signed in and add it with Upload files.',
        retryable: false,
      });
    case 'access-denied':
      return withStatus({
        message: `The host denied access to this media${http}.`,
        hint: 'It may only allow downloads from its own pages, or the link may have expired. Get a new link, or upload a local copy.',
        retryable: false,
      });
    case 'not-found':
      return withStatus({
        message: `Nothing was found at this link${http}.`,
        hint: 'Check that the address is complete and correct.',
        retryable: false,
      });
    case 'expired':
      return withStatus({
        message: `This link has expired or is no longer valid${http}.`,
        hint: 'Get a new link from where you found it, then replace the link and try again.',
        retryable: false,
      });
    case 'unavailable':
      return withStatus({
        message:
          status === 429
            ? `The host is limiting how often it can be downloaded${http}.`
            : `The host could not provide the media right now${http}.`,
        hint: 'Try again in a few minutes.',
        retryable: true,
      });
    case 'http-error':
      return withStatus({
        message: `The host answered with an error${http}.`,
        hint: UPLOAD_INSTEAD,
        retryable: true,
      });
    case 'redirect-blocked':
      return withStatus({
        message:
          'The link redirected to an address that cannot be imported (an insecure or local address).',
        hint: 'Use a direct https:// link to the file.',
        retryable: false,
      });
    case 'unsupported-format':
      return withStatus({
        message: context.convertible
          ? `This link points to ${context.formatName ?? 'a media file'}, a format Transcriber cannot read.`
          : `This link points to ${context.formatName ?? 'a file'}, not a video or audio file.`,
        hint: context.convertible
          ? 'Convert it to MP4, WebM, MP3, or WAV, then add it with Upload files.'
          : 'Use a link to a video or audio file.',
        retryable: false,
        ...(context.convertible ? { companionMayHelp: true } : {}),
      });
    case 'empty':
      return withStatus({
        message: 'The link returned an empty file.',
        hint: 'Check the link, or upload a local copy instead.',
        retryable: false,
      });
    case 'interrupted':
      if (context.pageClosed) {
        return withStatus({
          message:
            (context.receivedBytes ?? 0) > 0
              ? `The import stopped when the page closed, after ${received}.`
              : 'The import stopped when the page closed.',
          hint: context.resumable
            ? 'Resume the download to continue from where it stopped.'
            : 'Retry the import to download it again.',
          retryable: true,
        });
      }
      return withStatus({
        message: `The download was interrupted after ${received}.`,
        hint: context.resumable
          ? 'Retry to continue from where it stopped.'
          : 'Retry to download it again.',
        retryable: true,
      });
    case 'incomplete':
      return withStatus({
        message: `The download ended early: ${received} of ${formatBytes(
          context.totalBytes ?? 0,
        )} arrived.`,
        hint: 'The connection may have dropped. Retry to download the rest.',
        retryable: true,
      });
    case 'storage-full':
      return withStatus({
        message:
          context.availableBytes !== undefined && context.totalBytes
            ? `There is not enough browser storage to save this media: it needs ${formatBytes(
                context.totalBytes,
              )}, and about ${formatBytes(context.availableBytes)} is available.`
            : 'There is not enough browser storage to save this media.',
        hint: 'Free up space (remove finished items, or downloaded models in Settings) and retry, or upload the file instead.',
        retryable: true,
      });
    case 'media-missing':
      return withStatus({
        message:
          context.storage === 'memory'
            ? 'The imported media was kept only in memory, which is cleared when the page closes.'
            : 'The imported media is no longer stored in this browser. The browser may have cleared it to free up space.',
        hint: 'Import it again from its link.',
        retryable: true,
      });
    case 'storage-unavailable':
      return withStatus({
        message: "The downloaded media could not be saved in this browser's storage.",
        hint: `Retry, or ${UPLOAD_INSTEAD.charAt(0).toLowerCase()}${UPLOAD_INSTEAD.slice(1)}`,
        retryable: true,
      });
    case 'too-large':
      return withStatus({
        message: `This browser can only keep downloads of up to ${formatBytes(
          context.limitBytes ?? 0,
        )} in memory, and this media is larger.`,
        hint: UPLOAD_INSTEAD,
        retryable: false,
        companionMayHelp: true,
      });
    case 'changed':
      return withStatus({
        message: 'The media at this link is not the same recording as before.',
        hint: 'Start over to transcribe it as a new recording, or replace the link with the original one.',
        retryable: false,
      });
    case 'cancelled':
      return withStatus({ message: 'Import cancelled.', retryable: true });
    case 'unknown':
      return withStatus({
        message: 'The media could not be imported.',
        hint: UPLOAD_INSTEAD,
        retryable: true,
      });
  }
}

/**
 * An import failure with its explanation. `code` is a plain property so it survives being passed
 * from a worker to the page.
 */
export class ImportError extends Error {
  readonly info: ImportErrorInfo;
  readonly code: ImportErrorInfo['code'];

  constructor(info: ImportErrorInfo) {
    super(info.message);
    this.name = 'ImportError';
    this.info = info;
    this.code = info.code;
  }
}

export function importError(code: ImportErrorCode, context?: ImportErrorContext): ImportError {
  return new ImportError(describeImportError(code, context));
}

export function isImportErrorInfo(value: unknown): value is ImportErrorInfo {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.code === 'string' &&
    typeof record.message === 'string' &&
    typeof record.retryable === 'boolean' &&
    (record.hint === undefined || typeof record.hint === 'string') &&
    (record.status === undefined || typeof record.status === 'number')
  );
}
