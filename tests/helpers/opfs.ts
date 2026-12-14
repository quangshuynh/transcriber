import type {
  DirectoryHandleLike,
  FileHandleLike,
  SyncAccessHandleLike,
} from '../../src/lib/import/storage';

/**
 * An in-memory origin private file system for tests: directories, files, synchronous access
 * handles with the browser's exclusive lock (a file with an open handle cannot be opened again or
 * deleted), and a storage quota.
 */

function domError(name: string, message: string): DOMException {
  return new DOMException(message, name);
}

export class FakeQuota {
  used = 0;
  limit: number;

  constructor(limit = Number.POSITIVE_INFINITY) {
    this.limit = limit;
  }

  use(bytes: number): void {
    if (bytes > 0 && this.used + bytes > this.limit) {
      throw domError('QuotaExceededError', 'The quota has been exceeded.');
    }
    this.used += bytes;
  }

  release(bytes: number): void {
    this.used = Math.max(0, this.used - bytes);
  }
}

export class FakeFile implements FileHandleLike {
  readonly kind = 'file' as const;
  readonly name: string;
  data = new Uint8Array(0);
  lastModified = Date.now();
  locked = false;
  flushes = 0;
  createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
  private readonly quota: FakeQuota;

  constructor(name: string, quota: FakeQuota, syncHandles: boolean) {
    this.name = name;
    this.quota = quota;
    if (syncHandles) this.createSyncAccessHandle = async () => this.open();
  }

  async getFile(): Promise<File> {
    return new File([this.data.slice()], this.name, { lastModified: this.lastModified });
  }

  private resize(size: number): void {
    const growth = size - this.data.byteLength;
    if (growth > 0) this.quota.use(growth);
    else this.quota.release(-growth);
    const next = new Uint8Array(size);
    next.set(this.data.subarray(0, Math.min(size, this.data.byteLength)));
    this.data = next;
    this.lastModified = Date.now();
  }

  private open(): SyncAccessHandleLike {
    if (this.locked) {
      throw domError('NoModificationAllowedError', 'The file is open in another access handle.');
    }
    this.locked = true;
    let open = true;
    const check = () => {
      if (!open) throw domError('InvalidStateError', 'The access handle is closed.');
    };
    return {
      write: (buffer, options = {}) => {
        check();
        const at = options.at ?? this.data.byteLength;
        const end = at + buffer.byteLength;
        if (end > this.data.byteLength) this.resize(end);
        this.data.set(buffer, at);
        this.lastModified = Date.now();
        return buffer.byteLength;
      },
      truncate: (size) => {
        check();
        this.resize(size);
      },
      getSize: () => {
        check();
        return this.data.byteLength;
      },
      flush: () => {
        check();
        this.flushes++;
      },
      close: () => {
        if (!open) return;
        open = false;
        this.locked = false;
      },
    };
  }
}

export class FakeDirectory implements DirectoryHandleLike {
  readonly kind = 'directory' as const;
  readonly name: string;
  readonly entries = new Map<string, FakeFile | FakeDirectory>();
  private readonly quota: FakeQuota;
  private readonly syncHandles: boolean;

  constructor(name: string, quota: FakeQuota, syncHandles: boolean) {
    this.name = name;
    this.quota = quota;
    this.syncHandles = syncHandles;
  }

  async getDirectoryHandle(name: string, options: { create?: boolean } = {}) {
    const existing = this.entries.get(name);
    if (existing instanceof FakeDirectory) return existing;
    if (existing) throw domError('TypeMismatchError', `${name} is a file.`);
    if (!options.create) throw domError('NotFoundError', `${name} was not found.`);
    const directory = new FakeDirectory(name, this.quota, this.syncHandles);
    this.entries.set(name, directory);
    return directory;
  }

  async getFileHandle(name: string, options: { create?: boolean } = {}) {
    const existing = this.entries.get(name);
    if (existing instanceof FakeFile) return existing;
    if (existing) throw domError('TypeMismatchError', `${name} is a directory.`);
    if (!options.create) throw domError('NotFoundError', `${name} was not found.`);
    const file = new FakeFile(name, this.quota, this.syncHandles);
    this.entries.set(name, file);
    return file;
  }

  async removeEntry(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) throw domError('NotFoundError', `${name} was not found.`);
    if (entry instanceof FakeFile) {
      if (entry.locked) throw domError('NoModificationAllowedError', `${name} is locked.`);
      this.quota.release(entry.data.byteLength);
    }
    this.entries.delete(name);
  }

  async *values(): AsyncGenerator<FakeFile | FakeDirectory> {
    for (const entry of [...this.entries.values()]) yield entry;
  }
}

export interface FakeStorage {
  root: FakeDirectory;
  quota: FakeQuota;
  estimate: () => Promise<{ quota: number; usage: number }>;
  /** The stored file of an import, if any. */
  stored: (itemId: string) => FakeFile | undefined;
}

export function createFakeStorage(
  options: { quota?: number; syncHandles?: boolean } = {},
): FakeStorage {
  const quota = new FakeQuota(options.quota);
  const root = new FakeDirectory('', quota, options.syncHandles ?? true);
  return {
    root,
    quota,
    estimate: async () => ({ quota: quota.limit, usage: quota.used }),
    stored: (itemId) => {
      const folder = root.entries.get('transcriber-imports');
      const entry = folder instanceof FakeDirectory ? folder.entries.get(itemId) : undefined;
      return entry instanceof FakeFile ? entry : undefined;
    },
  };
}
