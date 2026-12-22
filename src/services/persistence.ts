import { describeImportError } from '../lib/import/errors';
import { IMPORT_IN_PROGRESS, createImportState, type RemoteSource } from '../lib/import/types';
import { selectedTrack } from '../lib/media/validation';
import {
  openTranscriberDb,
  type Db,
  type FileIdentity,
  type ImportRecord,
  type JobRecord,
  type StoredJobSettings,
  type StoredJobStatus,
  type StoredSource,
} from '../lib/storage/db';
import { identifyFile } from '../lib/storage/fingerprint';
import {
  clearHistory,
  deleteImport,
  deleteJob,
  loadEdits,
  loadImports,
  loadJob,
  loadJobs,
  loadSegments,
  markInterruptedJobs,
  replaceSegments,
  resetJob,
  saveEdits,
  saveImport,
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

/**
 * A link's record as it is stored: a link with access parameters is kept only in its shortened
 * form, so a signed link is never written to the browser's storage.
 */
export function storedSource(source: RemoteSource): StoredSource {
  return {
    type: 'url',
    provider: source.provider,
    url: source.redacted ? null : source.url,
    displayUrl: source.displayUrl,
    host: source.host,
    redacted: source.redacted,
    metadata: source.metadata,
    importedAt: source.importedAt,
    import: {
      status: source.import.status,
      receivedBytes: source.import.receivedBytes,
      totalBytes: source.import.totalBytes,
      error: source.import.error,
      attempts: source.import.attempts,
      autoTranscribe: source.import.autoTranscribe,
      storage: source.import.storage,
    },
  };
}

/**
 * A stored link's record, as it comes back after a reload. Nothing downloads on its own: an
 * import that was under way is interrupted (the import manager then looks at what was stored),
 * and media kept in memory is gone.
 */
export function restoredSource(stored: StoredSource): RemoteSource {
  const unfinished = IMPORT_IN_PROGRESS.includes(stored.import.status);
  return {
    type: 'url',
    provider: stored.provider,
    url: stored.url,
    displayUrl: stored.displayUrl,
    host: stored.host,
    redacted: stored.redacted,
    metadata: stored.metadata,
    importedAt: stored.importedAt,
    import: {
      ...createImportState(stored.import.autoTranscribe),
      status: unfinished ? 'interrupted' : stored.import.status,
      receivedBytes: stored.import.receivedBytes,
      totalBytes: stored.import.totalBytes,
      error: unfinished
        ? describeImportError('interrupted', { pageClosed: true })
        : stored.import.error,
      attempts: stored.import.attempts,
      storage: stored.import.storage === 'opfs' ? 'opfs' : null,
    },
  };
}

/** The stored record of a link whose media has not been inspected yet. */
function importRecordOf(item: QueueItem, queueIndex: number): ImportRecord | null {
  if (!item.source) return null;
  const status = item.job.status;
  return {
    id: item.id,
    queueIndex,
    name: item.name,
    kind: item.kind,
    jobStatus: status === 'failed' || status === 'cancelled' ? status : 'waiting',
    source: storedSource(item.source),
    createdAt: item.addedAt,
    updatedAt: Date.now(),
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
    ...(item.source ? { source: storedSource(item.source) } : {}),
  };
}

/** True when a stored job has nothing worth keeping once it leaves the queue. */
function neverStarted(record: JobRecord): boolean {
  return record.status === 'waiting' && record.processedSec === 0 && record.windowsDone === 0;
}

/** Jobs this tab has stored as part of its queue, so it knows which ones it took out. */
const synced = new Set<string>();
/** The import records this tab last wrote, so an unchanged link is not written again. */
const writtenImports = new Map<string, string>();
let syncing: Promise<void> | null = null;
let pendingSync: readonly QueueItem[] | null = null;

/** What of a link's import is stored (its progress in bytes is not: the stored file says). */
function sourceLayout(item: QueueItem): string {
  const source = item.source;
  if (!source) return '';
  const state = source.import;
  return [
    item.job.status,
    state.status,
    state.storage,
    state.error?.code,
    source.provider,
    source.displayUrl,
    source.url === null,
    source.metadata ? 'metadata' : '',
    source.importedAt,
  ].join(':');
}

/** Ids of inspected files in list order, and whether they wait: what the stored queue holds. */
function queueLayout(items: readonly QueueItem[]): string {
  return items
    .map(
      (item) =>
        `${item.id}:${item.probe.status}:${item.job.status === 'waiting'}:${sourceLayout(item)}`,
    )
    .join('\n');
}

function sameSource(a: StoredSource | undefined, b: StoredSource | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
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
    writtenImports.delete(itemId);
    const db = await getDb();
    if (!db) return;
    await deleteJob(db, itemId).catch(() => undefined);
    await deleteImport(db, itemId).catch(() => undefined);
  },

  /** Deletes every stored job except those in `keep` (jobs open in a tab). */
  async clear(keep: ReadonlySet<string> = new Set()): Promise<void> {
    const db = await getDb();
    if (!db) return;
    if (keep.size === 0) {
      writtenImports.clear();
      await clearHistory(db).catch(() => undefined);
      return;
    }
    for (const record of await loadJobs(db).catch(() => [])) {
      if (!keep.has(record.id)) await deleteJob(db, record.id).catch(() => undefined);
    }
    for (const record of await loadImports(db).catch(() => [])) {
      if (!keep.has(record.id)) await deleteImport(db, record.id).catch(() => undefined);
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
      const jobs = (await loadJobs(db)).filter(
        (record) =>
          typeof record.queueIndex === 'number' ||
          (record.queueIndex === undefined &&
            ['queued', 'running', 'interrupted', 'paused'].includes(record.status)),
      );
      const jobIds = new Set(jobs.map((record) => record.id));
      // A link whose media had not been inspected when the page closed.
      const imports = new Map(
        (await loadImports(db))
          .filter((record) => !jobIds.has(record.id))
          .map((record) => [record.id, record]),
      );
      const candidates: { id: string }[] = [...jobs, ...imports.values()];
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
        if (imports.has(id)) {
          const current = (await loadImports(db)).find((entry) => entry.id === id);
          if (!current) {
            releaseJob(id);
            continue;
          }
          restored.push({ item: importRecordToItem(current), order: current.queueIndex });
          synced.add(id);
          continue;
        }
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

/** Writes a link's import record, unless it is what this tab last wrote. */
async function writeImport(db: Db, record: ImportRecord): Promise<void> {
  const signature = JSON.stringify({ ...record, updatedAt: 0 });
  if (writtenImports.get(record.id) === signature) return;
  await saveImport(db, record);
  writtenImports.set(record.id, signature);
}

async function forgetImport(db: Db, itemId: string): Promise<void> {
  if (!writtenImports.has(itemId)) return;
  writtenImports.delete(itemId);
  await deleteImport(db, itemId);
}

/** Writes the queue's membership and order (see `syncQueue`). */
async function writeQueue(db: Db, items: readonly QueueItem[]): Promise<void> {
  const listed = new Map<string, number>();
  items.forEach((item, index) => {
    // Links are stored from the start, before their media has arrived.
    if (item.probe.status === 'ready' || item.source) listed.set(item.id, index);
  });
  for (const item of items) {
    const queueIndex = listed.get(item.id);
    if (queueIndex === undefined) continue;
    const known = await loadJob(db, item.id);
    const source = item.source ? storedSource(item.source) : undefined;
    if (known) {
      if (known.queueIndex !== queueIndex || (source && !sameSource(known.source, source))) {
        await updateJob(db, item.id, (record) => ({
          ...record,
          queueIndex,
          ...(source ? { source } : {}),
        }));
      }
      await forgetImport(db, item.id);
    } else if (item.file && item.probe.status === 'ready') {
      const record = newRecord(item, await identifyFile(item.file), queueIndex);
      // The job may have started (and been stored) while its file was being identified.
      if (record) await upsertJob(db, record, (existing) => ({ ...existing, queueIndex }));
      await forgetImport(db, item.id);
    } else {
      const record = importRecordOf(item, queueIndex);
      if (record) await writeImport(db, record);
    }
    synced.add(item.id);
  }
  for (const id of [...synced]) {
    if (listed.has(id)) continue;
    synced.delete(id);
    await forgetImport(db, id);
    const record = await loadJob(db, id);
    if (!record) continue;
    if (neverStarted(record)) await deleteJob(db, id);
    else await updateJob(db, id, (current) => ({ ...current, queueIndex: null }));
  }
}

/** Rebuilds a link whose media had not been inspected (its import is retried by the user). */
export function importRecordToItem(record: ImportRecord): QueueItem {
  const source = restoredSource(record.source);
  const base = createJobState();
  return {
    id: record.id,
    file: null,
    name: record.name,
    size: 0,
    lastModified: record.createdAt,
    mimeType: '',
    kind: record.kind,
    addedAt: record.createdAt,
    probe: { status: 'pending' },
    selectedTrackId: null,
    recovered: true,
    source,
    job: {
      ...base,
      status: record.jobStatus,
      error: record.jobStatus === 'failed' ? (source.import.error?.message ?? null) : null,
    },
  };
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
    ...(record.source ? { source: restoredSource(record.source) } : {}),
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
