import { IMPORT_IN_PROGRESS } from '../lib/import/types';
import type { MediaProblem } from '../lib/media/types';
import { hasBlockingProblem, validateMedia } from '../lib/media/validation';
import type { QueueItem } from './types';

/** Problems that apply to a queued file, based on its inspection result and chosen track. */
export function itemProblems(item: QueueItem): MediaProblem[] {
  if (item.probe.status === 'failed') return [item.probe.problem];
  if (item.probe.status === 'ready') return validateMedia(item.probe.info, item.selectedTrackId);
  return [];
}

/** True when the file has been inspected and nothing prevents transcribing it. */
export function isItemReady(item: QueueItem): boolean {
  return item.probe.status === 'ready' && !hasBlockingProblem(itemProblems(item));
}

/** True when the queue could start (or continue) this job right now. */
function canStart(item: QueueItem): boolean {
  return item.file !== null && isItemReady(item);
}

/**
 * The job the queue runs next: a paused or interrupted job first (it was already under way),
 * then waiting files in list order. Jobs whose file is not available (restored after a reload
 * and not selected again) or not readable are skipped, so they never hold up the rest.
 */
export function nextJob(items: readonly QueueItem[]): QueueItem | null {
  return (
    items.find(
      (item) =>
        (item.job.status === 'paused' || item.job.status === 'interrupted') && canStart(item),
    ) ??
    items.find((item) => item.job.status === 'waiting' && canStart(item)) ??
    null
  );
}

/** True while media from a link is being downloaded or checked. */
export function isImporting(item: QueueItem): boolean {
  return item.source !== undefined && IMPORT_IN_PROGRESS.includes(item.source.import.status);
}

/**
 * True for an item from a link whose media is not stored (the import failed, was cancelled or
 * interrupted, or its stored copy is gone): it has to be imported again before it can be
 * transcribed. A finished transcript needs no media.
 */
export function needsImport(item: QueueItem): boolean {
  return (
    item.source !== undefined &&
    item.file === null &&
    !isImporting(item) &&
    item.job.status !== 'completed'
  );
}

/**
 * True for an item from a link that has no media and nothing transcribed, such as a link whose
 * download failed or was cancelled. There is no transcript to show or export: its queue row says
 * what happened. (A transcript started before a reload is still shown while its media is
 * missing.)
 */
export function awaitingMedia(item: QueueItem): boolean {
  return needsImport(item) && item.job.segments.length === 0;
}

/** True when an item's media can be imported again from the link it has. */
export function canRetryImport(item: QueueItem): boolean {
  return needsImport(item) && Boolean(item.source?.url);
}

/** True when the browser could not download an item's link, but the companion may be able to. */
export function canUseCompanion(item: QueueItem): boolean {
  return (
    canRetryImport(item) &&
    item.source?.provider !== 'companion' &&
    item.source?.import.error?.companionMayHelp === true &&
    // A transcript can only be continued with the same file, not with another copy of its sound.
    item.job.segments.length === 0
  );
}

/**
 * True while a waiting file is still being inspected or imported: the queue keeps running for it
 * instead of finishing, so a file added (or still being checked or downloaded) when Transcribe
 * was selected is not left behind.
 */
export function awaitingInspection(items: readonly QueueItem[]): boolean {
  return items.some(
    (item) =>
      item.job.status === 'waiting' &&
      ((item.file !== null && item.probe.status === 'pending') || isImporting(item)),
  );
}
