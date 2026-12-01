// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobState, type JobStatus } from '../state/job';
import { JobControls } from './JobControls';

const actions = {
  onPause: vi.fn(),
  onResume: vi.fn(),
  onCancel: vi.fn(),
  onRetry: vi.fn(),
  onRetryFailed: vi.fn(),
  onStartOver: vi.fn(),
};

function view(status: JobStatus) {
  return (
    <>
      <h2 id="job-title" tabIndex={-1}>
        talk.mp4
      </h2>
      <JobControls job={{ ...createJobState(60), status }} fileName="talk.mp4" {...actions} />
    </>
  );
}

beforeEach(() => {
  // jsdom has no layout; treat every connected element as rendered.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return (this.isConnected ? [{}] : []) as unknown as DOMRectList;
  });
});

describe('JobControls focus', () => {
  it('keeps focus on one button from Pause through Pausing to Resume', () => {
    const { rerender } = render(view('transcribing'));
    const button = screen.getByRole('button', { name: 'Pause' });
    button.focus();

    rerender(view('pausing'));
    expect(document.activeElement).toBe(button);
    expect(button).toHaveTextContent('Pausing…');
    expect(button).toHaveAttribute('aria-disabled', 'true');

    rerender(view('paused'));
    expect(document.activeElement).toBe(button);
    expect(button).toHaveTextContent('Resume');
  });

  it('keeps focus on one button from Retry while the job waits to Pause once it runs', () => {
    const { rerender } = render(view('failed'));
    const button = screen.getByRole('button', { name: 'Retry' });
    button.focus();
    rerender(view('waiting'));
    expect(document.activeElement).toBe(button);
    expect(button).toHaveTextContent('Pause');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    rerender(view('preparing'));
    expect(document.activeElement).toBe(button);
    expect(button).not.toHaveAttribute('aria-disabled');
  });

  it('moves focus to Continue, not another destructive control, after Cancel', () => {
    const { rerender } = render(view('transcribing'));
    screen.getByRole('button', { name: 'Cancel' }).focus();
    rerender(view('cancelled'));
    expect(document.activeElement).toHaveTextContent('Continue');
  });

  it('never lands on Start over when a job finishes while focused', () => {
    const { rerender } = render(view('transcribing'));
    screen.getByRole('button', { name: 'Pause' }).focus();
    rerender(view('completed'));
    expect(screen.getByRole('button', { name: 'Start over' })).not.toHaveFocus();
    expect(document.activeElement).toBe(document.getElementById('job-title'));
  });
});
