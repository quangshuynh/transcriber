import { AUDIO_EXTENSIONS, VIDEO_EXTENSIONS, getExtension } from '../files/kinds';
import { sanitizeDisplayName } from '../text/sanitize';
import type { ContentSniff } from '../media/sniff';

const EXTENSION_FOR: Record<Extract<ContentSniff, { kind: 'media' }>['container'], string> = {
  mp4: 'mp4',
  mov: 'mov',
  webm: 'webm',
  matroska: 'mkv',
  mp3: 'mp3',
  wav: 'wav',
  ogg: 'ogg',
  flac: 'flac',
  adts: 'aac',
  mpegts: 'ts',
};

const MAX_NAME_LENGTH = 150;

/** Removes what cannot be in a file name: path separators, reserved and invisible characters. */
export function cleanFileName(name: string): string {
  const cleaned = sanitizeDisplayName(name, '')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  if (cleaned.length <= MAX_NAME_LENGTH) return cleaned;
  const extension = getExtension(cleaned);
  const keep = extension ? MAX_NAME_LENGTH - extension.length - 1 : MAX_NAME_LENGTH;
  return extension ? `${cleaned.slice(0, keep).trim()}.${extension}` : cleaned.slice(0, keep);
}

/**
 * The file name in a Content-Disposition header (RFC 6266), preferring the UTF-8 form. Browsers
 * only expose this header from other sites when the host allows it, so it is often missing.
 */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (extended?.[2]) {
    try {
      return decodeURIComponent(extended[2].trim().replace(/^"|"$/g, ''));
    } catch {
      // Malformed escapes: fall back to the plain form.
    }
  }
  const plain = /filename\s*=\s*("((?:\\.|[^"\\])*)"|[^;]+)/i.exec(header);
  if (!plain) return null;
  const value = plain[2] !== undefined ? plain[2].replace(/\\(.)/g, '$1') : (plain[1] ?? '');
  return value.trim() || null;
}

/**
 * The last segment of a link's path, decoded (e.g. "My%20Talk.mp4" gives "My Talk.mp4"). Pages
 * about a file on Wikimedia Commons are called "File:Speech.ogg", which names the file.
 */
export function filenameFromUrl(link: string): string | null {
  try {
    const last = new URL(link).pathname.split('/').filter(Boolean).pop();
    const segment = last?.replace(/^File:(?=.)/, '');
    if (!segment) return null;
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  } catch {
    return null;
  }
}

/**
 * A file name for downloaded media: from the server's Content-Disposition when it is readable,
 * otherwise from where the link led (after redirects), otherwise from the link itself. A name
 * without a media extension ("download", "watch.php") gets one from the recognized container; a
 * link without any usable name gets a name made from its host.
 */
export function mediaFileName(options: {
  disposition: string | null;
  finalUrl: string | null;
  url: string;
  host: string;
  container: string | null;
}): string {
  const candidates = [
    filenameFromDisposition(options.disposition),
    options.finalUrl ? filenameFromUrl(options.finalUrl) : null,
    filenameFromUrl(options.url),
  ];
  let name = '';
  for (const candidate of candidates) {
    const cleaned = candidate ? cleanFileName(candidate) : '';
    if (cleaned) {
      name = cleaned;
      break;
    }
  }
  if (!name) name = cleanFileName(`Media from ${options.host}`) || 'Imported media';
  const extension =
    options.container && options.container in EXTENSION_FOR
      ? EXTENSION_FOR[options.container as keyof typeof EXTENSION_FOR]
      : null;
  const current = getExtension(name);
  const isMedia = VIDEO_EXTENSIONS.includes(current) || AUDIO_EXTENSIONS.includes(current);
  if (extension && !isMedia) name = `${name}.${extension}`;
  return name;
}
