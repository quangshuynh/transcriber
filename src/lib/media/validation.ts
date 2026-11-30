import { formatTimestamp } from '../format/time';
import { codecLabel } from './formats';
import type { AudioTrackInfo, MediaInfo, MediaProblem } from './types';

/** Codecs that browsers generally cannot decode natively; used to give a specific hint. */
const DOLBY_DTS = new Set(['ac3', 'eac3', 'dts', 'truehd']);

/** Formats to convert to: not the one that failed. WAV needs no browser decoder at all. */
function conversionTargets(codec: string | null): string {
  if (codec === 'aac') return 'MP3 or WAV';
  if (codec === 'mp3') return 'AAC (M4A) or WAV';
  return 'AAC (M4A), MP3, or WAV';
}

export function selectedTrack(info: MediaInfo, trackId: number | null): AudioTrackInfo | null {
  return (
    info.audioTracks.find((track) => track.id === trackId) ??
    info.audioTracks.find((track) => track.id === info.defaultAudioTrackId) ??
    info.audioTracks[0] ??
    null
  );
}

/**
 * Checks whether the chosen audio track can be transcribed in this browser. Returns all
 * problems found, errors first. An empty list means the file is ready.
 */
export function validateMedia(info: MediaInfo, trackId: number | null): MediaProblem[] {
  const problems: MediaProblem[] = [];

  if (info.encrypted) {
    problems.push({
      code: 'encrypted',
      severity: 'error',
      message: 'This file is encrypted (DRM protected), so its audio cannot be read.',
      hint: 'Use an unprotected copy of the recording.',
    });
    return problems;
  }

  if (info.audioTracks.length === 0) {
    problems.push({
      code: 'no-audio',
      severity: 'error',
      message: info.hasVideo
        ? 'This video has no audio track, so there is nothing to transcribe.'
        : 'This file has no audio track.',
      hint: 'Check that the recording captured sound, or select a different file.',
    });
    return problems;
  }

  const track = selectedTrack(info, trackId);
  if (track && !track.decodable) {
    const name = codecLabel(track.codec);
    problems.push({
      code: 'unsupported-codec',
      severity: 'error',
      message:
        track.codec === null
          ? `The audio codec in this file (${track.internalCodec ?? 'unknown'}) isn't recognized.`
          : `This browser can't decode ${name} audio.`,
      hint:
        track.codec !== null && DOLBY_DTS.has(track.codec)
          ? `${name} audio is not supported by browsers. Convert the audio to AAC or MP3 first, for example with "ffmpeg -i input -vn -c:a aac output.m4a".`
          : `Try a current version of Chrome, Edge, Firefox, or Safari, or convert the audio to ${conversionTargets(track.codec)}.`,
    });
  }

  if (info.truncatedAtSec !== null) {
    problems.push({
      code: 'truncated',
      severity: 'warning',
      message:
        info.truncatedAtSec > 0
          ? `The file looks incomplete: audio data stops at ${formatTimestamp(info.truncatedAtSec)} although the file reports ${formatTimestamp(info.durationSec ?? 0)}.`
          : 'The file looks incomplete: its audio data is missing or cut off.',
      hint: 'Transcription will cover the audio that is present and will be marked incomplete.',
    });
  }

  if (info.durationSec === null) {
    problems.push({
      code: 'unknown-duration',
      severity: 'warning',
      message: "The file doesn't state its length, so progress estimates will be approximate.",
    });
  }

  return problems.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
}

export function hasBlockingProblem(problems: readonly MediaProblem[]): boolean {
  return problems.some((problem) => problem.severity === 'error');
}

export function describeTrack(track: AudioTrackInfo): string {
  const parts = [`Track ${track.number}`];
  if (track.name) parts.push(track.name);
  if (track.language) parts.push(track.language.toUpperCase());
  parts.push(codecLabel(track.codec));
  return parts.join(', ');
}
