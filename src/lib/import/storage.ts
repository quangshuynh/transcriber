import { importError } from './errors';
import type { MediaSink } from './retrieve';

/**
 * Storage for downloaded media while it is needed: a file per queue item in the origin private
 * file system (OPFS), a disk-backed area private to this site, or memory where the browser does
 * not allow that. A stored file is read by the transcription pipeline in slices, so even very
 * long recordings never have to fit in memory at once.
 */

/** Folder in the origin private file system holding downloaded media. */
export const IMPORT_DIRECTORY = 'transcriber-imports';

/** The largest download kept in memory when the browser cannot save imports to disk (1 GB). */
export const MEMORY_IMPORT_LIMIT = 1_000_000_000;

/** Buffered chunks are combined into one Blob part once they add up to this many bytes. */
const BLOB_PART_BYTES = 16 * 1024 * 1024;

// The parts of the File System Access API imports use. Synchronous access handles exist only in
// dedicated workers, so these are declared here rather than taken from the DOM library.

export interface SyncAccessHandleLike {
  write(buffer: Uint8Array, options?: { at?: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}

export interface FileHandleLike {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<File>;
  /** Worker-only. */
  createSyncAccessHandle?(): Promise<SyncAccessHandleLike>;
}

export interface DirectoryHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values(): AsyncIterable<FileHandleLike | DirectoryHandleLike>;
}

/** A stored download, as listed for cleanup. */
export interface StoredImport {
  /** The queue item it belongs to (the file is named after it). */
  itemId: string;
  size: number;
  lastModified: number;
}

/** The root of the origin private file system, or null where the browser does not offer one. */
export async function privateDirectory(): Promise<DirectoryHandleLike | null> {
  try {
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (!storage || typeof storage.getDirectory !== 'function') return null;
    return (await storage.getDirectory()) as unknown as DirectoryHandleLike;
  } catch {
    // Private browsing modes and some embedded contexts refuse access.
    return null;
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'NotFoundError'
    : (error as { name?: unknown } | null)?.name === 'NotFoundError';
}

export async function importDirectory(
  root: DirectoryHandleLike,
  create: boolean,
): Promise<DirectoryHandleLike | null> {
  try {
    return await root.getDirectoryHandle(IMPORT_DIRECTORY, { create });
  } catch (error) {
    if (!create && isNotFound(error)) return null;
    throw error;
  }
}

/** True when imports may be stored (their folder exists); checked from any thread. */
export async function importFolderExists(): Promise<boolean> {
  const root = await privateDirectory();
  if (!root) return false;
  try {
    return (await importDirectory(root, false)) !== null;
  } catch {
    return false;
  }
}

/** The stored media of a queue item, or null if there is none. */
export async function readStoredImport(
  root: DirectoryHandleLike,
  itemId: string,
): Promise<File | null> {
  const directory = await importDirectory(root, false);
  if (!directory) return null;
  try {
    return await (await directory.getFileHandle(itemId)).getFile();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * Deletes the stored media of a queue item. Returns false when there was nothing to delete. Fails
 * while a download still writes to it (the browser keeps such a file locked).
 */
export async function removeStoredImport(
  root: DirectoryHandleLike,
  itemId: string,
): Promise<boolean> {
  const directory = await importDirectory(root, false);
  if (!directory) return false;
  try {
    await directory.removeEntry(itemId);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Every stored download, for removing the ones no queue item needs any more. */
export async function listStoredImports(root: DirectoryHandleLike): Promise<StoredImport[]> {
  const directory = await importDirectory(root, false);
  if (!directory) return [];
  const stored: StoredImport[] = [];
  for await (const entry of directory.values()) {
    // Only item files; the worker's storage check uses a hidden ".probe" file.
    if (entry.kind !== 'file' || entry.name.startsWith('.')) continue;
    try {
      const file = await entry.getFile();
      stored.push({ itemId: entry.name, size: file.size, lastModified: file.lastModified });
    } catch {
      // Removed or locked meanwhile; it is listed again next time.
    }
  }
  return stored;
}

/**
 * Writes a download in place into a file in the origin private file system, through a
 * synchronous access handle (worker-only). Each write lands directly on disk at its offset, so
 * memory use does not grow with the size of the download, and a flushed partial download
 * survives a reload to be continued.
 */
export function syncHandleSink(handle: SyncAccessHandleLike): MediaSink {
  let position = handle.getSize();
  return {
    size: () => handle.getSize(),
    write(chunk) {
      let done = 0;
      while (done < chunk.byteLength) {
        const written = handle.write(chunk.subarray(done), { at: position });
        if (written <= 0) {
          throw new DOMException('No more data could be written.', 'QuotaExceededError');
        }
        done += written;
        position += written;
      }
    },
    truncate(size) {
      handle.truncate(size);
      position = size;
    },
    flush: () => handle.flush(),
  };
}

/**
 * Keeps a download in memory, for browsers that cannot save it to disk. Incoming chunks are
 * combined into Blob parts every 16 MB, so at most that much is held as separate arrays; the
 * browser manages the parts (some browsers page large Blobs to disk). Downloads larger than the
 * limit are refused rather than risking the tab running out of memory.
 */
export class BlobSink implements MediaSink {
  private parts: Blob[] = [];
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  private stored = 0;
  readonly limit: number;

  constructor(limit: number = MEMORY_IMPORT_LIMIT) {
    this.limit = limit;
  }

  size(): number {
    return this.stored;
  }

  write(chunk: Uint8Array): void {
    if (this.stored + chunk.byteLength > this.limit) {
      throw importError('too-large', { limitBytes: this.limit });
    }
    this.buffered.push(chunk);
    this.bufferedBytes += chunk.byteLength;
    this.stored += chunk.byteLength;
    if (this.bufferedBytes >= BLOB_PART_BYTES) this.combine();
  }

  truncate(size: number): void {
    if (size >= this.stored) return;
    const kept = size > 0 ? [this.blob().slice(0, size)] : [];
    this.parts = kept;
    this.buffered = [];
    this.bufferedBytes = 0;
    this.stored = size;
  }

  flush(): void {
    this.combine();
  }

  /** Everything stored, as one Blob. The stored parts are referenced, not copied. */
  blob(type = ''): Blob {
    this.combine();
    return new Blob(this.parts, { type });
  }

  private combine(): void {
    if (this.buffered.length === 0) return;
    this.parts.push(new Blob(this.buffered as BlobPart[]));
    this.buffered = [];
    this.bufferedBytes = 0;
  }
}
