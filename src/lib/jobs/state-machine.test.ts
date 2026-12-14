import { describe, expect, it } from 'vitest';
import {
  InvalidTransitionError,
  canTransition,
  jobActions,
  queueTransition,
  transition,
  tryQueueTransition,
  tryTransition,
} from './state-machine';

describe('job lifecycle', () => {
  it('goes from waiting through finalizing to completed', () => {
    let status = transition('waiting', 'prepare');
    expect(status).toBe('preparing');
    status = transition(status, 'load-model');
    expect(status).toBe('loading-model');
    status = transition(status, 'start');
    expect(status).toBe('transcribing');
    status = transition(status, 'finalize');
    expect(status).toBe('finalizing');
    expect(transition(status, 'complete')).toBe('completed');
    expect(transition(status, 'complete-with-gaps')).toBe('incomplete');
  });

  it('starts transcribing directly when the model is already loaded', () => {
    expect(transition('preparing', 'start')).toBe('transcribing');
  });

  it('only reports completion after the transcript has been finalized', () => {
    expect(canTransition('transcribing', 'complete')).toBe(false);
    expect(canTransition('pausing', 'complete')).toBe(false);
    expect(tryTransition('transcribing', 'complete')).toBe('transcribing');
  });

  it('pauses at a window boundary, also when asked before the first window', () => {
    expect(transition('transcribing', 'request-pause')).toBe('pausing');
    expect(transition('pausing', 'paused')).toBe('paused');
    // Asked while the model was loading: the job stops before it starts transcribing.
    expect(transition('loading-model', 'request-pause')).toBe('pausing');
    expect(canTransition('pausing', 'start')).toBe(false);
    // A job can still finish its last window while a pause is pending.
    expect(transition('pausing', 'finalize')).toBe('finalizing');
  });

  it('continues a paused or interrupted job when the queue picks it again', () => {
    expect(transition('paused', 'prepare')).toBe('preparing');
    expect(transition('interrupted', 'prepare')).toBe('preparing');
  });

  it('can cancel a job that has not finished, but not one being finalized', () => {
    for (const status of [
      'waiting',
      'preparing',
      'loading-model',
      'transcribing',
      'pausing',
      'paused',
      'interrupted',
    ] as const) {
      expect(transition(status, 'cancel')).toBe('cancelled');
    }
    expect(canTransition('finalizing', 'cancel')).toBe(false);
    expect(canTransition('completed', 'cancel')).toBe(false);
  });

  it('marks every active state as interrupted when the page closes', () => {
    for (const status of [
      'preparing',
      'loading-model',
      'transcribing',
      'pausing',
      'finalizing',
    ] as const) {
      expect(transition(status, 'interrupt')).toBe('interrupted');
    }
    expect(canTransition('completed', 'interrupt')).toBe(false);
    expect(canTransition('waiting', 'interrupt')).toBe(false);
    // A file whose media could not be imported fails without starting.
    expect(transition('waiting', 'fail')).toBe('failed');
    // A partly transcribed job keeps its place when its media cannot be imported again.
    expect(tryTransition('paused', 'fail')).toBe('paused');
    expect(tryTransition('interrupted', 'fail')).toBe('interrupted');
  });

  it('puts failed, cancelled, and incomplete jobs back in line, but never a completed one', () => {
    expect(transition('failed', 'requeue')).toBe('waiting');
    expect(transition('cancelled', 'requeue')).toBe('waiting');
    expect(transition('incomplete', 'requeue')).toBe('waiting');
    expect(canTransition('completed', 'requeue')).toBe(false);
    // Starting over is the only way back for a completed transcript.
    expect(transition('completed', 'reset')).toBe('waiting');
  });

  it('ignores late events, such as a result arriving after Cancel', () => {
    expect(() => transition('cancelled', 'finalize')).toThrow(InvalidTransitionError);
    expect(tryTransition('cancelled', 'finalize')).toBe('cancelled');
    expect(tryTransition('completed', 'fail')).toBe('completed');
    expect(tryTransition('completed', 'prepare')).toBe('completed');
  });
});

describe('queue lifecycle', () => {
  it('runs until it is drained', () => {
    const running = queueTransition('idle', 'start');
    expect(running).toBe('running');
    expect(queueTransition(running, 'drain')).toBe('idle');
  });

  it('pauses and resumes', () => {
    expect(queueTransition('running', 'pause')).toBe('paused');
    expect(queueTransition('paused', 'resume')).toBe('running');
    // A paused queue does not drain: it waits to be resumed.
    expect(tryQueueTransition('paused', 'drain')).toBe('paused');
  });

  it('stops after the current file, unless asked to keep going', () => {
    const stopping = queueTransition('running', 'stop-after-current');
    expect(stopping).toBe('stopping');
    expect(queueTransition(stopping, 'drain')).toBe('idle');
    expect(queueTransition(stopping, 'resume')).toBe('running');
    expect(queueTransition(stopping, 'pause')).toBe('paused');
  });

  it('can be cancelled while it has work', () => {
    for (const status of ['running', 'paused', 'stopping'] as const) {
      expect(queueTransition(status, 'cancel')).toBe('idle');
    }
    expect(tryQueueTransition('idle', 'pause')).toBe('idle');
  });
});

describe('job actions', () => {
  const none = { hasTranscript: false, hasRetryableGaps: false };

  it('lets a waiting file be cancelled or removed, but offers nothing to view', () => {
    expect(jobActions('waiting', none)).toEqual({
      cancel: true,
      retry: false,
      retryFailedParts: false,
      resume: false,
      startOver: false,
      remove: true,
      view: false,
      download: false,
    });
  });

  it('never removes the file that is being transcribed', () => {
    for (const status of [
      'preparing',
      'loading-model',
      'transcribing',
      'pausing',
      'finalizing',
    ] as const) {
      expect(jobActions(status, { ...none, hasTranscript: true }).remove).toBe(false);
    }
  });

  it('offers the transcript of a completed file for viewing and download', () => {
    expect(jobActions('completed', { ...none, hasTranscript: true })).toMatchObject({
      view: true,
      download: true,
      startOver: true,
      retry: false,
      cancel: false,
    });
  });

  it('shows a transcript only when there is one', () => {
    expect(jobActions('transcribing', none).view).toBe(false);
    expect(jobActions('transcribing', { ...none, hasTranscript: true }).view).toBe(true);
    // A recording without speech still finishes with a (labelled) empty transcript to download.
    expect(jobActions('completed', none)).toMatchObject({ view: false, download: true });
  });

  it('retries failed and cancelled files, and failed parts of incomplete ones', () => {
    expect(jobActions('failed', none).retry).toBe(true);
    expect(jobActions('cancelled', none).retry).toBe(true);
    expect(jobActions('incomplete', { ...none, hasRetryableGaps: true }).retryFailedParts).toBe(
      true,
    );
    expect(jobActions('incomplete', none).retryFailedParts).toBe(false);
  });

  it('resumes interrupted and paused files', () => {
    expect(jobActions('interrupted', none).resume).toBe(true);
    expect(jobActions('paused', none).resume).toBe(true);
    expect(jobActions('waiting', none).resume).toBe(false);
  });
});
