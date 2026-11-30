import { selectedTrack } from '../lib/media/validation';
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
import { createJobState, type JobSettings, type JobState, type JobStatus } from '../state/job';
import { useAppStore } from '../state/store';
import { claimJob, releaseJob } from './job-locks';
import type { QueueItem } from '../state/types';

/** How long recovery waits for a page that is reloading to let go of its jobs. */
const RELOAD_GRACE_MS = 1500;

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
    case 'waiting':
      return 'queued';
    case 'preparing':
    case 'loading-model':
    case 'transcribing':
    case 'pausing':
    case 'finalizing':
      return 'running';
    case 'paused':
    case 'interrupted':
    case 'completed':
    case 'incomplete':
    case 'failed':
    case 'cancelled':
      return status;
  }
}

/** Options of a stored job; records saved by version 1.0 lack some and get the defaults. */
function storedSettings(record: JobRecord): JobSettings {
  return {
    modelId: record.settings.modelId,
    device: record.settings.device ?? 'auto',
    language: record.settings.language,
    task: record.settings.task,
    wordTimestamps: record.settings.wordTimestamps,
    initialPrompt: record.settings.initialPrompt ?? '',
    conditionOnPreviousText: record.settings.conditionOnPreviousText ?? true,
    detectLanguagePerWindow: record.settings.detectLanguagePerWindow ?? false,
  };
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
  async startJob(item: QueueItem, settings: JobSettings): Promise<void> {
    await guarded(async (db) => {
      if (item.probe.status !== 'ready' || !item.file) return;
      const existing = await loadJob(db, item.id);
      const track = selectedTrack(item.probe.info, item.selectedTrackId);
      const record: JobRecord = {
        id: item.id,
        schemaVersion: 1,
        file: existing?.file ?? (await identifyFile(item.file)),
        media: item.probe.info,
        trackId: track?.id ?? item.probe.info.defaultAudioTrackId ?? 0,
        settings: { ...settings },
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

  /** Records a status change (pause, cancellation, failure). */
  async saveStatus(itemId: string, job: JobState): Promise<void> {
    await guarded(async (db) => {
      const existing = await loadJob(db, itemId);
      if (existing) await saveJob(db, { ...existing, ...checkpointOf(job), updatedAt: Date.now() });
    });
  },

  /**
   * Records that a job finished (`job.status` is the final status). The queue waits for this
   * before it starts the next file, so a finished transcript is stored before anything else
   * happens. Its segments were stored window by window.
   */
  async finishJob(itemId: string, job: JobState): Promise<void> {
    await this.saveStatus(itemId, job);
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

  /** Deletes every stored job except those in `keep` (jobs open in a tab). */
  async clear(keep: ReadonlySet<string> = new Set()): Promise<void> {
    const db = await getDb();
    if (!db) return;
    if (keep.size === 0) {
      await clearHistory(db).catch(() => undefined);
      return;
    }
    for (const record of await loadJobs(db).catch(() => [])) {
      if (!keep.has(record.id)) await deleteJob(db, record.id).catch(() => undefined);
    }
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
   * be resumed once the original file is selected again. Jobs another tab has open stay there.
   */
  async recover(): Promise<QueueItem[]> {
    if (!enabled()) return [];
    const db = await getDb();
    if (!db) return [];
    const claimed: string[] = [];
    try {
      const candidates = (await loadJobs(db)).filter((record) =>
        ['queued', 'running', 'interrupted', 'paused'].includes(record.status),
      );
      // A page that is reloading lets go of its jobs a moment after this one starts.
      const results = await Promise.all(
        candidates.map((record) => claimJob(record.id, RELOAD_GRACE_MS)),
      );
      const elsewhere = new Set<string>();
      candidates.forEach((record, index) => {
        if (results[index]) claimed.push(record.id);
        else elsewhere.add(record.id);
      });
      await markInterruptedJobs(db, elsewhere);
      const recovered: QueueItem[] = [];
      for (const id of claimed) {
        // Read again: the page that was reloading may have saved once more before letting go.
        const record = await loadJob(db, id);
        if (!record || !['interrupted', 'paused'].includes(record.status)) {
          releaseJob(id);
          continue;
        }
        const segments = await loadSegments(db, id);
        const edits = await loadEdits(db, id);
        recovered.push(recordToItem(record, segments, record.status === 'interrupted', edits));
      }
      return recovered;
    } catch {
      for (const id of claimed) releaseJob(id);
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
    queued: 'interrupted',
    running: 'interrupted',
    interrupted: 'interrupted',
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
      settings: storedSettings(record),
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
