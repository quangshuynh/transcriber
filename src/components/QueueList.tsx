import {
  CircleX,
  FileMusic,
  FileVideoCamera,
  File as FileIcon,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { useRef } from 'react';
import { addFilesButton, focusAfterRender, mainLandmark } from '../lib/focus';
import { formatBytes } from '../lib/format/bytes';
import { formatTimestamp } from '../lib/format/time';
import { channelLabel, codecLabel, sampleRateLabel } from '../lib/media/formats';
import type { MediaProblem } from '../lib/media/types';
import { describeTrack, selectedTrack } from '../lib/media/validation';
import { ACTIVE_STATUSES, STATUS_LABELS } from '../state/job';
import { itemProblems } from '../state/selectors';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import type { QueueItem } from '../state/types';

interface QueueListProps {
  items: QueueItem[];
  onRemove: (id: string) => void;
  onClear: () => void;
  onSelectTrack: (id: string, trackId: number) => void;
  selectedItemId: string | null;
  onSelect: (id: string) => void;
}

const KIND_ICONS = { video: FileVideoCamera, audio: FileMusic, unknown: FileIcon } as const;

export function QueueList({
  items,
  onRemove,
  onClear,
  onSelectTrack,
  selectedItemId,
  onSelect,
}: QueueListProps) {
  const listRef = useRef<HTMLUListElement>(null);
  if (items.length === 0) return null;

  // Removing a file removes the focused button; move focus to the file that took its place, the
  // one before it, or the Add files button.
  const removeAndKeepFocus = (id: string) => {
    const index = items.findIndex((item) => item.id === id);
    onRemove(id);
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
  };

  return (
    <section className="panel queue" aria-labelledby="queue-title">
      <div className="section-heading">
        <h2 id="queue-title" className="section-heading__title">
          Files
        </h2>
        <span className="section-heading__meta">
          {items.length === 1 ? '1 file' : `${items.length} files`}
        </span>
        <button
          type="button"
          className="button button--small"
          onClick={() => {
            onClear();
            focusAfterRender(addFilesButton, mainLandmark);
          }}
        >
          Clear queue
        </button>
      </div>
      <ul ref={listRef} className="queue__list" role="list">
        {items.map((item) => (
          <QueueRow
            key={item.id}
            item={item}
            selected={item.id === selectedItemId}
            onRemove={removeAndKeepFocus}
            onSelectTrack={onSelectTrack}
            onSelect={onSelect}
          />
        ))}
      </ul>
    </section>
  );
}

interface QueueRowProps {
  item: QueueItem;
  selected: boolean;
  onRemove: (id: string) => void;
  onSelectTrack: (id: string, trackId: number) => void;
  onSelect: (id: string) => void;
}

function QueueRow({ item, selected, onRemove, onSelectTrack, onSelect }: QueueRowProps) {
  const Icon = KIND_ICONS[item.kind];
  const name = sanitizeDisplayName(item.name);
  const info = item.probe.status === 'ready' ? item.probe.info : null;
  const track = info ? selectedTrack(info, item.selectedTrackId) : null;
  const problems = itemProblems(item);
  const trackSelectId = `track-${item.id}`;
  const job = item.job;
  const busy = ACTIVE_STATUSES.includes(job.status);
  const percent =
    job.progress.totalSec && job.status !== 'waiting'
      ? Math.min(100, Math.floor((job.progress.processedSec / job.progress.totalSec) * 100))
      : null;

  return (
    <li
      className="queue-row"
      data-testid="queue-row"
      data-selected={selected || undefined}
      data-status={job.status}
      aria-busy={item.probe.status === 'pending'}
    >
      <Icon className="queue-row__icon" size={20} aria-hidden="true" />
      <div className="queue-row__main">
        <p className="queue-row__name" title={name} dir="auto">
          {name}
        </p>
        <dl className="queue-row__facts">
          <div>
            <dt>Size</dt>
            <dd className="tabular">{formatBytes(item.size)}</dd>
          </div>
          {item.probe.status === 'pending' ? (
            <div>
              <dt className="visually-hidden">Status</dt>
              <dd>Checking file…</dd>
            </div>
          ) : null}
          {info ? (
            <>
              <div>
                <dt>Length</dt>
                <dd className="tabular">
                  {info.durationSec === null ? 'Unknown' : formatTimestamp(info.durationSec)}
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
        {info && info.audioTracks.length > 1 ? (
          <div className="queue-row__track">
            <label htmlFor={trackSelectId}>Audio track</label>
            <select
              id={trackSelectId}
              className="select select--small"
              value={track?.id ?? ''}
              onChange={(event) => onSelectTrack(item.id, Number(event.currentTarget.value))}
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
        {job.status !== 'waiting' ? (
          <p className="queue-row__status" data-testid="queue-status">
            <span>{STATUS_LABELS[job.status]}</span>
            {percent !== null ? <span className="tabular">{percent}%</span> : null}
            {!selected ? (
              <button type="button" className="link-button" onClick={() => onSelect(item.id)}>
                Show transcript
              </button>
            ) : null}
          </p>
        ) : null}
      </div>
      <button
        type="button"
        className="icon-button"
        onClick={() => onRemove(item.id)}
        disabled={busy}
        data-remove
        aria-label={`Remove ${name}`}
        title={busy ? 'Stop the transcription before removing this file' : 'Remove'}
      >
        <X size={18} aria-hidden="true" />
      </button>
    </li>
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
