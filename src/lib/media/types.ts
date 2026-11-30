/** Container formats Transcriber can read, as reported by the demuxer (not the file extension). */
export type ContainerId =
  | 'mp4'
  | 'mov'
  | 'matroska'
  | 'webm'
  | 'mp3'
  | 'wav'
  | 'ogg'
  | 'adts'
  | 'flac'
  | 'mpegts'
  | 'other';

export interface AudioTrackInfo {
  /** Demuxer track id, stable for the same file. */
  id: number;
  /** 1-based position among the file's audio tracks. */
  number: number;
  /** Normalized codec id (e.g. "aac", "opus", "pcm-s16"), or null when unknown. */
  codec: string | null;
  /** Container-specific codec tag, kept for diagnostics (e.g. "mp4a", "enca", "A_AAC"). */
  internalCodec: string | null;
  channels: number;
  sampleRate: number;
  /** ISO 639-2 language code, or null when undetermined. */
  language: string | null;
  name: string | null;
  isDefault: boolean;
  /** Whether this browser can decode the codec. */
  decodable: boolean;
  /** Length of this track from the file's metadata, in seconds, or null when unknown. */
  durationSec: number | null;
}

export interface MediaInfo {
  container: ContainerId;
  containerName: string;
  mimeType: string | null;
  /** Duration in seconds from the file's metadata or packet timing, or null if unknown. */
  durationSec: number | null;
  hasVideo: boolean;
  videoCodec: string | null;
  audioTracks: AudioTrackInfo[];
  /** The track chosen by default: the container's primary/default audio track. */
  defaultAudioTrackId: number | null;
  /** True when the audio is protected by encryption/DRM. */
  encrypted: boolean;
  /**
   * Set when the file's declared length and the media data disagree, which usually means the
   * file was cut off (for example an interrupted download or recording).
   */
  truncatedAtSec: number | null;
}

export type MediaProblemCode =
  | 'empty'
  | 'unrecognized'
  | 'unsupported-container'
  | 'corrupted'
  | 'no-audio'
  | 'unsupported-codec'
  | 'encrypted'
  | 'unknown-duration'
  | 'truncated';

export interface MediaProblem {
  code: MediaProblemCode;
  severity: 'error' | 'warning';
  message: string;
  /** What the user can do about it. */
  hint?: string;
}

export type ProbeResult =
  { ok: true; info: MediaInfo } | { ok: false; problem: MediaProblem; detectedFormat?: string };
