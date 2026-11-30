import { isRecord } from '../lib/workers/protocol';
import type { EngineSegment, EngineWindowResult, EngineWord, LoadProgress } from './whisper-engine';

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function isWord(value: unknown): value is EngineWord {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    isFiniteNumber(value.start) &&
    isFiniteNumber(value.end) &&
    value.end >= value.start
  );
}

function isSegment(value: unknown): value is EngineSegment {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    isFiniteNumber(value.start) &&
    isFiniteNumber(value.end) &&
    value.start >= 0 &&
    value.end >= value.start &&
    (value.words === undefined || (Array.isArray(value.words) && value.words.every(isWord)))
  );
}

/**
 * Validates a window result from the inference worker. Malformed output (wrong types, negative
 * or reversed times, non-numeric tokens) is rejected so it can be retried instead of being
 * written into the transcript.
 */
export function isEngineWindowResult(value: unknown): value is EngineWindowResult {
  return (
    isRecord(value) &&
    typeof value.language === 'string' &&
    (value.languageProbability === null || isFiniteNumber(value.languageProbability)) &&
    Array.isArray(value.segments) &&
    value.segments.every(isSegment) &&
    isFiniteNumber(value.advanceSec) &&
    value.advanceSec > 0 &&
    typeof value.complete === 'boolean' &&
    typeof value.noSpeech === 'boolean' &&
    (value.noSpeechProb === null || isFiniteNumber(value.noSpeechProb)) &&
    typeof value.avgLogprob === 'number' &&
    isFiniteNumber(value.compressionRatio) &&
    isFiniteNumber(value.temperature) &&
    isFiniteNumber(value.attempts) &&
    typeof value.repetitionTrimmed === 'boolean' &&
    Array.isArray(value.textTokens) &&
    value.textTokens.every((token) => Number.isInteger(token)) &&
    isFiniteNumber(value.generatedTokens) &&
    isFiniteNumber(value.decodeMs)
  );
}

export function isLoadProgress(value: unknown): value is LoadProgress {
  return (
    isRecord(value) &&
    typeof value.status === 'string' &&
    (value.file === undefined || typeof value.file === 'string') &&
    (value.loaded === undefined || isFiniteNumber(value.loaded)) &&
    (value.total === undefined || isFiniteNumber(value.total))
  );
}
