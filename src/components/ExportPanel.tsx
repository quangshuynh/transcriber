import { memo, useDeferredValue, useMemo, useState } from 'react';
import { Check, Copy, Download, FileArchive, TriangleExclamationPoint } from 'lucide-react';
import { exportTranscript, FORMAT_LABELS, type ExportFormat } from '../lib/export';
import { reachedEnd, type ExportDocument } from '../lib/export/document';
import type { MarkdownPreset } from '../lib/export/markdown';
import { parseMarkdownPreview, previewExcerpt, type PreviewBlock } from '../lib/export/preview';
import { announce } from '../lib/announcer';
import { formatTimestamp } from '../lib/format/time';
import {
  copyText,
  exportOptionsFrom,
  itemDocument,
  saveExport,
  saveZip,
} from '../services/exports';
import { ACTIVE_STATUSES, FINISHED_STATUSES } from '../state/job';
import { EXPORT_FORMATS, TIMESTAMP_INTERVALS } from '../state/settings';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { useItemDocument } from '../hooks/useItemDocument';
import { SegmentedControl } from './SegmentedControl';

interface ExportPanelProps {
  item: QueueItem;
  /** Finished transcripts that can be downloaded together as a ZIP archive. */
  completedItems: readonly QueueItem[];
}

const PRESET_OPTIONS: readonly { value: MarkdownPreset; label: string }[] = [
  { value: 'clean', label: 'Clean' },
  { value: 'timestamped', label: 'Timestamped' },
  { value: 'minimal', label: 'Minimal' },
];

const INTERVAL_LABELS: Record<number, string> = {
  0: 'Every segment',
  15: 'Every 15 seconds',
  30: 'Every 30 seconds',
  60: 'Every minute',
  300: 'Every 5 minutes',
};

/** Characters shown in the preview; downloads and copies always contain everything. */
const PREVIEW_LIMIT = 40_000;

function partialNotice(item: QueueItem, document: ExportDocument): string {
  const count = document.gaps.length;
  const gaps =
    count > 0
      ? ` ${count === 1 ? '1 part' : `${count} parts`} could not be transcribed and ${count === 1 ? 'is' : 'are'} marked in the file.`
      : '';
  const upTo = formatTimestamp(document.processedSec);
  const of = document.durationSec !== null ? ` of ${formatTimestamp(document.durationSec)}` : '';
  if (ACTIVE_STATUSES.includes(item.job.status)) {
    return `Still transcribing. Exporting now saves the text up to ${upTo}, marked as partial.${gaps}`;
  }
  if (reachedEnd(document)) return `This transcript is marked as partial.${gaps}`;
  return `Transcribed up to ${upTo}${of}. Exports are marked as partial.${gaps}`;
}

/**
 * Download, copy, and preview of the shown transcript. Every format is generated from the same
 * canonical document (segments + edits + gaps), so they always agree with each other.
 */
// Memoized: the page re-renders on every queue update, and this item is often not the one
// that changed.
export const ExportPanel = memo(function ExportPanel({ item, completedItems }: ExportPanelProps) {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const [useOriginal, setUseOriginal] = useState(false);
  const [view, setView] = useState<'preview' | 'source'>('preview');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const format = settings.exportFormat;
  const options = useMemo(() => exportOptionsFrom(settings), [settings]);
  const hasEdits = Object.keys(item.job.edits).length > 0;
  const original = useOriginal && hasEdits;

  // The preview may lag a moment behind typing in the editor; downloads never do.
  const deferredItem = useDeferredValue(item);
  const document = useItemDocument(deferredItem, original);
  const file = useMemo(
    () => exportTranscript(document, format, options),
    [document, format, options],
  );
  const excerpt = useMemo(() => previewExcerpt(file.content, PREVIEW_LIMIT), [file.content]);
  const blocks = useMemo(
    () => (format === 'md' && view === 'preview' ? parseMarkdownPreview(excerpt.text) : null),
    [excerpt.text, format, view],
  );

  const current = () => exportTranscript(itemDocument(item, original), format, options);
  // An imported recording can be exported with its link (never with access parameters).
  const showSourceLink =
    item.source !== undefined &&
    (format === 'md' ? settings.exportMetadata : format === 'txt' || format === 'json');
  const exportable =
    item.job.segments.length > 0 ||
    item.job.gaps.length > 0 ||
    FINISHED_STATUSES.includes(item.job.status);

  return (
    <section className="panel export" aria-labelledby="export-title">
      <div className="section-heading">
        <h2 id="export-title" className="section-heading__title">
          Export
        </h2>
        <span className="section-heading__meta export__filename" title={file.filename}>
          {file.filename}
        </span>
      </div>

      <div className="export__options">
        <div className="options__field">
          <label className="field-label" htmlFor="export-format">
            Format
          </label>
          <select
            id="export-format"
            className="select"
            value={format}
            onChange={(event) =>
              updateSettings({ exportFormat: event.currentTarget.value as ExportFormat })
            }
          >
            {EXPORT_FORMATS.map((value) => (
              <option key={value} value={value}>
                {FORMAT_LABELS[value]}
              </option>
            ))}
          </select>
        </div>
        {format === 'md' ? (
          <SegmentedControl
            name="markdown-preset"
            label="Layout"
            value={settings.markdownPreset}
            options={PRESET_OPTIONS}
            onChange={(preset) =>
              updateSettings({ markdownPreset: preset, exportMetadata: preset !== 'minimal' })
            }
          />
        ) : null}
        {(format === 'md' && settings.markdownPreset === 'timestamped') ||
        (format === 'txt' && settings.textTimestamps) ? (
          <div className="options__field">
            <label className="field-label" htmlFor="export-interval">
              Timestamps
            </label>
            <select
              id="export-interval"
              className="select"
              value={settings.timestampInterval}
              onChange={(event) =>
                updateSettings({ timestampInterval: Number(event.currentTarget.value) })
              }
            >
              {TIMESTAMP_INTERVALS.map((seconds) => (
                <option key={seconds} value={seconds}>
                  {INTERVAL_LABELS[seconds] ?? `Every ${seconds} seconds`}
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </div>

      {format === 'md' || format === 'txt' || hasEdits || showSourceLink ? (
        <div className="export__checks">
          {format === 'md' ? (
            <label className="checkbox checkbox--inline">
              <input
                type="checkbox"
                checked={settings.exportMetadata}
                onChange={(event) =>
                  updateSettings({ exportMetadata: event.currentTarget.checked })
                }
              />
              <span>Title and details</span>
            </label>
          ) : null}
          {format === 'txt' ? (
            <label className="checkbox checkbox--inline">
              <input
                type="checkbox"
                checked={settings.textTimestamps}
                onChange={(event) =>
                  updateSettings({ textTimestamps: event.currentTarget.checked })
                }
              />
              <span>Timestamps</span>
            </label>
          ) : null}
          {showSourceLink ? (
            <label className="checkbox checkbox--inline">
              <input
                type="checkbox"
                checked={settings.exportSourceUrl}
                aria-describedby={item.source?.redacted ? 'export-source-hint' : undefined}
                onChange={(event) =>
                  updateSettings({ exportSourceUrl: event.currentTarget.checked })
                }
              />
              <span>Source link</span>
            </label>
          ) : null}
          {hasEdits ? (
            <label className="checkbox checkbox--inline">
              <input
                type="checkbox"
                checked={useOriginal}
                onChange={(event) => setUseOriginal(event.currentTarget.checked)}
              />
              <span>Export the original text, without my edits</span>
            </label>
          ) : null}
        </div>
      ) : null}

      {showSourceLink && settings.exportSourceUrl && item.source?.redacted ? (
        <p id="export-source-hint" className="field-hint export__hint">
          Access tokens and signatures in the link are left out of exports.
        </p>
      ) : null}

      {!document.complete ? (
        <p className="notice notice--warning" data-testid="partial-notice">
          <TriangleExclamationPoint size={16} aria-hidden="true" />
          <span>{partialNotice(item, document)}</span>
        </p>
      ) : null}

      <div className="export__preview-area">
        {format === 'md' ? (
          <SegmentedControl
            name="export-view"
            label="Show"
            value={view}
            options={[
              { value: 'preview', label: 'Preview' },
              { value: 'source', label: 'Markdown' },
            ]}
            onChange={setView}
          />
        ) : null}
        <div
          className="export__preview"
          role="region"
          aria-label={`Preview of ${file.filename}`}
          tabIndex={0}
          data-testid="export-preview"
        >
          {blocks ? (
            <MarkdownPreview blocks={blocks} />
          ) : (
            <pre className="export__source" dir="auto">
              {excerpt.text}
            </pre>
          )}
        </div>
        {excerpt.truncated ? (
          <p className="field-hint">
            The preview shows the beginning of the transcript. Downloads and copies include all of
            it.
          </p>
        ) : null}
      </div>

      <div className="export__actions">
        <button
          type="button"
          className="button button--inverse"
          disabled={!exportable}
          onClick={() => {
            const latest = current();
            saveExport(latest);
            announce(`Downloading ${latest.filename}.`);
          }}
        >
          <Download size={16} aria-hidden="true" />
          {document.complete ? 'Download' : 'Download partial transcript'}
        </button>
        <button
          type="button"
          className="button"
          disabled={!exportable}
          onClick={() => {
            void copyText(current().content).then((copied) => {
              setCopyState(copied ? 'copied' : 'failed');
              announce(
                copied ? 'Copied to the clipboard.' : 'Copying is not allowed in this browser.',
              );
              if (copied) setTimeout(() => setCopyState('idle'), 2000);
            });
          }}
        >
          {copyState === 'copied' ? (
            <Check size={16} aria-hidden="true" />
          ) : (
            <Copy size={16} aria-hidden="true" />
          )}
          {copyState === 'copied' ? 'Copied' : 'Copy'}
        </button>
        {completedItems.length > 1 ? (
          <button
            type="button"
            className="button button--ghost export__zip"
            onClick={() => {
              saveZip(
                completedItems.map((completed) =>
                  exportTranscript(itemDocument(completed, original), format, options),
                ),
              );
              announce(`Downloading ${completedItems.length} transcripts as a ZIP file.`);
            }}
          >
            <FileArchive size={16} aria-hidden="true" />
            Download all {completedItems.length} as ZIP
          </button>
        ) : null}
      </div>
      {copyState === 'failed' ? (
        <p className="notice notice--error" role="alert">
          This browser did not allow copying. Choose Markdown view, select the text, and copy it
          instead.
        </p>
      ) : null}
    </section>
  );
});

function MarkdownPreview({ blocks }: { blocks: readonly PreviewBlock[] }) {
  return (
    <div className="markdown-preview" dir="auto">
      {blocks.map((block, index) => {
        switch (block.kind) {
          case 'heading':
            return block.level === 1 ? (
              <h3 key={index}>{block.text}</h3>
            ) : (
              <h4 key={index}>{block.text}</h4>
            );
          case 'list':
            return (
              <ul key={index}>
                {block.items.map((entry, entryIndex) => (
                  <li key={entryIndex}>{entry}</li>
                ))}
              </ul>
            );
          case 'paragraph':
            return (
              <p key={index}>
                {block.lines.map((line, lineIndex) => (
                  <span key={lineIndex}>
                    {lineIndex > 0 ? <br /> : null}
                    {block.emphasis ? <em>{line}</em> : line}
                  </span>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
