import { History } from 'lucide-react';
import { formatTimestamp } from '../lib/format/time';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import type { QueueItem } from '../state/types';

interface RecoveryBannerProps {
  items: QueueItem[];
  onResume: (item: QueueItem) => void;
  onShow: (item: QueueItem) => void;
  onDiscard: (item: QueueItem) => void;
}

/** Offers to continue transcriptions that were interrupted by a reload or crash. */
export function RecoveryBanner({ items, onResume, onShow, onDiscard }: RecoveryBannerProps) {
  if (items.length === 0) return null;
  return (
    <section className="panel recovery" aria-labelledby="recovery-title" data-testid="recovery">
      <div className="section-heading">
        <History size={18} aria-hidden="true" />
        <h2 id="recovery-title" className="section-heading__title">
          {items.length === 1
            ? 'Unfinished transcription recovered'
            : `${items.length} unfinished transcriptions recovered`}
        </h2>
      </div>
      <p className="field-hint">
        Progress was saved in this browser. Continue where you left off, or discard it.
        {items.some((item) => !item.fileHandle)
          ? ' To continue, select the original file again; it is checked to make sure it is the same recording.'
          : ''}
      </p>
      <ul className="recovery__list" role="list">
        {items.map((item) => {
          const total = item.job.progress.totalSec;
          const done = item.job.progress.processedSec;
          const name = sanitizeDisplayName(item.name);
          return (
            <li key={item.id} className="recovery__item">
              <div>
                <p className="recovery__name">{name}</p>
                <p className="field-hint tabular">
                  Stopped at {formatTimestamp(done)}
                  {total
                    ? ` of ${formatTimestamp(total)} (${Math.floor((done / total) * 100)}%)`
                    : ''}
                  , {item.job.segments.length} segment
                  {item.job.segments.length === 1 ? '' : 's'} saved
                </p>
              </div>
              <div className="job-controls">
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => onResume(item)}
                >
                  {item.file || item.fileHandle ? 'Resume' : 'Select file and resume'}
                </button>
                <button type="button" className="button button--small" onClick={() => onShow(item)}>
                  Show transcript
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  onClick={() => onDiscard(item)}
                >
                  Discard
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
