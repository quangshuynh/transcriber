import { FileMusic, FileVideoCamera, File as FileIcon, X } from 'lucide-react';
import { formatBytes } from '../lib/format/bytes';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import type { QueueItem } from '../state/types';

interface QueueListProps {
  items: QueueItem[];
  onRemove: (id: string) => void;
  onClear: () => void;
}

const KIND_ICONS = { video: FileVideoCamera, audio: FileMusic, unknown: FileIcon } as const;

export function QueueList({ items, onRemove, onClear }: QueueListProps) {
  if (items.length === 0) return null;
  return (
    <section className="queue" aria-labelledby="queue-title">
      <div className="section-heading">
        <h2 id="queue-title" className="section-heading__title">
          Files
        </h2>
        <span className="section-heading__meta">
          {items.length === 1 ? '1 file' : `${items.length} files`}
        </span>
        <button type="button" className="button button--small" onClick={onClear}>
          Clear queue
        </button>
      </div>
      <ul className="queue__list" role="list">
        {items.map((item) => (
          <QueueRow key={item.id} item={item} onRemove={onRemove} />
        ))}
      </ul>
    </section>
  );
}

function QueueRow({ item, onRemove }: { item: QueueItem; onRemove: (id: string) => void }) {
  const Icon = KIND_ICONS[item.kind];
  const name = sanitizeDisplayName(item.name);
  return (
    <li className="queue-row" data-testid="queue-row">
      <Icon className="queue-row__icon" size={20} aria-hidden="true" />
      <div className="queue-row__main">
        <p className="queue-row__name" title={name}>
          {name}
        </p>
        <dl className="queue-row__facts">
          <div>
            <dt>Size</dt>
            <dd className="tabular">{formatBytes(item.size)}</dd>
          </div>
        </dl>
      </div>
      <button
        type="button"
        className="icon-button"
        onClick={() => onRemove(item.id)}
        aria-label={`Remove ${name}`}
        title="Remove"
      >
        <X size={18} aria-hidden="true" />
      </button>
    </li>
  );
}
