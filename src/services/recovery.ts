import { announce } from '../lib/announcer';
import { fileKey } from '../lib/jobs/queue';
import { compareIdentity } from '../lib/storage/fingerprint';
import { loadJob } from '../lib/storage/jobs-repo';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { fileFromHandle, pickFile } from './file-access';
import { getDb } from './persistence';

export interface ReattachResult {
  /** Restored jobs that got their file back. */
  attached: QueueItem[];
  /** Files that belong to no restored job: they are new files for the queue. */
  unmatched: File[];
  /** Files that look like a restored job's original but whose contents differ. */
  mismatched: File[];
}

/**
 * Gives restored jobs their files back when the user adds the originals again (by dropping or
 * choosing them), instead of adding them to the queue a second time. A file matches a job by
 * name, size, and modification time, and is verified by its content fingerprint first.
 */
export async function reattachFiles(
  files: readonly File[],
  handles: ReadonlyMap<File, FileSystemFileHandle> = new Map(),
): Promise<ReattachResult> {
  const result: ReattachResult = { attached: [], unmatched: [], mismatched: [] };
  const db = await getDb();
  for (const file of files) {
    const item = useAppStore
      .getState()
      .items.find((candidate) => candidate.file === null && fileKey(candidate) === fileKey(file));
    if (!item) {
      result.unmatched.push(file);
      continue;
    }
    const record = db ? await loadJob(db, item.id) : undefined;
    const mismatch = record ? await compareIdentity(record.file, file) : null;
    if (mismatch) {
      result.mismatched.push(file);
      continue;
    }
    useAppStore.getState().attachFile(item.id, file, handles.get(file));
    useAppStore.getState().updateJob(item.id, (job) => ({ ...job, error: null }));
    const attached = useAppStore.getState().items.find((candidate) => candidate.id === item.id);
    if (attached) result.attached.push(attached);
  }
  return result;
}

/**
 * Makes sure a job has its media file. Recovered jobs only have the file's identity, so the
 * user reselects the original (or a remembered handle is reopened) and it is verified by size
 * and content fingerprint before work continues. Returns false if no matching file was given.
 */
export async function ensureFile(item: QueueItem): Promise<boolean> {
  if (item.file) return true;
  const name = sanitizeDisplayName(item.name);
  let file: File | null = null;
  let handle: FileSystemFileHandle | undefined;
  if (item.fileHandle) {
    file = await fileFromHandle(item.fileHandle);
    if (file) handle = item.fileHandle;
  }
  if (!file) {
    announce(`Select the original file, ${name}, to continue.`);
    file = await pickFile();
  }
  if (!file) return false;

  const db = await getDb();
  const record = db ? await loadJob(db, item.id) : undefined;
  const mismatch = record
    ? await compareIdentity(record.file, file)
    : file.size === item.size
      ? null
      : 'size';
  if (mismatch) {
    const message =
      mismatch === 'size'
        ? `That file is a different size from ${name}, so it is not the same recording.`
        : `That file's contents differ from ${name}, so it is not the same recording.`;
    useAppStore.getState().updateJob(item.id, (job) => ({ ...job, error: message }));
    announce(message, 'assertive');
    return false;
  }
  useAppStore.getState().attachFile(item.id, file, handle);
  useAppStore.getState().updateJob(item.id, (job) => ({ ...job, error: null, note: null }));
  return true;
}
