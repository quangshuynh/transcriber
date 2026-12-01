import { useCallback, useEffect, useRef, useState } from 'react';
import { announce } from '../lib/announcer';
import { formatTimestamp } from '../lib/format/time';
import type { JobRecord } from '../lib/storage/db';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { claimJob, jobsOpenElsewhere, releaseJob } from '../services/job-locks';
import { persistence } from '../services/persistence';
import { supportsFileHandles } from '../services/file-access';

interface HistorySettingsProps {
  persistHistory: boolean;
  rememberFileAccess: boolean;
  persistenceError: string | null;
  onChange: (patch: { persistHistory?: boolean; rememberFileAccess?: boolean }) => void;
  onOpen: (record: JobRecord) => void;
  /** Jobs in this tab's list. Their saved copies are kept while they are open. */
  openHere: ReadonlySet<string>;
  /** Changes when jobs finish or the dialog opens, so the list is re-read. */
  refreshKey: unknown;
}

/** The same names the queue uses (a stored "running" job is one still open in a tab). */
const STATUS_TEXT: Record<JobRecord['status'], string> = {
  waiting: 'Waiting',
  queued: 'Interrupted',
  running: 'In progress',
  paused: 'Paused',
  interrupted: 'Interrupted',
  completed: 'Completed',
  incomplete: 'Incomplete',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export function HistorySettings({
  persistHistory,
  rememberFileAccess,
  persistenceError,
  onChange,
  onOpen,
  openHere,
  refreshKey,
}: HistorySettingsProps) {
  const [records, setRecords] = useState<JobRecord[]>([]);
  /** Jobs another tab has open: they stay with that tab. */
  const [openElsewhere, setOpenElsewhere] = useState<ReadonlySet<string>>(new Set());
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
    const buttons = [
      ...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-open]') ?? []),
    ].filter((button) => !button.disabled);
    const next = buttons.find((button) => Number(button.dataset.index) >= index) ?? buttons.at(-1);
    (next ?? titleRef.current)?.focus();
  }, [records]);

  useEffect(() => {
    let active = true;
    void Promise.all([persistence.history(), jobsOpenElsewhere()]).then(([list, elsewhere]) => {
      if (!active) return;
      setRecords(list);
      setOpenElsewhere(elsewhere);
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
          {records.map((record, index) => {
            const here = openHere.has(record.id);
            const elsewhere = !here && openElsewhere.has(record.id);
            return (
              <li key={record.id} className="model-list__item">
                <div className="model-list__main">
                  <p className="model-list__name">
                    <span dir="auto">{sanitizeDisplayName(record.file.name)}</span>
                    <span className="model-list__tier">
                      {elsewhere ? 'Open in another tab' : STATUS_TEXT[record.status]}
                    </span>
                  </p>
                  <p className="field-hint tabular">
                    {new Date(record.updatedAt).toLocaleString()}
                    {record.totalSec ? `, ${formatTimestamp(record.totalSec)} long` : ''}
                  </p>
                  {here ? (
                    <p className="field-hint">In the Files list. Remove it there to delete it.</p>
                  ) : null}
                </div>
                <div className="job-controls">
                  <button
                    type="button"
                    className="button button--small"
                    data-open
                    data-index={index}
                    disabled={elsewhere}
                    onClick={() => onOpen(record)}
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    className="button button--small button--danger"
                    data-destructive
                    disabled={here || elsewhere}
                    onClick={async () => {
                      // Another tab may have opened it since the list was read.
                      if (!(await claimJob(record.id))) {
                        announce('This transcript is open in another tab, so it was kept.');
                        refresh();
                        return;
                      }
                      await persistence.remove(record.id);
                      releaseJob(record.id);
                      announce('Transcript deleted from this browser.');
                      pendingFocus.current = index;
                      refresh();
                    }}
                  >
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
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
              // Transcripts open in a tab are kept: that tab is still writing or showing them.
              const keep = new Set([...openHere, ...(await jobsOpenElsewhere())]);
              await persistence.clear(keep);
              announce(
                records.some((record) => keep.has(record.id))
                  ? 'Saved transcripts deleted from this browser, except those that are open.'
                  : 'All saved transcripts deleted from this browser.',
              );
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
