import { CompanionError, connectionProblem, type CompanionAccess } from '../lib/companion/client';
import { describeCompanionFailure } from '../lib/companion/errors';
import { loopbackPermission, type LoopbackPermission } from '../lib/companion/permission';
import {
  compatibility,
  isPort,
  readSession,
  type CompanionFailure,
  type CompanionHealth,
  type CompanionSession,
} from '../lib/companion/protocol';
import { isRecord } from '../lib/workers/protocol';
import { useCompanion, type CompanionStatus } from '../state/companion';
import { useAppStore } from '../state/store';
import { sharedImportBackend, type CompanionBackend } from './import-backend';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface CompanionServiceOptions {
  backend: () => CompanionBackend;
  /** The port to look on. */
  port: () => number;
  permission?: () => Promise<LoopbackPermission>;
  /** Keeps the session for as long as this tab is open, reloads included. */
  tabStorage?: StorageLike | null;
  /** Remembers that this browser was connected before. Never sees the session. */
  browserStorage?: StorageLike | null;
}

interface StoredSession extends CompanionSession {
  port: number;
}

const SESSION_KEY = 'transcriber.companion.session';
const SEEN_KEY = 'transcriber.companion.seen';

/** A companion that runs answers at once, even on a busy computer. */
const ANSWER_TIMEOUT_MS = 5000;
/** While the browser asks for permission, the request waits for the user to read and decide. */
const ASKING_TIMEOUT_MS = 120_000;
const GOODBYE_TIMEOUT_MS = 3000;

/** The letters and digits of a pairing code (without 0, O, 1, I, and L, which look alike). */
const CODE = /^[A-HJKMNP-Z2-9]{8}$/;

function readStoredSession(storage: StorageLike | null): StoredSession | null {
  try {
    const stored: unknown = JSON.parse(storage?.getItem(SESSION_KEY) ?? 'null');
    if (!isRecord(stored) || !isPort(stored.port)) return null;
    return { ...readSession(stored), port: stored.port };
  } catch {
    return null;
  }
}

/** Storage can be turned off, or full: the connection then lasts until the page is reloaded. */
function attempt(write: () => void): void {
  try {
    write();
  } catch {
    // Kept in memory only.
  }
}

/**
 * The connection to the companion, an optional program on the user's computer. Connecting is
 * always the user's decision: the browser asks for permission, and the companion shows a code
 * that has to be typed in here. After that, a session token stands for that decision. It is kept
 * for this tab only, sent to nothing but the companion, and never part of what is saved or
 * exported.
 */
export class CompanionService {
  private readonly backend: () => CompanionBackend;
  private readonly port: () => number;
  private readonly permission: () => Promise<LoopbackPermission>;
  private readonly tabStorage: StorageLike | null;
  private readonly browserStorage: StorageLike | null;
  private session: StoredSession | null;
  /** A session from before this page was loaded, which has not been tried since. */
  private untried: boolean;
  /** The step in progress. Starting another one, or cancelling, ends it. */
  private step: AbortController | null = null;

  constructor(options: CompanionServiceOptions) {
    this.backend = options.backend;
    this.port = options.port;
    this.permission = options.permission ?? loopbackPermission;
    this.tabStorage = options.tabStorage ?? null;
    this.browserStorage = options.browserStorage ?? null;
    this.session = readStoredSession(this.tabStorage);
    this.untried = this.session !== null;
    attempt(() => useCompanion.setState({ seen: Boolean(this.browserStorage?.getItem(SEEN_KEY)) }));
  }

  /** How imports reach the companion, or null when this tab has no session with it. */
  access(): CompanionAccess | null {
    const { session } = this;
    if (!session || session.port !== this.port() || session.expiresAt <= Date.now()) return null;
    return { port: session.port, token: session.token };
  }

  /**
   * Looks for the companion without bothering anyone: only where the user already allowed it,
   * and only changing what is shown when there is something new. In a tab that was connected
   * before it was reloaded, that is tried once even if the browser may ask again: Firefox does
   * not say that access was allowed unless the user had it remember that.
   */
  async detect(): Promise<void> {
    const before = this.status();
    const { phase } = before;
    // Another look is under way, or the user is connecting: coming back from the companion's
    // window with the code must not disturb that.
    if (this.step || phase === 'pairing') return;
    const step = this.begin();
    try {
      if (phase !== 'connected') {
        const permission = await this.permission();
        if (step.signal.aborted) return;
        if (permission === 'prompt' && this.untried && this.access()) {
          await this.resume(step);
          return;
        }
        const known = permission === 'unknown' && this.access() !== null;
        if (permission !== 'granted' && !known) return;
      }
      if (this.access()) {
        await this.open(step);
        return;
      }
      const health = await this.backend().health(this.port(), this.call(step));
      const known = before.phase === 'available' && before.version === health.version;
      this.end(step, this.judge(health) ?? (known ? before : this.available(health.version)));
    } catch (error) {
      const { code } = this.failure(error);
      if (code === 'not-paired') {
        this.forget();
        this.end(step, { phase: 'idle' });
        if (!step.signal.aborted) await this.detect();
      } else if (code === 'no-answer' && (phase === 'connected' || phase === 'available')) {
        this.end(step, { phase: 'absent' });
      } else if (code === 'no-answer' && phase === 'idle' && useCompanion.getState().seen) {
        this.end(step, { phase: 'absent' });
      }
    } finally {
      this.end(step);
    }
  }

  /** Connects because the user asked for it: finds the companion, then asks it for a code. */
  async connect(): Promise<void> {
    const step = this.begin();
    // Shown before the first wait, so a click is always answered at once.
    this.show({ phase: 'checking', asking: false });
    try {
      const permission = await this.permission();
      if (permission === 'denied') {
        this.end(step, { phase: 'blocked', reason: 'denied' });
        return;
      }
      const asking = permission !== 'granted';
      if (asking && !step.signal.aborted) this.show({ phase: 'checking', asking });
      const health = await this.backend().health(this.port(), {
        signal: step.signal,
        timeoutMs: asking ? ASKING_TIMEOUT_MS : ANSWER_TIMEOUT_MS,
      });
      const outdated = this.judge(health);
      if (outdated) {
        this.end(step, outdated);
        return;
      }
      if (this.access() && (await this.reopen(step))) return;
      const { pairingId } = await this.backend().startPairing(this.port(), this.call(step));
      this.end(step, {
        phase: 'pairing',
        version: health.version,
        pairingId,
        confirming: false,
        problem: null,
      });
    } catch (error) {
      await this.explain(step, this.failure(error));
    } finally {
      this.end(step);
    }
  }

  /** Hands the companion the code the user read in its window. */
  async confirm(typed: string): Promise<void> {
    const pairing = this.status();
    if (pairing.phase !== 'pairing' || pairing.confirming) return;
    const code = typed.replace(/[\s-]/g, '').toUpperCase();
    if (!CODE.test(code)) {
      // Not worth one of the few attempts.
      const problem = { message: 'The code has 8 letters and digits, such as ABCD-2345.' };
      this.show({ ...pairing, problem });
      return;
    }
    const step = this.begin();
    this.show({ ...pairing, confirming: true, problem: null });
    try {
      const port = this.port();
      const { pairingId } = pairing;
      const session = await this.backend().confirmPairing(
        port,
        { pairingId, code },
        this.call(step),
      );
      this.remember({ ...session, port });
      await this.open(step);
    } catch (error) {
      const failure = this.failure(error);
      const { message, hint } = describeCompanionFailure(failure);
      if (failure.code === 'pairing-code-wrong' || failure.code === 'rate-limited') {
        const left = failure.attemptsLeft;
        const attempts = left === 1 ? ' 1 attempt left.' : left ? ` ${left} attempts left.` : '';
        this.end(step, { ...pairing, problem: { message, hint: `${hint ?? ''}${attempts}` } });
      } else if (failure.code === 'pairing-expired') {
        this.end(step, { ...this.available(pairing.version), problem: { message, hint } });
      } else {
        await this.explain(step, failure);
      }
    } finally {
      this.end(step);
    }
  }

  /** Stops connecting. */
  cancel(): void {
    const { phase } = this.status();
    this.step?.abort();
    this.step = null;
    if (phase === 'checking' || phase === 'pairing') this.show({ phase: 'idle' });
  }

  /** Ends the session here and in the companion, which then deletes what it has for this site. */
  async disconnect(): Promise<void> {
    this.step?.abort();
    this.step = null;
    const access = this.access();
    this.forget();
    this.show({ phase: 'idle' });
    if (!access) return;
    await this.backend()
      .endSession(access, { timeoutMs: GOODBYE_TIMEOUT_MS })
      .catch(() => undefined);
  }

  /** An import found the connection gone, so what is shown has to follow. */
  noticeLoss(code: string): void {
    const status = this.status();
    if (code === 'companion-not-paired') this.forget();
    if (status.phase !== 'connected') return;
    if (code === 'companion-not-paired') this.show(this.available(status.version));
    else if (code === 'companion-no-answer') this.show({ phase: 'absent' });
  }

  /** The port was changed: what was connected on the old one is out of use. */
  portChanged(): void {
    this.cancel();
    if (this.session && this.session.port !== this.port()) this.forget();
    if (this.status().phase !== 'idle') this.show({ phase: 'idle' });
  }

  private status(): CompanionStatus {
    return useCompanion.getState().status;
  }

  private show(status: CompanionStatus): void {
    useCompanion.setState({ status });
  }

  private available(version: string): Extract<CompanionStatus, { phase: 'available' }> {
    return { phase: 'available', version, problem: null };
  }

  private begin(): AbortController {
    this.step?.abort();
    this.step = new AbortController();
    return this.step;
  }

  /** Finishes a step with what it found, unless another one has taken over. */
  private end(step: AbortController, status?: CompanionStatus): void {
    if (this.step !== step) return;
    this.step = null;
    if (status) this.show(status);
  }

  private call(step: AbortController): { signal: AbortSignal; timeoutMs: number } {
    return { signal: step.signal, timeoutMs: ANSWER_TIMEOUT_MS };
  }

  private failure(error: unknown): CompanionFailure {
    return (error instanceof CompanionError ? error : connectionProblem('unexpected-answer'))
      .failure;
  }

  /** The status when the versions do not fit together, otherwise null. */
  private judge(health: CompanionHealth): CompanionStatus | null {
    const result = compatibility(health.protocol);
    if (result === 'compatible') return null;
    const update = result === 'companion-outdated' ? 'companion' : 'website';
    return { phase: 'outdated', version: health.version, update };
  }

  /** Uses the session: checks that the companion still knows it, and what it can do. */
  private async open(step: AbortController, call = this.call(step)): Promise<void> {
    const access = this.access();
    if (!access) return;
    const { version, ffmpeg } = await this.backend().capabilities(access, call);
    if (step.signal.aborted) return;
    this.untried = false;
    attempt(() => this.browserStorage?.setItem(SEEN_KEY, '1'));
    useCompanion.setState({ seen: true });
    const status = this.status();
    const unchanged =
      status.phase === 'connected' &&
      status.version === version &&
      status.ffmpeg === ffmpeg.available;
    this.end(
      step,
      unchanged ? undefined : { phase: 'connected', version, ffmpeg: ffmpeg.available },
    );
  }

  /** Continues the session of before a reload, where the browser may ask the user first. */
  private async resume(step: AbortController): Promise<void> {
    this.untried = false;
    this.show({ phase: 'checking', asking: true });
    try {
      const call = { signal: step.signal, timeoutMs: ASKING_TIMEOUT_MS };
      if (!(await this.reopen(step, call))) this.end(step, { phase: 'idle' });
    } catch (error) {
      await this.explain(step, this.failure(error));
    }
  }

  /** Like `open`, for a session from before; false when it has ended meanwhile. */
  private async reopen(step: AbortController, call = this.call(step)): Promise<boolean> {
    try {
      await this.open(step, call);
      return true;
    } catch (error) {
      if (this.failure(error).code !== 'not-paired') throw error;
      this.forget();
      return false;
    }
  }

  /** Shows why connecting failed. */
  private async explain(step: AbortController, failure: CompanionFailure): Promise<void> {
    if (failure.code === 'cancelled') return;
    if (failure.code === 'no-answer') {
      // Both look the same from here, so the browser is asked which it was.
      const permission = await this.permission();
      const refused = permission === 'denied' || permission === 'prompt';
      const reason = permission === 'denied' ? 'denied' : 'unanswered';
      this.end(step, refused ? { phase: 'blocked', reason } : { phase: 'absent' });
      return;
    }
    if (failure.code === 'unexpected-answer') {
      const problem = {
        message: `Something other than the companion answered on port ${this.port()}.`,
        hint: 'If another program uses this port, start the companion with another one, for example with --port 28800, and enter that port below.',
      };
      this.end(step, { phase: 'failed', problem });
      return;
    }
    const { message, hint } = describeCompanionFailure(failure);
    this.end(step, { phase: 'failed', problem: { message, hint } });
  }

  private remember(session: StoredSession): void {
    this.session = session;
    attempt(() => this.tabStorage?.setItem(SESSION_KEY, JSON.stringify(session)));
  }

  private forget(): void {
    this.session = null;
    attempt(() => this.tabStorage?.removeItem(SESSION_KEY));
  }
}

/** The browser's storage, or null where using it is not allowed. */
function storage(which: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return globalThis[which] ?? null;
  } catch {
    return null;
  }
}

export const companion = new CompanionService({
  backend: () => sharedImportBackend().companion,
  port: () => useAppStore.getState().settings.companionPort,
  tabStorage: storage('sessionStorage'),
  browserStorage: storage('localStorage'),
});
