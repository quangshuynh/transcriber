import {
  Ban,
  CircleCheck,
  CircleX,
  Clock,
  CloudDownload,
  Download,
  Eye,
  FileArchive,
  LoaderCircle,
  Pause,
  PenLine,
  Play,
  Plug,
  RotateCcw,
  Square,
  StepForward,
  TriangleExclamationPoint,
  Unplug,
  Link as LinkIcon,
  X,
  type LucideIcon,
} from 'lucide-react';
import { memo, useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { announce } from '../lib/announcer';
import { needsConnection } from '../lib/companion/errors';
import { exportTranscript } from '../lib/export';
import { addFilesButton, focusAfterRender, focusLost, mainLandmark } from '../lib/focus';
import { formatBytes } from '../lib/format/bytes';
import { formatDuration, formatTimestamp } from '../lib/format/time';
import { pageRules } from '../lib/import/page-rules';
import { MEMORY_IMPORT_LIMIT } from '../lib/import/storage';
import {
  canResumeDownload,
  importStatusLabel,
  type ImportStatus,
  type MediaSourceDescriptor,
  type RemoteSource,
} from '../lib/import/types';
import { checkMediaUrl } from '../lib/import/url';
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
import {
  jobPercent,
  recordingSec,
  summarizeImports,
  summarizeQueue,
  type ImportSummary,
} from '../state/queue-summary';
import {
  awaitingMedia,
  canRetryImport,
  canUseCompanion,
  isImporting,
  isItemReady,
  itemProblems,
  needsImport,
} from '../state/selectors';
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
  /** Stops a link's download; the item stays in the list, cancelled. */
  onCancelImport: (id: string) => void;
  /** Downloads a link's media again, continuing a download that stopped part-way. */
  onRetryImport: (id: string) => void;
  /** Imports a link through the companion, which is connected first if necessary. */
  onUseCompanion: (id: string) => void;
  /** Gives an item a new link and imports from it; resolves false when it cannot be used. */
  onReplaceLink: (id: string, descriptor: MediaSourceDescriptor) => Promise<boolean>;
  /** Stops every download from a link. */
  onCancelImports: () => void;
  /** Downloads again every link whose import failed or was interrupted. */
  onRetryImports: () => void;
}

/** Whether links can be imported through the companion; `unsupported` in this browser. */
export type QueueCompanion = 'unsupported' | 'disconnected' | 'connected';

interface QueuePanelProps {
  items: QueueItem[];
  queue: QueueState;
  selectedItemId: string | null;
  companion: QueueCompanion;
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

const IMPORT_ICONS: Record<ImportStatus, LucideIcon> = {
  queued: Clock,
  connecting: LoaderCircle,
  retrieving: CloudDownload,
  downloading: CloudDownload,
  validating: LoaderCircle,
  ready: CircleCheck,
  failed: CircleX,
  cancelled: Ban,
  interrupted: Unplug,
};

/** How a row's state is shown: by its import while media from a link is missing, else its job. */
interface RowState {
  label: string;
  icon: LucideIcon;
  /** For data-status-icon: the job status, or checking, unreadable, or import-<status>. */
  key: string;
  spinning: boolean;
}

function rowState(item: QueueItem, checking: boolean, unreadable: boolean): RowState {
  const status = item.job.status;
  const source = item.source;
  if (source && (isImporting(item) || needsImport(item))) {
    const importStatus = source.import.status;
    // Media released after its transcript was finished: the job's own state is what matters.
    if (importStatus !== 'ready') {
      return {
        label: importStatusLabel(source),
        icon: IMPORT_ICONS[importStatus],
        key: `import-${importStatus}`,
        spinning: importStatus === 'connecting' || importStatus === 'validating',
      };
    }
  }
  if (checking) {
    return { label: 'Checking file', icon: LoaderCircle, key: 'checking', spinning: true };
  }
  if (unreadable) {
    return { label: 'Cannot be transcribed', icon: CircleX, key: 'unreadable', spinning: false };
  }
  return {
    label: source && status === 'waiting' ? 'Waiting to transcribe' : STATUS_LABELS[status],
    icon: STATUS_ICONS[status],
    key: status,
    spinning: isActive(status) && status !== 'pausing',
  };
}

/** How far an import is, in words, and as a share (0 to 1) where the whole is known. */
interface ImportStep {
  text: string;
  value: number | null;
}

function bytesStep(received: number, total: number | null, verb: string): ImportStep {
  return total !== null && total > 0
    ? { text: `${formatBytes(received)} of ${formatBytes(total)}`, value: received / total }
    : { text: `${formatBytes(received)} ${verb}`, value: null };
}

/** What a running import is doing right now, for the row's progress line. */
function importStep({ provider, host, import: state }: RemoteSource): ImportStep | null {
  const { status, companion } = state;
  if (status === 'connecting') {
    const target = provider === 'companion' ? 'the companion' : host;
    return { text: `Connecting to ${target}…`, value: null };
  }
  if (status === 'downloading') {
    return bytesStep(state.receivedBytes, state.totalBytes, 'downloaded');
  }
  if (status !== 'retrieving' || !companion) return null;
  switch (companion.stage) {
    case 'waiting':
      return { text: 'Waiting for the companion to start…', value: null };
    case 'checking':
      return { text: `The companion is looking at ${host}…`, value: null };
    case 'retrieving':
      return bytesStep(companion.receivedBytes, companion.totalBytes, 'retrieved');
    case 'preparing': {
      const { preparedSeconds: done, durationSeconds: whole } = companion;
      if (done === null) return { text: 'The companion is preparing the audio…', value: null };
      return whole !== null && whole > 0
        ? {
            text: `${formatTimestamp(Math.min(done, whole))} of ${formatTimestamp(whole)} prepared`,
            value: Math.min(1, done / whole),
          }
        : { text: `${formatTimestamp(done)} prepared`, value: null };
    }
  }
}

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
export function QueuePanel({ items, queue, selectedItemId, companion, actions }: QueuePanelProps) {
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

      <QueueSummary items={items} queue={queue} actions={actions} />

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
            companion={companion}
            actions={actions}
            onRemove={removeAndKeepFocus}
          />
        ))}
      </ul>
    </section>
  );
}

function QueueSummary({
  items,
  queue,
  actions,
}: {
  items: QueueItem[];
  queue: QueueState;
  actions: QueueActions;
}) {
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
            : summary.importing > 0
              ? 'Waiting for media from links to download.'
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
      <ImportProgress
        imports={summarizeImports(items)}
        onCancel={actions.onCancelImports}
        onRetry={actions.onRetryImports}
      />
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
        {summary.importing > 0 ? (
          <div>
            <dt>Importing</dt>
            <dd className="tabular">{summary.importing}</dd>
          </div>
        ) : null}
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

/** Downloads from links, all together, while any are in progress. */
function ImportProgress({
  imports,
  onCancel,
  onRetry,
}: {
  imports: ImportSummary;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const pending = imports.queued + imports.active;
  if (pending === 0 && imports.retryable === 0) return null;
  // Interrupted downloads continue where they stopped when they can; failed ones start over.
  const retryLabel =
    imports.retryable === 1 ? 'Retry import' : `Retry ${imports.retryable} imports`;
  const buttons = (
    <div className="import-progress__actions">
      {pending > 0 ? (
        <button type="button" className="button button--small" onClick={onCancel}>
          <Ban size={14} aria-hidden="true" />
          {pending === 1 ? 'Cancel import' : 'Cancel imports'}
        </button>
      ) : null}
      {imports.retryable > 0 ? (
        <button type="button" className="button button--small" onClick={onRetry}>
          <RotateCcw size={14} aria-hidden="true" />
          {retryLabel}
        </button>
      ) : null}
    </div>
  );
  if (pending === 0) {
    const failed = imports.retryable - imports.stopped;
    const text = [
      imports.stopped === 0
        ? ''
        : imports.stopped === 1
          ? '1 download stopped before it finished.'
          : `${imports.stopped} downloads stopped before they finished.`,
      failed === 0
        ? ''
        : failed === 1
          ? '1 link could not be imported.'
          : `${failed} links could not be imported.`,
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <div className="import-progress" data-testid="import-progress">
        <p className="import-progress__text">
          <span>{text}</span>
        </p>
        {buttons}
      </div>
    );
  }
  const parts = [];
  if (imports.active > 0) parts.push(`${imports.active} in progress`);
  if (imports.queued > 0) parts.push(`${imports.queued} waiting`);
  if (imports.imported > 0) parts.push(`${imports.imported} imported`);
  if (imports.failed > 0) parts.push(`${imports.failed} failed`);
  const bytes =
    imports.totalBytes !== null && imports.totalBytes > 0
      ? `${formatBytes(imports.receivedBytes)} of ${formatBytes(imports.totalBytes)}`
      : imports.receivedBytes > 0
        ? `${formatBytes(imports.receivedBytes)} downloaded`
        : null;
  return (
    <div className="import-progress" data-testid="import-progress">
      <p className="import-progress__text">
        <span>{`Importing links: ${parts.join(', ')}.`}</span>
        {bytes ? <span className="tabular">{bytes}</span> : null}
      </p>
      <ProgressBar
        value={
          imports.totalBytes !== null && imports.totalBytes > 0
            ? imports.receivedBytes / imports.totalBytes
            : null
        }
        label="Downloads from links"
        valueText={bytes ?? (imports.active > 0 ? 'In progress' : 'Starting')}
      />
      {buttons}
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
  companion: QueueCompanion;
  actions: QueueActions;
  onRemove: (id: string) => void;
}

/** One file. Rows only re-render when their own file changes. */
/** Where focus goes in a row whose focused control went away. */
const ROW_FOCUS_TARGETS =
  '.queue-row__actions button:not([disabled]), [data-remove]:not([disabled])';

const QueueRow = memo(function QueueRow({
  item,
  selected,
  settings,
  companion,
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
  const source = item.source;
  const importing = isImporting(item);
  // Media from a link is imported again rather than selected.
  const needsFile =
    !source && item.file === null && ['waiting', 'paused', 'interrupted'].includes(status);
  const state = rowState(item, checking, unreadable);
  const Icon = state.icon;
  const label = state.label;
  const importError = source && needsImport(item) ? source.import.error : null;
  // Without disk storage the download is held in memory: limited, and lost when the page closes.
  const inMemory =
    source?.import.storage === 'memory' &&
    status !== 'completed' &&
    (importing || source.import.status === 'ready');
  const step = source && importing ? importStep(source) : null;
  const details = source?.metadata?.details;
  // A link's size is known once the server announces it (a local file's always is).
  const sizeBytes =
    !source || item.file
      ? item.size
      : (source.import.totalBytes ?? source.metadata?.totalBytes ?? null);
  // The website says how long a recording is before there is anything to inspect.
  const announcedSec =
    source?.import.companion?.durationSeconds ?? details?.durationSeconds ?? null;
  const processedSec =
    status === 'completed' && totalSec !== null ? totalSec : job.progress.processedSec;

  const rowRef = useRef<HTMLLIElement>(null);
  /** Focus is somewhere in this row (it stays set when the focused control is removed). */
  const hadFocus = useRef(false);
  const importStatus = source?.import.status;
  // An import changes the row's controls on its own (a download finishing removes its Cancel
  // button): focus on a control that went away moves to the row's next control instead of
  // falling back to the top of the page.
  useEffect(() => {
    if (!hadFocus.current || !focusLost()) return;
    rowRef.current?.querySelector<HTMLElement>(ROW_FOCUS_TARGETS)?.focus();
  }, [importStatus]);

  return (
    <li
      ref={rowRef}
      onFocus={() => (hadFocus.current = true)}
      onBlur={(event) => {
        const left = event.target;
        // Moving focus elsewhere clears the claim; a control removed from the page keeps it.
        queueMicrotask(() => {
          if (left.isConnected && !rowRef.current?.contains(document.activeElement)) {
            hadFocus.current = false;
          }
        });
      }}
      className="queue-row"
      data-testid="queue-row"
      data-item-id={item.id}
      data-selected={selected || undefined}
      data-status={status}
      data-import-status={source?.import.status}
      aria-current={selected ? 'true' : undefined}
      aria-busy={checking || importing || isActive(status)}
    >
      <Icon
        className="queue-row__icon"
        data-status-icon={state.key}
        data-spinning={state.spinning || undefined}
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
        {source ? (
          // Long links are cut short on screen; focusing (or tapping) the link shows all of it.
          <p className="queue-row__source" tabIndex={0} title={source.displayUrl}>
            <LinkIcon size={12} aria-hidden="true" />
            <span className="visually-hidden">Imported from </span>
            <span className="queue-row__url" dir="ltr">
              {source.displayUrl}
            </span>
          </p>
        ) : null}
        <dl className="queue-row__facts">
          {/* The companion knows how large the audio is once it has prepared it. */}
          {sizeBytes === null && source?.provider === 'companion' ? null : (
            <div>
              <dt>Size</dt>
              <dd className="tabular">{sizeBytes === null ? 'Unknown' : formatBytes(sizeBytes)}</dd>
            </div>
          )}
          {!info && announcedSec !== null ? (
            <div>
              <dt>Length</dt>
              <dd className="tabular">{formatTimestamp(announcedSec)}</dd>
            </div>
          ) : null}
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
          {details?.platform ? (
            <div>
              <dt>Website</dt>
              <dd>{details.platform}</dd>
            </div>
          ) : null}
          {details?.creator ? (
            <div>
              <dt>Creator</dt>
              <dd dir="auto">{details.creator}</dd>
            </div>
          ) : null}
        </dl>
        {step ? (
          <div className="queue-row__progress">
            <ProgressBar value={step.value} label={`Download of ${name}`} valueText={step.text} />
            <p className="queue-row__timing tabular">{step.text}</p>
          </div>
        ) : null}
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
        {inMemory ? (
          <div className="notice notice--warning" data-memory-note>
            <TriangleExclamationPoint size={16} aria-hidden="true" />
            <div>
              <p>Kept in memory, because this browser cannot save downloads to its storage.</p>
              <p className="notice__hint">
                {`Imports are limited to ${formatBytes(MEMORY_IMPORT_LIMIT)}, and this one is lost if the page is closed or reloaded.`}
              </p>
            </div>
          </div>
        ) : null}
        {importError ? (
          <div className="notice notice--error" data-import-error={importError.code}>
            <CircleX size={16} aria-hidden="true" />
            <div>
              <p>{importError.message}</p>
              {importError.hint ? <p className="notice__hint">{importError.hint}</p> : null}
            </div>
          </div>
        ) : null}
        {job.error && !isActive(status) && job.error !== importError?.message ? (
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
          companion={companion}
          actions={actions}
        />
        {source && needsImport(item) ? (
          <ReplaceLink
            name={name}
            itemId={item.id}
            hasLink={source.url !== null}
            allowPrivateNetwork={settings.allowLocalNetworkImports}
            onReplace={actions.onReplaceLink}
          />
        ) : null}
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
  companion,
  actions,
}: {
  name: string;
  item: QueueItem;
  selected: boolean;
  needsFile: boolean;
  available: ReturnType<typeof jobActions>;
  settings: Settings;
  companion: QueueCompanion;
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
  if (available.view && !selected && !awaitingMedia(item)) {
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
  const source = item.source;
  if (source && isImporting(item)) {
    buttons.push(
      <button
        key="cancel-import"
        type="button"
        className="button button--small"
        data-cancel-import
        aria-label={`Cancel import of ${name}`}
        onClick={() => actions.onCancelImport(item.id)}
      >
        <Ban size={14} aria-hidden="true" />
        Cancel import
      </button>,
    );
  } else if (source && needsImport(item)) {
    if (
      canRetryImport(item) &&
      companion === 'disconnected' &&
      needsConnection(source.import.error)
    ) {
      // Trying again would fail the same way. Once connected, the import continues on its own.
      buttons.push(
        <button
          key="connect-companion"
          type="button"
          className="button button--small"
          data-retry-import
          aria-label={`Connect companion to import ${name}`}
          onClick={() => actions.onUseCompanion(item.id)}
        >
          <Plug size={14} aria-hidden="true" />
          Connect companion
        </button>,
      );
    } else if (canRetryImport(item)) {
      // Part of the media is kept when the download can continue where it stopped.
      const resume = canResumeDownload(source.import);
      buttons.push(
        <button
          key="retry-import"
          type="button"
          className="button button--small"
          data-retry-import
          aria-label={resume ? `Resume download of ${name}` : `Retry import of ${name}`}
          onClick={() => actions.onRetryImport(item.id)}
        >
          <RotateCcw size={14} aria-hidden="true" />
          {resume ? 'Resume download' : 'Retry import'}
        </button>,
      );
    }
    if (companion !== 'unsupported' && canUseCompanion(item)) {
      buttons.push(
        <button
          key="use-companion"
          type="button"
          className="button button--small"
          aria-label={`Retry with companion: ${name}`}
          onClick={() => actions.onUseCompanion(item.id)}
        >
          <Plug size={14} aria-hidden="true" />
          Retry with companion
        </button>,
      );
    }
  } else if (needsFile) {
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

/**
 * Gives a link item a new link, for example when a signed link expired, or when the link was not
 * kept (signed links are not saved in the browser). Checked like any link before it is used.
 */
function ReplaceLink({
  name,
  itemId,
  hasLink,
  allowPrivateNetwork,
  onReplace,
}: {
  name: string;
  itemId: string;
  hasLink: boolean;
  allowPrivateNetwork: boolean;
  onReplace: QueueActions['onReplaceLink'];
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const close = () => {
    setOpen(false);
    setText('');
    setError(null);
    focusAfterRender(() => openRef.current);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const check = checkMediaUrl(text, pageRules(allowPrivateNetwork));
    if (!check.ok) {
      setError(check.error);
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    const replaced = await onReplace(itemId, check.descriptor);
    setBusy(false);
    if (!replaced) {
      setError({
        message: 'This link is already used by another file in the queue.',
        hint: 'Use a different link, or remove the other file first.',
      });
      inputRef.current?.focus();
      return;
    }
    setOpen(false);
    setText('');
    setError(null);
    announce(`Importing ${name} from the new link.`);
  };

  if (!open) {
    return (
      <div className="queue-row__actions">
        {hasLink ? null : (
          <p className="field-hint queue-row__hint">
            Signed links are not saved in this browser. Paste the link again to import it.
          </p>
        )}
        <button
          ref={openRef}
          type="button"
          className="button button--small button--ghost"
          data-replace-link
          aria-label={hasLink ? `Replace link of ${name}` : `Paste link again for ${name}`}
          onClick={() => setOpen(true)}
        >
          <PenLine size={14} aria-hidden="true" />
          {hasLink ? 'Replace link' : 'Paste link again'}
        </button>
      </div>
    );
  }
  const inputId = `${id}-link`;
  const errorId = `${id}-error`;
  return (
    <form
      className="replace-link"
      noValidate
      onSubmit={(event) => void submit(event)}
      aria-label={`New link for ${name}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          close();
        }
      }}
    >
      <label htmlFor={inputId} className="field-label">
        New link for this recording
      </label>
      <input
        ref={inputRef}
        id={inputId}
        className="input replace-link__input"
        type="text"
        inputMode="url"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        placeholder="https://example.com/video.mp4"
        value={text}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => {
          setText(event.currentTarget.value);
          if (error) setError(null);
        }}
      />
      {error ? (
        <div id={errorId} className="notice notice--error" role="alert">
          <CircleX size={16} aria-hidden="true" />
          <div>
            <p>{error.message}</p>
            {error.hint ? <p className="notice__hint">{error.hint}</p> : null}
          </div>
        </div>
      ) : null}
      <div className="queue-row__actions">
        <button type="submit" className="button button--small button--inverse" disabled={busy}>
          Import from this link
        </button>
        <button type="button" className="button button--small button--ghost" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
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
