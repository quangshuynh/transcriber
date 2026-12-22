import { CircleX, ListPlus } from 'lucide-react';
import { useId, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { announce } from '../lib/announcer';
import { companionRequired } from '../lib/companion/errors';
import type { CompanionSupport } from '../lib/companion/permission';
import { parseUrlList, summarizeBatch, type BatchEntry } from '../lib/import/batch';
import type { MediaSourceDescriptor } from '../lib/import/types';
import type { UrlRules } from '../lib/import/url';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import type { AddRemoteSummary } from '../state/store';

/** Links imported in one go, at most; more would make one paste a very long queue. */
export const MAX_BATCH_LINKS = 500;
/** Problems listed under the box; the rest are counted. */
const MAX_LISTED_PROBLEMS = 20;
const SHOWN_INPUT_LENGTH = 72;

interface UrlBatchProps {
  text: string;
  onTextChange: (text: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImport: (
    descriptors: readonly MediaSourceDescriptor[],
    autoTranscribe: boolean,
  ) => AddRemoteSummary;
  rules: UrlRules;
  companion: { connected: boolean; support: CompanionSupport };
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Marks the links that cannot be imported because the companion is not connected. */
function requireCompanion(
  entry: BatchEntry,
  { connected, support }: UrlBatchProps['companion'],
): BatchEntry {
  if (connected || !entry.check.ok || entry.check.descriptor.provider !== 'companion') return entry;
  const { classification } = entry.check.descriptor;
  const source = classification.kind === 'companion-page' ? classification.sourceName : null;
  return { ...entry, check: { ok: false, error: companionRequired(source, support) } };
}

/** A pasted line as it can be shown: sanitized and cut short. */
function shown(input: string): string {
  const clean = sanitizeDisplayName(input);
  return clean.length > SHOWN_INPUT_LENGTH ? `${clean.slice(0, SHOWN_INPUT_LENGTH - 1)}…` : clean;
}

function describeEntries(entries: readonly BatchEntry[]): string {
  const summary = summarizeBatch(entries);
  if (summary.total === 0) return 'Paste links, one per line. Lines starting with # are ignored.';
  const parts = [`${plural(summary.valid, 'link', 'links')} ready to import`];
  if (summary.invalid > 0) parts.push(`${summary.invalid} cannot be imported`);
  if (summary.duplicates > 0) {
    parts.push(`${plural(summary.duplicates, 'repeated link', 'repeated links')} skipped`);
  }
  return `${parts.join(', ')}.`;
}

/**
 * Imports a list of links, one per line, in order. Every line is checked on its own, so one bad
 * line never rejects the rest: the links that can be imported go to the queue, and the lines
 * that cannot stay in the box with the reason, to be fixed or removed.
 */
export function UrlBatch({
  text,
  onTextChange,
  open,
  onOpenChange,
  onImport,
  rules,
  companion,
  textareaRef,
}: UrlBatchProps) {
  const id = useId();
  const textareaId = `${id}-links`;
  const summaryId = `${id}-summary`;
  const transcribe = useRef(true);
  const [result, setResult] = useState<string | null>(null);
  const { connected, support } = companion;
  const entries = useMemo(
    () => parseUrlList(text, rules).map((entry) => requireCompanion(entry, { connected, support })),
    [text, rules, connected, support],
  );
  const summary = summarizeBatch(entries);
  const tooMany = summary.total > MAX_BATCH_LINKS;
  const problems = entries.filter((entry) => !entry.check.ok);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const autoTranscribe = transcribe.current;
    transcribe.current = true;
    if (tooMany || summary.valid === 0) {
      textareaRef.current?.focus();
      return;
    }
    const descriptors = entries.flatMap((entry) =>
      entry.check.ok && entry.duplicateOf === null ? [entry.check.descriptor] : [],
    );
    const { added, duplicates } = onImport(descriptors, autoTranscribe);
    // What could not be imported stays in the box, in its original order.
    onTextChange(problems.map((entry) => entry.input).join('\n'));
    const parts = [
      added.length > 0
        ? `Added ${plural(added.length, 'link', 'links')} to the queue${autoTranscribe ? '; each is transcribed once it has downloaded' : ''}.`
        : 'No links were added.',
    ];
    if (duplicates.length > 0) {
      parts.push(
        duplicates.length === 1
          ? '1 link was already in the queue.'
          : `${duplicates.length} links were already in the queue.`,
      );
    }
    if (problems.length > 0) {
      parts.push(
        problems.length === 1
          ? '1 link could not be imported and is still in the box.'
          : `${problems.length} links could not be imported and are still in the box.`,
      );
    }
    const message = parts.join(' ');
    setResult(message);
    announce(message);
    textareaRef.current?.focus();
  };

  const count = summary.valid;
  const canImport = count > 0 && !tooMany;
  // Always names the links, so these buttons are told apart from the single link's.
  const linksLabel = count === 0 ? 'links' : plural(count, 'link', 'links');

  return (
    <details
      className="more-options url-batch"
      open={open}
      onToggle={(event) => onOpenChange(event.currentTarget.open)}
    >
      <summary>
        <ListPlus size={16} aria-hidden="true" />
        Import several links
      </summary>
      <form
        className="url-batch__form"
        noValidate
        onSubmit={submit}
        aria-label="Import several links"
      >
        <label htmlFor={textareaId} className="field-label">
          Links, one per line
        </label>
        <textarea
          ref={textareaRef}
          id={textareaId}
          className="textarea url-batch__textarea"
          rows={5}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          wrap="off"
          placeholder={'https://example.com/part-1.mp4\nhttps://example.com/part-2.mp4'}
          value={text}
          aria-describedby={summaryId}
          aria-invalid={tooMany || undefined}
          onChange={(event) => {
            onTextChange(event.currentTarget.value);
            setResult(null);
          }}
        />
        <p id={summaryId} className="field-hint url-batch__summary" aria-live="polite">
          {tooMany
            ? `Up to ${MAX_BATCH_LINKS} links can be imported at a time; this list has ${summary.total}.`
            : describeEntries(entries)}
        </p>
        {problems.length > 0 ? (
          <ul className="url-batch__problems" aria-label="Links that cannot be imported">
            {problems.slice(0, MAX_LISTED_PROBLEMS).map((entry) => (
              <li key={entry.line} className="notice notice--error">
                <CircleX size={16} aria-hidden="true" />
                <div>
                  <p>
                    <span className="url-batch__line">Line {entry.line}: </span>
                    <span className="url-batch__input" dir="ltr">
                      {shown(entry.input)}
                    </span>
                  </p>
                  <p className="notice__hint">{entry.check.ok ? '' : entry.check.error.message}</p>
                </div>
              </li>
            ))}
            {problems.length > MAX_LISTED_PROBLEMS ? (
              <li className="field-hint">
                {`and ${plural(problems.length - MAX_LISTED_PROBLEMS, 'more line', 'more lines')}`}
              </li>
            ) : null}
          </ul>
        ) : null}
        {result ? (
          <p className="url-batch__result" role="status">
            {result}
          </p>
        ) : null}
        <div className="url-import__actions">
          <button
            type="submit"
            className="button button--inverse"
            disabled={!canImport}
            onClick={() => (transcribe.current = true)}
          >
            {`Import and transcribe ${linksLabel}`}
          </button>
          <button
            type="submit"
            className="button button--ghost"
            disabled={!canImport}
            onClick={() => (transcribe.current = false)}
          >
            {`Import ${linksLabel}`}
          </button>
        </div>
      </form>
    </details>
  );
}
