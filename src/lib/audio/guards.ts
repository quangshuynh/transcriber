import { isRecord } from '../workers/protocol';
import type { ReadResult } from './extraction';

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isDb = (value: unknown) =>
  typeof value === 'number' && (Number.isFinite(value) || value === Number.NEGATIVE_INFINITY);
const isNullableNumber = (value: unknown) => value === null || isFiniteNumber(value);

function isRange(value: unknown): boolean {
  return isRecord(value) && isFiniteNumber(value.startSec) && isFiniteNumber(value.endSec);
}

function isDiscontinuity(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.kind === 'gap' || value.kind === 'overlap' || value.kind === 'jump') &&
    isFiniteNumber(value.atSec) &&
    isFiniteNumber(value.durationSec)
  );
}

/** Validates a window of audio received from the media worker. */
export function isReadResult(value: unknown): value is ReadResult {
  if (!isRecord(value)) return false;
  const analysis = value.analysis;
  return (
    isFiniteNumber(value.start) &&
    value.start >= 0 &&
    value.pcm instanceof Float32Array &&
    typeof value.eof === 'boolean' &&
    isRecord(analysis) &&
    isDb(analysis.rmsDb) &&
    isDb(analysis.peakFrameDb) &&
    isFiniteNumber(analysis.activeRatio) &&
    isNullableNumber(analysis.firstActiveSec) &&
    isNullableNumber(analysis.lastActiveSec) &&
    typeof analysis.silent === 'boolean' &&
    isFiniteNumber(value.decodedUntilSec) &&
    isFiniteNumber(value.bufferedSamples) &&
    isFiniteNumber(value.memoryBytes) &&
    Array.isArray(value.damagedRanges) &&
    value.damagedRanges.every(isRange) &&
    Array.isArray(value.discontinuities) &&
    value.discontinuities.every(isDiscontinuity)
  );
}
