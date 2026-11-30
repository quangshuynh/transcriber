import type { InferenceDevice, ModelId } from '../lib/models/registry';
import type { DevicePreference } from '../lib/models/recommend';
import type { Edits } from '../lib/editor/edits';
import type { TranscriptGap, TranscriptSegment } from '../lib/transcript/types';

/**
 * Where a file is in its lifecycle (see lib/jobs/state-machine for the allowed transitions).
 * Every file the user adds waits in the queue until it is transcribed.
 */
export type JobStatus =
  | 'waiting'
  | 'preparing'
  | 'loading-model'
  | 'transcribing'
  | 'pausing'
  | 'finalizing'
  | 'paused'
  | 'completed'
  | 'incomplete'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/**
 * The options a job was transcribed with. Captured when the job first starts and kept with it,
 * so continuing it later (after a pause, a failure, or a reload) uses the same model and
 * language, whatever the options say by then.
 */
export interface JobSettings {
  modelId: ModelId;
  device: DevicePreference;
  language: string;
  task: 'transcribe' | 'translate';
  wordTimestamps: boolean;
  initialPrompt: string;
  conditionOnPreviousText: boolean;
  detectLanguagePerWindow: boolean;
}

/** How a job that was put back in line continues: from its checkpoint, or its failed parts. */
export type ResumeMode = 'continue' | 'retry-gaps';

export interface JobProgress {
  /** Media time where the current run started (non-zero after a resume). */
  runStartSec: number;
  /** Active time already spent before the current run, so speed covers this run only. */
  runStartActiveMs: number;
  /** Everything before this media time has been processed. */
  processedSec: number;
  /** Length of the audio track, or null when unknown. */
  totalSec: number | null;
  windowsDone: number;
  windowsSkipped: number;
  /** Phrases the model produced over silent audio, which were discarded. */
  suppressedSegments: number;
  /** Processing time of the current run, pauses excluded. */
  activeMs: number;
  /** Bytes held by audio extraction (bounded ring buffer). */
  memoryBytes: number;
  decodedUntilSec: number;
}

export interface JobState {
  status: JobStatus;
  /** Options captured when the job first started; null until then (or after Start over). */
  settings: JobSettings | null;
  /** Set when a failed, cancelled, or incomplete job is put back in line. */
  resumeMode: ResumeMode | null;
  segments: TranscriptSegment[];
  /** The user's edits, keyed by segment id; the original text stays in `segments`. */
  edits: Edits;
  /** Text of the window currently being decoded, not yet final. */
  partial: { text: string; startSec: number } | null;
  progress: JobProgress;
  gaps: TranscriptGap[];
  /** Ranges skipped because they contained no audible sound. */
  silentRanges: [number, number][];
  language: string | null;
  contextTokens: number[];
  modelId: ModelId | null;
  /** Transcribe in the spoken language, or translate to English. */
  task: 'transcribe' | 'translate' | null;
  device: InferenceDevice | null;
  error: string | null;
  /**
   * Set when part of this job could not be stored (storage full or unavailable): its transcript
   * exists only in this page until it is downloaded.
   */
  saveError: string | null;
  /** Shown while working, e.g. "Retrying 00:12:00–00:12:30". */
  note: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export function createJobState(totalSec: number | null = null): JobState {
  return {
    status: 'waiting',
    settings: null,
    resumeMode: null,
    segments: [],
    edits: {},
    partial: null,
    progress: {
      runStartSec: 0,
      runStartActiveMs: 0,
      processedSec: 0,
      totalSec,
      windowsDone: 0,
      windowsSkipped: 0,
      suppressedSegments: 0,
      activeMs: 0,
      memoryBytes: 0,
      decodedUntilSec: 0,
    },
    gaps: [],
    silentRanges: [],
    language: null,
    contextTokens: [],
    modelId: null,
    task: null,
    device: null,
    error: null,
    saveError: null,
    note: null,
    startedAt: null,
    finishedAt: null,
  };
}

/** Merges a newly skipped silent range into a sorted list, joining touching ranges. */
export function addSilentRange(
  ranges: readonly [number, number][],
  range: [number, number],
): [number, number][] {
  const last = ranges[ranges.length - 1];
  if (last && range[0] <= last[1] + 0.05) {
    return [...ranges.slice(0, -1), [last[0], Math.max(last[1], range[1])]];
  }
  return [...ranges, range];
}

/** The status as the interface names it. */
export const STATUS_LABELS: Record<JobStatus, string> = {
  waiting: 'Waiting',
  preparing: 'Preparing',
  'loading-model': 'Loading model',
  transcribing: 'Transcribing',
  pausing: 'Pausing',
  finalizing: 'Finalizing',
  paused: 'Paused',
  completed: 'Completed',
  incomplete: 'Incomplete',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
};

/** Statuses in which a job holds the queue's single slot. */
export const ACTIVE_STATUSES: readonly JobStatus[] = [
  'preparing',
  'loading-model',
  'transcribing',
  'pausing',
  'finalizing',
];

/** Statuses in which a job is done, successfully or not, until the user acts on it. */
export const FINISHED_STATUSES: readonly JobStatus[] = [
  'completed',
  'incomplete',
  'failed',
  'cancelled',
];
