import { describe, expect, it } from 'vitest';
import { createFakeStorage } from '../../../tests/helpers/opfs';
import { ImportError } from './errors';
import {
  BlobSink,
  IMPORT_DIRECTORY,
  listStoredImports,
  readStoredImport,
  removeStoredImport,
  syncHandleSink,
  type SyncAccessHandleLike,
} from './storage';

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected an error');
}

async function contents(blob: Blob): Promise<number[]> {
  return [...new Uint8Array(await blob.arrayBuffer())];
}

async function storedHandle(itemId = 'item_a') {
  const storage = createFakeStorage();
  const folder = await storage.root.getDirectoryHandle(IMPORT_DIRECTORY, { create: true });
  const file = await folder.getFileHandle(itemId, { create: true });
  const handle = await file.createSyncAccessHandle!();
  return { storage, file, handle };
}

describe('syncHandleSink', () => {
  it('writes chunks in place and continues from where a truncation left off', async () => {
    const { storage, handle } = await storedHandle();
    const sink = syncHandleSink(handle);
    sink.write(bytes(1, 2, 3));
    sink.write(bytes(4, 5));
    expect(sink.size()).toBe(5);
    sink.truncate(2);
    sink.write(bytes(9));
    sink.flush();
    handle.close();

    expect([...storage.stored('item_a')!.data]).toEqual([1, 2, 9]);
    expect(storage.stored('item_a')!.flushes).toBe(1);
  });

  it('appends to what an earlier download stored', async () => {
    const { storage, handle } = await storedHandle();
    handle.write(bytes(7, 7), { at: 0 });
    const sink = syncHandleSink(handle);
    sink.write(bytes(8));
    expect([...storage.stored('item_a')!.data]).toEqual([7, 7, 8]);
  });

  it('completes short writes and reports a handle that stops accepting data', () => {
    const written: number[][] = [];
    let limit = 2;
    const handle: SyncAccessHandleLike = {
      write: (buffer, options) => {
        const accepted = Math.min(limit, buffer.byteLength);
        written.push([options?.at ?? -1, ...buffer.subarray(0, accepted)]);
        return accepted;
      },
      truncate: () => undefined,
      getSize: () => 0,
      flush: () => undefined,
      close: () => undefined,
    };
    const sink = syncHandleSink(handle);
    sink.write(bytes(1, 2, 3, 4, 5));
    expect(written).toEqual([
      [0, 1, 2],
      [2, 3, 4],
      [4, 5],
    ]);

    limit = 0;
    expect(thrown(() => sink.write(bytes(6)))).toMatchObject({ name: 'QuotaExceededError' });
  });

  it('surfaces a full disk as a quota error', async () => {
    const storage = createFakeStorage({ quota: 4 });
    const folder = await storage.root.getDirectoryHandle(IMPORT_DIRECTORY, { create: true });
    const handle = await (
      await folder.getFileHandle('item_b', { create: true })
    ).createSyncAccessHandle!();
    const sink = syncHandleSink(handle);
    sink.write(bytes(1, 2, 3));
    expect(thrown(() => sink.write(bytes(4, 5)))).toMatchObject({ name: 'QuotaExceededError' });
  });
});

describe('BlobSink', () => {
  it('collects chunks into one blob without changing them', async () => {
    const sink = new BlobSink();
    sink.write(bytes(1, 2));
    sink.write(bytes(3));
    expect(sink.size()).toBe(3);
    expect(await contents(sink.blob())).toEqual([1, 2, 3]);
  });

  it('combines buffered chunks into parts as it grows', async () => {
    const sink = new BlobSink(64 * 1024 * 1024);
    const chunk = new Uint8Array(1024 * 1024).fill(5);
    for (let index = 0; index < 20; index++) sink.write(chunk);
    const blob = sink.blob('video/mp4');
    expect(blob.size).toBe(20 * 1024 * 1024);
    expect(blob.type).toBe('video/mp4');
    const tail = new Uint8Array(await blob.slice(blob.size - 4).arrayBuffer());
    expect([...tail]).toEqual([5, 5, 5, 5]);
  });

  it('truncates to a resume point', async () => {
    const sink = new BlobSink();
    sink.write(bytes(1, 2, 3, 4));
    sink.flush();
    sink.write(bytes(5, 6));
    sink.truncate(3);
    sink.write(bytes(9));
    expect(await contents(sink.blob())).toEqual([1, 2, 3, 9]);
    sink.truncate(0);
    expect(sink.size()).toBe(0);
    expect(await contents(sink.blob())).toEqual([]);
  });

  it('refuses to hold more than its limit', () => {
    const sink = new BlobSink(4);
    sink.write(bytes(1, 2, 3));
    const error = thrown(() => sink.write(bytes(4, 5)));
    expect(error).toBeInstanceOf(ImportError);
    expect((error as ImportError).code).toBe('too-large');
    expect((error as ImportError).message).toContain('4 B');
    expect(sink.size()).toBe(3);
  });
});

describe('stored imports', () => {
  it('reads, lists, and removes stored downloads', async () => {
    const storage = createFakeStorage();
    expect(await readStoredImport(storage.root, 'item_a')).toBeNull();
    expect(await listStoredImports(storage.root)).toEqual([]);
    expect(await removeStoredImport(storage.root, 'item_a')).toBe(false);

    const { handle } = await storedHandleIn(storage, 'item_a', bytes(1, 2, 3));
    handle.close();
    await storedHandleIn(storage, 'item_b', bytes(4)).then(({ handle: other }) => other.close());
    const folder = await storage.root.getDirectoryHandle(IMPORT_DIRECTORY);
    await folder.getFileHandle('.probe', { create: true });
    await folder.getDirectoryHandle('nested', { create: true });

    const file = await readStoredImport(storage.root, 'item_a');
    expect(file?.size).toBe(3);
    const listed = await listStoredImports(storage.root);
    expect(listed.map((entry) => [entry.itemId, entry.size])).toEqual([
      ['item_a', 3],
      ['item_b', 1],
    ]);

    expect(await removeStoredImport(storage.root, 'item_a')).toBe(true);
    expect(storage.stored('item_a')).toBeUndefined();
    expect(storage.quota.used).toBe(1);
  });

  it('cannot remove a download that is still being written', async () => {
    const storage = createFakeStorage();
    const { handle } = await storedHandleIn(storage, 'item_a', bytes(1));
    await expect(removeStoredImport(storage.root, 'item_a')).rejects.toMatchObject({
      name: 'NoModificationAllowedError',
    });
    handle.close();
    expect(await removeStoredImport(storage.root, 'item_a')).toBe(true);
  });
});

async function storedHandleIn(
  storage: ReturnType<typeof createFakeStorage>,
  itemId: string,
  data: Uint8Array,
) {
  const folder = await storage.root.getDirectoryHandle(IMPORT_DIRECTORY, { create: true });
  const handle = await (
    await folder.getFileHandle(itemId, { create: true })
  ).createSyncAccessHandle!();
  handle.write(data, { at: 0 });
  return { handle };
}
