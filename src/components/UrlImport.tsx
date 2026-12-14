import { ClipboardPaste, CircleX } from 'lucide-react';
import { useId, useMemo, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import { announce } from '../lib/announcer';
import type { ImportErrorInfo, MediaSourceDescriptor } from '../lib/import/types';
import { checkMediaUrl, type UrlRules } from '../lib/import/url';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import type { AddRemoteSummary } from '../state/store';
import { UrlBatch } from './UrlBatch';

export interface UrlImportProps {
  /** Adds checked links to the queue and starts importing them. */
  onImport: (
    descriptors: readonly MediaSourceDescriptor[],
    autoTranscribe: boolean,
  ) => AddRemoteSummary;
  /** Links to this device or the local network are allowed (off by default). */
  allowPrivateNetwork: boolean;
  /** Shorter layout once files are queued. */
  compact: boolean;
}

/** A message under the link field: an error, or a hint (for example about the clipboard). */
type Feedback = { kind: 'error'; info: Pick<ImportErrorInfo, 'message' | 'hint'> } | null;

const EMPTY: Feedback = {
  kind: 'error',
  info: { message: 'Paste or type a link to a video or audio file first.' },
};

const CLIPBOARD_BLOCKED: Feedback = {
  kind: 'error',
  info: {
    message: "Your browser didn't allow reading the clipboard.",
    hint: 'Click in the field and paste with Ctrl+V (⌘V on a Mac) instead.',
  },
};

/** The non-empty lines of pasted text. */
function linesOf(text: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function pageRules(allowPrivateNetwork: boolean): UrlRules {
  return {
    allowPrivateNetwork,
    pageProtocol: typeof location === 'undefined' ? null : location.protocol,
  };
}

/**
 * Imports media from a link. The link is checked here first (scheme, credentials, local
 * addresses, pages of video sites), so most mistakes are explained before anything is
 * requested; the import itself then runs in the queue.
 */
export function UrlImport({ onImport, allowPrivateNetwork, compact }: UrlImportProps) {
  const id = useId();
  const inputId = `${id}-url`;
  const feedbackId = `${id}-feedback`;
  const helpId = `${id}-help`;
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [feedback, setFeedback] = useState<Feedback>(null);
  /** Which button submitted the form; Enter in the field imports and transcribes. */
  const transcribe = useRef(true);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState('');
  const batchRef = useRef<HTMLTextAreaElement>(null);
  const rules = useMemo(() => pageRules(allowPrivateNetwork), [allowPrivateNetwork]);

  /** Several links go to the list for importing several at once (added after what is there). */
  const openBatch = (lines: readonly string[]) => {
    setBatchText((current) => [current.trimEnd(), ...lines].filter(Boolean).join('\n'));
    setBatchOpen(true);
    setFeedback(null);
    announce(`${lines.length} links added to the list for importing several links.`);
    // Focused once the list is open and rendered.
    setTimeout(() => batchRef.current?.focus(), 0);
  };

  const importLink = (autoTranscribe: boolean) => {
    if (!text.trim()) {
      setFeedback(EMPTY);
      inputRef.current?.focus();
      return;
    }
    const check = checkMediaUrl(text, rules);
    if (!check.ok) {
      setFeedback({ kind: 'error', info: check.error });
      inputRef.current?.focus();
      return;
    }
    const { added, duplicates } = onImport([check.descriptor], autoTranscribe);
    if (duplicates.length > 0 || !added[0]) {
      setFeedback({
        kind: 'error',
        info: {
          message: 'This link is already in the queue.',
          hint: 'To import it again, remove it from the queue first.',
        },
      });
      return;
    }
    setText('');
    setFeedback(null);
    const name = sanitizeDisplayName(added[0].name);
    announce(
      autoTranscribe
        ? `Importing ${name}. It is transcribed once it has downloaded.`
        : `Importing ${name}.`,
    );
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const autoTranscribe = transcribe.current;
    transcribe.current = true;
    importLink(autoTranscribe);
  };

  const paste = async () => {
    let pasted: string;
    try {
      if (!navigator.clipboard?.readText) throw new Error('Clipboard unavailable');
      pasted = await navigator.clipboard.readText();
    } catch {
      setFeedback(CLIPBOARD_BLOCKED);
      inputRef.current?.focus();
      return;
    }
    const lines = linesOf(pasted);
    const first = lines[0];
    if (!first) {
      setFeedback({ kind: 'error', info: { message: 'The clipboard has no link in it.' } });
      inputRef.current?.focus();
      return;
    }
    if (lines.length > 1) {
      openBatch(lines);
      return;
    }
    setText(first);
    const check = checkMediaUrl(first, rules);
    setFeedback(check.ok ? null : { kind: 'error', info: check.error });
    inputRef.current?.focus();
  };

  /** Several lines pasted into the one-line field go to the list instead of being joined. */
  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const lines = linesOf(event.clipboardData.getData('text'));
    if (lines.length < 2) return;
    event.preventDefault();
    openBatch(lines);
  };

  const describedBy = [feedback ? feedbackId : null, helpId].filter(Boolean).join(' ');

  return (
    <div className="url-import" data-compact={compact || undefined}>
      <form className="url-import__form" noValidate onSubmit={submit} aria-label="Import from URL">
        <label htmlFor={inputId} className="field-label">
          Link to a video or audio file
        </label>
        <div className="url-import__field">
          <input
            ref={inputRef}
            id={inputId}
            className="input url-import__input"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://example.com/video.mp4"
            value={text}
            aria-invalid={feedback?.kind === 'error' || undefined}
            aria-describedby={describedBy}
            data-add-files
            onChange={(event) => {
              setText(event.currentTarget.value);
              if (feedback) setFeedback(null);
            }}
            onPaste={onPaste}
          />
          <button type="button" className="button" onClick={() => void paste()}>
            <ClipboardPaste size={16} aria-hidden="true" />
            Paste from clipboard
          </button>
        </div>
        {feedback ? (
          <div id={feedbackId} className="notice notice--error" role="alert">
            <CircleX size={16} aria-hidden="true" />
            <div>
              <p>{feedback.info.message}</p>
              {feedback.info.hint ? <p className="notice__hint">{feedback.info.hint}</p> : null}
            </div>
          </div>
        ) : null}
        <div className="url-import__actions">
          <button
            type="submit"
            className="button button--inverse"
            onClick={() => (transcribe.current = true)}
          >
            Import and transcribe
          </button>
          <button
            type="submit"
            className="button button--ghost"
            onClick={() => (transcribe.current = false)}
          >
            Import
          </button>
        </div>
      </form>
      <UrlBatch
        text={batchText}
        onTextChange={setBatchText}
        open={batchOpen}
        onOpenChange={setBatchOpen}
        onImport={onImport}
        rules={rules}
        textareaRef={batchRef}
      />
      <div id={helpId} className="url-import__help">
        <p className="field-hint">
          Use a link that leads straight to the file, such as one ending in .mp4 or .mp3. The
          website has to allow downloads from other sites; pages of video sites such as YouTube are
          not supported.
        </p>
        <p className="field-hint">
          Transcription runs entirely on your device. URL imports retrieve media directly from the
          source website.
        </p>
      </div>
      <details className="more-options url-import__details">
        <summary>Which links work?</summary>
        <div className="more-options__body prose">
          <ul>
            <li>
              Direct links to MP4, MOV, M4V, MKV, WebM, MP3, M4A, AAC, WAV, FLAC, OGG, or Opus
              files, including signed links from cloud storage, as long as the server allows
              downloads from other websites (CORS).
            </li>
            <li>
              Not supported: pages of YouTube, TikTok, Instagram, X, Facebook, Reddit, Vimeo,
              Twitch, or SoundCloud; links that need you to sign in; streaming playlists (HLS or
              DASH); and protected (DRM) media.
            </li>
            <li>
              If a link cannot be imported, download the file yourself (where you are allowed to)
              and add it with Upload files.
            </li>
          </ul>
        </div>
      </details>
    </div>
  );
}
