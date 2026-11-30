/**
 * Turns Whisper's timestamped token stream for one 30-second window into segments, and decides
 * where the next window starts. This mirrors the sequential long-form algorithm in OpenAI's
 * reference implementation (whisper/transcribe.py):
 *
 *   <|0.00|> Hello there. <|1.80|><|1.80|> How are you <|eot|>
 *
 * Consecutive timestamp tokens close one segment and open the next. When the window ends inside
 * a segment (no closing timestamp), that unfinished segment is dropped and the next window
 * starts at the last closing timestamp, so words cut off at the window edge are transcribed
 * again in full instead of being split.
 */

export interface TokenSegment {
  /** Seconds from the window start. */
  start: number;
  end: number;
  /** Text tokens (no timestamps or special tokens). */
  tokens: number[];
  /** Index range [first, last) in the generated token array, for word timing lookups. */
  tokenRange: [number, number];
}

export interface WindowSegmentation {
  segments: TokenSegment[];
  /** Seconds of the window consumed; the next window starts this far after this one. */
  advanceSec: number;
  /** True when the model finished its last segment inside the window. */
  complete: boolean;
}

export interface SegmentationOptions {
  /** First timestamp token id (<|0.00|>). */
  timestampBegin: number;
  /** Ids >= this that are not timestamps (none for Whisper; kept for clarity). */
  eotId: number;
  /** Seconds per timestamp step. */
  timePrecision?: number;
  /** Length of audio in the window, in seconds. */
  windowSec: number;
  /** True when this window reaches the end of the recording. */
  isLast: boolean;
}

export function segmentWindow(
  generated: readonly number[],
  options: SegmentationOptions,
): WindowSegmentation {
  const precision = options.timePrecision ?? 0.02;
  const tokens = generated.filter((token) => token !== options.eotId);
  const isTimestamp = tokens.map((token) => token >= options.timestampBegin);
  const time = (token: number) => (token - options.timestampBegin) * precision;
  const windowSec = options.windowSec;

  const singleTimestampEnding =
    tokens.length >= 2 &&
    isTimestamp[tokens.length - 1] === true &&
    isTimestamp[tokens.length - 2] === false;

  // Indices where two timestamps follow each other: the end of one segment and the start of the next.
  const consecutive: number[] = [];
  for (let i = 1; i < tokens.length; i++) {
    if (isTimestamp[i] && isTimestamp[i - 1]) consecutive.push(i);
  }

  const segments: TokenSegment[] = [];
  const addSegment = (from: number, to: number) => {
    const slice = tokens.slice(from, to);
    const startToken = slice[0];
    const endToken = slice[slice.length - 1];
    if (startToken === undefined || endToken === undefined) return;
    const text: number[] = [];
    let firstText = -1;
    let lastText = -1;
    for (let i = 0; i < slice.length; i++) {
      if (!isTimestamp[from + i]) {
        text.push(slice[i] as number);
        if (firstText < 0) firstText = from + i;
        lastText = from + i + 1;
      }
    }
    if (text.length === 0) return;
    const start = isTimestamp[from] ? time(startToken) : 0;
    const end = isTimestamp[to - 1] ? time(endToken) : windowSec;
    segments.push({
      start: clamp(start, 0, windowSec),
      end: clamp(Math.max(end, start), 0, windowSec),
      tokens: text,
      tokenRange: [firstText, lastText],
    });
  };

  if (consecutive.length > 0) {
    const slices = [...consecutive];
    if (singleTimestampEnding || options.isLast) slices.push(tokens.length);
    let last = 0;
    for (const current of slices) {
      addSegment(last, current);
      last = current;
    }
    if (singleTimestampEnding || options.isLast) {
      return { segments, advanceSec: windowSec, complete: singleTimestampEnding };
    }
    // Resume at the end timestamp of the last closed segment.
    const endToken = tokens[(consecutive[consecutive.length - 1] as number) - 1] as number;
    const advance = time(endToken);
    if (advance <= 0) {
      // Degenerate output (e.g. "<|0.00|><|0.00|>"): take the whole window to guarantee progress.
      return { segments, advanceSec: windowSec, complete: false };
    }
    return { segments, advanceSec: Math.min(advance, windowSec), complete: true };
  }

  // No segment boundaries: the whole window is one segment, ending at the last timestamp if any.
  const timestamps = tokens.filter((_, i) => isTimestamp[i]);
  const lastTimestamp = timestamps[timestamps.length - 1];
  const hasText = tokens.some((_, i) => !isTimestamp[i]);
  if (hasText) {
    const text = tokens.filter((_, i) => !isTimestamp[i]);
    const firstText = isTimestamp.indexOf(false);
    const lastText = isTimestamp.lastIndexOf(false) + 1;
    const start = isTimestamp[0] && tokens[0] !== undefined ? time(tokens[0]) : 0;
    const end =
      lastTimestamp !== undefined &&
      lastTimestamp !== options.timestampBegin &&
      lastTimestamp !== tokens[0]
        ? time(lastTimestamp)
        : windowSec;
    segments.push({
      start: clamp(start, 0, windowSec),
      end: clamp(Math.max(start, end), 0, windowSec),
      tokens: text,
      tokenRange: [firstText, lastText],
    });
  }
  return { segments, advanceSec: windowSec, complete: singleTimestampEnding };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
