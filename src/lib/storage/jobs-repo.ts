import type { TranscriptSegment } from '../transcript/types';
import type { Db, ImportRecord, JobRecord, SegmentRecord } from './db';

/** Fields of a job record that change at every checkpoint. */
export type Checkpoint = Pick<
  JobRecord,
  | 'status'
  | 'processedSec'
  | 'contextTokens'
  | 'detectedLanguage'
  | 'gaps'
  | 'silentRanges'
  | 'windowsDone'
  | 'activeMs'
  | 'completedAt'
>;

function segmentRange(jobId: string): IDBKeyRange {
  return IDBKeyRange.bound([jobId, -Infinity, ''], [jobId, Infinity, '￿']);
}

function toRecord(jobId: string, segment: TranscriptSegment): SegmentRecord {
  return { ...segment, jobId };
}

function fromRecord(record: SegmentRecord): TranscriptSegment {
  const { jobId: _jobId, ...segment } = record;
  return segment;
}

export async function saveJob(db: Db, record: JobRecord): Promise<void> {
  await db.put('jobs', record);
}

/**
 * Changes a stored job in one transaction: the record is read and written together, so the
 * queue (saving positions) and a job's own progress never undo each other's changes. Nothing
 * is written when the job is not stored or `update` returns undefined.
 */
export async function updateJob(
  db: Db,
  jobId: string,
  update: (record: JobRecord) => JobRecord | undefined,
): Promise<JobRecord | undefined> {
  const tx = db.transaction('jobs', 'readwrite');
  const existing = await tx.store.get(jobId);
  const next = existing ? update(existing) : undefined;
  if (next) await tx.store.put(next);
  await tx.done;
  return next;
}

/** Stores `record` if the job is not stored yet; otherwise applies `update` to the stored one. */
export async function upsertJob(
  db: Db,
  record: JobRecord,
  update: (existing: JobRecord) => JobRecord,
): Promise<void> {
  const tx = db.transaction('jobs', 'readwrite');
  const existing = await tx.store.get(record.id);
  await tx.store.put(existing ? update(existing) : record);
  await tx.done;
}

/**
 * Stores a window's new segments and the job's new checkpoint in one transaction. Either both
 * are written or neither is, so a crash between windows can never leave segments without the
 * matching position (which would duplicate them on resume) or the reverse (which would lose
 * them).
 */
export async function saveWindow(
  db: Db,
  jobId: string,
  segments: readonly TranscriptSegment[],
  checkpoint: Partial<Checkpoint>,
): Promise<void> {
  const tx = db.transaction(['jobs', 'segments'], 'readwrite');
  const jobs = tx.objectStore('jobs');
  const store = tx.objectStore('segments');
  const existing = await jobs.get(jobId);
  if (!existing) {
    tx.abort();
    // The aborted transaction's completion promise rejects; it is expected here.
    await tx.done.catch(() => undefined);
    throw new Error('The job to update is no longer stored.');
  }
  for (const segment of segments) await store.put(toRecord(jobId, segment));
  await jobs.put({ ...existing, ...checkpoint, updatedAt: Date.now() });
  await tx.done;
}

/** Replaces every segment of a job (used after an edit or when a range is retried). */
export async function replaceSegments(
  db: Db,
  jobId: string,
  segments: readonly TranscriptSegment[],
): Promise<void> {
  const tx = db.transaction('segments', 'readwrite');
  await tx.store.delete(segmentRange(jobId));
  for (const segment of segments) await tx.store.put(toRecord(jobId, segment));
  await tx.done;
}

export async function loadJobs(db: Db): Promise<JobRecord[]> {
  const jobs = await db.getAllFromIndex('jobs', 'byUpdated');
  return jobs.reverse();
}

export async function loadJob(db: Db, jobId: string): Promise<JobRecord | undefined> {
  return db.get('jobs', jobId);
}

/** Segments of a job in time order. */
export async function loadSegments(db: Db, jobId: string): Promise<TranscriptSegment[]> {
  const records = await db.getAll('segments', segmentRange(jobId));
  return records.map(fromRecord);
}

export async function deleteJob(db: Db, jobId: string): Promise<void> {
  const tx = db.transaction(['jobs', 'segments', 'documents'], 'readwrite');
  await tx.objectStore('segments').delete(segmentRange(jobId));
  await tx.objectStore('documents').delete(jobId);
  await tx.objectStore('jobs').delete(jobId);
  await tx.done;
}

/**
 * Discards a job's transcript, edits, and progress in one transaction, keeping the file's
 * identity and place in the queue, so it waits to be transcribed again from the start.
 */
export async function resetJob(db: Db, jobId: string): Promise<void> {
  const tx = db.transaction(['jobs', 'segments', 'documents'], 'readwrite');
  const jobs = tx.objectStore('jobs');
  const existing = await jobs.get(jobId);
  if (existing) {
    await tx.objectStore('segments').delete(segmentRange(jobId));
    await tx.objectStore('documents').delete(jobId);
    await jobs.put({
      ...existing,
      status: 'waiting',
      settings: null,
      device: null,
      processedSec: 0,
      contextTokens: [],
      detectedLanguage: null,
      gaps: [],
      silentRanges: [],
      windowsDone: 0,
      activeMs: 0,
      completedAt: null,
      updatedAt: Date.now(),
    });
  }
  await tx.done;
}

export async function clearHistory(db: Db): Promise<void> {
  const tx = db.transaction(['jobs', 'segments', 'documents', 'imports'], 'readwrite');
  await tx.objectStore('segments').clear();
  await tx.objectStore('documents').clear();
  await tx.objectStore('jobs').clear();
  await tx.objectStore('imports').clear();
  await tx.done;
}

export async function loadImports(db: Db): Promise<ImportRecord[]> {
  return db.getAll('imports');
}

export async function saveImport(db: Db, record: ImportRecord): Promise<void> {
  await db.put('imports', record);
}

export async function deleteImport(db: Db, itemId: string): Promise<void> {
  await db.delete('imports', itemId);
}

export async function saveEdits(
  db: Db,
  jobId: string,
  edits: Readonly<Record<string, string>>,
): Promise<void> {
  if (Object.keys(edits).length === 0) {
    await db.delete('documents', jobId);
    return;
  }
  await db.put('documents', { jobId, edits: { ...edits }, updatedAt: Date.now() });
}

export async function loadEdits(db: Db, jobId: string): Promise<Record<string, string>> {
  return (await db.get('documents', jobId))?.edits ?? {};
}

/**
 * Jobs that were running when the page closed. They are marked "interrupted" so the interface
 * can offer to resume them.
 */
export async function markInterruptedJobs(
  db: Db,
  openElsewhere: ReadonlySet<string> = new Set(),
): Promise<JobRecord[]> {
  const interrupted: JobRecord[] = [];
  const tx = db.transaction('jobs', 'readwrite');
  for (const record of await tx.store.getAll()) {
    // Jobs open in another tab may still be running there.
    if (openElsewhere.has(record.id)) continue;
    if (record.status === 'running' || record.status === 'queued') {
      const updated: JobRecord = { ...record, status: 'interrupted' };
      await tx.store.put(updated);
      interrupted.push(updated);
    }
  }
  await tx.done;
  return interrupted;
}
