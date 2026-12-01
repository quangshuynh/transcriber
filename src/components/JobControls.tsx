import { Pause, Play, RotateCcw, Square, StepForward } from 'lucide-react';
import { mainLandmark, primaryAction } from '../lib/focus';
import { jobActions } from '../lib/jobs/state-machine';
import type { JobState } from '../state/job';
import { retryableGaps } from '../services/transcription-controller';
import { FocusKeeper } from './FocusKeeper';

export interface JobActionHandlers {
  /** Pauses the queue, which stops this job at its next window. */
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  /** Puts a failed or cancelled job back in line. */
  onRetry: () => void;
  onRetryFailed: () => void;
  onStartOver: () => void;
}

interface JobControlsProps extends JobActionHandlers {
  job: JobState;
  fileName: string;
}

/**
 * Controls for the job shown in detail. Only actions that are valid in the current state are
 * shown. Pause, Pausing, Resume, Retry, and Continue share one button, so keyboard focus stays
 * put as the job moves between those states; when an action removes the button that was used,
 * focus moves to the next sensible control instead of the top of the page.
 */
export function JobControls({ job, fileName, ...handlers }: JobControlsProps) {
  const actions = jobActions(job.status, {
    hasTranscript: job.segments.length > 0,
    hasRetryableGaps: retryableGaps(job.gaps).length > 0,
  });

  const status = job.status;
  const canPause =
    status === 'preparing' || status === 'loading-model' || status === 'transcribing';
  const primary = canPause
    ? { label: 'Pause', Icon: Pause, action: handlers.onPause }
    : status === 'pausing'
      ? { label: 'Pausing…', Icon: Pause, action: null }
      : // Waiting to start again, or saving: the button stays so focus does not jump.
        status === 'waiting' || status === 'finalizing'
        ? { label: 'Pause', Icon: Pause, action: null }
        : actions.resume
          ? { label: 'Resume', Icon: Play, action: handlers.onResume }
          : actions.retry
            ? {
                label: status === 'failed' ? 'Retry' : 'Continue',
                Icon: StepForward,
                action: handlers.onRetry,
              }
            : null;

  return (
    <FocusKeeper
      className="job-controls"
      role="group"
      aria-label={`Controls for ${fileName}`}
      // Reset to waiting: continue at Transcribe. Otherwise stay at this job's title, which also
      // announces its new status.
      fallback={() =>
        (status === 'waiting' ? primaryAction() : null) ??
        document.getElementById('job-title') ??
        mainLandmark()
      }
    >
      {primary ? (
        <button
          type="button"
          className="button button--small"
          aria-disabled={primary.action ? undefined : true}
          onClick={primary.action ?? undefined}
        >
          <primary.Icon size={14} aria-hidden="true" />
          {primary.label}
        </button>
      ) : null}
      {actions.retryFailedParts ? (
        <button type="button" className="button button--small" onClick={handlers.onRetryFailed}>
          <RotateCcw size={14} aria-hidden="true" />
          Retry failed parts
        </button>
      ) : null}
      {actions.cancel && status !== 'waiting' ? (
        <button
          type="button"
          className="button button--small button--danger"
          data-destructive
          onClick={handlers.onCancel}
        >
          <Square size={14} aria-hidden="true" />
          Cancel
        </button>
      ) : null}
      {actions.startOver ? (
        <button
          type="button"
          className="button button--small"
          data-destructive
          onClick={handlers.onStartOver}
        >
          Start over
        </button>
      ) : null}
    </FocusKeeper>
  );
}
