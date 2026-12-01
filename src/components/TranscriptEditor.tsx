import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, ChevronUp, Redo2, RotateCcw, Search, Undo2 } from 'lucide-react';
import {
  countCharacters,
  countWords,
  displayText,
  findMatches,
  isEdited,
  replaceAll,
  replaceMatch,
  setTextChange,
  type Edits,
  type Match,
} from '../lib/editor/edits';
import { announce } from '../lib/announcer';
import { focusAfterRender } from '../lib/focus';
import { formatTimestamp } from '../lib/format/time';
import { stripUnsafeCharacters } from '../lib/text/sanitize';
import type { TranscriptSegment } from '../lib/transcript/types';
import { useObjectUrl } from '../hooks/useObjectUrl';
import { persistence } from '../services/persistence';
import { useAppStore } from '../state/store';
import { ACTIVE_STATUSES } from '../state/job';
import type { QueueItem } from '../state/types';

interface TranscriptEditorProps {
  item: QueueItem;
}

const SAVE_DELAY_MS = 600;

/**
 * Editable transcript. Each segment is a row with its timestamp and text; only rows near the
 * viewport are rendered, so recordings with thousands of segments stay responsive. Edits are
 * stored per segment id, so new segments arriving during transcription never overwrite them.
 */
// Memoized: the page re-renders on every queue update, and this item is often not the one
// that changed.
export const TranscriptEditor = memo(function TranscriptEditor({ item }: TranscriptEditorProps) {
  const job = item.job;
  const segments = job.segments;
  const edits = job.edits;
  const applyEdit = useAppStore((state) => state.applyEdit);
  const undoEdit = useAppStore((state) => state.undoEdit);
  const redoEdit = useAppStore((state) => state.redoEdit);
  const history = useAppStore((state) => state.editHistory[item.id]);

  const [showTimestamps, setShowTimestamps] = useState(true);
  const [showOriginal, setShowOriginal] = useState(false);
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [current, setCurrent] = useState(0);
  const [playable, setPlayable] = useState(true);

  const scrollRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const textAreas = useRef(new Map<string, HTMLTextAreaElement>());
  const followRef = useRef(true);
  const focusRequest = useRef<{ id: string; start: number; end: number } | null>(null);

  const mediaUrl = useObjectUrl(item.file);

  // Save edits after typing pauses.
  useEffect(() => {
    const timer = setTimeout(() => void persistence.saveEdits(item.id, edits), SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [item.id, edits]);

  const matches = useMemo(
    () => (query ? findMatches(segments, edits, query, { caseSensitive }) : []),
    [segments, edits, query, caseSensitive],
  );
  const matchedIds = useMemo(() => new Set(matches.map((match) => match.segmentId)), [matches]);
  const activeMatch: Match | undefined = matches[Math.min(current, matches.length - 1)];

  const counts = useMemo(() => {
    const text = segments.map((segment) => displayText(segment, edits)).join(' ');
    return { words: countWords(text), characters: countCharacters(text) };
  }, [segments, edits]);

  const rowCount = segments.length + (job.partial?.text.trim() ? 1 : 0);
  // TanStack Virtual returns non-memoizable functions; this project does not use the React
  // Compiler, so the hook is used as documented.
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 64,
    overscan: 8,
  });

  // Follow new text while the reader is at the bottom of the list.
  useLayoutEffect(() => {
    if (followRef.current && rowCount > 0)
      virtualizer.scrollToIndex(rowCount - 1, { align: 'end' });
  }, [rowCount, virtualizer]);

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    followRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
  }, []);

  const focusMatch = useCallback(
    (match: Match | undefined) => {
      if (!match) return;
      const index = segments.findIndex((segment) => segment.id === match.segmentId);
      if (index < 0) return;
      followRef.current = false;
      focusRequest.current = {
        id: match.segmentId,
        start: match.index,
        end: match.index + match.length,
      };
      virtualizer.scrollToIndex(index, { align: 'center' });
      requestAnimationFrame(() => {
        const request = focusRequest.current;
        const area = request && textAreas.current.get(request.id);
        if (request && area) {
          area.focus({ preventScroll: true });
          area.setSelectionRange(request.start, request.end);
          focusRequest.current = null;
        }
      });
    },
    [segments, virtualizer],
  );

  const goTo = (delta: number) => {
    if (matches.length === 0) return;
    const next = (current + delta + matches.length) % matches.length;
    setCurrent(next);
    focusMatch(matches[next]);
  };

  const onChangeText = useCallback(
    (segment: TranscriptSegment, text: string) => {
      const currentEdits = useAppStore
        .getState()
        .items.find((candidate) => candidate.id === item.id)?.job.edits;
      if (!currentEdits) return;
      applyEdit(item.id, {
        changes: [setTextChange(segment, currentEdits, text)],
        coalesceKey: segment.id,
        at: Date.now(),
      });
    },
    [applyEdit, item.id],
  );

  const onRevert = useCallback(
    (segment: TranscriptSegment) => {
      const currentEdits =
        useAppStore.getState().items.find((candidate) => candidate.id === item.id)?.job.edits ?? {};
      applyEdit(item.id, {
        changes: [setTextChange(segment, currentEdits, segment.text)],
        at: Date.now(),
      });
      announce('Segment restored to the original text.');
      // The restore button disappears with the edit; keep focus on the segment's text.
      focusAfterRender(() => textAreas.current.get(segment.id));
    },
    [applyEdit, item.id],
  );

  const seek = useCallback((seconds: number) => {
    const media = mediaRef.current;
    if (!media) return;
    media.currentTime = seconds;
    void media.play().catch(() => undefined);
  }, []);

  const registerTextArea = useCallback((id: string, element: HTMLTextAreaElement | null) => {
    if (element) textAreas.current.set(id, element);
    else textAreas.current.delete(id);
  }, []);

  const isVideo = item.kind === 'video';
  const canUndo = (history?.past.length ?? 0) > 0;
  const canRedo = (history?.future.length ?? 0) > 0;
  const editedCount = Object.keys(edits).length;

  return (
    <div
      className="editor"
      onKeyDown={(event) => {
        const mod = event.ctrlKey || event.metaKey;
        if (!mod || event.target instanceof HTMLInputElement) return;
        if (event.key.toLowerCase() === 'z' && !event.shiftKey && canUndo) {
          event.preventDefault();
          undoEdit(item.id);
        } else if (
          (event.key.toLowerCase() === 'z' && event.shiftKey) ||
          event.key.toLowerCase() === 'y'
        ) {
          if (canRedo) {
            event.preventDefault();
            redoEdit(item.id);
          }
        }
      }}
    >
      {mediaUrl && playable ? (
        <div className={`editor__media editor__media--${isVideo ? 'video' : 'audio'}`}>
          {isVideo ? (
            <video
              ref={mediaRef}
              src={mediaUrl}
              controls
              preload="metadata"
              onError={() => setPlayable(false)}
            />
          ) : (
            <audio
              ref={mediaRef}
              src={mediaUrl}
              controls
              preload="metadata"
              onError={() => setPlayable(false)}
            />
          )}
        </div>
      ) : null}
      {mediaUrl && !playable ? (
        <p className="field-hint">
          This browser cannot play this file, so timestamps cannot start playback. The transcript is
          not affected.
        </p>
      ) : null}

      <div className="editor__toolbar" role="toolbar" aria-label="Transcript tools">
        <div className="editor__search">
          <label className="input-with-icon">
            <Search size={15} aria-hidden="true" />
            <span className="visually-hidden">Find in transcript</span>
            <input
              className="input"
              type="search"
              placeholder="Find"
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setCurrent(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  goTo(event.shiftKey ? -1 : 1);
                }
              }}
            />
          </label>
          <span className="editor__nav">
            <span className="editor__count tabular" aria-live="polite">
              {query
                ? matches.length > 0
                  ? `${Math.min(current, matches.length - 1) + 1} of ${matches.length}`
                  : 'No matches'
                : ''}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label="Previous match"
              disabled={matches.length === 0}
              onClick={() => goTo(-1)}
            >
              <ChevronUp size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Next match"
              disabled={matches.length === 0}
              onClick={() => goTo(1)}
            >
              <ChevronDown size={16} aria-hidden="true" />
            </button>
          </span>
          <label className="checkbox checkbox--inline">
            <input
              type="checkbox"
              checked={caseSensitive}
              onChange={(event) => setCaseSensitive(event.currentTarget.checked)}
            />
            <span>Match case</span>
          </label>
        </div>
        <div className="editor__replace">
          <label>
            <span className="visually-hidden">Replace with</span>
            <input
              className="input"
              type="text"
              placeholder="Replace with"
              value={replacement}
              onChange={(event) => setReplacement(event.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            className="button button--small"
            disabled={!activeMatch || showOriginal}
            onClick={() => {
              if (!activeMatch) return;
              const operation = replaceMatch(segments, edits, activeMatch, replacement);
              if (operation) applyEdit(item.id, operation);
            }}
          >
            Replace
          </button>
          <button
            type="button"
            className="button button--small"
            disabled={matches.length === 0 || showOriginal}
            onClick={() => {
              const operation = replaceAll(segments, edits, query, replacement, { caseSensitive });
              if (!operation) return;
              applyEdit(item.id, operation);
              announce(`Replaced ${matches.length} ${matches.length === 1 ? 'match' : 'matches'}.`);
            }}
          >
            Replace all
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Undo"
            title="Undo (Ctrl+Z)"
            disabled={!canUndo}
            onClick={() => undoEdit(item.id)}
          >
            <Undo2 size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Redo"
            title="Redo (Ctrl+Shift+Z)"
            disabled={!canRedo}
            onClick={() => redoEdit(item.id)}
          >
            <Redo2 size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="editor__view">
          <label className="checkbox checkbox--inline">
            <input
              type="checkbox"
              checked={showTimestamps}
              onChange={(event) => setShowTimestamps(event.currentTarget.checked)}
            />
            <span>Timestamps</span>
          </label>
          <label className="checkbox checkbox--inline">
            <input
              type="checkbox"
              checked={showOriginal}
              disabled={editedCount === 0}
              onChange={(event) => setShowOriginal(event.currentTarget.checked)}
            />
            <span>Show original</span>
          </label>
          <span className="editor__stats tabular" data-testid="editor-stats">
            {counts.words.toLocaleString()} words, {counts.characters.toLocaleString()} characters
            {editedCount > 0 ? `, ${editedCount} edited` : ''}
          </span>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="editor__scroll"
        onScroll={onScroll}
        data-testid="transcript"
        data-show-timestamps={showTimestamps || undefined}
      >
        {rowCount === 0 ? (
          <p className="field-hint">
            {ACTIVE_STATUSES.includes(job.status)
              ? 'The transcript appears here as each part of the recording is processed.'
              : 'No speech has been transcribed yet.'}
          </p>
        ) : null}
        <div className="editor__rows" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const segment = segments[virtualRow.index];
            const style = { transform: `translateY(${virtualRow.start}px)` };
            if (!segment) {
              return (
                <div
                  key="partial"
                  ref={virtualizer.measureElement}
                  data-index={virtualRow.index}
                  className="editor-row editor-row--partial"
                  style={style}
                  aria-hidden="true"
                >
                  <span className="editor-row__time tabular">
                    {formatTimestamp(job.partial?.startSec ?? 0)}
                  </span>
                  <p className="editor-row__partial" dir="auto">
                    {stripUnsafeCharacters(job.partial?.text ?? '')}
                  </p>
                </div>
              );
            }
            return (
              <div
                key={segment.id}
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                className="editor-row-wrapper"
                style={style}
              >
                <EditorRow
                  segment={segment}
                  edits={edits}
                  showTimestamps={showTimestamps}
                  showOriginal={showOriginal}
                  matched={matchedIds.has(segment.id)}
                  active={activeMatch?.segmentId === segment.id}
                  canSeek={Boolean(mediaUrl && playable)}
                  onSeek={seek}
                  onChange={onChangeText}
                  onRevert={onRevert}
                  registerTextArea={registerTextArea}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});

interface EditorRowProps {
  segment: TranscriptSegment;
  edits: Edits;
  showTimestamps: boolean;
  showOriginal: boolean;
  matched: boolean;
  active: boolean;
  canSeek: boolean;
  onSeek: (seconds: number) => void;
  onChange: (segment: TranscriptSegment, text: string) => void;
  onRevert: (segment: TranscriptSegment) => void;
  registerTextArea: (id: string, element: HTMLTextAreaElement | null) => void;
}

const EditorRow = memo(function EditorRow({
  segment,
  edits,
  showTimestamps,
  showOriginal,
  matched,
  active,
  canSeek,
  onSeek,
  onChange,
  onRevert,
  registerTextArea,
}: EditorRowProps) {
  const edited = isEdited(segment, edits);
  const value = showOriginal ? segment.text : displayText(segment, edits);
  const time = formatTimestamp(segment.start);
  const ref = useRef<HTMLTextAreaElement | null>(null);

  // Grow the text area to fit its content (CSS field-sizing where supported, script otherwise).
  useLayoutEffect(() => {
    const area = ref.current;
    if (!area || CSS.supports?.('field-sizing', 'content')) return;
    area.style.height = 'auto';
    area.style.height = `${area.scrollHeight}px`;
  }, [value]);

  return (
    <div
      className="editor-row"
      data-edited={edited || undefined}
      data-match={matched || undefined}
      data-active={active || undefined}
    >
      {showTimestamps ? (
        canSeek ? (
          <button
            type="button"
            className="editor-row__time tabular"
            onClick={() => onSeek(segment.start)}
            aria-label={`Play from ${time}`}
          >
            {time}
          </button>
        ) : (
          <span className="editor-row__time tabular">{time}</span>
        )
      ) : null}
      <textarea
        ref={(element) => {
          ref.current = element;
          registerTextArea(segment.id, element);
        }}
        className="editor-row__text"
        dir="auto"
        rows={1}
        value={value}
        readOnly={showOriginal}
        spellCheck
        aria-label={`Transcript text at ${time}${edited ? ', edited' : ''}`}
        onChange={(event) => onChange(segment, event.currentTarget.value)}
      />
      {edited && !showOriginal ? (
        <button
          type="button"
          className="icon-button editor-row__revert"
          aria-label={`Restore original text at ${time}`}
          title="Restore original text"
          onClick={() => onRevert(segment)}
        >
          <RotateCcw size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
});
