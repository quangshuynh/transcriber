import {
  Ban,
  CircleCheck,
  CircleX,
  Clock,
  Download,
  Eye,
  FileArchive,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  Square,
  StepForward,
  TriangleExclamationPoint,
  Unplug,
  X,
  type LucideIcon,
} from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { announce } from '../lib/announcer';
import { exportTranscript } from '../lib/export';
import { addFilesButton, focusAfterRender, mainLandmark } from '../lib/focus';
import { formatBytes } from '../lib/format/bytes';
import { formatDuration, formatTimestamp } from '../lib/format/time';
import { computeProgress } from '../lib/jobs/progress';
import { isActive, jobActions } from '../lib/jobs/state-machine';
import { channelLabel, codecLabel, sampleRateLabel } from '../lib/media/formats';
import type { MediaProblem } from '../lib/media/types';
import { describeTrack, selectedTrack } from '../lib/media/validation';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { exportOptionsFrom, itemDocument, saveExport, saveZip } from '../services/exports';
import { retryableGaps } from '../services/transcription-controller';
import { STATUS_LABELS, type JobStatus } from '../state/job';
import type { QueueState } from '../state/queue';
import { jobPercent, recordingSec, summarizeQueue } from '../state/queue-summary';
import { isItemReady, itemProblems } from '../state/selectors';
import type { Settings } from '../state/settings';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { ProgressBar } from './ProgressBar';

export interface QueueActions {
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onStopAfterCurrent: () => void;
  onCancelQueue: () => void;
  onRemoveCompleted: () => void;
  onClear: () => void;
  /** Shows a file's transcript. */
  onView: (id: string) => void;
  /** Retries a failed or cancelled file, or the failed parts of an incomplete one. */
  onRetry: (id: string) => void;
  /** Asks for the original file of a job restored after a reload. */
  onSelectFile: (id: string) => void;
  onRemove: (id: string) => void;
  onSelectTrack: (id: string, trackId: number) => void;
}

interface QueuePanelProps {
  items: QueueItem[];
  queue: QueueState;
  selectedItemId: string | null;
  actions: QueueActions;
}

const STATUS_ICONS: Record<JobStatus, LucideIcon> = {
  waiting: Clock,
  preparing: LoaderCircle,
  'loading-model': LoaderCircle,
  transcribing: LoaderCircle,
  pausing: Pause,
  finalizing: LoaderCircle,
  paused: Pause,
  completed: CircleCheck,
  incomplete: TriangleExclamationPoint,
  failed: CircleX,
  cancelled: Ban,
  interrupted: Unplug,
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function downloadMarkdown(item: QueueItem, settings: Settings): void {
  const file = exportTranscript(itemDocument(item), 'md', exportOptionsFrom(settings));
  saveExport(file);
  announce(`Downloading ${file.filename}.`);
}

/** The current time, updated every second while `ticking`, for elapsed time on screen. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/**
 * The list of files to transcribe: a summary of the whole queue with its controls, then one row
 * per file with its progress and the actions that apply to it.
 */
export function QueuePanel({ items, queue, selectedItemId, actions }: QueuePanelProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const settings = useAppStore((state) => state.settings);

  // Removing a file removes the focused button; move focus to the file that took its place, the
  // one before it, or the Add files button. The row's position is looked up when it is removed,
  // so this stays the same function and unchanged rows do not re-render.
  const removeAndKeepFocus = useCallback(
    (id: string) => {
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-item-id]') ?? [])];
      const index = rows.findIndex((row) => row.dataset.itemId === id);
      actions.onRemove(id);
      focusAfterRender(
        () => {
          const buttons = listRef.current?.querySelectorAll<HTMLElement>(
            '[data-remove]:not([disabled])',
          );
          return buttons?.[index] ?? buttons?.[index - 1] ?? null;
        },
        addFilesButton,
        mainLandmark,
      );
    },
    [actions],
  );

  if (items.length === 0) return null;
  const completed = items.filter((item) => item.job.status === 'completed');

  return (
    <section className="panel queue" aria-labelledby="queue-title">
      <div className="section-heading">
        <h2 id="queue-title" className="section-heading__title">
          Queue
        </h2>
        <span className="section-heading__meta">{plural(items.length, 'file', 'files')}</span>
        <div className="section-heading__actions">
          {/* Shown once there is a completed transcript to act on. */}
          {completed.length > 0 ? (
            <>
              <button
                type="button"
                className="button button--small"
                onClick={() => {
                  saveZip(
                    completed.map((item) =>
                      exportTranscript(itemDocument(item), 'md', exportOptionsFrom(settings)),
                    ),
                  );
                  announce(`Downloading ${plural(completed.length, 'transcript', 'transcripts')}.`);
                }}
              >
                <FileArchive size={14} aria-hidden="true" />
                {`Download ${plural(completed.length, 'transcript', 'transcripts')} as ZIP`}
              </button>
              <button
                type="button"
                className="button button--small"
                onClick={actions.onRemoveCompleted}
              >
                Remove completed
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="button button--small"
            data-destructive
            onClick={() => {
              actions.onClear();
              focusAfterRender(addFilesButton, mainLandmark);
            }}
          >
            Clear queue
          </button>
        </div>
      </div>

      <QueueSummary items={items} queue={queue} />

      {queue.status !== 'idle' ? (
        <div className="queue-controls" role="group" aria-label="Queue controls">
          {queue.status === 'running' ? (
            <>
              <button type="button" className="button button--small" onClick={actions.onPause}>
                <Pause size={14} aria-hidden="true" />
                Pause queue
              </button>
              <button
                type="button"
                className="button button--small"
                onClick={actions.onStopAfterCurrent}
              >
                <StepForward size={14} aria-hidden="true" />
                Stop after current file
              </button>
            </>
          ) : null}
          {queue.status === 'paused' || queue.status === 'stopping' ? (
            <button type="button" className="button button--small" onClick={actions.onResume}>
              <Play size={14} aria-hidden="true" />
              Resume queue
            </button>
          ) : null}
          <button
            type="button"
            className="button button--small button--danger"
            data-destructive
            onClick={actions.onCancelQueue}
          >
            <Square size={14} aria-hidden="true" />
            Cancel queue
          </button>
        </div>
      ) : null}

      <ul ref={listRef} className="queue__list" role="list">
        {items.map((item) => (
          <QueueRow
            key={item.id}
            item={item}
            selected={item.id === selectedItemId}
            settings={settings}
            actions={actions}
            onRemove={removeAndKeepFocus}
          />
        ))}
      </ul>
    </section>
  );
}

function QueueSummary({ items, queue }: { items: QueueItem[]; queue: QueueState }) {
  const running = queue.status === 'running' || queue.status === 'stopping';
  const now = useNow(running);
  const summary = summarizeQueue(items, queue, now);
  const percent = summary.fraction === null ? null : Math.floor(summary.fraction * 100);
  const active = items.find((item) => isActive(item.job.status));
  const position = active ? items.indexOf(active) + 1 : 0;
  const headline =
    queue.status === 'paused'
      ? 'Paused. The current file stops at the next part; nothing else starts until you resume.'
      : queue.status === 'stopping'
        ? 'Stopping after the current file.'
        : queue.status === 'running'
          ? active
            ? `Working on file ${position} of ${items.length}: ${sanitizeDisplayName(active.name)}`
            : 'Waiting for files to be checked.'
          : summary.remaining > 0
            ? `${plural(summary.remaining, 'file', 'files')} waiting.`
            : null;
  const timeLeft = !running
    ? '—'
    : summary.etaSec === null
      ? 'Measuring…'
      : `About ${formatDuration(summary.etaSec)}`;

  return (
    <div className="queue-summary" data-testid="queue-summary">
      {queue.lastRun && queue.status === 'idle' ? (
        <p className="queue-summary__finished" data-testid="queue-finished">
          <CircleCheck size={16} aria-hidden="true" />
          <span>{describeRun(queue.lastRun)}</span>
        </p>
      ) : null}
      {headline ? <p className="queue-summary__headline">{headline}</p> : null}
      <QueueTape items={items} percent={percent} />
      <dl className="stats queue-summary__stats">
        <div>
          <dt>Files</dt>
          <dd className="tabular">{summary.total}</dd>
        </div>
        <div>
          <dt>Completed</dt>
          <dd className="tabular">{summary.completed}</dd>
        </div>
        <div>
          <dt>Remaining</dt>
          <dd className="tabular">{summary.remaining}</dd>
        </div>
        <div>
          <dt>Failed</dt>
          <dd className="tabular">{summary.failed}</dd>
        </div>
        {summary.incomplete > 0 ? (
          <div>
            <dt>Incomplete</dt>
            <dd className="tabular">{summary.incomplete}</dd>
          </div>
        ) : null}
        {summary.cancelled > 0 ? (
          <div>
            <dt>Cancelled</dt>
            <dd className="tabular">{summary.cancelled}</dd>
          </div>
        ) : null}
        {summary.unreadable > 0 ? (
          <div>
            <dt>Cannot be transcribed</dt>
            <dd className="tabular">{summary.unreadable}</dd>
          </div>
        ) : null}
        <div>
          <dt>Recordings</dt>
          <dd className="tabular">
            {summary.durationSec > 0 ? formatDuration(summary.durationSec) : '—'}
          </dd>
        </div>
        <div>
          <dt>Progress</dt>
          <dd className="tabular">{percent === null ? '—' : `${percent}%`}</dd>
        </div>
        {/* Timing means something once the queue has run. */}
        {queue.status !== 'idle' || summary.elapsedMs > 0 ? (
          <>
            <div>
              <dt>Time left</dt>
              <dd className="tabular">{timeLeft}</dd>
            </div>
            <div>
              <dt>Elapsed</dt>
              <dd className="tabular">{formatDuration(summary.elapsedMs / 1000)}</dd>
            </div>
          </>
        ) : null}
      </dl>
    </div>
  );
}

function describeRun(run: NonNullable<QueueState['lastRun']>): string {
  const parts = [plural(run.completed, 'file completed', 'files completed')];
  if (run.incomplete > 0) parts.push(`${run.incomplete} incomplete`);
  if (run.failed > 0) parts.push(`${run.failed} failed`);
  if (run.cancelled > 0) parts.push(`${run.cancelled} cancelled`);
  return `Queue finished: ${parts.join(', ')}, in ${formatDuration(run.elapsedMs / 1000)}.`;
}

/**
 * The recordings side by side, each as wide as it is long and filled as far as it is
 * transcribed, so hours of footage read at a glance. The bar itself is decorative; its value is
 * announced as the queue's overall progress.
 */
function QueueTape({ items, percent }: { items: QueueItem[]; percent: number | null }) {
  const pieces = items.flatMap((item) => {
    const lengthSec = isItemReady(item) ? recordingSec(item) : null;
    if (!lengthSec || lengthSec <= 0) return [];
    const done = jobPercent({
      ...item.job,
      progress: { ...item.job.progress, totalSec: lengthSec },
    });
    return [{ item, lengthSec, done: done ?? 0 }];
  });
  return (
    <div
      className="queue-tape"
      role="progressbar"
      aria-label="Queue progress"
      aria-valuemin={0}
      aria-valuemax={100}
      {...(percent !== null ? { 'aria-valuenow': percent } : {})}
    >
      {pieces.map(({ item, lengthSec, done }) => (
        <span
          key={item.id}
          className="queue-tape__piece"
          data-status={item.job.status}
          style={{ flexGrow: lengthSec }}
          title={`${sanitizeDisplayName(item.name)}: ${STATUS_LABELS[item.job.status]}, ${done}%`}
        >
          <span className="queue-tape__fill" style={{ width: `${done}%` }} />
        </span>
      ))}
    </div>
  );
}

interface QueueRowProps {
  item: QueueItem;
  selected: boolean;
  settings: Settings;
  actions: QueueActions;
  onRemove: (id: string) => void;
}

/** One file. Rows only re-render when their own file changes. */
const QueueRow = memo(function QueueRow({
  item,
  selected,
  settings,
  actions,
  onRemove,
}: QueueRowProps) {
  const name = sanitizeDisplayName(item.name);
  const info = item.probe.status === 'ready' ? item.probe.info : null;
  const track = info ? selectedTrack(info, item.selectedTrackId) : null;
  const problems = itemProblems(item);
  const trackSelectId = `track-${item.id}`;
  const job = item.job;
  const status = job.status;
  const checking = item.probe.status === 'pending';
  const unreadable = !checking && !isItemReady(item);
  const available = jobActions(status, {
    hasTranscript: job.segments.length > 0,
    hasRetryableGaps: retryableGaps(job.gaps).length > 0,
  });
  const totalSec = recordingSec(item);
  // Measured against the recording's length, known before the file starts.
  const percent =
    totalSec === null ? null : jobPercent({ ...job, progress: { ...job.progress, totalSec } });
  const showProgress = !checking && !unreadable && totalSec !== null;
  const working = status === 'transcribing' || status === 'pausing';
  const metrics = computeProgress({
    startSec: job.progress.runStartSec,
    processedSec: job.progress.processedSec,
    totalSec: job.progress.totalSec,
    activeMs: job.progress.activeMs - job.progress.runStartActiveMs,
    windowsDone: job.progress.windowsDone,
  });
  const needsFile = item.file === null && ['waiting', 'paused', 'interrupted'].includes(status);
  const Icon = checking ? LoaderCircle : unreadable ? CircleX : STATUS_ICONS[status];
  const label = checking
    ? 'Checking file'
    : unreadable
      ? 'Cannot be transcribed'
      : STATUS_LABELS[status];
  const processedSec =
    status === 'completed' && totalSec !== null ? totalSec : job.progress.processedSec;

  return (
    <li
      className="queue-row"
      data-testid="queue-row"
      data-item-id={item.id}
      data-selected={selected || undefined}
      data-status={status}
      aria-current={selected ? 'true' : undefined}
      aria-busy={checking || isActive(status)}
    >
      <Icon
        className="queue-row__icon"
        data-status-icon={checking ? 'checking' : unreadable ? 'unreadable' : status}
        data-spinning={checking || (isActive(status) && status !== 'pausing') || undefined}
        size={20}
        aria-hidden="true"
      />
      <div className="queue-row__main">
        <div className="queue-row__head">
          <p className="queue-row__name" title={name} dir="auto">
            {name}
          </p>
          <p className="queue-row__state" data-testid="queue-status">
            <span>{label}</span>
            {percent !== null && showProgress ? <span className="tabular">{percent}%</span> : null}
          </p>
        </div>
        <dl className="queue-row__facts">
          <div>
            <dt>Size</dt>
            <dd className="tabular">{formatBytes(item.size)}</dd>
          </div>
          {info ? (
            <>
              <div>
                <dt>Length</dt>
                <dd className="tabular">
                  {totalSec === null ? 'Unknown' : formatTimestamp(totalSec)}
                </dd>
              </div>
              <div>
                <dt>Container</dt>
                <dd>{info.containerName}</dd>
              </div>
              {track ? (
                <div>
                  <dt>Audio</dt>
                  <dd>
                    {codecLabel(track.codec)}, {sampleRateLabel(track.sampleRate)},{' '}
                    {channelLabel(track.channels)}
                  </dd>
                </div>
              ) : null}
            </>
          ) : null}
        </dl>
        {showProgress && totalSec !== null ? (
          <div className="queue-row__progress">
            <ProgressBar
              value={(percent ?? 0) / 100}
              label={`Progress of ${name}`}
              valueText={`${formatTimestamp(processedSec)} of ${formatTimestamp(totalSec)}`}
            />
            <p className="queue-row__timing tabular">
              {formatTimestamp(processedSec)} of {formatTimestamp(totalSec)}
              {working && metrics.etaSec !== null
                ? `, about ${formatDuration(metrics.etaSec)} left`
                : null}
            </p>
          </div>
        ) : null}
        {info && info.audioTracks.length > 1 && !isActive(status) ? (
          <div className="queue-row__track">
            <label htmlFor={trackSelectId}>Audio track</label>
            <select
              id={trackSelectId}
              className="select select--small"
              value={track?.id ?? ''}
              disabled={status !== 'waiting'}
              onChange={(event) =>
                actions.onSelectTrack(item.id, Number(event.currentTarget.value))
              }
            >
              {info.audioTracks.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {sanitizeDisplayName(describeTrack(candidate))}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {problems.map((problem) => (
          <ProblemMessage key={problem.code} problem={problem} />
        ))}
        {job.error && !isActive(status) ? (
          <p className="notice notice--error">
            <CircleX size={16} aria-hidden="true" />
            <span>{job.error}</span>
          </p>
        ) : null}
        {job.saveError ? (
          <p className="notice notice--warning">
            <TriangleExclamationPoint size={16} aria-hidden="true" />
            <span>{job.saveError}</span>
          </p>
        ) : null}
        {needsFile ? (
          <p className="field-hint queue-row__hint">
            Select the original file again to transcribe it.
          </p>
        ) : null}
        <QueueRowActions
          name={name}
          item={item}
          selected={selected}
          needsFile={needsFile}
          available={available}
          settings={settings}
          actions={actions}
        />
      </div>
      <button
        type="button"
        className="icon-button"
        onClick={() => onRemove(item.id)}
        disabled={!available.remove}
        data-remove
        aria-label={`Remove ${name}`}
        title={available.remove ? 'Remove' : 'Cancel this file before removing it'}
      >
        <X size={18} aria-hidden="true" />
      </button>
    </li>
  );
});

function QueueRowActions({
  name,
  item,
  selected,
  needsFile,
  available,
  settings,
  actions,
}: {
  name: string;
  item: QueueItem;
  selected: boolean;
  needsFile: boolean;
  available: ReturnType<typeof jobActions>;
  settings: Settings;
  actions: QueueActions;
}) {
  const buttons = [];
  if (available.download) {
    buttons.push(
      <button
        key="download"
        type="button"
        className="button button--small"
        aria-label={`Download Markdown transcript of ${name}`}
        onClick={() => downloadMarkdown(item, settings)}
      >
        <Download size={14} aria-hidden="true" />
        Download Markdown
      </button>,
    );
  }
  if (available.view && !selected) {
    buttons.push(
      <button
        key="view"
        type="button"
        className="button button--small"
        aria-label={`View transcript of ${name}`}
        onClick={() => actions.onView(item.id)}
      >
        <Eye size={14} aria-hidden="true" />
        View transcript
      </button>,
    );
  }
  if (needsFile) {
    buttons.push(
      <button
        key="select"
        type="button"
        className="button button--small"
        aria-label={`Select file for ${name}`}
        onClick={() => actions.onSelectFile(item.id)}
      >
        Select file
      </button>,
    );
  } else if (available.retry || available.retryFailedParts) {
    const label = available.retryFailedParts ? 'Retry failed parts' : 'Retry';
    buttons.push(
      <button
        key="retry"
        type="button"
        className="button button--small"
        aria-label={available.retryFailedParts ? `Retry failed parts of ${name}` : `Retry ${name}`}
        onClick={() => actions.onRetry(item.id)}
      >
        <RotateCcw size={14} aria-hidden="true" />
        {label}
      </button>,
    );
  }
  if (buttons.length === 0) return null;
  return <div className="queue-row__actions">{buttons}</div>;
}

export function ProblemMessage({ problem }: { problem: MediaProblem }) {
  const Icon = problem.severity === 'error' ? CircleX : TriangleExclamationPoint;
  return (
    <div className={`notice notice--${problem.severity}`} data-problem={problem.code}>
      <Icon size={16} aria-hidden="true" />
      <div>
        <p>{problem.message}</p>
        {problem.hint ? <p className="notice__hint">{problem.hint}</p> : null}
      </div>
    </div>
  );
}
