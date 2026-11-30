/** A word with its approximate timing (seconds of media time). */
export interface TranscriptWord {
  text: string;
  start: number;
  end: number;
}

/** One stretch of recognized speech. This is the canonical transcript data every export uses. */
export interface TranscriptSegment {
  /** Stable identifier; edits are keyed by it. */
  id: string;
  /** Media time in seconds. */
  start: number;
  end: number;
  /** Text exactly as the model produced it (leading space removed). */
  text: string;
  words?: TranscriptWord[];
  /** Language detected for the window this segment came from. */
  language?: string;
}

/** A part of the recording that has no transcript, and why. */
export interface TranscriptGap {
  start: number;
  end: number;
  kind: 'failed' | 'damaged' | 'truncated';
  reason: string;
}
