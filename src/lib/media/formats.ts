import type { ContainerId } from './types';

export const CONTAINER_LABELS: Record<ContainerId, string> = {
  mp4: 'MP4',
  mov: 'QuickTime (MOV)',
  matroska: 'Matroska (MKV)',
  webm: 'WebM',
  mp3: 'MP3',
  wav: 'WAV',
  ogg: 'Ogg',
  adts: 'AAC (ADTS)',
  flac: 'FLAC',
  mpegts: 'MPEG-TS',
  other: 'Other',
};

const CODEC_LABELS: Record<string, string> = {
  aac: 'AAC',
  opus: 'Opus',
  mp3: 'MP3',
  vorbis: 'Vorbis',
  flac: 'FLAC',
  ac3: 'AC-3 (Dolby Digital)',
  eac3: 'E-AC-3 (Dolby Digital Plus)',
  dts: 'DTS',
  truehd: 'Dolby TrueHD',
  ulaw: 'G.711 µ-law',
  alaw: 'G.711 A-law',
  avc: 'H.264',
  hevc: 'H.265',
  vp8: 'VP8',
  vp9: 'VP9',
  av1: 'AV1',
};

export function codecLabel(codec: string | null): string {
  if (!codec) return 'Unknown codec';
  if (codec.startsWith('pcm-')) return 'PCM';
  return CODEC_LABELS[codec] ?? codec.toUpperCase();
}

export function channelLabel(channels: number): string {
  if (channels === 1) return 'mono';
  if (channels === 2) return 'stereo';
  if (channels === 6) return '5.1';
  if (channels === 8) return '7.1';
  return `${channels} channels`;
}

export function sampleRateLabel(hz: number): string {
  if (!Number.isFinite(hz) || hz <= 0) return 'unknown rate';
  // 44100 -> "44.1 kHz", 22050 -> "22.05 kHz", 48000 -> "48 kHz".
  return `${Number((hz / 1000).toFixed(3))} kHz`;
}

/**
 * The browsers' built-in decoders (WebCodecs) cover these audio codecs on current desktop
 * Chrome, Edge, Firefox, and Safari. Availability still varies, so each file is checked.
 */
export const COMMON_AUDIO_CODECS = ['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm'] as const;
