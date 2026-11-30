import type { EngineWindowResult } from '../../engine/whisper-engine';
import type { DamagedRange, ReadResult } from '../audio/extraction';
import {
  activityProfile,
  audibleSeconds,
  frameLevels,
  isSilentSegment,
  leadingFragment,
  nextSoundAfter,
  pauseNear,
} from '../audio/silence';
import { classifyInferenceError } from '../gpu/errors';
import { formatTimestamp } from '../format/time';
import { reconcileBoundary, roundTime, toAbsoluteSegments } from '../transcript/assemble';
import type { TranscriptGap, TranscriptSegment } from '../transcript/types';
import { createId } from '../util/id';
import { CancelledError, isCancellation } from '../workers/protocol';

export const SAMPLE_RATE = 16000;
export const WINDOW_SAMPLES = 30 * SAMPLE_RATE;
/** Silence longer than this at the start of a window is skipped. */
const LEADING_SILENCE_SEC = 1;
/** Kept before the first audible frame when skipping silence. */
const SILENCE_MARGIN_SEC = 0.4;
/** A sound this short at a window start, followed by silence, is the tail of earlier speech. */
const TAIL_FRAGMENT_SEC = 0.8;
const TAIL_SILENCE_SEC = 1;
/** Pause after the last transcribed segment before sound counts as speech the model skipped. */
const UNHEARD_GAP_SEC = 0.8;
/** Full windows end at the latest pause within their last this-many seconds. */
const PAUSE_SEARCH_SEC = 10;
const MAX_CONTEXT_TOKENS = 223;

export interface ExtractionLike {
  read(start: number, length: number, signal?: AbortSignal): Promise<ReadResult>;
}

export interface WindowOptions {
  language: string | null;
  task: 'transcribe' | 'translate';
  promptTokens: number[];
  contextTokens: number[];
  wordTimestamps: boolean;
  isLast: boolean;
}

/** Transcribes one window. Implementations must not detach or modify `pcm`. */
export interface EngineLike {
  transcribe(
    pcm: Float32Array,
    options: WindowOptions,
    hooks: { signal?: AbortSignal; onPartial?: (text: string) => void },
  ): Promise<EngineWindowResult>;
}

export interface RunnerConfig {
  /** Declared length of the audio track, used for progress and truncation checks. */
  durationSec: number | null;
  /** Media time to start at (non-zero when resuming). */
  startSec: number;
  /** Optional media time to stop at (when retrying a failed range). */
  endSec?: number;
  /** Fixed language, or null to detect it. */
  language: string | null;
  detectLanguagePerWindow: boolean;
  task: 'transcribe' | 'translate';
  promptTokens: number[];
  conditionOnPreviousText: boolean;
  wordTimestamps: boolean;
  /** Context restored from a checkpoint. */
  contextTokens?: number[];
  /** Language detected earlier in the job (restored from a checkpoint). */
  detectedLanguage?: string | null;
  /** The last segments already in the transcript, for boundary de-duplication on resume. */
  previousSegments?: TranscriptSegment[];
  /** Attempts per window before it is recorded as failed. Default 3. */
  maxAttempts?: number;
}

export interface WindowReport {
  /** New segments, already de-duplicated and in absolute media time. */
  segments: TranscriptSegment[];
  windowStartSec: number;
  windowEndSec: number;
  /** Where the next window starts; everything before it is done. */
  processedSec: number;
  /** True when the window was skipped because it contained no audible sound. */
  skippedSilence: boolean;
  /** True when the model found no speech in the window. */
  noSpeech: boolean;
  language: string | null;
  contextTokens: number[];
  memoryBytes: number;
  decodedUntilSec: number;
  /** Engine attempts at different temperatures (1 when the first attempt was accepted). */
  attempts: number;
  /** Segments discarded because the audio under them was silent (hallucinations). */
  suppressedSegments: number;
}

export interface RunnerCallbacks {
  /** Called after every window; awaited so checkpoints are saved before moving on. */
  onWindow: (report: WindowReport) => void | Promise<void>;
  onPartial?: (text: string, windowStartSec: number) => void;
  onGap?: (gap: TranscriptGap) => void | Promise<void>;
  onRetry?: (attempt: number, message: string) => void;
}

export type RunStatus = 'completed' | 'incomplete' | 'cancelled' | 'paused';

export interface RunOutcome {
  status: RunStatus;
  processedSec: number;
  gaps: TranscriptGap[];
  language: string | null;
  contextTokens: number[];
  windows: number;
}

/**
 * Drives one transcription job through the recording, 30 seconds at a time.
 *
 * Each window starts where the previous window's last complete segment ended, so no words are
 * split. Silent stretches are skipped (never past an audible frame), failed windows are retried
 * and then recorded as gaps rather than silently dropped, and pausing stops at the next window
 * boundary with everything needed to resume.
 */
export class WindowRunner {
  private readonly extraction: ExtractionLike;
  private readonly engine: EngineLike;
  private readonly config: RunnerConfig;
  private readonly callbacks: RunnerCallbacks;
  private readonly controller = new AbortController();
  private pauseRequested = false;
  private recent: TranscriptSegment[];
  private context: number[];
  private language: string | null;
  private readonly gaps: TranscriptGap[] = [];
  private readonly reportedDamage = new Set<string>();
  /** Whether the previous window ended with a finished segment. */
  private previousComplete = false;

  constructor(
    extraction: ExtractionLike,
    engine: EngineLike,
    config: RunnerConfig,
    callbacks: RunnerCallbacks,
  ) {
    this.extraction = extraction;
    this.engine = engine;
    this.config = config;
    this.callbacks = callbacks;
    this.recent = (config.previousSegments ?? []).slice(-3);
    this.context = config.contextTokens ?? [];
    this.language = config.language ?? config.detectedLanguage ?? null;
  }

  /** Stop after the current window; run() then resolves with status "paused". */
  pause(): void {
    this.pauseRequested = true;
  }

  /** Stop as soon as possible, interrupting the current window. */
  cancel(): void {
    this.controller.abort(new CancelledError());
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  async run(): Promise<RunOutcome> {
    const endSample =
      this.config.endSec !== undefined ? Math.round(this.config.endSec * SAMPLE_RATE) : Infinity;
    let seek = Math.round(this.config.startSec * SAMPLE_RATE);
    let windows = 0;
    let lastRead: ReadResult | null = null;

    const outcome = (status: RunStatus): RunOutcome => ({
      status,
      processedSec: roundTime(seek / SAMPLE_RATE),
      gaps: [...this.gaps],
      language: this.language,
      contextTokens: [...this.context],
      windows,
    });

    try {
      for (;;) {
        if (this.controller.signal.aborted) return outcome('cancelled');
        if (this.pauseRequested) return outcome('paused');
        if (seek >= endSample) break;

        const length = Math.min(WINDOW_SAMPLES, endSample - seek);
        let read: ReadResult;
        try {
          read = await this.extraction.read(seek, length, this.controller.signal);
        } catch (error) {
          if (isCancellation(error) || this.controller.signal.aborted) return outcome('cancelled');
          // The rest of the file (or of the range being redone) cannot be decoded: record it and
          // stop.
          const at = seek / SAMPLE_RATE;
          const end = this.config.endSec ?? this.config.durationSec ?? at;
          await this.addGap({
            start: roundTime(at),
            end: roundTime(Math.max(at, end)),
            kind: 'damaged',
            reason: `The audio from ${formatTimestamp(at)} onward could not be decoded. ${
              error instanceof Error ? error.message : ''
            }`.trim(),
          });
          return outcome('incomplete');
        }
        lastRead = read;
        await this.reportDamage(read.damagedRanges);
        if (read.pcm.length === 0) break;

        const windowStartSec = seek / SAMPLE_RATE;
        const windowEndSec = (seek + read.pcm.length) / SAMPLE_RATE;
        const isLast = read.eof || seek + read.pcm.length >= endSample;
        const first = read.analysis.firstActiveSec;

        // Measure where the window is audible before the samples are handed to the engine.
        const activity = activityProfile(read.pcm);

        // Skip silence without ever skipping speech the model has not seen.
        let skipSec =
          first === null
            ? read.pcm.length / SAMPLE_RATE
            : first > LEADING_SILENCE_SEC
              ? first - SILENCE_MARGIN_SEC
              : 0;
        if (skipSec === 0 && this.previousComplete) {
          // Whisper's end timestamps are approximate, so a window can begin with the last
          // fraction of a word that is already transcribed. Followed by silence, that fragment
          // invites hallucinated text, so the window starts after it instead. The previous
          // window already covered this audio and found no further speech in it.
          const fragment = leadingFragment(activity);
          if (
            fragment &&
            fragment.endSec <= TAIL_FRAGMENT_SEC &&
            (fragment.nextSoundSec === null ||
              fragment.nextSoundSec - fragment.endSec >= TAIL_SILENCE_SEC)
          ) {
            skipSec = fragment.endSec;
          }
        }
        if (skipSec > 0) {
          seek += Math.max(1, Math.round(skipSec * SAMPLE_RATE));
          await this.callbacks.onWindow({
            segments: [],
            windowStartSec,
            windowEndSec: Math.min(windowEndSec, seek / SAMPLE_RATE),
            processedSec: roundTime(seek / SAMPLE_RATE),
            skippedSilence: true,
            noSpeech: false,
            language: this.language,
            contextTokens: [...this.context],
            memoryBytes: read.memoryBytes,
            decodedUntilSec: read.decodedUntilSec,
            attempts: 0,
            suppressedSegments: 0,
          });
          if (isLast && first === null) break;
          continue;
        }

        // A sentence cut in half at the end of a window is often dropped by the model, which
        // closes its last segment at the edge. Full windows therefore end at the latest pause in
        // their final seconds, so every sentence the model sees is complete.
        let pcm = read.pcm;
        if (!isLast && read.pcm.length >= WINDOW_SAMPLES) {
          const windowSec = read.pcm.length / SAMPLE_RATE;
          const cutSec = pauseNear(
            frameLevels(read.pcm),
            windowSec - PAUSE_SEARCH_SEC,
            windowSec - SILENCE_MARGIN_SEC,
          );
          if (cutSec !== null) pcm = read.pcm.subarray(0, Math.round(cutSec * SAMPLE_RATE));
        }
        const modelEndSec = (seek + pcm.length) / SAMPLE_RATE;

        const result = await this.transcribeWithRetries(pcm, isLast, windowStartSec);
        windows += 1;
        if (result === null) {
          // Recorded as a failed range; move past it so the rest of the file is still processed.
          this.previousComplete = false;
          seek += pcm.length;
          await this.callbacks.onWindow({
            segments: [],
            windowStartSec,
            windowEndSec: modelEndSec,
            processedSec: roundTime(seek / SAMPLE_RATE),
            skippedSilence: false,
            noSpeech: false,
            language: this.language,
            contextTokens: [...this.context],
            memoryBytes: read.memoryBytes,
            decodedUntilSec: read.decodedUntilSec,
            attempts: 0,
            suppressedSegments: 0,
          });
          if (isLast) break;
          continue;
        }

        if (!result.noSpeech && result.segments.length > 0) {
          if (!this.config.language && !this.config.detectLanguagePerWindow && !this.language) {
            this.language = result.language;
          } else if (this.config.detectLanguagePerWindow) {
            this.language = result.language;
          }
        }

        // Text over silence is a known Whisper hallucination ("Thank you.", "I'm sorry.").
        const audible = result.segments.filter(
          (segment) => !isSilentSegment(activity, segment.start, segment.end),
        );
        const suppressedSegments = result.segments.length - audible.length;
        const previousEnd = this.recent[this.recent.length - 1]?.end ?? 0;
        const absolute = toAbsoluteSegments(
          audible,
          windowStartSec,
          modelEndSec,
          previousEnd,
          () => createId('seg'),
          result.language,
        );
        // Words can only be heard twice when this window begins in the middle of sound.
        const startsInSound = audibleSeconds(activity, 0, 0.3) >= 0.1;
        const segments = reconcileBoundary(this.recent, absolute, startsInSound);
        if (segments.length > 0) this.recent = [...this.recent, ...segments].slice(-3);

        if (this.config.conditionOnPreviousText && result.temperature <= 0.5) {
          if (result.textTokens.length > 0) {
            this.context = result.textTokens.slice(-MAX_CONTEXT_TOKENS);
          }
        } else {
          this.context = [];
        }

        this.previousComplete = result.complete || result.noSpeech;
        let advanceSec = result.advanceSec;
        // Whisper sometimes ends its output after the first stretch of speech and treats the rest
        // of the window as silence, which would skip later speech without a trace. When clear
        // sound follows the last transcribed segment, the next window starts at that sound.
        const lastEnd = audible[audible.length - 1]?.end;
        if (lastEnd !== undefined && advanceSec > lastEnd + UNHEARD_GAP_SEC) {
          const next = nextSoundAfter(activity, lastEnd + UNHEARD_GAP_SEC);
          if (next !== null && next < advanceSec - SILENCE_MARGIN_SEC) {
            advanceSec = Math.max(lastEnd, next - SILENCE_MARGIN_SEC);
            this.previousComplete = true;
          }
        }
        const advance = Math.max(1, Math.round(advanceSec * SAMPLE_RATE));
        seek += Math.min(advance, pcm.length);
        await this.callbacks.onWindow({
          segments,
          windowStartSec,
          windowEndSec: modelEndSec,
          processedSec: roundTime(seek / SAMPLE_RATE),
          skippedSilence: false,
          noSpeech: result.noSpeech,
          language: this.language ?? result.language,
          contextTokens: [...this.context],
          memoryBytes: read.memoryBytes,
          decodedUntilSec: read.decodedUntilSec,
          attempts: result.attempts,
          suppressedSegments,
        });
        if (isLast && seek >= Math.round(windowEndSec * SAMPLE_RATE)) break;
      }
    } catch (error) {
      if (isCancellation(error) || this.controller.signal.aborted) return outcome('cancelled');
      throw error;
    }

    await this.checkTruncation(lastRead);
    return outcome(this.gaps.length > 0 ? 'incomplete' : 'completed');
  }

  private async transcribeWithRetries(
    pcm: Float32Array,
    isLast: boolean,
    windowStartSec: number,
  ): Promise<EngineWindowResult | null> {
    const maxAttempts = this.config.maxAttempts ?? 3;
    let lastMessage = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.controller.signal.aborted) throw new CancelledError();
      const language = this.config.detectLanguagePerWindow
        ? null
        : (this.config.language ?? this.language);
      try {
        return await this.engine.transcribe(
          pcm,
          {
            language,
            task: this.config.task,
            promptTokens: this.config.promptTokens,
            contextTokens: attempt === 1 ? this.context : [],
            wordTimestamps: this.config.wordTimestamps,
            isLast,
          },
          {
            signal: this.controller.signal,
            onPartial: (text) => this.callbacks.onPartial?.(text, windowStartSec),
          },
        );
      } catch (error) {
        if (isCancellation(error) || this.controller.signal.aborted) throw new CancelledError();
        const classified = classifyInferenceError(error);
        lastMessage = classified.message;
        if (!classified.retryable || attempt === maxAttempts) break;
        this.callbacks.onRetry?.(attempt, classified.message);
      }
    }
    const end = windowStartSec + pcm.length / SAMPLE_RATE;
    await this.addGap({
      start: roundTime(windowStartSec),
      end: roundTime(end),
      kind: 'failed',
      reason: `Transcription failed for ${formatTimestamp(windowStartSec)}–${formatTimestamp(end)}: ${lastMessage}`,
    });
    return null;
  }

  private async addGap(gap: TranscriptGap): Promise<void> {
    this.gaps.push(gap);
    await this.callbacks.onGap?.(gap);
  }

  private async reportDamage(ranges: DamagedRange[]): Promise<void> {
    for (const range of ranges) {
      const key = `${range.startSec}-${range.endSec}`;
      if (this.reportedDamage.has(key)) continue;
      this.reportedDamage.add(key);
      await this.addGap({
        start: roundTime(range.startSec),
        end: roundTime(range.endSec),
        kind: 'damaged',
        reason: `Audio between ${formatTimestamp(range.startSec)} and ${formatTimestamp(range.endSec)} could not be decoded and was skipped.`,
      });
    }
  }

  private async checkTruncation(last: ReadResult | null): Promise<void> {
    const declared = this.config.durationSec;
    if (declared === null || !last || this.config.endSec !== undefined) return;
    const decoded = last.decodedUntilSec;
    if (decoded < declared - Math.max(2, declared * 0.02)) {
      await this.addGap({
        start: roundTime(decoded),
        end: roundTime(declared),
        kind: 'truncated',
        reason: `The file's audio ends at ${formatTimestamp(decoded)}, although it reports a length of ${formatTimestamp(declared)}. The file may be incomplete.`,
      });
    }
  }
}
