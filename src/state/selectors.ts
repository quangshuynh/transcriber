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

/**
 * True while a waiting file is still being inspected: the queue keeps running for it instead of
 * finishing, so a file added (or still being checked) when Transcribe was selected is not left
 * behind.
 */
export function awaitingInspection(items: readonly QueueItem[]): boolean {
  return items.some(
    (item) =>
      item.job.status === 'waiting' && item.file !== null && item.probe.status === 'pending',
  );
}
