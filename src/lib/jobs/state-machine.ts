import type { JobStatus } from '../../state/job';

/** Everything that can happen to a transcription job. */
export type JobEvent =
  | 'enqueue'
  | 'prepare'
  | 'start'
  | 'request-pause'
  | 'paused'
  | 'resume'
  | 'complete'
  | 'complete-with-gaps'
  | 'fail'
  | 'cancel'
  | 'retry-failed'
  | 'reset';

/**
 * Allowed transitions. Anything not listed is rejected, so a late event (for example a result
 * arriving after Cancel) cannot move a job into an inconsistent state.
 */
const TRANSITIONS: Record<JobStatus, Partial<Record<JobEvent, JobStatus>>> = {
  idle: { enqueue: 'queued' },
  queued: { prepare: 'preparing', cancel: 'cancelled' },
  preparing: { start: 'running', fail: 'failed', cancel: 'cancelled' },
  running: {
    'request-pause': 'pausing',
    paused: 'paused',
    complete: 'completed',
    'complete-with-gaps': 'incomplete',
    fail: 'failed',
    cancel: 'cancelled',
  },
  pausing: {
    paused: 'paused',
    complete: 'completed',
    'complete-with-gaps': 'incomplete',
    fail: 'failed',
    cancel: 'cancelled',
  },
  paused: { resume: 'queued', cancel: 'cancelled', reset: 'idle' },
  completed: { reset: 'idle' },
  incomplete: { 'retry-failed': 'queued', reset: 'idle' },
  failed: { enqueue: 'queued', reset: 'idle' },
  cancelled: { enqueue: 'queued', reset: 'idle' },
};

export class InvalidTransitionError extends Error {
  constructor(status: JobStatus, event: JobEvent) {
    super(`A job that is "${status}" cannot handle "${event}".`);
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

/** Controls available to the user in each state. */
export interface JobControls {
  pause: boolean;
  resume: boolean;
  cancel: boolean;
  continue: boolean;
  retryFailed: boolean;
  startOver: boolean;
}

export function availableControls(status: JobStatus, hasFailedParts: boolean): JobControls {
  return {
    pause: canTransition(status, 'request-pause'),
    resume: canTransition(status, 'resume'),
    cancel: canTransition(status, 'cancel'),
    continue: status === 'cancelled' || status === 'failed',
    retryFailed: canTransition(status, 'retry-failed') && hasFailedParts,
    startOver: canTransition(status, 'reset'),
  };
}
