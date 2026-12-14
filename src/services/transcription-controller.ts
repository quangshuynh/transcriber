import { announce } from '../lib/announcer';
import type { Capabilities } from '../lib/gpu/capabilities';
import { classifyInferenceError } from '../lib/gpu/errors';
import { WindowRunner, type RunOutcome, type WindowReport } from '../lib/jobs/runner';
import {
  canTransition,
  isActive,
  tryQueueTransition,
  tryTransition,
  type JobEvent,
  type QueueEvent,
} from '../lib/jobs/state-machine';
import { selectedTrack } from '../lib/media/validation';
import { insertSegments } from '../lib/transcript/assemble';
import type { TranscriptGap } from '../lib/transcript/types';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { modelSupportsLanguage } from '../lib/whisper/languages';
import {
  addSilentRange,
  createJobState,
  type JobSettings,
  type JobState,
  type ResumeMode,
} from '../state/job';
import { INITIAL_QUEUE_STATE, type QueueRunSummary, type QueueState } from '../state/queue';
import { awaitingInspection, nextJob } from '../state/selectors';
import type { Settings } from '../state/settings';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { effectiveModelId, getEngineManager } from './engine';
import { ExtractionClient } from './extraction-client';
import { claimJob } from './job-locks';
import { persistence, type SaveResult } from './persistence';

/** The one job the queue is working on. */
interface ActiveRun {
  itemId: string;
  runner: WindowRunner | null;
  extraction: ExtractionClient | null;
  runStartedAt: number;
  activeBeforeMs: number;
  /** Pause was requested before the window runner existed (model loading, file opening). */
  pauseRequested: boolean;
  /** The gap being retried, as it now appears in the job; it shrinks as windows finish. */
  retrying: TranscriptGap | null;
  /** When the previous window finished, for the queue's speed estimate. */
  lastWindowAt: number;
}

/** Gaps that can be transcribed again (truncated files cannot). */
export function retryableGaps(gaps: readonly TranscriptGap[]): TranscriptGap[] {
  return gaps.filter((gap) => gap.kind === 'failed' || gap.kind === 'damaged');
}

/** The options a job is transcribed with, taken from the settings when it first starts. */
export function jobSettingsFrom(settings: Settings, caps: Capabilities): JobSettings {
  return {
    modelId: effectiveModelId(settings, caps),
    device: settings.device,
    language: settings.language,
    task: settings.task,
    wordTimestamps: settings.wordTimestamps,
    initialPrompt: settings.initialPrompt,
    conditionOnPreviousText: settings.conditionOnPreviousText,
    detectLanguagePerWindow: settings.detectLanguagePerWindow,
  };
}

/** How a job that is picked again continues: from its checkpoint, or by redoing failed parts. */
function resumeModeFor(job: JobState): ResumeMode {
  if (job.resumeMode) return job.resumeMode;
  // A job paused or interrupted while retrying its failed parts goes back to retrying them.
  const total = job.progress.totalSec;
  const atEnd = total !== null && job.progress.processedSec >= total - 1;
  return atEnd && retryableGaps(job.gaps).length > 0 ? 'retry-gaps' : 'continue';
}

function trackDuration(item: QueueItem): number | null {
  if (item.probe.status !== 'ready') return null;
  const track = selectedTrack(item.probe.info, item.selectedTrackId);
  return track?.durationSec ?? item.probe.info.durationSec;
}

function findItem(itemId: string): QueueItem | undefined {
  return useAppStore.getState().items.find((candidate) => candidate.id === itemId);
}

const NOT_SAVED = 'This transcript is not saved in this browser. Download it to keep it.';

/**
 * Marks a job when part of it could not be stored, so its transcript is not lost unnoticed. The
 * mark stays (a later successful save does not bring back what was missed) until Start over.
 */
function noteSave(itemId: string, result: SaveResult): void {
  if (result !== 'failed') return;
  useAppStore
    .getState()
    .updateJob(itemId, (job) => (job.saveError ? job : { ...job, saveError: NOT_SAVED }));
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** What a finished run did, from the jobs that took part in it. */
function summarizeRun(
  queue: QueueState,
  items: readonly QueueItem[],
  now: number,
): QueueRunSummary {
  const ran = items.filter((item) => queue.runIds.includes(item.id));
  const count = (status: string) => ran.filter((item) => item.job.status === status).length;
  return {
    finishedAt: now,
    completed: count('completed'),
    incomplete: count('incomplete'),
    failed: count('failed'),
    cancelled: count('cancelled'),
    transcribedSec: ran
      .filter((item) => item.job.status === 'completed')
      .reduce((sum, item) => sum + (item.job.progress.totalSec ?? 0), 0),
    elapsedMs: queue.activeMs,
  };
}

function describeRun(summary: QueueRunSummary): string {
  const parts = [plural(summary.completed, 'file completed', 'files completed')];
  if (summary.incomplete > 0) parts.push(`${summary.incomplete} with gaps`);
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  if (summary.cancelled > 0) parts.push(`${summary.cancelled} cancelled`);
  return `Queue finished: ${parts.join(', ')}.`;
}

/**
 * Runs the queue: whenever the queue is running and no job is active, it starts the next one
 * (see `nextJob`), one at a time so the GPU and CPU are not oversubscribed. Files added or
 * inspected while it runs join automatically, and it finishes only when nothing is left.
 *
 * Exactly one job can hold the active slot. The slot is taken synchronously before anything is
 * awaited and released only by the run that holds it (or by Cancel, which detaches the run), so
 * repeated or late signals can never start a second job. Every update a run makes is checked
 * against the slot, and every status change goes through the job state machine, so messages
 * from a cancelled, replaced, or finished run cannot change any job.
 */
export class TranscriptionController {
  private active: ActiveRun | null = null;
  private pumpScheduled = false;

  get activeItemId(): string | null {
    return this.active?.itemId ?? null;
  }

  /**
   * Starts work as soon as it becomes possible while the queue runs: when files are added,
   * finish inspection, or get their original file back. Returns a function that disconnects.
   */
  connect(): () => void {
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (
        state.items !== previous.items ||
        state.queue.status !== previous.queue.status ||
        state.capabilities !== previous.capabilities
      ) {
        this.schedulePump();
      }
    });
    this.schedulePump();
    return unsubscribe;
  }

  /** Starts (or restarts) the queue; every waiting file is transcribed in turn. */
  startQueue(): void {
    const { items, queue } = useAppStore.getState();
    if (queue.status === 'paused' || queue.status === 'stopping') {
      this.resumeQueue();
      return;
    }
    if (queue.status === 'idle') {
      if (!nextJob(items) && !awaitingInspection(items)) return;
      this.queueEvent('start');
    }
    this.pump();
  }

  /**
   * Starts the queue for media the user asked to import and transcribe. A queue the user paused
   * or asked to stop is left that way: the media waits in line until the queue continues.
   */
  startIfIdle(): void {
    if (useAppStore.getState().queue.status !== 'idle') return;
    this.startQueue();
  }

  /** Stops at the next window boundary of the current file; no other file starts. */
  pauseQueue(): void {
    if (!this.queueEvent('pause')) return;
    const active = this.active;
    if (active) {
      active.pauseRequested = true;
      active.runner?.pause();
      this.transitionRun(active, 'request-pause');
    }
    announce('Queue paused after the current part.');
  }

  /** Continues the paused file first, then the files waiting after it. */
  resumeQueue(): void {
    if (!this.queueEvent('resume')) return;
    this.pump();
  }

  /** Lets the current file finish, then stops; the other files keep waiting. */
  stopAfterCurrent(): void {
    if (!this.queueEvent('stop-after-current')) return;
    if (this.active) {
      announce('The queue stops after the current file.');
      return;
    }
    // Nothing is being transcribed, so there is nothing to wait for.
    this.pump();
  }

  /**
   * Cancels the file being transcribed and every file waiting for its turn. Finished files keep
   * their transcripts, and the text of the interrupted file is kept too.
   */
  cancelQueue(): void {
    // Idle first, so cancelling the current file does not start the next one.
    this.queueEvent('cancel');
    for (const item of useAppStore.getState().items) {
      if (canTransition(item.job.status, 'cancel')) this.cancelJob(item.id);
    }
    // The summary counts the files cancelled just now.
    const now = Date.now();
    useAppStore.getState().updateQueue((queue) => ({
      ...queue,
      lastRun:
        queue.runIds.length > 0 ? summarizeRun(queue, useAppStore.getState().items, now) : null,
    }));
    announce('Queue cancelled.');
  }

  /** Takes a file out of the queue. The file being transcribed has to be cancelled first. */
  removeJob(itemId: string): void {
    const item = findItem(itemId);
    if (!item || isActive(item.job.status)) return;
    useAppStore.getState().removeItem(itemId);
    useAppStore.setState((state) => {
      const { [itemId]: _removed, ...rest } = state.editHistory;
      return { editHistory: rest };
    });
  }

  /** Takes every completed file out of the queue; returns how many were removed. */
  removeCompleted(): number {
    const completed = useAppStore
      .getState()
      .items.filter((item) => item.job.status === 'completed');
    for (const item of completed) this.removeJob(item.id);
    return completed.length;
  }

  /** Continues a paused or interrupted job (its file must be attached). */
  resumeJob(itemId: string): void {
    const job = findItem(itemId)?.job;
    if (job?.status !== 'paused' && job?.status !== 'interrupted') return;
    this.ensureRunning();
  }

  /**
   * Stops one file. If it is the file being transcribed, the model is interrupted, its audio
   * worker terminated, and the queue moves on to the next file; the text so far is kept.
   */
  cancelJob(itemId: string): void {
    const item = findItem(itemId);
    if (!item || !canTransition(item.job.status, 'cancel')) return;
    const active = this.active?.itemId === itemId ? this.active : null;
    if (active) this.detach(active);
    useAppStore.getState().updateJob(itemId, (job) => ({
      ...job,
      status: tryTransition(job.status, 'cancel'),
      partial: null,
      note: null,
      resumeMode: null,
      finishedAt: Date.now(),
      progress: active
        ? {
            ...job.progress,
            activeMs: active.activeBeforeMs + (performance.now() - active.runStartedAt),
          }
        : job.progress,
    }));
    const cancelled = findItem(itemId)?.job;
    if (cancelled) {
      void persistence.saveStatus(itemId, cancelled).then((result) => noteSave(itemId, result));
    }
    if (active) this.pump();
  }

  /**
   * Puts a failed or cancelled file back in line (it continues from where it stopped), or
   * retries the failed parts of an incomplete one, and makes sure the queue is running.
   */
  retryJob(itemId: string): void {
    const job = findItem(itemId)?.job;
    if (!job) return;
    if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'incomplete') {
      const resumeMode: ResumeMode = job.status === 'incomplete' ? 'retry-gaps' : 'continue';
      this.dispatch(itemId, 'requeue', { resumeMode, error: null, note: null });
    } else if (job.status !== 'paused' && job.status !== 'interrupted') {
      return;
    }
    this.ensureRunning();
  }

  /** Discards a job's transcript and progress so the file is transcribed again from the start. */
  resetJob(itemId: string): void {
    const item = findItem(itemId);
    if (!item || !canTransition(item.job.status, 'reset')) return;
    useAppStore.getState().updateJob(itemId, () => createJobState(trackDuration(item)));
    // Undo must not bring back edits of the transcript that was just deleted.
    useAppStore.setState((state) => {
      const { [itemId]: _removed, ...rest } = state.editHistory;
      return { editHistory: rest };
    });
    // The stored job keeps its place in the queue, without its transcript.
    void persistence.resetJob(itemId);
  }

  /** Stops everything and empties the list. */
  clearQueue(): void {
    // Idle first, so cancelling the current file does not start the next one.
    useAppStore.getState().updateQueue(() => INITIAL_QUEUE_STATE);
    const active = this.active;
    if (active) this.cancelJob(active.itemId);
    useAppStore.getState().clearQueue();
  }

  private ensureRunning(): void {
    const status = useAppStore.getState().queue.status;
    if (status === 'idle') this.queueEvent('start');
    else if (status === 'paused') this.queueEvent('resume');
    this.pump();
  }

  private schedulePump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  /** Starts the next job if the queue is running and none is active; otherwise does nothing. */
  private pump(): void {
    if (this.active) return;
    const { queue, items, capabilities } = useAppStore.getState();
    if (queue.status === 'stopping') {
      this.finishQueue('Queue stopped.');
      return;
    }
    if (queue.status !== 'running' || !capabilities) return;
    const next = nextJob(items);
    if (next) {
      this.begin(next, capabilities);
      return;
    }
    // A file is still being checked: it starts as soon as its inspection finishes.
    if (awaitingInspection(items)) return;
    this.finishQueue(null);
  }

  private finishQueue(prefix: string | null): void {
    if (!this.queueEvent('drain')) return;
    const summary = useAppStore.getState().queue.lastRun;
    const message = summary ? describeRun(summary) : null;
    announce([prefix, message].filter(Boolean).join(' ') || 'Queue finished.');
  }

  /** Applies a queue event and keeps its timing; returns false if the event did not apply. */
  private queueEvent(event: QueueEvent): boolean {
    const now = Date.now();
    const { queue, items } = useAppStore.getState();
    const status = tryQueueTransition(queue.status, event);
    if (status === queue.status) return false;
    const wasRunning = queue.status === 'running' || queue.status === 'stopping';
    const running = status === 'running' || status === 'stopping';
    const freshRun = queue.status === 'idle';
    const base: QueueState = freshRun ? { ...INITIAL_QUEUE_STATE } : queue;
    let next: QueueState = { ...base, status };
    if (wasRunning && !running && queue.runningSince !== null) {
      next = { ...next, activeMs: queue.activeMs + (now - queue.runningSince), runningSince: null };
    } else if (!wasRunning && running) {
      next = { ...next, runningSince: now };
    }
    if (status === 'idle') {
      next = { ...next, lastRun: next.runIds.length > 0 ? summarizeRun(next, items, now) : null };
    }
    useAppStore.getState().updateQueue(() => next);
    return true;
  }

  private dispatch(itemId: string, event: JobEvent, extra?: Partial<JobState>): void {
    useAppStore.getState().updateJob(itemId, (job) => {
      const status = tryTransition(job.status, event);
      if (status === job.status && !extra) return job;
      return { ...job, ...extra, status };
    });
  }

  /** Applies an update only if it comes from the run that holds the active slot. */
  private update(active: ActiveRun, update: (job: JobState) => JobState): boolean {
    if (this.active !== active) return false;
    useAppStore.getState().updateJob(active.itemId, update);
    return true;
  }

  private transitionRun(active: ActiveRun, event: JobEvent, extra: Partial<JobState> = {}) {
    this.update(active, (job) => ({ ...job, ...extra, status: tryTransition(job.status, event) }));
  }

  /** Releases the slot from a run that is being cancelled: nothing it does later counts. */
  private detach(active: ActiveRun): void {
    if (this.active === active) this.active = null;
    active.runner?.cancel();
    active.extraction?.close();
  }

  private begin(item: QueueItem, caps: Capabilities): void {
    const store = useAppStore.getState();
    const now = performance.now();
    const active: ActiveRun = {
      itemId: item.id,
      runner: null,
      extraction: null,
      runStartedAt: now,
      activeBeforeMs: item.job.progress.activeMs,
      pauseRequested: false,
      retrying: null,
      lastWindowAt: now,
    };
    // Taken before anything is awaited: no second job can start until this one releases it.
    this.active = active;
    const settings = item.job.settings ?? jobSettingsFrom(store.settings, caps);
    const mode = resumeModeFor(item.job);
    store.updateQueue((queue) =>
      queue.runIds.includes(item.id) ? queue : { ...queue, runIds: [...queue.runIds, item.id] },
    );
    if (store.selectedItemId === null) store.selectItem(item.id);
    this.transitionRun(active, 'prepare', {
      settings,
      modelId: settings.modelId,
      task: settings.task,
      error: null,
      note: null,
      startedAt: item.job.startedAt ?? Date.now(),
      finishedAt: null,
      progress: {
        ...item.job.progress,
        totalSec: trackDuration(item),
        runStartSec: item.job.progress.processedSec,
        runStartActiveMs: item.job.progress.activeMs,
      },
    });
    void this.run(active, settings, mode, caps).finally(() => this.end(active));
  }

  /** Called once a run is over, whatever happened: releases the slot and starts the next job. */
  private end(active: ActiveRun): void {
    active.extraction?.close();
    if (this.active !== active) return;
    // A run never leaves its job looking active once it has let go of the slot.
    const job = findItem(active.itemId)?.job;
    if (job && isActive(job.status)) {
      this.transitionRun(active, 'fail', {
        partial: null,
        error: 'Transcription stopped unexpectedly. Retry to continue from where it stopped.',
        finishedAt: Date.now(),
      });
    }
    this.active = null;
    this.pump();
  }

  private async run(
    active: ActiveRun,
    settings: JobSettings,
    mode: ResumeMode,
    caps: Capabilities,
  ): Promise<void> {
    const { itemId } = active;
    let openElsewhere = false;
    try {
      // Only the tab that has the job open may write it (see job-locks).
      if (!(await claimJob(itemId))) {
        openElsewhere = true;
        throw new Error(
          'This transcription is open in another tab. Continue it there, or close that tab and try again.',
        );
      }
      if (this.active !== active) return;
      const engine = getEngineManager();
      if (engine.needsLoad(settings.modelId, settings.device, caps)) {
        this.transitionRun(active, 'load-model');
      }
      const device = await engine.ensure(settings.modelId, settings.device, caps);
      if (this.active !== active) return;
      const promptTokens = await engine.encodePrompt(settings.initialPrompt);
      // Cancelled while the prompt was prepared: nothing may be stored as running.
      if (this.active !== active) return;
      this.transitionRun(active, 'start', { device });
      const started = findItem(itemId);
      if (started) noteSave(itemId, await persistence.startJob(started, settings));
      if (this.active !== active) return;
      const outcome =
        mode === 'retry-gaps'
          ? await this.retryGaps(active, settings, caps, promptTokens)
          : await this.continueRun(active, settings, caps, promptTokens);
      if (!outcome || this.active !== active) return;
      await this.settle(active, outcome);
    } catch (error) {
      if (this.active !== active) return;
      const classified = classifyInferenceError(error);
      // Nobody cancelled this run (it still holds the slot), so a cancellation is a failure too.
      const message =
        classified.kind === 'cancelled'
          ? 'Transcription stopped unexpectedly. Retry to continue from where it stopped.'
          : classified.message;
      this.transitionRun(active, 'fail', { partial: null, error: message, finishedAt: Date.now() });
      const failed = findItem(itemId);
      // The other tab's saved copy is left as it is.
      if (failed && !openElsewhere)
        noteSave(itemId, await persistence.saveStatus(itemId, failed.job));
      announce(`${sanitizeDisplayName(failed?.name ?? '')} failed: ${message}`, 'assertive');
    }
  }

  private makeRunner(
    active: ActiveRun,
    extraction: ExtractionClient,
    settings: JobSettings,
    caps: Capabilities,
    promptTokens: number[],
    range: { startSec: number; endSec?: number; durationSec: number | null },
  ): WindowRunner {
    const engine = getEngineManager();
    const job = findItem(active.itemId)?.job;
    const before = (job?.segments ?? []).filter((segment) => segment.end <= range.startSec + 0.5);
    return new WindowRunner(
      { read: (start, length, signal) => extraction.read(start, length, signal) },
      { transcribe: (pcm, options, hooks) => engine.transcribe(pcm, options, caps, hooks) },
      {
        durationSec: range.durationSec,
        startSec: range.startSec,
        ...(range.endSec !== undefined ? { endSec: range.endSec } : {}),
        // A language this model has no token for (Cantonese below large-v3) is detected instead.
        language:
          settings.language === 'auto' ||
          !modelSupportsLanguage(settings.modelId, settings.language)
            ? null
            : settings.language,
        detectLanguagePerWindow: settings.language === 'auto' && settings.detectLanguagePerWindow,
        task: settings.task,
        promptTokens,
        conditionOnPreviousText: settings.conditionOnPreviousText,
        wordTimestamps: settings.wordTimestamps,
        contextTokens: range.endSec === undefined ? (job?.contextTokens ?? []) : [],
        detectedLanguage: job?.language ?? null,
        previousSegments: before.slice(-3),
      },
      {
        onWindow: (report) => this.applyWindow(active, report, range.endSec === undefined),
        onPartial: (text, windowStartSec) =>
          this.update(active, (current) => ({
            ...current,
            partial: { text, startSec: windowStartSec },
          })),
        onGap: (gap) => this.addGap(active, gap),
        onRetry: (attempt, message) =>
          this.update(active, (current) => ({
            ...current,
            note: `Retrying a part of the recording (attempt ${attempt + 1}): ${message}`,
          })),
      },
    );
  }

  private async openExtraction(
    active: ActiveRun,
    startSec: number,
    endSec?: number,
  ): Promise<ExtractionClient | null> {
    const item = findItem(active.itemId);
    const track =
      item?.probe.status === 'ready' ? selectedTrack(item.probe.info, item.selectedTrackId) : null;
    if (!item?.file || !track) throw new Error('Select the original file again to continue.');
    const extraction = await ExtractionClient.open(item.file, track.id, {
      startSec,
      ...(endSec !== undefined ? { endSec } : {}),
    });
    if (this.active !== active) {
      extraction.close();
      return null;
    }
    active.extraction = extraction;
    active.runStartedAt = performance.now();
    active.lastWindowAt = active.runStartedAt;
    return extraction;
  }

  private async continueRun(
    active: ActiveRun,
    settings: JobSettings,
    caps: Capabilities,
    promptTokens: number[],
  ): Promise<RunOutcome | null> {
    const item = findItem(active.itemId);
    if (!item) return null;
    const startSec = item.job.progress.processedSec;
    const extraction = await this.openExtraction(active, startSec);
    if (!extraction) return null;
    // A retry of the end of the file that was paused, cancelled, or interrupted leaves the job
    // inside that gap. This run transcribes its audio, so the gap shrinks as it goes.
    active.retrying =
      retryableGaps(item.job.gaps).find(
        (gap) => gap.start <= startSec + 0.05 && gap.end > startSec + 0.05,
      ) ?? null;
    const runner = this.makeRunner(active, extraction, settings, caps, promptTokens, {
      startSec,
      durationSec: item.job.progress.totalSec,
    });
    active.runner = runner;
    if (active.pauseRequested) runner.pause();
    const outcome = await runner.run();
    active.retrying = null;
    return outcome;
  }

  private async retryGaps(
    active: ActiveRun,
    settings: JobSettings,
    caps: Capabilities,
    promptTokens: number[],
  ): Promise<RunOutcome | null> {
    const item = findItem(active.itemId);
    if (!item) return null;
    for (const gap of retryableGaps(item.job.gaps)) {
      if (this.active !== active) return null;
      // The gap stays in the transcript until its audio has been transcribed: each finished
      // window moves its start forward (see applyWindow), and windows that fail again are
      // reported as new gaps. Pausing, cancelling, or a missing file therefore never loses it.
      const extraction = await this.openExtraction(active, gap.start, gap.end);
      if (!extraction) return null;
      active.retrying = gap;
      const runner = this.makeRunner(active, extraction, settings, caps, promptTokens, {
        startSec: gap.start,
        endSec: gap.end,
        durationSec: null,
      });
      active.runner = runner;
      if (active.pauseRequested) runner.pause();
      const outcome = await runner.run();
      extraction.close();
      if (this.active !== active) return null;
      active.extraction = null;
      active.retrying = null;
      if (outcome.status === 'cancelled' || outcome.status === 'paused') return outcome;
    }
    const job = findItem(active.itemId)?.job;
    const gaps = job?.gaps ?? [];
    return {
      status: gaps.length > 0 ? 'incomplete' : 'completed',
      processedSec: job?.progress.processedSec ?? 0,
      gaps,
      language: null,
      contextTokens: job?.contextTokens ?? [],
      windows: 0,
    };
  }

  /**
   * Ends a run that stopped on its own. A finished run is finalized first: its transcript and
   * final status are saved before the job counts as done, so the next file never starts while
   * the previous transcript could still be lost.
   */
  private async settle(active: ActiveRun, outcome: RunOutcome): Promise<void> {
    const { itemId } = active;
    const current = findItem(itemId);
    if (!current) return;
    if (outcome.status === 'cancelled') {
      // Nobody cancelled this run (Cancel detaches it first): the audio or model stopped.
      throw new Error(
        'Transcription stopped unexpectedly. Retry to continue from where it stopped.',
      );
    }
    const job = current.job;
    const retrying = outcome.processedSec < job.progress.processedSec;
    const progress = {
      ...job.progress,
      processedSec: retrying ? job.progress.processedSec : outcome.processedSec,
      activeMs: active.activeBeforeMs + (performance.now() - active.runStartedAt),
    };
    const shared: Partial<JobState> = {
      partial: null,
      note: null,
      language: outcome.language ?? job.language,
      contextTokens: retrying ? job.contextTokens : outcome.contextTokens,
      progress,
    };
    const name = sanitizeDisplayName(current.name);

    if (outcome.status === 'paused') {
      this.transitionRun(active, 'paused', { ...shared, finishedAt: null });
      const paused = findItem(itemId)?.job;
      if (paused) noteSave(itemId, await persistence.saveStatus(itemId, paused));
      announce(`${name}: paused.`);
      return;
    }

    // Parts that failed in earlier runs (before a pause, crash, or retry) still count.
    const complete = outcome.status === 'completed' && job.gaps.length === 0;
    const finishedAt = Date.now();
    this.transitionRun(active, 'finalize', shared);
    const finalizing = findItem(itemId)?.job;
    if (!finalizing) return;
    const saved = await persistence.finishJob(itemId, {
      ...finalizing,
      status: complete ? 'completed' : 'incomplete',
      finishedAt,
    });
    noteSave(itemId, saved);
    if (this.active !== active) return;
    this.transitionRun(active, complete ? 'complete' : 'complete-with-gaps', {
      finishedAt,
      resumeMode: null,
    });
    if (complete) announce(`${name}: transcription complete.`);
    else announce(`${name}: finished with gaps. Some parts could not be transcribed.`, 'assertive');
  }

  private async applyWindow(active: ActiveRun, report: WindowReport, advance: boolean) {
    if (this.active !== active) return;
    const now = performance.now();
    const activeMs = active.activeBeforeMs + (now - active.runStartedAt);
    const device = getEngineManager().device;
    const current = findItem(active.itemId)?.job;
    if (!current) return;
    const shrunk = active.retrying
      ? shrinkGap(current.gaps, active.retrying, report.processedSec)
      : null;
    if (shrunk) active.retrying = shrunk.retrying;
    const advancedSec = Math.max(0, report.processedSec - current.progress.processedSec);
    this.update(active, (job) => ({
      ...job,
      segments: insertSegments(job.segments, report.segments),
      gaps: shrunk ? shrunk.gaps : job.gaps,
      device: device ?? job.device,
      partial: null,
      note: null,
      language: report.language ?? job.language,
      contextTokens: advance ? report.contextTokens : job.contextTokens,
      silentRanges: report.skippedSilence
        ? addSilentRange(job.silentRanges, [report.windowStartSec, report.processedSec])
        : job.silentRanges,
      progress: {
        ...job.progress,
        processedSec: advance
          ? report.processedSec
          : Math.max(job.progress.processedSec, report.processedSec),
        windowsDone: job.progress.windowsDone + (report.skippedSilence ? 0 : 1),
        windowsSkipped: job.progress.windowsSkipped + (report.skippedSilence ? 1 : 0),
        suppressedSegments: job.progress.suppressedSegments + report.suppressedSegments,
        activeMs,
        memoryBytes: report.memoryBytes,
        decodedUntilSec: advance ? report.decodedUntilSec : job.progress.decodedUntilSec,
      },
    }));
    // The queue's estimate measures how fast recordings are processed in this run.
    const elapsed = now - active.lastWindowAt;
    active.lastWindowAt = now;
    useAppStore.getState().updateQueue((queue) => ({
      ...queue,
      measuredSec: queue.measuredSec + advancedSec,
      measuredMs: queue.measuredMs + elapsed,
      measuredWindows: queue.measuredWindows + (report.skippedSilence ? 0 : 1),
    }));
    const job = findItem(active.itemId)?.job;
    if (job)
      noteSave(active.itemId, await persistence.saveWindow(active.itemId, report.segments, job));
  }

  /**
   * Records a gap the runner found. A gap already recorded (damage found again after a pause)
   * is not added twice. A gap at the start of the gap being redone accounts for that audio, so
   * the redone gap moves past it.
   */
  private addGap(active: ActiveRun, gap: TranscriptGap): void {
    if (this.active !== active) return;
    const current = findItem(active.itemId)?.job;
    if (!current) return;
    const retrying = active.retrying;
    const known = current.gaps.some(
      (other) =>
        other !== retrying &&
        other.kind === gap.kind &&
        Math.abs(other.start - gap.start) < 0.05 &&
        Math.abs(other.end - gap.end) < 0.05,
    );
    let gaps = known ? [...current.gaps] : [...current.gaps, gap];
    if (retrying && gap.start <= retrying.start + 0.05) {
      const shrunk = shrinkGap(gaps, retrying, gap.end);
      gaps = shrunk.gaps;
      active.retrying = shrunk.retrying;
    }
    this.update(active, (job) => ({ ...job, gaps }));
  }
}

/**
 * Moves the start of the gap being retried to where transcription has reached, removing it once
 * nothing is left. The gap is found by identity, not by its times: a window of it that fails
 * again is reported as a new gap, often with the same times, and that one must stay. Returns the
 * gaps and the retried gap as it now stands (null once nothing is left of it).
 */
export function shrinkGap(
  gaps: readonly TranscriptGap[],
  retrying: TranscriptGap,
  reachedSec: number,
): { gaps: TranscriptGap[]; retrying: TranscriptGap | null } {
  if (!gaps.includes(retrying) || reachedSec <= retrying.start) {
    return { gaps: [...gaps], retrying };
  }
  const rest = reachedSec >= retrying.end - 0.05 ? null : { ...retrying, start: reachedSec };
  return {
    gaps: gaps.flatMap((gap) => (gap !== retrying ? [gap] : rest ? [rest] : [])),
    retrying: rest,
  };
}

export const transcriptionController = new TranscriptionController();
