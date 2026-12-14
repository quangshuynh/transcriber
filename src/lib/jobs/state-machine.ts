import { ACTIVE_STATUSES, type JobStatus } from '../../state/job';

/** Everything that can happen to a transcription job. */
export type JobEvent =
  /** The queue picked the job to run next. */
  | 'prepare'
  /** The model has to be loaded (or downloaded) before the job can start. */
  | 'load-model'
  /** Windows of the recording are being transcribed. */
  | 'start'
  /** Stop at the next window boundary. */
  | 'request-pause'
  /** Stopped at a window boundary; everything needed to continue is kept. */
  | 'paused'
  /** Every window is done; the transcript is being saved. */
  | 'finalize'
  | 'complete'
  | 'complete-with-gaps'
  | 'fail'
  | 'cancel'
  /** Retry, continue, or resume later: the job goes back in line. */
  | 'requeue'
  /** The page closed (or crashed) while the job was active. */
  | 'interrupt'
  /** Start over: the transcript is discarded and the job waits again. */
  | 'reset';

/**
 * Allowed transitions. Anything not listed is rejected, so a late event (for example a result
 * arriving after Cancel, or a second completion) cannot move a job into an inconsistent state.
 * Completion is only reachable through finalizing, so a job is never reported complete before
 * its transcript has been saved.
 */
const TRANSITIONS: Record<JobStatus, Partial<Record<JobEvent, JobStatus>>> = {
  // A waiting file fails without starting when its media cannot be imported.
  waiting: { prepare: 'preparing', cancel: 'cancelled', fail: 'failed' },
  preparing: {
    'load-model': 'loading-model',
    start: 'transcribing',
    'request-pause': 'pausing',
    paused: 'paused',
    fail: 'failed',
    cancel: 'cancelled',
    interrupt: 'interrupted',
  },
  'loading-model': {
    start: 'transcribing',
    'request-pause': 'pausing',
    paused: 'paused',
    fail: 'failed',
    cancel: 'cancelled',
    interrupt: 'interrupted',
  },
  transcribing: {
    'request-pause': 'pausing',
    paused: 'paused',
    finalize: 'finalizing',
    fail: 'failed',
    cancel: 'cancelled',
    interrupt: 'interrupted',
  },
  pausing: {
    paused: 'paused',
    finalize: 'finalizing',
    fail: 'failed',
    cancel: 'cancelled',
    interrupt: 'interrupted',
  },
  finalizing: {
    complete: 'completed',
    'complete-with-gaps': 'incomplete',
    fail: 'failed',
    interrupt: 'interrupted',
  },
  paused: { prepare: 'preparing', requeue: 'waiting', cancel: 'cancelled', reset: 'waiting' },
  interrupted: { prepare: 'preparing', requeue: 'waiting', cancel: 'cancelled', reset: 'waiting' },
  completed: { reset: 'waiting' },
  incomplete: { requeue: 'waiting', reset: 'waiting' },
  failed: { requeue: 'waiting', reset: 'waiting' },
  cancelled: { requeue: 'waiting', reset: 'waiting' },
};

export class InvalidTransitionError extends Error {
  constructor(status: string, event: string) {
    super(`"${status}" cannot handle "${event}".`);
    this.name = 'InvalidTransitionError';
  }
}

export function canTransition(status: JobStatus, event: JobEvent): boolean {
  return TRANSITIONS[status][event] !== undefined;
}

export function transition(status: JobStatus, event: JobEvent): JobStatus {
  const next = TRANSITIONS[status][event];
  if (next === undefined) throw new InvalidTransitionError(status, event);
  return next;
}

/** Applies an event if it is allowed; otherwise returns the current status unchanged. */
export function tryTransition(status: JobStatus, event: JobEvent): JobStatus {
  return TRANSITIONS[status][event] ?? status;
}

/**
 * The queue as a whole. While it runs, it starts the next waiting file whenever nothing is being
 * transcribed, including files added or inspected after it started, until none is left.
 */
export type QueueStatus = 'idle' | 'running' | 'paused' | 'stopping';

export type QueueEvent =
  | 'start'
  /** The file being transcribed stops at the next window; no other file starts. */
  | 'pause'
  | 'resume'
  /** The file being transcribed finishes; no other file starts. */
  | 'stop-after-current'
  /** Nothing is left to start (or a stop was requested and the current file ended). */
  | 'drain'
  | 'cancel';

const QUEUE_TRANSITIONS: Record<QueueStatus, Partial<Record<QueueEvent, QueueStatus>>> = {
  idle: { start: 'running' },
  running: { pause: 'paused', 'stop-after-current': 'stopping', drain: 'idle', cancel: 'idle' },
  paused: { resume: 'running', start: 'running', cancel: 'idle' },
  stopping: {
    resume: 'running',
    start: 'running',
    pause: 'paused',
    drain: 'idle',
    cancel: 'idle',
  },
};

export function queueTransition(status: QueueStatus, event: QueueEvent): QueueStatus {
  const next = QUEUE_TRANSITIONS[status][event];
  if (next === undefined) throw new InvalidTransitionError(status, event);
  return next;
}

export function tryQueueTransition(status: QueueStatus, event: QueueEvent): QueueStatus {
  return QUEUE_TRANSITIONS[status][event] ?? status;
}

export function isActive(status: JobStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

/** What the interface may offer for one file. */
export interface JobActions {
  cancel: boolean;
  /** Put a failed or cancelled file back in line (it continues from where it stopped). */
  retry: boolean;
  /** Transcribe again only the parts of a finished file that failed. */
  retryFailedParts: boolean;
  /** Continue a paused or interrupted file. */
  resume: boolean;
  startOver: boolean;
  remove: boolean;
  /** Show the transcript; only when there is text to show. */
  view: boolean;
  /** Download the finished transcript. */
  download: boolean;
}

export function jobActions(
  status: JobStatus,
  facts: { hasTranscript: boolean; hasRetryableGaps: boolean },
): JobActions {
  const finished = status === 'completed' || status === 'incomplete';
  return {
    cancel: canTransition(status, 'cancel'),
    retry: status === 'failed' || status === 'cancelled',
    retryFailedParts: status === 'incomplete' && facts.hasRetryableGaps,
    resume: status === 'paused' || status === 'interrupted',
    startOver: canTransition(status, 'reset') && (facts.hasTranscript || finished),
    remove: !isActive(status),
    view: facts.hasTranscript,
    download: finished,
  };
}
