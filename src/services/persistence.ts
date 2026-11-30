import { selectedTrack } from '../lib/media/validation';
import {
  openTranscriberDb,
  type Db,
  type FileIdentity,
  type JobRecord,
  type StoredJobSettings,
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
  resetJob,
  saveEdits,
  saveWindow,
  updateJob,
  upsertJob,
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
      return 'waiting';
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
function jobSettingsOf(settings: StoredJobSettings | null): JobSettings | null {
  if (!settings) return null;
  return {
    modelId: settings.modelId,
    device: settings.device ?? 'auto',
    language: settings.language,
    task: settings.task,
    wordTimestamps: settings.wordTimestamps,
    initialPrompt: settings.initialPrompt ?? '',
    conditionOnPreviousText: settings.conditionOnPreviousText ?? true,
    detectLanguagePerWindow: settings.detectLanguagePerWindow ?? false,
  };
}

/**
 * What happened to a write: stored, not attempted because saving is turned off, or failed (the
 * browser's storage is full or unavailable).
 */
export type SaveResult = 'saved' | 'off' | 'failed';

/** Runs a write, reporting instead of throwing if storage fails, e.g. when it is full. */
async function guarded(action: (db: Db) => Promise<void>): Promise<SaveResult> {
  if (!enabled()) return 'off';
  const db = await getDb();
  if (!db) {
    useAppStore
      .getState()
      .setPersistenceError(
        'This browser does not allow saving, so transcripts are kept only while this page is open. Download them to keep them.',
      );
    return 'failed';
  }
  try {
    await action(db);
    return 'saved';
  } catch (error) {
    const quota = error instanceof DOMException && error.name === 'QuotaExceededError';
    useAppStore
      .getState()
      .setPersistenceError(
        quota
          ? 'Browser storage is full, so progress is no longer being saved. Transcription continues, but download finished transcripts to keep them.'
          : 'Progress could not be saved in this browser. Transcription continues, but download finished transcripts to keep them.',
      );
    return 'failed';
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

/** A new record for a file in the queue; null until the file has been inspected. */
function newRecord(item: QueueItem, file: FileIdentity, queueIndex: number): JobRecord | null {
  if (item.probe.status !== 'ready') return null;
  const track = selectedTrack(item.probe.info, item.selectedTrackId);
  const now = Date.now();
  return {
    id: item.id,
    schemaVersion: 1,
    file,
    media: item.probe.info,
    trackId: track?.id ?? item.probe.info.defaultAudioTrackId ?? 0,
    settings: item.job.settings ? { ...item.job.settings } : null,
    ...checkpointOf(item.job),
    totalSec: item.job.progress.totalSec,
    queueIndex,
    createdAt: now,
    updatedAt: now,
    ...(item.fileHandle ? { fileHandle: item.fileHandle } : {}),
  };
}

/** True when a stored job has nothing worth keeping once it leaves the queue. */
function neverStarted(record: JobRecord): boolean {
  return record.status === 'waiting' && record.processedSec === 0 && record.windowsDone === 0;
}

/** Jobs this tab has stored as part of its queue, so it knows which ones it took out. */
const synced = new Set<string>();
let syncing: Promise<void> | null = null;
let pendingSync: readonly QueueItem[] | null = null;

/** Ids of inspected files in list order, and whether they wait: what the stored queue holds. */
function queueLayout(items: readonly QueueItem[]): string {
  return items
    .map((item) => `${item.id}:${item.probe.status}:${item.job.status === 'waiting'}`)
    .join('\n');
}

export const persistence = {
  /** Creates (or refreshes) the stored record when a job starts or resumes. */
  async startJob(item: QueueItem, settings: JobSettings): Promise<SaveResult> {
    return guarded(async (db) => {
      if (item.probe.status !== 'ready' || !item.file) return;
      const known = await loadJob(db, item.id);
      const identity = known?.file ?? (await identifyFile(item.file));
      const index = useAppStore.getState().items.findIndex((entry) => entry.id === item.id);
      const fresh = newRecord(item, identity, Math.max(0, index));
      if (!fresh) return;
      const update = (existing: JobRecord): JobRecord => ({
        ...existing,
        media: fresh.media,
        trackId: fresh.trackId,
        settings: { ...settings },
        ...checkpointOf(item.job),
        status: 'running',
        totalSec: item.job.progress.totalSec,
        updatedAt: Date.now(),
        ...(item.fileHandle ? { fileHandle: item.fileHandle } : {}),
      });
      await upsertJob(db, update(fresh), update);
    });
  },

  /** Stores a finished window's segments together with the new checkpoint (atomically). */
  async saveWindow(
    itemId: string,
    segments: readonly TranscriptSegment[],
    job: JobState,
  ): Promise<SaveResult> {
    return guarded((db) => saveWindow(db, itemId, segments, checkpointOf(job)));
  },

  /** Records a status change (pause, cancellation, failure). */
  async saveStatus(itemId: string, job: JobState): Promise<SaveResult> {
    return guarded(async (db) => {
      await updateJob(db, itemId, (record) => ({
        ...record,
        ...checkpointOf(job),
        updatedAt: Date.now(),
      }));
    });
  },

  /**
   * Records that a job finished (`job.status` is the final status). The queue waits for this
   * before it starts the next file, so a finished transcript is stored before anything else
   * happens. Its segments were stored window by window.
   */
  async finishJob(itemId: string, job: JobState): Promise<SaveResult> {
    return this.saveStatus(itemId, job);
  },

  /** Discards a job's transcript and progress, keeping its place in the queue. */
  async resetJob(itemId: string): Promise<SaveResult> {
    return guarded((db) => resetJob(db, itemId));
  },

  /**
   * Stores which files are in the queue and in what order, so the queue can be restored after a
   * reload: files that were added get a record (once inspected), and files this tab took out of
   * the queue leave it. A file that never started is forgotten; a transcript stays in History.
   * Calls are serialized; while one runs, only the latest list is saved after it.
   */
  async syncQueue(items: readonly QueueItem[]): Promise<void> {
    if (syncing) {
      pendingSync = items;
      return syncing;
    }
    syncing = (async () => {
      let next: readonly QueueItem[] | null = items;
      while (next) {
        const current = next;
        pendingSync = null;
        await guarded((db) => writeQueue(db, current));
        next = pendingSync;
      }
    })().finally(() => {
      syncing = null;
    });
    return syncing;
  },

  /**
   * Keeps the stored queue in step with the list. Call once the stored queue has been restored,
   * so jobs about to be restored are not mistaken for jobs that were taken out.
   */
  connectQueue(): () => void {
    let layout = queueLayout(useAppStore.getState().items);
    void this.syncQueue(useAppStore.getState().items);
    return useAppStore.subscribe((state) => {
      const next = queueLayout(state.items);
      if (next === layout) return;
      layout = next;
      void this.syncQueue(state.items);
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
    synced.delete(itemId);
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

  /** Saved transcripts, newest first (files that never started have nothing to show). */
  async history(): Promise<JobRecord[]> {
    const db = await getDb();
    const records = db ? await loadJobs(db).catch(() => []) : [];
    return records.filter((record) => !neverStarted(record));
  },

  async segments(itemId: string): Promise<TranscriptSegment[]> {
    const db = await getDb();
    return db ? loadSegments(db, itemId).catch(() => []) : [];
  },

  /**
   * Rebuilds the queue as it was when the page closed: finished files with their transcripts,
   * the file that was being transcribed (as interrupted, continuing from its checkpoint once
   * its file is selected again), and the files that were waiting, in their order. Jobs another
   * tab has open stay there. Unfinished jobs saved by version 1.0 are recovered as before.
   */
  async restoreQueue(): Promise<QueueItem[]> {
    if (!enabled()) return [];
    const db = await getDb();
    if (!db) return [];
    const claimed: string[] = [];
    try {
      const candidates = (await loadJobs(db)).filter(
        (record) =>
          typeof record.queueIndex === 'number' ||
          (record.queueIndex === undefined &&
            ['queued', 'running', 'interrupted', 'paused'].includes(record.status)),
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
      const restored: { item: QueueItem; order: number }[] = [];
      for (const [position, id] of claimed.entries()) {
        // Read again: the page that was reloading may have saved once more before letting go.
        const record = await loadJob(db, id);
        const inQueue = typeof record?.queueIndex === 'number';
        if (!record || (!inQueue && !['interrupted', 'paused'].includes(record.status))) {
          releaseJob(id);
          continue;
        }
        const segments = await loadSegments(db, id);
        const edits = await loadEdits(db, id);
        const item = recordToItem(record, segments, record.status === 'interrupted', edits);
        // Jobs from version 1.0 have no position; they follow the queue, newest first.
        restored.push({ item, order: inQueue ? (record.queueIndex as number) : 1e9 + position });
        synced.add(id);
      }
      return restored.sort((a, b) => a.order - b.order).map((entry) => entry.item);
    } catch {
      for (const id of claimed) releaseJob(id);
      return [];
    }
  },
};

/** Writes the queue's membership and order (see `syncQueue`). */
async function writeQueue(db: Db, items: readonly QueueItem[]): Promise<void> {
  const listed = new Map<string, number>();
  items.forEach((item, index) => {
    if (item.probe.status === 'ready') listed.set(item.id, index);
  });
  for (const item of items) {
    const queueIndex = listed.get(item.id);
    if (queueIndex === undefined) continue;
    const known = await loadJob(db, item.id);
    if (known) {
      if (known.queueIndex !== queueIndex) {
        await updateJob(db, item.id, (record) => ({ ...record, queueIndex }));
      }
    } else if (item.file) {
      const record = newRecord(item, await identifyFile(item.file), queueIndex);
      // The job may have started (and been stored) while its file was being identified.
      if (record) await upsertJob(db, record, (existing) => ({ ...existing, queueIndex }));
    }
    synced.add(item.id);
  }
  for (const id of [...synced]) {
    if (listed.has(id)) continue;
    synced.delete(id);
    const record = await loadJob(db, id);
    if (!record) continue;
    if (neverStarted(record)) await deleteJob(db, id);
    else await updateJob(db, id, (current) => ({ ...current, queueIndex: null }));
  }
}

/** Rebuilds a queue item (without its file) from a stored job. */
export function recordToItem(
  record: JobRecord,
  segments: TranscriptSegment[],
  interrupted: boolean,
  edits: Record<string, string> = {},
): QueueItem {
  const base = createJobState(record.totalSec);
  const statusMap: Record<StoredJobStatus, JobStatus> = {
    waiting: 'waiting',
    queued: 'interrupted',
    running: 'interrupted',
    interrupted: 'interrupted',
    paused: 'paused',
    completed: 'completed',
    incomplete: 'incomplete',
    failed: 'failed',
    cancelled: 'cancelled',
  };
  const settings = jobSettingsOf(record.settings);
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
      settings,
      segments,
      edits,
      gaps: record.gaps,
      silentRanges: record.silentRanges,
      language: record.detectedLanguage,
      contextTokens: record.contextTokens,
      modelId: settings?.modelId ?? null,
      task: settings?.task ?? null,
      device: record.device ?? null,
      note: interrupted
        ? 'This transcription was interrupted when the page closed. Its progress was saved.'
        : null,
      startedAt: settings ? record.createdAt : null,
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
