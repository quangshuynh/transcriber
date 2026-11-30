import { selectedTrack } from '../lib/media/validation';
import type { ModelId } from '../lib/models/registry';
import {
  openTranscriberDb,
  type Db,
  type JobRecord,
  type StoredJobStatus,
} from '../lib/storage/db';
import { identifyFile } from '../lib/storage/fingerprint';
import {
  clearHistory,
  deleteJob,
  loadEdits,
  loadJob,
  loadJobs,
  loadSegments,
  markInterruptedJobs,
  replaceSegments,
  saveEdits,
  saveJob,
  saveWindow,
} from '../lib/storage/jobs-repo';
import type { TranscriptSegment } from '../lib/transcript/types';
import { createJobState, type JobState, type JobStatus } from '../state/job';
import { useAppStore } from '../state/store';
import { liveJobIds } from './job-locks';
import type { QueueItem } from '../state/types';

let dbPromise: Promise<Db | null> | null = null;

/** Opens the database once. Returns null when IndexedDB is unavailable (e.g. some private modes). */
export function getDb(): Promise<Db | null> {
  dbPromise ??=
    typeof indexedDB === 'undefined'
      ? Promise.resolve(null)
      : openTranscriberDb(undefined, () => {
          dbPromise = null;
        }).catch(() => null);
  return dbPromise;
}

function enabled(): boolean {
  return useAppStore.getState().settings.persistHistory;
}

function storedStatus(status: JobStatus): StoredJobStatus {
  switch (status) {
    case 'queued':
    case 'preparing':
      return 'queued';
    case 'running':
    case 'pausing':
      return 'running';
    case 'paused':
      return 'paused';
    case 'completed':
    case 'incomplete':
    case 'failed':
    case 'cancelled':
      return status;
    case 'idle':
      return 'cancelled';
  }
}

/** Runs a write, reporting (once) instead of throwing if storage fails, e.g. when it is full. */
async function guarded(action: (db: Db) => Promise<void>): Promise<void> {
  if (!enabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    await action(db);
  } catch (error) {
    const quota = error instanceof DOMException && error.name === 'QuotaExceededError';
    useAppStore
      .getState()
      .setPersistenceError(
        quota
          ? 'Browser storage is full, so progress is no longer being saved. Transcription continues, but it cannot be recovered after a reload.'
          : 'Progress could not be saved in this browser. Transcription continues, but it cannot be recovered after a reload.',
      );
  }
}

function checkpointOf(job: JobState) {
  return {
    status: storedStatus(job.status),
    device: job.device,
    processedSec: job.progress.processedSec,
    contextTokens: job.contextTokens,
    detectedLanguage: job.language,
    gaps: job.gaps,
    silentRanges: job.silentRanges,
    windowsDone: job.progress.windowsDone,
    activeMs: job.progress.activeMs,
    completedAt: job.finishedAt,
  };
}

export const persistence = {
  /** Creates (or refreshes) the stored record when a job starts or resumes. */
  async startJob(item: QueueItem, modelId: ModelId): Promise<void> {
    await guarded(async (db) => {
      if (item.probe.status !== 'ready' || !item.file) return;
      const existing = await loadJob(db, item.id);
      const track = selectedTrack(item.probe.info, item.selectedTrackId);
      const settings = useAppStore.getState().settings;
      const record: JobRecord = {
        id: item.id,
        schemaVersion: 1,
        file: existing?.file ?? (await identifyFile(item.file)),
        media: item.probe.info,
        trackId: track?.id ?? item.probe.info.defaultAudioTrackId ?? 0,
        settings: {
          modelId,
          language: settings.language,
          task: settings.task,
          wordTimestamps: settings.wordTimestamps,
        },
        ...checkpointOf(item.job),
        status: 'running',
        totalSec: item.job.progress.totalSec,
        createdAt: existing?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        ...(item.fileHandle ? { fileHandle: item.fileHandle } : {}),
      };
      await saveJob(db, record);
    });
  },

  /** Stores a finished window's segments together with the new checkpoint (atomically). */
  async saveWindow(
    itemId: string,
    segments: readonly TranscriptSegment[],
    job: JobState,
  ): Promise<void> {
    await guarded((db) => saveWindow(db, itemId, segments, checkpointOf(job)));
  },

  /** Records a status change (pause, completion, cancellation, failure). */
  async saveStatus(itemId: string, job: JobState): Promise<void> {
    await guarded(async (db) => {
      const existing = await loadJob(db, itemId);
      if (existing) await saveJob(db, { ...existing, ...checkpointOf(job), updatedAt: Date.now() });
    });
  },

  async saveSegments(itemId: string, segments: readonly TranscriptSegment[]): Promise<void> {
    await guarded((db) => replaceSegments(db, itemId, segments));
  },

  /** Stores the user's edits (called after typing pauses). */
  async saveEdits(itemId: string, edits: Readonly<Record<string, string>>): Promise<void> {
    await guarded(async (db) => {
      // Edits are only kept for jobs that are stored.
      if (await loadJob(db, itemId)) await saveEdits(db, itemId, edits);
    });
  },

  async edits(itemId: string): Promise<Record<string, string>> {
    const db = await getDb();
    return db ? loadEdits(db, itemId).catch(() => ({})) : {};
  },

  async remove(itemId: string): Promise<void> {
    const db = await getDb();
    if (db) await deleteJob(db, itemId).catch(() => undefined);
  },

  async clear(): Promise<void> {
    const db = await getDb();
    if (db) await clearHistory(db).catch(() => undefined);
  },

  async history(): Promise<JobRecord[]> {
    const db = await getDb();
    return db ? loadJobs(db).catch(() => []) : [];
  },

  async segments(itemId: string): Promise<TranscriptSegment[]> {
    const db = await getDb();
    return db ? loadSegments(db, itemId).catch(() => []) : [];
  },

  /**
   * Finds jobs that were running when the page closed and turns them into queue items that can
   * be resumed once the original file is selected again.
   */
  async recover(): Promise<QueueItem[]> {
    if (!enabled()) return [];
    const db = await getDb();
    if (!db) return [];
    try {
      const live = await liveJobIds();
      const interrupted = await markInterruptedJobs(db, live);
      const unfinished = (await loadJobs(db)).filter(
        (record) => !live.has(record.id) && ['interrupted', 'paused'].includes(record.status),
      );
      const recovered: QueueItem[] = [];
      for (const record of unfinished) {
        const segments = await loadSegments(db, record.id);
        const edits = await loadEdits(db, record.id);
        recovered.push(recordToItem(record, segments, interrupted.includes(record), edits));
      }
      return recovered;
    } catch {
      return [];
    }
  },
};

/** Rebuilds a queue item (without its file) from a stored job. */
export function recordToItem(
  record: JobRecord,
  segments: TranscriptSegment[],
  interrupted: boolean,
  edits: Record<string, string> = {},
): QueueItem {
  const base = createJobState(record.totalSec);
  const statusMap: Record<StoredJobStatus, JobStatus> = {
    queued: 'paused',
    running: 'paused',
    interrupted: 'paused',
    paused: 'paused',
    completed: 'completed',
    incomplete: 'incomplete',
    failed: 'failed',
    cancelled: 'cancelled',
  };
  return {
    id: record.id,
    file: null,
    name: record.file.name,
    size: record.file.size,
    lastModified: record.file.lastModified,
    mimeType: record.file.type,
    kind: record.media.hasVideo ? 'video' : 'audio',
    addedAt: record.createdAt,
    probe: { status: 'ready', info: record.media },
    selectedTrackId: record.trackId,
    ...(record.fileHandle ? { fileHandle: record.fileHandle } : {}),
    recovered: true,
    job: {
      ...base,
      status: statusMap[record.status],
      segments,
      edits,
      gaps: record.gaps,
      silentRanges: record.silentRanges,
      language: record.detectedLanguage,
      contextTokens: record.contextTokens,
      modelId: record.settings.modelId,
      task: record.settings.task,
      device: record.device ?? null,
      note: interrupted
        ? 'This transcription was interrupted when the page closed. Its progress was saved.'
        : null,
      startedAt: record.createdAt,
      finishedAt: record.completedAt,
      progress: {
        ...base.progress,
        processedSec: record.processedSec,
        runStartSec: record.processedSec,
        runStartActiveMs: record.activeMs,
        windowsDone: record.windowsDone,
        activeMs: record.activeMs,
      },
    },
  };
}
