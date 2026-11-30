import { announce } from '../lib/announcer';
import { compareIdentity } from '../lib/storage/fingerprint';
import { loadJob } from '../lib/storage/jobs-repo';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import { fileFromHandle, pickFile } from './file-access';
import { getDb } from './persistence';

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
