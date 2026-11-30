import { useCallback, useEffect, useRef, useState } from 'react';
import { announce } from '../lib/announcer';
import { formatTimestamp } from '../lib/format/time';
import type { JobRecord } from '../lib/storage/db';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { persistence } from '../services/persistence';
import { supportsFileHandles } from '../services/file-access';

interface HistorySettingsProps {
  persistHistory: boolean;
  rememberFileAccess: boolean;
  persistenceError: string | null;
  onChange: (patch: { persistHistory?: boolean; rememberFileAccess?: boolean }) => void;
  onOpen: (record: JobRecord) => void;
  /** Changes when jobs finish, so the list is re-read. */
  refreshKey: unknown;
}

const STATUS_TEXT: Record<JobRecord['status'], string> = {
  queued: 'Waiting',
  running: 'In progress',
  paused: 'Paused',
  interrupted: 'Interrupted',
  completed: 'Complete',
  incomplete: 'Finished with gaps',
  failed: 'Failed',
  cancelled: 'Stopped',
};

export function HistorySettings({
  persistHistory,
  rememberFileAccess,
  persistenceError,
  onChange,
  onOpen,
  refreshKey,
}: HistorySettingsProps) {
  const [records, setRecords] = useState<JobRecord[]>([]);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const listRef = useRef<HTMLUListElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  /** After a deletion, the index of the row that should receive focus. */
  const pendingFocus = useRef<number | null>(null);

  useEffect(() => {
    const index = pendingFocus.current;
    if (index === null) return;
    pendingFocus.current = null;
    // The next row's Open button, not its Delete button, so a repeated key press is harmless.
    const buttons = listRef.current?.querySelectorAll<HTMLElement>('[data-open]');
    (buttons?.[index] ?? buttons?.[index - 1] ?? titleRef.current)?.focus();
  }, [records]);

  useEffect(() => {
    let active = true;
    void persistence.history().then((list) => {
      if (active) setRecords(list);
    });
    return () => {
      active = false;
    };
  }, [revision, refreshKey, persistHistory]);

  return (
    <section className="settings-section" aria-labelledby="settings-history">
      <h3 id="settings-history" className="settings-section__title" ref={titleRef} tabIndex={-1}>
        History and recovery
      </h3>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={persistHistory}
          onChange={(event) => onChange({ persistHistory: event.currentTarget.checked })}
        />
        <span>
          Save transcripts and progress in this browser
          <span className="checkbox__hint">
            Lets you recover work after a crash or reload and reopen past transcripts. Nothing
            leaves this device. Media files are never copied into storage.
          </span>
        </span>
      </label>
      {supportsFileHandles() ? (
        <label className="checkbox">
          <input
            type="checkbox"
            checked={rememberFileAccess}
            disabled={!persistHistory}
            onChange={(event) => onChange({ rememberFileAccess: event.currentTarget.checked })}
          />
          <span>
            Remember access to selected files
            <span className="checkbox__hint">
              Files chosen with Choose files can be reopened to resume an interrupted job without
              selecting them again. The browser asks before access is used.
            </span>
          </span>
        </label>
      ) : null}
      {persistenceError ? (
        <p className="notice notice--warning" role="alert">
          {persistenceError}
        </p>
      ) : null}
      {records.length > 0 ? (
        <ul ref={listRef} className="model-list" role="list" data-testid="history-list">
          {records.map((record, index) => (
            <li key={record.id} className="model-list__item">
              <div className="model-list__main">
                <p className="model-list__name">
                  <span dir="auto">{sanitizeDisplayName(record.file.name)}</span>
                  <span className="model-list__tier">{STATUS_TEXT[record.status]}</span>
                </p>
                <p className="field-hint tabular">
                  {new Date(record.updatedAt).toLocaleString()}
                  {record.totalSec ? `, ${formatTimestamp(record.totalSec)} long` : ''}
                </p>
              </div>
              <div className="job-controls">
                <button
                  type="button"
                  className="button button--small"
                  data-open
                  onClick={() => onOpen(record)}
                >
                  Open
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  data-destructive
                  onClick={async () => {
                    await persistence.remove(record.id);
                    announce('Transcript deleted from this browser.');
                    pendingFocus.current = index;
                    refresh();
                  }}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="field-hint">No saved transcripts.</p>
      )}
      {records.length > 0 ? (
        <div>
          <button
            type="button"
            className="button button--small button--danger"
            onClick={async () => {
              await persistence.clear();
              announce('All saved transcripts deleted from this browser.');
              pendingFocus.current = 0;
              refresh();
            }}
          >
            Delete all saved transcripts
          </button>
        </div>
      ) : null}
      <p className="field-hint">
        Saved transcripts live in this browser only. Clearing site data, using a private window, or
        the browser freeing space can remove them, so download transcripts you want to keep.
      </p>
    </section>
  );
}
