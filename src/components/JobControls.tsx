import { Pause, Play, RotateCcw, Square, StepForward } from 'lucide-react';
import { mainLandmark, primaryAction } from '../lib/focus';
import { availableControls } from '../lib/jobs/state-machine';
import type { JobState } from '../state/job';
import { retryableGaps } from '../services/transcription-controller';
import { FocusKeeper } from './FocusKeeper';

export interface JobActions {
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onContinue: () => void;
  onRetryFailed: () => void;
  onStartOver: () => void;
}

interface JobControlsProps extends JobActions {
  job: JobState;
  fileName: string;
}

/**
 * Controls for one job. Only actions that are valid in the current state are shown. Pause,
 * Pausing, Resume, and Continue share one button, so keyboard focus stays put as the job moves
 * between those states; when an action removes the button that was used, focus moves to the
 * next sensible control instead of the top of the page.
 */
export function JobControls({ job, fileName, ...actions }: JobControlsProps) {
  const controls = availableControls(job.status, retryableGaps(job.gaps).length > 0);

  // The first button never disappears while a job is active, so focus cannot jump to Cancel.
  const starting = job.status === 'queued' || job.status === 'preparing';
  const primary = controls.pause
    ? { label: 'Pause', Icon: Pause, action: actions.onPause }
    : job.status === 'pausing'
      ? { label: 'Pausing…', Icon: Pause, action: null }
      : starting
        ? { label: 'Pause', Icon: Pause, action: null }
        : controls.resume
          ? { label: 'Resume', Icon: Play, action: actions.onResume }
          : controls.continue
            ? { label: 'Continue', Icon: StepForward, action: actions.onContinue }
            : null;

  return (
    <FocusKeeper
      className="job-controls"
      role="group"
      aria-label={`Controls for ${fileName}`}
      // Reset to Not started: continue at Transcribe. Otherwise stay at this job's title,
      // which also announces its new status.
      fallback={() =>
        (job.status === 'idle' ? primaryAction() : null) ??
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
      {controls.retryFailed ? (
        <button type="button" className="button button--small" onClick={actions.onRetryFailed}>
          <RotateCcw size={14} aria-hidden="true" />
          Retry failed parts
        </button>
      ) : null}
      {controls.cancel ? (
        <button
          type="button"
          className="button button--small button--danger"
          data-destructive
          onClick={actions.onCancel}
        >
          <Square size={14} aria-hidden="true" />
          Cancel
        </button>
      ) : null}
      {controls.startOver ? (
        <button
          type="button"
          className="button button--small"
          data-destructive
          onClick={actions.onStartOver}
        >
          Start over
        </button>
      ) : null}
    </FocusKeeper>
  );
}
