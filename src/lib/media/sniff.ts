/**
 * Recognizes container formats the demuxer cannot read, so the user gets a specific explanation
 * instead of "unrecognized file". Works on the first bytes of the file only.
 */
export type SniffedFormat = 'avi' | 'asf' | 'flv' | 'realmedia' | 'mpeg-ps' | 'amr' | null;

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

export function sniffUnsupportedFormat(header: Uint8Array): SniffedFormat {
  if (header.length >= 12 && ascii(header, 0, 4) === 'RIFF' && ascii(header, 8, 4) === 'AVI ') {
    return 'avi';
  }
  // ASF / WMV / WMA header object GUID 30 26 B2 75 8E 66 CF 11.
  if (
    header.length >= 8 &&
    header[0] === 0x30 &&
    header[1] === 0x26 &&
    header[2] === 0xb2 &&
    header[3] === 0x75 &&
    header[4] === 0x8e &&
    header[5] === 0x66 &&
    header[6] === 0xcf &&
    header[7] === 0x11
  ) {
    return 'asf';
  }
  if (header.length >= 3 && ascii(header, 0, 3) === 'FLV') return 'flv';
  if (header.length >= 4 && ascii(header, 0, 4) === '.RMF') return 'realmedia';
  if (
    header.length >= 4 &&
    header[0] === 0x00 &&
    header[1] === 0x00 &&
    header[2] === 0x01 &&
    header[3] === 0xba
  ) {
    return 'mpeg-ps';
  }
  if (header.length >= 5 && ascii(header, 0, 5) === '#!AMR') return 'amr';
  return null;
}

export const SNIFFED_FORMAT_NAMES: Record<Exclude<SniffedFormat, null>, string> = {
  avi: 'AVI',
  asf: 'Windows Media (WMV/WMA)',
  flv: 'Flash Video (FLV)',
  realmedia: 'RealMedia',
  'mpeg-ps': 'MPEG program stream (MPG/VOB)',
  amr: 'AMR',
};

/** What the first bytes of a download say it is, before the demuxer looks at it. */
export type ContentSniff =
  | {
      kind: 'media';
      /** Container family, for naming a file that has no extension. */
      container:
        'mp4' | 'mov' | 'webm' | 'matroska' | 'mp3' | 'wav' | 'ogg' | 'flac' | 'adts' | 'mpegts';
    }
  /** Media in a container the browser cannot read (AVI, Windows Media, ...). */
  | { kind: 'unsupported-media'; name: string }
  /** Not media at all: a web page, a document, an image, an archive, a streaming playlist. */
  | {
      kind: 'document';
      document: 'html' | 'xml' | 'json' | 'text' | 'pdf' | 'image' | 'archive' | 'playlist';
    }
  | { kind: 'unknown' };

/** Bytes needed to recognize every signature below. */
export const SNIFF_BYTES = 512;

/** ISO base media brands that are still images, not video or audio. */
const IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'heim', 'heis', 'mif1', 'msf1']);

function startsWithAscii(bytes: Uint8Array, text: string, at = 0): boolean {
  if (bytes.length < at + text.length) return false;
  for (let index = 0; index < text.length; index++) {
    if (bytes[at + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/** The start of the content as text (skipping a byte order mark and white space), lowercased. */
function leadingText(bytes: Uint8Array): string {
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  while (start < bytes.length && [0x09, 0x0a, 0x0d, 0x20].includes(bytes[start] as number)) start++;
  return String.fromCharCode(...bytes.subarray(start, start + 256)).toLowerCase();
}

/** True when the bytes look like text: no NUL bytes and almost no other control characters. */
function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let control = 0;
  for (const byte of bytes) {
    if (byte === 0) return false;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20) || byte === 0x7f) control++;
  }
  return control / bytes.length < 0.02;
}

/**
 * Recognizes what a download is from its first bytes (see SNIFF_BYTES): media containers the app
 * can read, media it cannot, and things that are not media at all, such as the web page a
 * server returns instead of the file. The server's Content-Type is never trusted on its own.
 */
export function sniffContent(bytes: Uint8Array): ContentSniff {
  // ISO base media (MP4, M4A, M4V, MOV, 3GP), recognized by its first box.
  if (startsWithAscii(bytes, 'ftyp', 4)) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12)).toLowerCase();
    if (IMAGE_BRANDS.has(brand)) return { kind: 'document', document: 'image' };
    return { kind: 'media', container: brand === 'qt  ' ? 'mov' : 'mp4' };
  }
  if (['moov', 'mdat', 'wide', 'free', 'skip'].some((box) => startsWithAscii(bytes, box, 4))) {
    return { kind: 'media', container: 'mov' };
  }
  // EBML: Matroska, or WebM when its document type says so.
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    const head = String.fromCharCode(...bytes.subarray(0, 64));
    return { kind: 'media', container: head.includes('webm') ? 'webm' : 'matroska' };
  }
  if (startsWithAscii(bytes, 'RIFF') || startsWithAscii(bytes, 'RF64')) {
    if (startsWithAscii(bytes, 'WAVE', 8)) return { kind: 'media', container: 'wav' };
    if (startsWithAscii(bytes, 'WEBP', 8)) return { kind: 'document', document: 'image' };
  }
  if (startsWithAscii(bytes, 'OggS')) return { kind: 'media', container: 'ogg' };
  if (startsWithAscii(bytes, 'fLaC')) return { kind: 'media', container: 'flac' };
  if (startsWithAscii(bytes, 'ID3')) return { kind: 'media', container: 'mp3' };
  if (bytes[0] === 0xff && bytes[1] !== undefined && (bytes[1] & 0xe0) === 0xe0) {
    // MPEG audio frame sync; ADTS (AAC) is the variant whose layer bits are zero.
    if ((bytes[1] & 0xf6) === 0xf0) return { kind: 'media', container: 'adts' };
    if ((bytes[1] & 0x06) !== 0) return { kind: 'media', container: 'mp3' };
  }
  // MPEG transport stream: a sync byte at the start of every 188-byte packet.
  if (bytes[0] === 0x47 && bytes.length > 188 && bytes[188] === 0x47) {
    return { kind: 'media', container: 'mpegts' };
  }

  const unsupported = sniffUnsupportedFormat(bytes);
  if (unsupported) return { kind: 'unsupported-media', name: SNIFFED_FORMAT_NAMES[unsupported] };
  if (startsWithAscii(bytes, 'FORM') && startsWithAscii(bytes, 'AIF', 8)) {
    return { kind: 'unsupported-media', name: 'AIFF' };
  }

  if (startsWithAscii(bytes, '%PDF-')) return { kind: 'document', document: 'pdf' };
  if (
    (bytes[0] === 0x89 && startsWithAscii(bytes, 'PNG', 1)) ||
    (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    startsWithAscii(bytes, 'GIF8')
  ) {
    return { kind: 'document', document: 'image' };
  }
  if (
    startsWithAscii(bytes, 'PK\u0003\u0004') ||
    (bytes[0] === 0x1f && bytes[1] === 0x8b) ||
    startsWithAscii(bytes, 'Rar!') ||
    startsWithAscii(bytes, '7z\u00bc\u00af')
  ) {
    return { kind: 'document', document: 'archive' };
  }

  const text = leadingText(bytes);
  // HLS and DASH manifests: lists of stream segments, not a media file.
  if (text.startsWith('#extm3u') || (text.startsWith('<?xml') && text.includes('<mpd'))) {
    return { kind: 'document', document: 'playlist' };
  }
  if (
    /^<(!doctype html|html|head|body|script|meta|title|link|div|!--)/.test(text) ||
    (text.startsWith('<') && text.includes('<html'))
  ) {
    return { kind: 'document', document: 'html' };
  }
  if (text.startsWith('<?xml') || /^<[a-z][\w:-]*[\s>]/.test(text)) {
    return { kind: 'document', document: text.includes('<svg') ? 'image' : 'xml' };
  }
  if ((text.startsWith('{') || text.startsWith('[')) && looksLikeText(bytes)) {
    return { kind: 'document', document: 'json' };
  }
  if (looksLikeText(bytes)) return { kind: 'document', document: 'text' };
  return { kind: 'unknown' };
}
