import { describe, expect, it } from 'vitest';
import {
  InvalidTransitionError,
  availableControls,
  canTransition,
  transition,
  tryTransition,
} from './state-machine';

describe('job state machine', () => {
  it('follows the normal path from idle to completed', () => {
    let status = transition('idle', 'enqueue');
    status = transition(status, 'prepare');
    status = transition(status, 'start');
    expect(transition(status, 'complete')).toBe('completed');
    expect(transition(status, 'complete-with-gaps')).toBe('incomplete');
  });

  it('pauses only at a boundary and resumes through the queue', () => {
    const pausing = transition('running', 'request-pause');
    expect(pausing).toBe('pausing');
    expect(transition(pausing, 'paused')).toBe('paused');
    expect(transition('paused', 'resume')).toBe('queued');
    // A job can finish while a pause is pending.
    expect(transition(pausing, 'complete')).toBe('completed');
  });

  it('can be cancelled from every active state', () => {
    for (const status of ['queued', 'preparing', 'running', 'pausing', 'paused'] as const) {
      expect(transition(status, 'cancel')).toBe('cancelled');
    }
  });

  it('rejects events that do not apply, such as a late result after cancelling', () => {
    expect(() => transition('cancelled', 'complete')).toThrow(InvalidTransitionError);
    expect(canTransition('completed', 'cancel')).toBe(false);
    expect(tryTransition('cancelled', 'complete')).toBe('cancelled');
    expect(canTransition('idle', 'resume')).toBe(false);
  });

  it('offers retry of failed parts only when there are some', () => {
    expect(availableControls('incomplete', true).retryFailed).toBe(true);
    expect(availableControls('incomplete', false).retryFailed).toBe(false);
    expect(availableControls('completed', true).retryFailed).toBe(false);
  });

  it('exposes the right controls for each state', () => {
    expect(availableControls('running', false)).toMatchObject({ pause: true, cancel: true });
    expect(availableControls('paused', false)).toMatchObject({
      resume: true,
      cancel: true,
      pause: false,
    });
    expect(availableControls('cancelled', false)).toMatchObject({
      continue: true,
      startOver: true,
    });
    expect(availableControls('completed', false)).toMatchObject({
      startOver: true,
      cancel: false,
    });
  });
});
