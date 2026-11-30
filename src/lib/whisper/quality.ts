/**
 * Checks used to catch Whisper's known failure modes: repetition loops ("the the the ...") and
 * output that does not match the audio. Thresholds follow OpenAI's reference implementation:
 * a gzip/zlib compression ratio above 2.4 or an average log-probability below -1 triggers a
 * retry at a higher sampling temperature; a high no-speech probability together with low
 * confidence means the window contains no speech.
 */

export const COMPRESSION_RATIO_THRESHOLD = 2.4;
export const LOGPROB_THRESHOLD = -1.0;
export const NO_SPEECH_THRESHOLD = 0.6;

/** zlib compression ratio of the UTF-8 text; repetitive text compresses unusually well. */
export async function compressionRatio(text: string): Promise<number> {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) return 0;
  if (typeof CompressionStream === 'undefined') return repetitionRatio(text);
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  const compressed = await new Response(stream).arrayBuffer();
  return bytes.length / Math.max(1, compressed.byteLength);
}

/** Fallback when CompressionStream is unavailable: share of repeated word bigrams, scaled. */
export function repetitionRatio(text: string): number {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length < 4) return 1;
  const bigrams = new Set<string>();
  for (let i = 1; i < words.length; i++) bigrams.add(`${words[i - 1]} ${words[i]}`);
  return (words.length - 1) / Math.max(1, bigrams.size);
}

export interface RepetitionLoop {
  /** Index of the first word that belongs to the excess repetitions. */
  cutAtWord: number;
  phrase: string;
  repeats: number;
}

/**
 * Finds a phrase of 1-8 words repeated back-to-back many times at the end of the text, the
 * signature of a decoding loop. Ordinary repetition ("no, no, no") is far below the limits.
 */
export function findTrailingRepetition(
  text: string,
  { minRepeatsSingle = 8, minRepeatsPhrase = 5 } = {},
): RepetitionLoop | null {
  const words = text.split(/\s+/).filter(Boolean);
  const normalized = words.map((word) => word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, ''));
  for (let size = 1; size <= 8; size++) {
    if (normalized.length < size * 2) break;
    const unit = normalized.slice(normalized.length - size);
    if (unit.every((word) => word === '')) continue;
    let repeats = 1;
    let index = normalized.length - size * 2;
    while (index >= 0) {
      const candidate = normalized.slice(index, index + size);
      if (candidate.some((word, i) => word !== unit[i])) break;
      repeats += 1;
      index -= size;
    }
    const limit = size === 1 ? minRepeatsSingle : minRepeatsPhrase;
    if (repeats >= limit) {
      const firstRepeat = normalized.length - repeats * size;
      // Keep two occurrences; the rest is the loop.
      return {
        cutAtWord: firstRepeat + size * 2,
        phrase: words.slice(normalized.length - size).join(' '),
        repeats,
      };
    }
  }
  return null;
}

/** Removes a detected trailing loop, keeping the first two occurrences of the phrase. */
export function trimRepetition(text: string, loop: RepetitionLoop): string {
  const words = text.split(/(\s+)/);
  // Rebuild keeping whitespace: words are at even indices.
  let wordIndex = 0;
  let out = '';
  for (const part of words) {
    if (part.trim() === '') {
      out += part;
      continue;
    }
    if (wordIndex >= loop.cutAtWord) break;
    out += part;
    wordIndex += 1;
  }
  return out.trimEnd();
}

export interface WindowQuality {
  avgLogprob: number;
  compressionRatio: number;
  noSpeechProb: number | null;
}

/** True when the output should be retried at a higher temperature. */
export function needsFallback(quality: WindowQuality): boolean {
  return (
    quality.compressionRatio > COMPRESSION_RATIO_THRESHOLD || quality.avgLogprob < LOGPROB_THRESHOLD
  );
}

/**
 * Chooses the result to keep when every temperature failed the quality checks: the most confident
 * attempt (highest average log-probability), preferring those that are not repetitive. Keeping
 * the last, most random attempt instead, as the reference implementation does, usually returns
 * the least accurate text; genuinely repeated speech fails the repetition check at every
 * temperature, and its greedy decode is the best of them.
 */
export function bestAttempt<T extends { compressionRatio: number; avgLogprob: number }>(
  attempts: readonly T[],
): T {
  const varied = attempts.filter(
    (attempt) => attempt.compressionRatio <= COMPRESSION_RATIO_THRESHOLD,
  );
  const pool = varied.length > 0 ? varied : attempts;
  return pool.reduce((best, attempt) => (attempt.avgLogprob > best.avgLogprob ? attempt : best));
}

/** True when the model indicates there is no speech in the window and is not confident otherwise. */
export function isNoSpeech(quality: WindowQuality): boolean {
  return (
    quality.noSpeechProb !== null &&
    quality.noSpeechProb > NO_SPEECH_THRESHOLD &&
    quality.avgLogprob < LOGPROB_THRESHOLD
  );
}
