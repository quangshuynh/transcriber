import { isRecord } from '../workers/protocol';
import type { AudioTrackInfo, MediaInfo, MediaProblem, ProbeResult } from './types';

const PROBLEM_CODES = new Set([
  'empty',
  'unrecognized',
  'unsupported-container',
  'corrupted',
  'no-audio',
  'unsupported-codec',
  'encrypted',
  'unknown-duration',
  'truncated',
]);

const isNullableString = (value: unknown) => value === null || typeof value === 'string';
const isNullableNumber = (value: unknown) =>
  value === null || (typeof value === 'number' && Number.isFinite(value));

export function isMediaProblem(value: unknown): value is MediaProblem {
  return (
    isRecord(value) &&
    typeof value.code === 'string' &&
    PROBLEM_CODES.has(value.code) &&
    (value.severity === 'error' || value.severity === 'warning') &&
    typeof value.message === 'string' &&
    (value.hint === undefined || typeof value.hint === 'string')
  );
}

function isAudioTrackInfo(value: unknown): value is AudioTrackInfo {
  return (
    isRecord(value) &&
    typeof value.id === 'number' &&
    typeof value.number === 'number' &&
    isNullableString(value.codec) &&
    isNullableString(value.internalCodec) &&
    typeof value.channels === 'number' &&
    typeof value.sampleRate === 'number' &&
    isNullableString(value.language) &&
    isNullableString(value.name) &&
    typeof value.isDefault === 'boolean' &&
    typeof value.decodable === 'boolean' &&
    isNullableNumber(value.durationSec)
  );
}

export function isMediaInfo(value: unknown): value is MediaInfo {
  return (
    isRecord(value) &&
    typeof value.container === 'string' &&
    typeof value.containerName === 'string' &&
    isNullableString(value.mimeType) &&
    isNullableNumber(value.durationSec) &&
    typeof value.hasVideo === 'boolean' &&
    isNullableString(value.videoCodec) &&
    Array.isArray(value.audioTracks) &&
    value.audioTracks.every(isAudioTrackInfo) &&
    isNullableNumber(value.defaultAudioTrackId) &&
    typeof value.encrypted === 'boolean' &&
    isNullableNumber(value.truncatedAtSec)
  );
}

/** Validates a probe result received from the media worker. */
export function isProbeResult(value: unknown): value is ProbeResult {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false;
  if (value.ok) return isMediaInfo(value.info);
  return (
    isMediaProblem(value.problem) &&
    (value.detectedFormat === undefined || typeof value.detectedFormat === 'string')
  );
}
