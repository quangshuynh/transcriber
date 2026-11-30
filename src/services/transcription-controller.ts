import { announce } from '../lib/announcer';
import { classifyInferenceError } from '../lib/gpu/errors';
import { WindowRunner, type RunOutcome, type WindowReport } from '../lib/jobs/runner';
import { selectedTrack } from '../lib/media/validation';
import { insertSegments } from '../lib/transcript/assemble';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { addSilentRange, type JobState, type JobStatus } from '../state/job';
import { isItemReady } from '../state/selectors';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { effectiveModelId, getEngineManager } from './engine';
import { ExtractionClient } from './extraction-client';

interface ActiveRun {
  itemId: string;
  token: number;
  runner: WindowRunner | null;
  extraction: ExtractionClient | null;
  runStartedAt: number;
  activeBeforeMs: number;
}

const STATUS_AFTER_RUN: Record<RunOutcome['status'], JobStatus> = {
  completed: 'completed',
  incomplete: 'incomplete',
  cancelled: 'cancelled',
  paused: 'paused',
};

function trackDuration(item: QueueItem): number | null {
  if (item.probe.status !== 'ready') return null;
  const track = selectedTrack(item.probe.info, item.selectedTrackId);
  return track?.durationSec ?? item.probe.info.durationSec;
}

/**
 * Processes queued files one at a time (sequentially by default, so the GPU and CPU are not
 * oversubscribed) and keeps the store up to date. Every update is tagged with a run token, so
 * late messages from a cancelled or replaced run are ignored.
 */
export class TranscriptionController {
  private active: ActiveRun | null = null;
  private looping = false;
  private nextToken = 1;

  get activeItemId(): string | null {
    return this.active?.itemId ?? null;
  }

  /** Queues every ready file that has not been transcribed yet and starts processing. */
  start(): void {
    const store = useAppStore.getState();
    for (const item of store.items) {
      if (isItemReady(item) && (item.job.status === 'idle' || item.job.status === 'cancelled')) {
        store.updateJob(item.id, (job) => ({ ...job, status: 'queued', error: null }));
      }
    }
    void this.loop();
  }

  /** Puts one file back in the queue (used by resume and retry). */
  enqueue(itemId: string): void {
    useAppStore.getState().updateJob(itemId, (job) => ({ ...job, status: 'queued', error: null }));
    void this.loop();
  }

  pause(itemId: string): void {
    if (this.active?.itemId !== itemId || !this.active.runner) return;
    this.active.runner.pause();
    this.update(itemId, this.active.token, (job) => ({ ...job, status: 'pausing' }));
  }

  /** Stops a file immediately: interrupts the model and terminates its extraction worker. */
  cancel(itemId: string): void {
    const store = useAppStore.getState();
    if (this.active?.itemId === itemId) {
      const active = this.active;
      active.runner?.cancel();
      active.extraction?.close();
      // Invalidate the run so anything still in flight cannot touch the job.
      this.active = { ...active, token: -1 };
    }
    store.updateJob(itemId, (job) =>
      job.status === 'completed' ? job : { ...job, status: 'cancelled', partial: null, note: null },
    );
  }

  cancelAll(): void {
    for (const item of useAppStore.getState().items) {
      if (['queued', 'preparing', 'running', 'pausing', 'paused'].includes(item.job.status)) {
        this.cancel(item.id);
      }
    }
  }

  private update(itemId: string, token: number, update: (job: JobState) => JobState): void {
    if (this.active?.itemId !== itemId || this.active.token !== token) return;
    useAppStore.getState().updateJob(itemId, update);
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
    const item = store.items.find((candidate) => candidate.id === itemId);
    const caps = store.capabilities;
    if (!item || !caps) return;
    const token = this.nextToken++;
    const active: ActiveRun = {
      itemId,
      token,
      runner: null,
      extraction: null,
      runStartedAt: performance.now(),
      activeBeforeMs: item.job.progress.activeMs,
    };
    this.active = active;
    const settings = store.settings;
    const modelId = effectiveModelId(settings, caps);
    const totalSec = trackDuration(item);
    const startSec = item.job.progress.processedSec;
    if (store.selectedItemId === null) store.selectItem(itemId);

    this.update(itemId, token, (job) => ({
      ...job,
      status: 'preparing',
      modelId,
      error: null,
      note: null,
      startedAt: job.startedAt ?? Date.now(),
      finishedAt: null,
      progress: { ...job.progress, totalSec, runStartSec: startSec },
    }));

    const engine = getEngineManager();
    try {
      const device = await engine.ensure(modelId, settings.device, caps);
      if (this.active?.token !== token) return;
      const promptTokens = await engine.encodePrompt(settings.initialPrompt);
      const file = item.file;
      const track =
        item.probe.status === 'ready' ? selectedTrack(item.probe.info, item.selectedTrackId) : null;
      if (!file || !track) throw new Error('Select the original file again to continue.');

      const extraction = await ExtractionClient.open(file, track.id, { startSec });
      if (this.active?.token !== token) {
        extraction.close();
        return;
      }
      active.extraction = extraction;
      active.runStartedAt = performance.now();

      const current = useAppStore.getState().items.find((candidate) => candidate.id === itemId);
      const runner = new WindowRunner(
        { read: (start, length, signal) => extraction.read(start, length, signal) },
        {
          transcribe: (pcm, options, hooks) => engine.transcribe(pcm, options, caps, hooks),
        },
        {
          durationSec: totalSec,
          startSec,
          language: settings.language === 'auto' ? null : settings.language,
          detectLanguagePerWindow: settings.language === 'auto' && settings.detectLanguagePerWindow,
          task: settings.task,
          promptTokens,
          conditionOnPreviousText: settings.conditionOnPreviousText,
          wordTimestamps: settings.wordTimestamps,
          contextTokens: current?.job.contextTokens ?? [],
          detectedLanguage: current?.job.language ?? null,
          previousSegments: current?.job.segments.slice(-3) ?? [],
        },
        {
          onWindow: (report) => this.applyWindow(itemId, token, report),
          onPartial: (text, windowStartSec) =>
            this.update(itemId, token, (job) => ({
              ...job,
              partial: { text, startSec: windowStartSec },
            })),
          onGap: (gap) => {
            this.update(itemId, token, (job) => ({ ...job, gaps: [...job.gaps, gap] }));
          },
          onRetry: (attempt, message) =>
            this.update(itemId, token, (job) => ({
              ...job,
              note: `Retrying a part of the recording (attempt ${attempt + 1}): ${message}`,
            })),
        },
      );
      active.runner = runner;
      this.update(itemId, token, (job) => ({ ...job, status: 'running', device }));

      const outcome = await runner.run();
      const status = STATUS_AFTER_RUN[outcome.status];
      this.update(itemId, token, (job) => ({
        ...job,
        status,
        partial: null,
        note: null,
        language: outcome.language ?? job.language,
        contextTokens: outcome.contextTokens,
        finishedAt: status === 'paused' ? null : Date.now(),
        progress: {
          ...job.progress,
          processedSec: outcome.processedSec,
          activeMs: active.activeBeforeMs + (performance.now() - active.runStartedAt),
        },
      }));
      this.announceOutcome(item, status);
    } catch (error) {
      const classified = classifyInferenceError(error);
      if (classified.kind !== 'cancelled') {
        this.update(itemId, token, (job) => ({
          ...job,
          status: 'failed',
          partial: null,
          error: classified.message,
          finishedAt: Date.now(),
        }));
        announce(`${sanitizeDisplayName(item.name)} failed: ${classified.message}`, 'assertive');
      }
    } finally {
      active.extraction?.close();
      if (this.active === active || this.active?.itemId === itemId) this.active = null;
    }
  }

  private applyWindow(itemId: string, token: number, report: WindowReport): void {
    const active = this.active;
    if (!active || active.itemId !== itemId || active.token !== token) return;
    const activeMs = active.activeBeforeMs + (performance.now() - active.runStartedAt);
    this.update(itemId, token, (job) => ({
      ...job,
      segments: insertSegments(job.segments, report.segments),
      partial: null,
      note: null,
      language: report.language ?? job.language,
      contextTokens: report.contextTokens,
      silentRanges: report.skippedSilence
        ? addSilentRange(job.silentRanges, [report.windowStartSec, report.processedSec])
        : job.silentRanges,
      progress: {
        ...job.progress,
        processedSec: report.processedSec,
        windowsDone: job.progress.windowsDone + (report.skippedSilence ? 0 : 1),
        windowsSkipped: job.progress.windowsSkipped + (report.skippedSilence ? 1 : 0),
        suppressedSegments: job.progress.suppressedSegments + report.suppressedSegments,
        activeMs,
        memoryBytes: report.memoryBytes,
        decodedUntilSec: report.decodedUntilSec,
      },
    }));
  }

  private announceOutcome(item: QueueItem, status: JobStatus): void {
    const name = sanitizeDisplayName(item.name);
    if (status === 'completed') announce(`${name}: transcription complete.`);
    else if (status === 'incomplete')
      announce(`${name}: finished with gaps. Some parts could not be transcribed.`, 'assertive');
    else if (status === 'paused') announce(`${name}: paused.`);
  }
}

export const transcriptionController = new TranscriptionController();
