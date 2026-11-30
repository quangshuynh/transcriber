import { announce } from '../lib/announcer';
import type { Capabilities } from '../lib/gpu/capabilities';
import { classifyInferenceError } from '../lib/gpu/errors';
import { WindowRunner, type RunOutcome, type WindowReport } from '../lib/jobs/runner';
import { tryTransition, type JobEvent } from '../lib/jobs/state-machine';
import { selectedTrack } from '../lib/media/validation';
import { insertSegments } from '../lib/transcript/assemble';
import type { TranscriptGap } from '../lib/transcript/types';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { addSilentRange, createJobState, type JobState } from '../state/job';
import { isItemReady } from '../state/selectors';
import { modelSupportsLanguage } from '../lib/whisper/languages';
import type { Settings } from '../state/settings';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { effectiveModelId, getEngineManager } from './engine';
import { ExtractionClient } from './extraction-client';
import { claimJob } from './job-locks';
import { persistence } from './persistence';

/** What a queued job should do when it starts. */
type RunMode = 'continue' | 'retry-gaps';

interface ActiveRun {
  itemId: string;
  token: number;
  runner: WindowRunner | null;
  extraction: ExtractionClient | null;
  runStartedAt: number;
  activeBeforeMs: number;
  /** Pause was requested before the window runner existed (model still loading, file opening). */
  pauseRequested: boolean;
  /** The gap being retried, as it now appears in the job; it shrinks as windows finish. */
  retrying: TranscriptGap | null;
}

const EVENT_FOR_OUTCOME: Record<RunOutcome['status'], JobEvent> = {
  completed: 'complete',
  incomplete: 'complete-with-gaps',
  cancelled: 'cancel',
  paused: 'paused',
};

/** Gaps that can be transcribed again (truncated files cannot). */
export function retryableGaps(gaps: readonly TranscriptGap[]): TranscriptGap[] {
  return gaps.filter((gap) => gap.kind === 'failed' || gap.kind === 'damaged');
}

function trackDuration(item: QueueItem): number | null {
  if (item.probe.status !== 'ready') return null;
  const track = selectedTrack(item.probe.info, item.selectedTrackId);
  return track?.durationSec ?? item.probe.info.durationSec;
}

function findItem(itemId: string): QueueItem | undefined {
  return useAppStore.getState().items.find((candidate) => candidate.id === itemId);
}

/**
 * Processes queued files one at a time (sequentially, so the GPU and CPU are not
 * oversubscribed) and keeps the store up to date. Every update is tagged with a run token, and
 * every status change goes through the job state machine, so late messages from a cancelled or
 * replaced run cannot change a job.
 */
export class TranscriptionController {
  private active: ActiveRun | null = null;
  private looping = false;
  private nextToken = 1;
  private readonly modes = new Map<string, RunMode>();

  get activeItemId(): string | null {
    return this.active?.itemId ?? null;
  }

  /** Queues every ready file that has not been transcribed yet and starts processing. */
  start(): void {
    for (const item of useAppStore.getState().items) {
      if (isItemReady(item) && item.job.status === 'idle') this.dispatch(item.id, 'enqueue');
    }
    void this.loop();
  }

  pause(itemId: string): void {
    if (this.active?.itemId !== itemId) return;
    // The runner may not exist yet; it picks up the request as soon as it is created.
    this.active.pauseRequested = true;
    this.active.runner?.pause();
    this.dispatch(itemId, 'request-pause');
  }

  /** Continues a paused job from its last processed window. */
  resume(itemId: string): void {
    const job = findItem(itemId)?.job;
    // A job paused while retrying its failed parts goes back to retrying them.
    const finished =
      job !== undefined &&
      job.progress.totalSec !== null &&
      job.progress.processedSec >= job.progress.totalSec - 1;
    this.modes.set(
      itemId,
      finished && job && retryableGaps(job.gaps).length > 0 ? 'retry-gaps' : 'continue',
    );
    this.dispatch(itemId, 'resume');
    void this.loop();
  }

  /** Continues a cancelled or failed job from where it stopped. */
  continueJob(itemId: string): void {
    this.modes.set(itemId, 'continue');
    this.dispatch(itemId, 'enqueue');
    void this.loop();
  }

  /** Transcribes the parts of a finished job that failed or could not be decoded. */
  retryFailed(itemId: string): void {
    this.modes.set(itemId, 'retry-gaps');
    this.dispatch(itemId, 'retry-failed');
    void this.loop();
  }

  /** Stops a job immediately: interrupts the model and terminates its extraction worker. */
  cancel(itemId: string): void {
    if (this.active?.itemId === itemId) {
      const active = this.active;
      active.runner?.cancel();
      active.extraction?.close();
      // Invalidate the run so anything still in flight cannot touch the job.
      this.active = { ...active, token: -1 };
    }
    this.modes.delete(itemId);
    useAppStore.getState().updateJob(itemId, (job) => {
      const status = tryTransition(job.status, 'cancel');
      return status === job.status ? job : { ...job, status, partial: null, note: null };
    });
    const job = findItem(itemId)?.job;
    if (job) void persistence.saveStatus(itemId, job);
  }

  cancelAll(): void {
    for (const item of useAppStore.getState().items) this.cancel(item.id);
  }

  /** Discards a job's transcript and progress so the file can be transcribed again. */
  reset(itemId: string): void {
    const item = findItem(itemId);
    if (!item) return;
    if (tryTransition(item.job.status, 'reset') === item.job.status) return;
    this.modes.delete(itemId);
    useAppStore.getState().updateJob(itemId, () => createJobState(trackDuration(item)));
    // Undo must not bring back edits of the transcript that was just deleted.
    useAppStore.setState((state) => {
      const { [itemId]: _removed, ...rest } = state.editHistory;
      return { editHistory: rest };
    });
    void persistence.remove(itemId);
  }

  /** Stops everything and empties the list. */
  clearQueue(): void {
    this.cancelAll();
    useAppStore.getState().clearQueue();
  }

  private dispatch(itemId: string, event: JobEvent, extra?: Partial<JobState>): void {
    useAppStore.getState().updateJob(itemId, (job) => {
      const status = tryTransition(job.status, event);
      if (status === job.status && !extra) return job;
      return { ...job, ...extra, status };
    });
  }

  /** Applies an update only if it comes from the current run of this job. */
  private update(itemId: string, token: number, update: (job: JobState) => JobState): boolean {
    if (this.active?.itemId !== itemId || this.active.token !== token) return false;
    useAppStore.getState().updateJob(itemId, update);
    return true;
  }

  private transitionRun(
    itemId: string,
    token: number,
    event: JobEvent,
    extra: Partial<JobState> = {},
  ) {
    this.update(itemId, token, (job) => ({
      ...job,
      ...extra,
      status: tryTransition(job.status, event),
    }));
  }

  private async loop(): Promise<void> {
    if (this.looping) return;
    this.looping = true;
    try {
      for (;;) {
        const next = useAppStore.getState().items.find((item) => item.job.status === 'queued');
        if (!next) break;
        await this.process(next.id);
      }
    } finally {
      this.looping = false;
    }
  }

  private async process(itemId: string): Promise<void> {
    const store = useAppStore.getState();
    const item = findItem(itemId);
    const caps = store.capabilities;
    if (!item || !caps) return;
    const mode = this.modes.get(itemId) ?? 'continue';
    this.modes.delete(itemId);
    const token = this.nextToken++;
    const active: ActiveRun = {
      itemId,
      token,
      runner: null,
      extraction: null,
      runStartedAt: performance.now(),
      activeBeforeMs: item.job.progress.activeMs,
      pauseRequested: false,
      retrying: null,
    };
    this.active = active;
    const settings = store.settings;
    const modelId = effectiveModelId(settings, caps);
    const totalSec = trackDuration(item);
    if (store.selectedItemId === null) store.selectItem(itemId);

    this.transitionRun(itemId, token, 'prepare', {
      modelId,
      task: settings.task,
      error: null,
      note: null,
      startedAt: item.job.startedAt ?? Date.now(),
      finishedAt: null,
      progress: {
        ...item.job.progress,
        totalSec,
        runStartSec: item.job.progress.processedSec,
        runStartActiveMs: item.job.progress.activeMs,
      },
    });

    let openElsewhere = false;
    try {
      // Only the tab that has the job open may write it (see job-locks).
      if (!(await claimJob(itemId))) {
        openElsewhere = true;
        throw new Error(
          'This transcription is open in another tab. Continue it there, or close that tab and try again.',
        );
      }
      if (this.active?.token !== token) return;
      const device = await getEngineManager().ensure(modelId, settings.device, caps);
      if (this.active?.token !== token) return;
      const promptTokens = await getEngineManager().encodePrompt(settings.initialPrompt);
      // Cancelled while the prompt was prepared: nothing may be stored as running.
      if (this.active?.token !== token) return;
      this.transitionRun(itemId, token, 'start', { device });
      const started = findItem(itemId);
      if (started) await persistence.startJob(started, modelId);
      if (mode === 'retry-gaps') {
        await this.retryGaps(itemId, token, settings, caps, promptTokens);
      } else {
        await this.continueRun(itemId, token, settings, caps, promptTokens, totalSec);
      }
    } catch (error) {
      const classified = classifyInferenceError(error);
      if (classified.kind !== 'cancelled') {
        this.transitionRun(itemId, token, 'fail', {
          partial: null,
          error: classified.message,
          finishedAt: Date.now(),
        });
        const failed = findItem(itemId)?.job;
        // The other tab's saved copy is left as it is.
        if (failed && !openElsewhere) void persistence.saveStatus(itemId, failed);
        announce(`${sanitizeDisplayName(item.name)} failed: ${classified.message}`, 'assertive');
      }
    } finally {
      active.extraction?.close();
      if (this.active?.itemId === itemId) this.active = null;
    }
  }

  private makeRunner(
    itemId: string,
    token: number,
    extraction: ExtractionClient,
    settings: Settings,
    caps: Capabilities,
    promptTokens: number[],
    range: { startSec: number; endSec?: number; durationSec: number | null },
  ): WindowRunner {
    const engine = getEngineManager();
    const job = findItem(itemId)?.job;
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
          !modelSupportsLanguage(job?.modelId ?? '', settings.language)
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
        onWindow: (report) => this.applyWindow(itemId, token, report, range.endSec === undefined),
        onPartial: (text, windowStartSec) =>
          this.update(itemId, token, (current) => ({
            ...current,
            partial: { text, startSec: windowStartSec },
          })),
        onGap: (gap) => this.addGap(itemId, token, gap),
        onRetry: (attempt, message) =>
          this.update(itemId, token, (current) => ({
            ...current,
            note: `Retrying a part of the recording (attempt ${attempt + 1}): ${message}`,
          })),
      },
    );
  }

  private async openExtraction(
    itemId: string,
    token: number,
    startSec: number,
    endSec?: number,
  ): Promise<ExtractionClient | null> {
    const item = findItem(itemId);
    const track =
      item?.probe.status === 'ready' ? selectedTrack(item.probe.info, item.selectedTrackId) : null;
    if (!item?.file || !track) throw new Error('Select the original file again to continue.');
    const extraction = await ExtractionClient.open(item.file, track.id, {
      startSec,
      ...(endSec !== undefined ? { endSec } : {}),
    });
    if (this.active?.token !== token) {
      extraction.close();
      return null;
    }
    if (this.active) {
      this.active.extraction = extraction;
      this.active.runStartedAt = performance.now();
    }
    return extraction;
  }

  private async continueRun(
    itemId: string,
    token: number,
    settings: Settings,
    caps: Capabilities,
    promptTokens: number[],
    totalSec: number | null,
  ): Promise<void> {
    const item = findItem(itemId);
    if (!item) return;
    const startSec = item.job.progress.processedSec;
    const extraction = await this.openExtraction(itemId, token, startSec);
    if (!extraction || !this.active) return;
    // A retry of the end of the file that was paused, cancelled, or interrupted leaves the job
    // inside that gap. This run transcribes its audio, so the gap shrinks as it goes.
    this.active.retrying =
      retryableGaps(item.job.gaps).find(
        (gap) => gap.start <= startSec + 0.05 && gap.end > startSec + 0.05,
      ) ?? null;
    const runner = this.makeRunner(itemId, token, extraction, settings, caps, promptTokens, {
      startSec,
      durationSec: totalSec,
    });
    this.active.runner = runner;
    if (this.active.pauseRequested) runner.pause();
    const outcome = await runner.run();
    if (this.active?.token === token) this.active.retrying = null;
    this.finishRun(itemId, token, outcome, item);
  }

  private async retryGaps(
    itemId: string,
    token: number,
    settings: Settings,
    caps: Capabilities,
    promptTokens: number[],
  ): Promise<void> {
    const item = findItem(itemId);
    if (!item) return;
    for (const gap of retryableGaps(item.job.gaps)) {
      if (this.active?.token !== token) return;
      // The gap stays in the transcript until its audio has been transcribed: each finished
      // window moves its start forward (see applyWindow), and windows that fail again are
      // reported as new gaps. Pausing, cancelling, or a missing file therefore never loses it.
      const extraction = await this.openExtraction(itemId, token, gap.start, gap.end);
      if (!extraction || !this.active) return;
      this.active.retrying = gap;
      const runner = this.makeRunner(itemId, token, extraction, settings, caps, promptTokens, {
        startSec: gap.start,
        endSec: gap.end,
        durationSec: null,
      });
      this.active.runner = runner;
      if (this.active.pauseRequested) runner.pause();
      const outcome = await runner.run();
      extraction.close();
      if (this.active?.token !== token) return;
      this.active.extraction = null;
      this.active.retrying = null;
      if (outcome.status === 'cancelled' || outcome.status === 'paused') {
        this.finishRun(itemId, token, outcome, item);
        return;
      }
    }
    const gaps = findItem(itemId)?.job.gaps ?? [];
    this.finishRun(
      itemId,
      token,
      {
        status: gaps.length > 0 ? 'incomplete' : 'completed',
        processedSec: findItem(itemId)?.job.progress.processedSec ?? 0,
        gaps,
        language: null,
        contextTokens: findItem(itemId)?.job.contextTokens ?? [],
        windows: 0,
      },
      item,
    );
  }

  private finishRun(itemId: string, token: number, outcome: RunOutcome, item: QueueItem): void {
    const active = this.active;
    if (!active || active.token !== token) return;
    const paused = outcome.status === 'paused';
    const retrying = outcome.processedSec < (findItem(itemId)?.job.progress.processedSec ?? 0);
    // Parts that failed in earlier runs (before a pause, crash, or Continue) still count.
    const hasGaps = (findItem(itemId)?.job.gaps.length ?? 0) > 0;
    const event =
      outcome.status === 'completed' && hasGaps
        ? EVENT_FOR_OUTCOME.incomplete
        : EVENT_FOR_OUTCOME[outcome.status];
    this.transitionRun(itemId, token, event, {
      partial: null,
      note: null,
      finishedAt: paused ? null : Date.now(),
    });
    this.update(itemId, token, (job) => ({
      ...job,
      language: outcome.language ?? job.language,
      contextTokens: retrying ? job.contextTokens : outcome.contextTokens,
      progress: {
        ...job.progress,
        processedSec: retrying ? job.progress.processedSec : outcome.processedSec,
        activeMs: active.activeBeforeMs + (performance.now() - active.runStartedAt),
      },
    }));
    const finalJob = findItem(itemId)?.job;
    if (finalJob) void persistence.saveStatus(itemId, finalJob);
    const name = sanitizeDisplayName(item.name);
    const status = finalJob?.status;
    if (status === 'completed') announce(`${name}: transcription complete.`);
    else if (status === 'incomplete')
      announce(`${name}: finished with gaps. Some parts could not be transcribed.`, 'assertive');
    else if (status === 'paused') announce(`${name}: paused.`);
  }

  private async applyWindow(
    itemId: string,
    token: number,
    report: WindowReport,
    advance: boolean,
  ): Promise<void> {
    const active = this.active;
    if (!active || active.itemId !== itemId || active.token !== token) return;
    const activeMs = active.activeBeforeMs + (performance.now() - active.runStartedAt);
    const device = getEngineManager().device;
    const current = findItem(itemId)?.job;
    const shrunk =
      active.retrying && current
        ? shrinkGap(current.gaps, active.retrying, report.processedSec)
        : null;
    if (shrunk) active.retrying = shrunk.retrying;
    this.update(itemId, token, (job) => ({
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
    const job = findItem(itemId)?.job;
    if (job) await persistence.saveWindow(itemId, report.segments, job);
  }

  /**
   * Records a gap the runner found. A gap already recorded (damage found again after a pause)
   * is not added twice. A gap at the start of the gap being redone accounts for that audio, so
   * the redone gap moves past it.
   */
  private addGap(itemId: string, token: number, gap: TranscriptGap): void {
    const active = this.active;
    if (!active || active.itemId !== itemId || active.token !== token) return;
    const current = findItem(itemId)?.job;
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
    this.update(itemId, token, (job) => ({ ...job, gaps }));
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
