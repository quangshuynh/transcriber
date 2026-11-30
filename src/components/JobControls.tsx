import { Pause, Play, RotateCcw, Square, StepForward } from 'lucide-react';
import { availableControls } from '../lib/jobs/state-machine';
import type { JobState } from '../state/job';
import { retryableGaps } from '../services/transcription-controller';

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

/** Controls for one job. Only actions that are valid in the current state are shown. */
export function JobControls({ job, fileName, ...actions }: JobControlsProps) {
  const controls = availableControls(job.status, retryableGaps(job.gaps).length > 0);
  return (
    <div className="job-controls" role="group" aria-label={`Controls for ${fileName}`}>
      {controls.pause ? (
        <button type="button" className="button button--small" onClick={actions.onPause}>
          <Pause size={14} aria-hidden="true" />
          Pause
        </button>
      ) : null}
      {job.status === 'pausing' ? (
        <button type="button" className="button button--small" disabled>
          <Pause size={14} aria-hidden="true" />
          Pausing…
        </button>
      ) : null}
      {controls.resume ? (
        <button type="button" className="button button--small" onClick={actions.onResume}>
          <Play size={14} aria-hidden="true" />
          Resume
        </button>
      ) : null}
      {controls.continue ? (
        <button type="button" className="button button--small" onClick={actions.onContinue}>
          <StepForward size={14} aria-hidden="true" />
          Continue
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
          onClick={actions.onCancel}
        >
          <Square size={14} aria-hidden="true" />
          Cancel
        </button>
      ) : null}
      {controls.startOver ? (
        <button type="button" className="button button--small" onClick={actions.onStartOver}>
          Start over
        </button>
      ) : null}
    </div>
  );
}
