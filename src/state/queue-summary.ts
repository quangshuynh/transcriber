import { selectedTrack } from '../lib/media/validation';
import { ACTIVE_STATUSES, type JobState } from './job';
import { queueElapsedMs, type QueueState } from './queue';
import { canRetryImport, isImporting, isItemReady } from './selectors';
import type { QueueItem } from './types';

/** Work measured in this run before the queue estimates the time left (see lib/jobs/progress). */
const MIN_WINDOWS_FOR_ESTIMATE = 2;
const MIN_AUDIO_FOR_ESTIMATE = 45;
const MIN_ACTIVE_MS = 5000;

/** The highest share a file can show before it is completed (finalizing included). */
const UNFINISHED_MAX = 0.99;

export interface QueueSummary {
  /** Every file in the list. */
  total: number;
  completed: number;
  /** Files still to be transcribed: waiting (or being checked), in progress, paused, interrupted. */
  remaining: number;
  failed: number;
  /** Finished, with parts that could not be transcribed. */
  incomplete: number;
  cancelled: number;
  /** Files that cannot be transcribed (unreadable, no audio, ...). */
  unreadable: number;
  /** Files still being inspected. */
  checking: number;
  /** Media from links still being downloaded or checked. */
  importing: number;
  /** Total length of the recordings that can be transcribed (when known). */
  durationSec: number;
  /** How much of that length is done, counting each file by its length. */
  doneSec: number;
  /** doneSec / durationSec; 1 only when every file with a known length is completed. */
  fraction: number | null;
  /** Time left for the files still to be transcribed in this run, once it can be measured. */
  etaSec: number | null;
  /** Time the queue has spent running in this run, pauses excluded. */
  elapsedMs: number;
}

/** Length of a file's recording: the job's own, or the inspected track's before it starts. */
export function recordingSec(item: QueueItem): number | null {
  if (item.job.progress.totalSec !== null) return item.job.progress.totalSec;
  if (item.probe.status !== 'ready') return null;
  const track = selectedTrack(item.probe.info, item.selectedTrackId);
  return track?.durationSec ?? item.probe.info.durationSec;
}

function fractionOf(job: JobState, totalSec: number): number {
  if (job.status === 'completed') return 1;
  return Math.min(UNFINISHED_MAX, Math.max(0, job.progress.processedSec / totalSec));
}

/** Percentage of a file that is done; 100 only once it is completed (saved and final). */
export function jobPercent(job: JobState): number | null {
  if (job.status === 'completed') return 100;
  const total = job.progress.totalSec;
  if (total === null || total <= 0) return null;
  return Math.floor(fractionOf(job, total) * 100);
}

/**
 * Counts, overall progress weighted by recording length (an hour-long file counts sixty times
 * a one-minute file), and the time left, estimated from the speed measured in this run.
 */
export function summarizeQueue(
  items: readonly QueueItem[],
  queue: QueueState,
  now: number,
): QueueSummary {
  const summary: QueueSummary = {
    total: items.length,
    completed: 0,
    remaining: 0,
    failed: 0,
    incomplete: 0,
    cancelled: 0,
    unreadable: 0,
    checking: 0,
    importing: 0,
    durationSec: 0,
    doneSec: 0,
    fraction: null,
    etaSec: null,
    elapsedMs: queueElapsedMs(queue, now),
  };
  const running = queue.status === 'running';
  const stopping = queue.status === 'stopping';
  let leftSec = 0;
  for (const item of items) {
    const job = item.job;
    if (item.probe.status === 'pending') {
      // Media from a link that never arrived: the import failed or was cancelled.
      if (job.status === 'failed') summary.failed += 1;
      else if (job.status === 'cancelled') summary.cancelled += 1;
      else {
        if (isImporting(item)) summary.importing += 1;
        else summary.checking += 1;
        summary.remaining += 1;
      }
      continue;
    }
    if (!isItemReady(item)) {
      summary.unreadable += 1;
      continue;
    }
    const active = ACTIVE_STATUSES.includes(job.status);
    if (job.status === 'completed') summary.completed += 1;
    else if (job.status === 'failed') summary.failed += 1;
    else if (job.status === 'incomplete') summary.incomplete += 1;
    else if (job.status === 'cancelled') summary.cancelled += 1;
    else summary.remaining += 1;

    const totalSec = recordingSec(item);
    if (totalSec === null || totalSec <= 0) continue;
    summary.durationSec += totalSec;
    summary.doneSec += fractionOf(job, totalSec) * totalSec;
    // What this run still has to do: every file it will start, or only the current one when it
    // stops after it. Files without their original (after a reload) wait for the user.
    const pending =
      active ||
      (running && item.file !== null && ['waiting', 'paused', 'interrupted'].includes(job.status));
    if (pending && (running || stopping)) {
      leftSec += Math.max(0, totalSec - job.progress.processedSec);
    }
  }
  if (summary.durationSec > 0) summary.fraction = summary.doneSec / summary.durationSec;
  const measured =
    queue.measuredWindows >= MIN_WINDOWS_FOR_ESTIMATE &&
    queue.measuredSec >= MIN_AUDIO_FOR_ESTIMATE &&
    queue.measuredMs >= MIN_ACTIVE_MS;
  if ((running || stopping) && measured) {
    const speed = queue.measuredSec / (queue.measuredMs / 1000);
    summary.etaSec = speed > 0 ? leftSec / speed : null;
  }
  return summary;
}

export interface ImportSummary {
  /** Items from links. */
  total: number;
  /** Waiting for a download slot. */
  queued: number;
  /** Connecting, being retrieved by the companion, downloading, or being checked. */
  active: number;
  /** Media arrived (some of it may since have been released after transcription). */
  imported: number;
  /** Failed or interrupted imports that need to be retried. */
  failed: number;
  /** Of those, the ones that still have a link to retry from. */
  retryable: number;
  /** Of the retryable ones, downloads that stopped before they finished (interrupted). */
  stopped: number;
  cancelled: number;
  /** Bytes received by the downloads still in progress. */
  receivedBytes: number;
  /** Their total size; null while any of them has not announced its size. */
  totalBytes: number | null;
}

/** Progress of the imports from links, overall: what a batch of links is doing. */
export function summarizeImports(items: readonly QueueItem[]): ImportSummary {
  const summary: ImportSummary = {
    total: 0,
    queued: 0,
    active: 0,
    imported: 0,
    failed: 0,
    retryable: 0,
    stopped: 0,
    cancelled: 0,
    receivedBytes: 0,
    totalBytes: 0,
  };
  for (const item of items) {
    const state = item.source?.import;
    if (!state) continue;
    summary.total += 1;
    switch (state.status) {
      case 'queued':
        summary.queued += 1;
        break;
      case 'connecting':
      case 'retrieving':
      case 'downloading':
      case 'validating':
        summary.active += 1;
        summary.receivedBytes += state.receivedBytes;
        if (['connecting', 'retrieving'].includes(state.status) || state.totalBytes === null) {
          summary.totalBytes = null;
        } else if (summary.totalBytes !== null) summary.totalBytes += state.totalBytes;
        break;
      case 'ready':
        summary.imported += 1;
        break;
      case 'failed':
      case 'interrupted':
        summary.failed += 1;
        if (canRetryImport(item)) {
          summary.retryable += 1;
          if (state.status === 'interrupted') summary.stopped += 1;
        }
        break;
      case 'cancelled':
        summary.cancelled += 1;
        break;
    }
  }
  if (summary.active === 0) summary.totalBytes = null;
  return summary;
}
