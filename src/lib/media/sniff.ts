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
