import type { InferenceDevice, ModelId } from '../lib/models/registry';
import type { Edits } from '../lib/editor/edits';
import type { TranscriptGap, TranscriptSegment } from '../lib/transcript/types';

export type JobStatus =
  | 'idle'
  | 'queued'
  | 'preparing'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'completed'
  | 'incomplete'
  | 'failed'
  | 'cancelled';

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
  /** Shown while working, e.g. "Retrying 00:12:00–00:12:30". */
  note: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export function createJobState(totalSec: number | null = null): JobState {
  return {
    status: 'idle',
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

export const STAGE_LABELS: Record<JobStatus, string> = {
  idle: 'Not started',
  queued: 'Waiting to start',
  preparing: 'Preparing the model',
  running: 'Transcribing',
  pausing: 'Pausing after this part',
  paused: 'Paused',
  completed: 'Complete',
  incomplete: 'Finished with gaps',
  failed: 'Failed',
  cancelled: 'Stopped',
};

export const ACTIVE_STATUSES: readonly JobStatus[] = ['queued', 'preparing', 'running', 'pausing'];
export const FINISHED_STATUSES: readonly JobStatus[] = [
  'completed',
  'incomplete',
  'failed',
  'cancelled',
];
