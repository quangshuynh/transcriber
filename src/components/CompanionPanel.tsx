import {
  CircleCheck,
  CircleX,
  KeyRound,
  LoaderCircle,
  Plug,
  TriangleExclamationPoint,
  Unplug,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { addFilesButton, focusLost } from '../lib/focus';
import { COMPANION_PAGE_NAMES } from '../lib/companion/pages';
import type { CompanionSupport } from '../lib/companion/permission';
import { isPort } from '../lib/companion/protocol';
import type { CompanionState, CompanionStatus } from '../state/companion';
import { REPOSITORY_URL } from './Header';

const PRODUCTION_ORIGIN = 'https://quangshuynh.github.io';
const GUIDE_URL = `${REPOSITORY_URL}/tree/main/companion#readme`;
const DOWNLOAD_URL = `${REPOSITORY_URL}/archive/refs/heads/main.zip`;

export interface CompanionPanelProps extends CompanionState {
  support: CompanionSupport;
  port: number;
  /** Where this page is served from; a companion only accepts the one it was started for. */
  origin?: string;
  onConnect: () => void;
  onConfirm: (code: string) => void;
  onCancel: () => void;
  onDisconnect: () => void;
  onPortChange: (port: number) => void;
}

const PAGES = COMPANION_PAGE_NAMES.join(' and ');

interface View {
  icon: LucideIcon;
  tone?: 'good' | 'bad';
  title: string;
  text: ReactNode;
}

function describe(status: CompanionStatus, seen: boolean): View {
  switch (status.phase) {
    case 'idle':
      return {
        icon: Plug,
        title: 'Companion (optional)',
        text: `An app for your computer. It imports recordings from ${PAGES} pages, and from websites that do not let your browser download them.`,
      };
    case 'checking':
      return {
        icon: LoaderCircle,
        title: 'Looking for the companion…',
        text: status.asking
          ? 'If your browser asks whether this site may access other apps and services on this device, choose Allow.'
          : 'This takes a few seconds at most.',
      };
    case 'available':
      return {
        icon: Plug,
        title: 'Companion found',
        text: `Version ${status.version} is running on this computer. Connect this page to it with a code.`,
      };
    case 'pairing':
      return {
        icon: KeyRound,
        title: "Type the code from the companion's window",
        text: 'It shows a code for this page, which works once, for 5 minutes.',
      };
    case 'connected':
      return {
        icon: CircleCheck,
        tone: 'good',
        title: 'Companion connected',
        text: `Version ${status.version}. Links to ${PAGES} pages work now, and links that your browser could not download can be retried with the companion.`,
      };
    case 'absent':
      return seen
        ? {
            icon: Unplug,
            title: 'Companion not running',
            text: 'Start it on this computer and leave its window open, then try again.',
          }
        : {
            icon: Unplug,
            title: 'Companion not found',
            text: 'It is not installed, or not running. Set it up as described below, then try again.',
          };
    case 'blocked':
      return status.reason === 'denied'
        ? {
            icon: CircleX,
            tone: 'bad',
            title: 'Blocked by your browser',
            text: 'This site may not access other apps on this device. Select the icon to the left of the address, allow access to apps on this device, then try again.',
          }
        : {
            icon: Unplug,
            title: 'Companion not reached',
            text: 'Your browser asks before this site may contact the companion. Try again, and choose Allow. If you already did, check that the companion is running.',
          };
    case 'outdated':
      return {
        icon: TriangleExclamationPoint,
        tone: 'bad',
        title: 'Update required',
        text:
          status.update === 'companion'
            ? `Companion ${status.version} is too old for this page. Update it and start it again, then try again.`
            : `Companion ${status.version} is newer than this page. Reload the page to get the current version.`,
      };
    case 'failed':
      return {
        icon: CircleX,
        tone: 'bad',
        title: 'Connection failed',
        text: [status.problem.message, status.problem.hint].filter(Boolean).join(' '),
      };
  }
}

const SAFARI: View = {
  icon: Unplug,
  title: 'Companion (optional)',
  text: `An app for your computer that imports recordings from ${PAGES} pages, among others. Safari does not let websites connect to it. Open this page in Chrome, Edge, or Firefox to use it.`,
};

/**
 * The connection to the optional companion: a quiet line under the link field that says what it
 * is, or how the connection stands, and the way to set it up. Nothing here contacts anything
 * until the user asks for it.
 */
export function CompanionPanel(props: CompanionPanelProps) {
  const { status, seen, support, onConnect, onConfirm, onCancel, onDisconnect } = props;
  const { phase } = status;
  const panelRef = useRef<HTMLElement>(null);
  const previous = useRef(phase);

  // Connecting swaps the controls. The keyboard stays with the user: at the code field while a
  // code is asked for, then at the link field.
  useEffect(() => {
    const before = previous.current;
    previous.current = phase;
    if (before === phase) return;
    if (phase === 'pairing') {
      panelRef.current?.querySelector('input')?.focus();
    } else if (focusLost() && ['checking', 'pairing'].includes(before)) {
      const next =
        phase === 'connected' ? addFilesButton() : panelRef.current?.querySelector('button');
      next?.focus();
    }
  }, [phase]);

  // There is no companion for phones and tablets.
  if (support === 'mobile') return null;
  const view = support === 'safari' ? SAFARI : describe(status, seen);
  const Icon = view.icon;
  const problem = phase === 'available' ? status.problem : null;

  return (
    <section ref={panelRef} className="companion" aria-label="Companion" data-companion={phase}>
      <div className="companion__row">
        <div className="companion__status" role="status">
          <Icon
            className="companion__icon"
            data-tone={view.tone}
            data-spinning={phase === 'checking' || undefined}
            size={16}
            aria-hidden="true"
          />
          <div>
            <p className="companion__title">{view.title}</p>
            <p className="companion__text">{view.text}</p>
          </div>
        </div>
        {support === 'supported' && phase !== 'pairing' ? (
          <div className="companion__actions">
            {phase === 'connected' ? (
              <button type="button" className="button button--small" onClick={onDisconnect}>
                Disconnect
              </button>
            ) : phase === 'outdated' && status.update === 'website' ? (
              <button
                type="button"
                className="button button--small"
                onClick={() => window.location.reload()}
              >
                Reload page
              </button>
            ) : (
              // Stays in place while connecting, so a double click does not cancel at once.
              <button
                type="button"
                className="button button--small"
                aria-disabled={phase === 'checking' || undefined}
                onClick={() => {
                  if (phase !== 'checking') onConnect();
                }}
              >
                {phase === 'checking'
                  ? 'Connecting…'
                  : phase === 'idle' || phase === 'available'
                    ? 'Connect companion'
                    : 'Try again'}
              </button>
            )}
            {phase === 'checking' ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onCancel}
              >
                Cancel
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {problem ? <Problem {...problem} /> : null}
      {phase === 'pairing' ? (
        <PairingForm
          key={status.pairingId}
          problem={status.problem}
          confirming={status.confirming}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      ) : null}
      {phase === 'connected' && !status.ffmpeg ? (
        <div className="notice notice--warning">
          <TriangleExclamationPoint size={16} aria-hidden="true" />
          <div>
            <p>The companion did not find FFmpeg on this computer.</p>
            <p className="notice__hint">
              Videos are transferred whole instead of only their sound, and formats your browser
              cannot read cannot be imported. Install FFmpeg, then restart the companion.
            </p>
          </div>
        </div>
      ) : null}
      {phase === 'connected' ? null : <SetupHelp {...props} />}
    </section>
  );
}

function Problem({ id, message, hint }: { id?: string; message: string; hint?: string }) {
  return (
    <div id={id} className="notice notice--error" role="alert">
      <CircleX size={16} aria-hidden="true" />
      <div>
        <p>{message}</p>
        {hint ? <p className="notice__hint">{hint}</p> : null}
      </div>
    </div>
  );
}

function PairingForm({
  problem,
  confirming,
  onConfirm,
  onCancel,
}: {
  problem: { message: string; hint?: string } | null;
  confirming: boolean;
  onConfirm: (code: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState('');

  // A code that did not work is there to be corrected.
  useEffect(() => {
    if (problem) inputRef.current?.focus();
  }, [problem]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!confirming) onConfirm(code);
  };

  return (
    <form
      className="companion__form"
      noValidate
      onSubmit={submit}
      aria-label="Connect the companion"
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <label htmlFor={`${id}-code`} className="field-label">
        Code
      </label>
      <div className="companion__field">
        <input
          ref={inputRef}
          id={`${id}-code`}
          className="input companion__code"
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          maxLength={20}
          placeholder="XXXX-XXXX"
          value={code}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? `${id}-problem` : undefined}
          onChange={(event) => setCode(event.currentTarget.value)}
        />
        <button
          type="submit"
          className="button button--inverse"
          aria-disabled={confirming || undefined}
        >
          {confirming ? 'Connecting…' : 'Connect'}
        </button>
        <button type="button" className="button button--ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {problem ? <Problem id={`${id}-problem`} {...problem} /> : null}
    </form>
  );
}

function SetupHelp({
  status,
  seen,
  support,
  port,
  origin = window.location.origin,
  onPortChange,
}: CompanionPanelProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [portText, setPortText] = useState(String(port));
  const missing = status.phase === 'absent' && !seen;
  // Opened once the steps are what is needed next; from then on it is the user's to close.
  const [offered, setOffered] = useState(false);
  if (missing && !offered) {
    setOffered(true);
    setOpen(true);
  }

  const savePort = () => {
    const next = /^\d+$/.test(portText.trim()) ? Number(portText) : null;
    if (isPort(next)) {
      setPortText(String(next));
      if (next !== port) onPortChange(next);
    } else {
      setPortText(String(port));
    }
  };

  return (
    <details
      className="more-options companion__help"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Set up the companion</summary>
      <div className="more-options__body prose">
        <ol>
          <li>
            Install{' '}
            <a href="https://www.python.org/downloads/" target="_blank" rel="noreferrer noopener">
              Python
            </a>{' '}
            3.11 or newer and{' '}
            <a href="https://ffmpeg.org/download.html" target="_blank" rel="noreferrer noopener">
              FFmpeg
            </a>
            .
          </li>
          <li>
            <a href={DOWNLOAD_URL} rel="noreferrer noopener">
              Download Transcriber&apos;s source code
            </a>{' '}
            and unpack it.
          </li>
          <li>
            In its <code>companion</code> folder, double-click <code>start.cmd</code> on Windows, or
            run <code>./start.sh</code> in a terminal on macOS and Linux. Leave the window open.
          </li>
          {support === 'safari' ? (
            <li>Open this page in Chrome, Edge, or Firefox, and connect the companion there.</li>
          ) : (
            <li>
              Select Connect companion here. Choose Allow if your browser asks, then type the code
              that the companion&apos;s window shows.
            </li>
          )}
        </ol>
        <p>
          The{' '}
          <a href={GUIDE_URL} target="_blank" rel="noreferrer noopener">
            guide
          </a>{' '}
          has the details, options, updates, and how to remove it again.
        </p>
        {support === 'safari' ? null : (
          <>
            <h3>If it does not connect</h3>
            <ul>
              <li>
                The companion&apos;s window has to stay open. If it shows an error, that says what
                to do.
              </li>
              <li>
                If you once chose Block, select the icon to the left of the address and allow access
                to apps on this device.
              </li>
              {origin === PRODUCTION_ORIGIN ? null : (
                <li>
                  This copy of Transcriber is served from {origin}. Start the companion with{' '}
                  <code>--origin {origin}</code>, so that it accepts it.
                </li>
              )}
              <li>
                <label htmlFor={`${id}-port`}>Both have to use the same port:</label>{' '}
                <input
                  id={`${id}-port`}
                  className="input companion__port tabular"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={5}
                  value={portText}
                  onChange={(event) => setPortText(event.currentTarget.value)}
                  onBlur={savePort}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') savePort();
                  }}
                />
              </li>
            </ul>
          </>
        )}
        <h3>What it is for</h3>
        <p>
          Only import recordings you are allowed to download and transcribe. The companion does not
          open YouTube and similar sites, never uses your accounts, and does not get around
          sign-ins, payments, or copy protection.
        </p>
      </div>
    </details>
  );
}
