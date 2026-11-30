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
