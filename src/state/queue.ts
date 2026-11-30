import type { QueueStatus } from '../lib/jobs/state-machine';

/** What a finished queue run did, shown until the next run starts. */
export interface QueueRunSummary {
  finishedAt: number;
  completed: number;
  incomplete: number;
  failed: number;
  cancelled: number;
  /** Seconds of recordings that were completely transcribed. */
  transcribedSec: number;
  /** Time the run spent working, pauses excluded. */
  elapsedMs: number;
}

export interface QueueState {
  status: QueueStatus;
  /** Time spent running in this run, up to `runningSince` (pauses excluded). */
  activeMs: number;
  /** Date.now() when the queue last started or resumed running; null while it is not running. */
  runningSince: number | null;
  /** Recording time processed and the time it took, measured window by window in this run. */
  measuredSec: number;
  measuredMs: number;
  measuredWindows: number;
  /** Jobs that ran in this run, for its summary. */
  runIds: string[];
  lastRun: QueueRunSummary | null;
}

export const INITIAL_QUEUE_STATE: QueueState = {
  status: 'idle',
  activeMs: 0,
  runningSince: null,
  measuredSec: 0,
  measuredMs: 0,
  measuredWindows: 0,
  runIds: [],
  lastRun: null,
};

/** Time the queue has spent running in this run, including the stretch still under way. */
export function queueElapsedMs(queue: QueueState, now: number): number {
  return queue.activeMs + (queue.runningSince === null ? 0 : Math.max(0, now - queue.runningSince));
}
