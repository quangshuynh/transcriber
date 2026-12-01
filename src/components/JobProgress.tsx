import type { ReactNode } from 'react';
import { formatBytes } from '../lib/format/bytes';
import { formatDuration, formatTimestamp } from '../lib/format/time';
import { deviceLabel } from '../lib/gpu/labels';
import { computeProgress, formatSpeed } from '../lib/jobs/progress';
import { getPreset } from '../lib/models/registry';
import { languageName } from '../lib/whisper/languages';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { STATUS_LABELS } from '../state/job';
import type { QueueItem } from '../state/types';
import { ProgressBar } from './ProgressBar';
import { TimelineBar } from './TimelineBar';

interface JobProgressProps {
  item: QueueItem;
  filesRemaining: number;
  /** Optional controls rendered in the panel heading. */
  actions?: ReactNode;
}

export function JobProgress({ item, filesRemaining, actions }: JobProgressProps) {
  const job = item.job;
  const progress = job.progress;
  const metrics = computeProgress({
    startSec: progress.runStartSec,
    processedSec: progress.processedSec,
    totalSec: progress.totalSec,
    activeMs: progress.activeMs - progress.runStartActiveMs,
    windowsDone: progress.windowsDone,
  });
  const working = job.status === 'transcribing' || job.status === 'pausing';
  const name = sanitizeDisplayName(item.name);
  const percent = metrics.fraction === null ? null : Math.floor(metrics.fraction * 100);

  return (
    <section className="panel job" aria-labelledby="job-title" data-testid="job-progress">
      <div className="section-heading">
        <h2
          id="job-title"
          className="section-heading__title job__title"
          title={name}
          tabIndex={-1}
          dir="auto"
        >
          {name}
          <span className="visually-hidden">, {STATUS_LABELS[job.status]}</span>
        </h2>
        <span className="job__stage" data-status={job.status}>
          {STATUS_LABELS[job.status]}
        </span>
        {percent !== null && job.status !== 'waiting' ? (
          <span className="job__percent tabular">{percent}%</span>
        ) : null}
        {actions ? <div className="section-heading__actions">{actions}</div> : null}
      </div>

      {progress.totalSec ? (
        <TimelineBar
          totalSec={progress.totalSec}
          processedSec={progress.processedSec}
          silentRanges={job.silentRanges}
          gaps={job.gaps}
        />
      ) : (
        <ProgressBar label="Transcription progress" value={null} />
      )}

      {job.note ? <p className="field-hint">{job.note}</p> : null}
      {job.error ? (
        <p className="notice notice--error" role="alert">
          {job.error}
        </p>
      ) : null}
      {job.saveError ? (
        <p className="notice notice--warning" role="alert" data-testid="save-error">
          {job.saveError}
        </p>
      ) : null}

      <dl className="stats">
        <div>
          <dt>Position</dt>
          <dd className="tabular">
            {formatTimestamp(progress.processedSec)}
            {progress.totalSec ? ` of ${formatTimestamp(progress.totalSec)}` : ''}
          </dd>
        </div>
        <div>
          <dt>Parts processed</dt>
          <dd className="tabular">
            {progress.windowsDone}
            {progress.windowsSkipped > 0 ? ` (${progress.windowsSkipped} silent skipped)` : ''}
          </dd>
        </div>
        {progress.suppressedSegments > 0 ? (
          <div>
            <dt>Text over silence removed</dt>
            <dd className="tabular">{progress.suppressedSegments}</dd>
          </div>
        ) : null}
        <div>
          <dt>Elapsed</dt>
          <dd className="tabular">{formatDuration(progress.activeMs / 1000)}</dd>
        </div>
        <div>
          <dt>Remaining</dt>
          <dd className="tabular">
            {!working
              ? '—'
              : metrics.etaSec !== null
                ? `About ${formatDuration(metrics.etaSec)}`
                : 'Measuring…'}
          </dd>
        </div>
        <div>
          <dt>Speed</dt>
          <dd className="tabular">
            {metrics.speed !== null ? `${formatSpeed(metrics.speed)} real time` : '—'}
          </dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd>{job.modelId ? getPreset(job.modelId).name : '—'}</dd>
        </div>
        <div>
          <dt>Device</dt>
          <dd>{job.device ? deviceLabel(job.device) : '—'}</dd>
        </div>
        <div>
          <dt>Language</dt>
          <dd>{job.language ? languageName(job.language) : 'Detecting…'}</dd>
        </div>
        <div>
          <dt>Audio buffer</dt>
          <dd className="tabular">
            {progress.memoryBytes > 0 ? formatBytes(progress.memoryBytes) : '—'}
          </dd>
        </div>
        <div>
          <dt>Files remaining</dt>
          <dd className="tabular">{filesRemaining}</dd>
        </div>
      </dl>
    </section>
  );
}
