import { createCompanionClient, type CompanionAccess } from '../companion/client';
import { companionHandlers, parseCompanionAccess } from '../companion/handlers';
import { retrieveThroughCompanion } from '../companion/retrieve';
import { isRecord } from '../workers/protocol';
import type { Handler, HandlerContext } from '../workers/server';
import { ImportError, describeImportError, importError } from './errors';
import { retrieveMedia, type MediaSink, type ResumeInfo, type RetrievalHooks } from './retrieve';
import {
  BlobSink,
  MEMORY_IMPORT_LIMIT,
  importDirectory,
  listStoredImports,
  readStoredImport,
  removeStoredImport,
  syncHandleSink,
  type DirectoryHandleLike,
  type StoredImport,
} from './storage';
import type { ImportErrorInfo, ImportProgress, RemoteMediaMetadata } from './types';

/**
 * The import worker's requests. Downloads run in a dedicated worker because only there can a
 * file in the origin private file system be written synchronously, in place; it also keeps the
 * page responsive. Requests:
 *
 * - `download`: retrieves a link into storage and answers with the stored file, or with the
 *   failure explained (never by throwing, so the explanation survives the trip to the page);
 *   emits `response` and throttled `progress` events while it runs, and `stage` events while the
 *   companion works on it.
 * - `cancel` / `remove`: stop a download and answer once its file is closed; `remove` then
 *   deletes what was stored.
 * - `list`: stored downloads, for cleanup. `open`: a finished download's stored file, to attach
 *   it again after a reload. `capabilities`: whether downloads go to disk.
 * - `companion-…`: connecting to the companion; see lib/companion/handlers.ts.
 */

export interface DownloadJob {
  /** The queue item; its stored file is named after it. */
  itemId: string;
  url: string;
  host: string;
  allowPrivateNetwork: boolean;
  /** Continue from what is stored, if the server shows it is the same file. */
  resume: ResumeInfo | null;
  /** Retrieve through the companion, which is connected this way, instead of directly. */
  companion?: CompanionAccess | null;
}

/** Where a download is kept: on disk (origin private file system) or in memory. */
export type StorageKind = 'opfs' | 'memory';

export type DownloadResult =
  | {
      outcome: 'stored';
      storage: StorageKind;
      /** The stored media; for disk storage, a file backed by disk, not memory. */
      file: Blob;
      metadata: RemoteMediaMetadata;
      bytes: number;
      resumedFrom: number;
    }
  | {
      outcome: 'failed';
      storage: StorageKind;
      error: ImportErrorInfo;
      /** Bytes kept for continuing later (0 when nothing usable is stored). */
      storedBytes: number;
    };

export interface DownloadResponseEvent {
  metadata: RemoteMediaMetadata;
  resumedFrom: number;
  storage: StorageKind;
}

export interface ImportCapabilities {
  /** Downloads are written to disk; otherwise they are kept in memory, up to the limit. */
  disk: boolean;
  memoryLimitBytes: number;
}

export interface ImportHandlerDeps {
  /** The origin private file system's root; null where the browser does not offer one. */
  getDirectory: () => Promise<DirectoryHandleLike | null>;
  /** Storage quota and usage, to refuse a download that cannot fit before it starts. */
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
  fetch?: typeof fetch;
  now?: () => number;
  /** Minimum time between progress events. */
  progressIntervalMs?: number;
  /** Time between two looks at how far the companion is. */
  companionPollMs?: number;
}

const PROBE_FILE = '.probe';
/** Item ids name files, so only plain characters are accepted. */
const ITEM_ID = /^[A-Za-z0-9_-]{1,100}$/;

function parseItemId(payload: unknown): string {
  const itemId = isRecord(payload) ? payload.itemId : undefined;
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) throw new TypeError('Invalid item id.');
  return itemId;
}

function optionalString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function parseResume(value: unknown): ResumeInfo | null {
  if (value === null || value === undefined) return null;
  if (
    !isRecord(value) ||
    !(
      value.totalBytes === null ||
      (typeof value.totalBytes === 'number' && value.totalBytes >= 0)
    ) ||
    !optionalString(value.lastModified) ||
    !optionalString(value.container)
  ) {
    throw new TypeError('Invalid resume details.');
  }
  return {
    totalBytes: value.totalBytes,
    lastModified: value.lastModified,
    container: value.container,
  };
}

export function parseDownloadJob(payload: unknown): DownloadJob {
  const itemId = parseItemId(payload);
  const record = payload as Record<string, unknown>;
  if (typeof record.url !== 'string' || typeof record.host !== 'string') {
    throw new TypeError('Invalid download request.');
  }
  return {
    itemId,
    url: record.url,
    host: record.host,
    allowPrivateNetwork: record.allowPrivateNetwork === true,
    resume: parseResume(record.resume),
    companion: parseCompanionAccess(record.companion),
  };
}

function isQuotaError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'QuotaExceededError';
}

interface Target {
  storage: StorageKind;
  sink: MediaSink;
  /** Closes the stored file and returns it. */
  finish(): Promise<Blob>;
  close(): void;
}

interface ActiveDownload {
  controller: AbortController;
  done: Promise<void>;
}

export function createImportHandlers(deps: ImportHandlerDeps): Record<string, Handler> {
  const now = deps.now ?? (() => performance.now());
  const interval = deps.progressIntervalMs ?? 200;
  const active = new Map<string, ActiveDownload>();
  // Partial in-memory downloads, kept so a retry in this session can continue them.
  const memory = new Map<string, BlobSink>();
  let diskCheck: Promise<boolean> | null = null;

  const folder = async (create: boolean): Promise<DirectoryHandleLike | null> => {
    const root = await deps.getDirectory();
    return root ? importDirectory(root, create) : null;
  };

  /** Whether downloads can be written to disk here, found out by trying once. */
  const diskAvailable = (): Promise<boolean> => {
    diskCheck ??= (async () => {
      try {
        const directory = await folder(true);
        if (!directory) return false;
        const probe = await directory.getFileHandle(PROBE_FILE, { create: true });
        if (typeof probe.createSyncAccessHandle !== 'function') return false;
        (await probe.createSyncAccessHandle()).close();
        await directory.removeEntry(PROBE_FILE).catch(() => undefined);
        return true;
      } catch {
        return false;
      }
    })();
    return diskCheck;
  };

  const openTarget = async (itemId: string): Promise<Target> => {
    if (await diskAvailable()) {
      let handle;
      let fileHandle;
      try {
        const directory = await folder(true);
        fileHandle = await directory!.getFileHandle(itemId, { create: true });
        handle = await fileHandle.createSyncAccessHandle!();
      } catch (error) {
        throw importError(isQuotaError(error) ? 'storage-full' : 'storage-unavailable');
      }
      const opened = handle;
      const file = fileHandle;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        opened.close();
      };
      return {
        storage: 'opfs',
        sink: syncHandleSink(opened),
        close,
        finish: async () => {
          close();
          return file.getFile();
        },
      };
    }
    const sink = memory.get(itemId) ?? new BlobSink(MEMORY_IMPORT_LIMIT);
    memory.set(itemId, sink);
    return {
      storage: 'memory',
      sink,
      close: () => undefined,
      finish: async () => {
        memory.delete(itemId);
        return sink.blob();
      },
    };
  };

  /** Refuses a download that the browser's storage quota cannot hold. */
  const ensureSpace = async (totalBytes: number | null, resumedFrom: number) => {
    if (totalBytes === null || !deps.estimate) return;
    let estimate: { quota?: number; usage?: number };
    try {
      estimate = await deps.estimate();
    } catch {
      return;
    }
    const { quota, usage } = estimate;
    if (typeof quota !== 'number' || typeof usage !== 'number') return;
    const needed = totalBytes - resumedFrom;
    const available = Math.max(0, quota - usage);
    if (available < needed) {
      throw importError('storage-full', { totalBytes, availableBytes: available });
    }
  };

  const download = async (payload: unknown, context: HandlerContext): Promise<DownloadResult> => {
    const job = parseDownloadJob(payload);
    if (active.has(job.itemId)) throw new Error('This item is already being downloaded.');
    const controller = new AbortController();
    const abort = () => controller.abort();
    context.signal.addEventListener('abort', abort);
    let settle: () => void = () => undefined;
    active.set(job.itemId, {
      controller,
      done: new Promise<void>((resolve) => {
        settle = resolve;
      }),
    });
    let target: Target | null = null;
    try {
      target = await openTarget(job.itemId);
      const storage = target.storage;
      let lastProgress = -Infinity;
      const hooks: RetrievalHooks = {
        signal: controller.signal,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        onResponse: async (metadata, resumedFrom) => {
          if (storage === 'opfs') await ensureSpace(metadata.totalBytes, resumedFrom);
          const event: DownloadResponseEvent = { metadata, resumedFrom, storage };
          context.emit('response', event);
        },
        onProgress: (progress: ImportProgress) => {
          const time = now();
          if (time - lastProgress < interval) return;
          lastProgress = time;
          context.emit('progress', progress);
        },
      };
      const { itemId, url, host, resume, companion } = job;
      const maxBytes = storage === 'memory' ? MEMORY_IMPORT_LIMIT : null;
      const result = companion
        ? await retrieveThroughCompanion(
            { itemId, url, host, access: companion, resume, maxBytes },
            target.sink,
            {
              ...hooks,
              onStage: (stage) => context.emit('stage', stage),
              ...(deps.companionPollMs ? { pollIntervalMs: deps.companionPollMs } : {}),
            },
          )
        : await retrieveMedia(
            { url, host, allowPrivateNetwork: job.allowPrivateNetwork, resume, maxBytes },
            target.sink,
            hooks,
          );
      const file = await target.finish();
      const final: ImportProgress = { receivedBytes: result.bytes, totalBytes: result.bytes };
      context.emit('progress', final);
      return {
        outcome: 'stored',
        storage,
        file,
        metadata: result.metadata,
        bytes: result.bytes,
        resumedFrom: result.resumedFrom,
      };
    } catch (error) {
      const info =
        error instanceof ImportError
          ? error.info
          : describeImportError(isQuotaError(error) ? 'storage-full' : 'unknown');
      let storedBytes = 0;
      try {
        storedBytes = target ? await target.sink.size() : 0;
      } catch {
        // The file is gone or unreadable: nothing to continue from.
      }
      return { outcome: 'failed', storage: target?.storage ?? 'opfs', error: info, storedBytes };
    } finally {
      target?.close();
      active.delete(job.itemId);
      context.signal.removeEventListener('abort', abort);
      settle();
    }
  };

  /** Stops a download and waits until its file is closed. */
  const stop = async (itemId: string): Promise<boolean> => {
    const running = active.get(itemId);
    if (!running) return false;
    running.controller.abort();
    await running.done;
    return true;
  };

  return {
    download,
    cancel: async (payload) => ({ cancelled: await stop(parseItemId(payload)) }),
    remove: async (payload) => {
      const itemId = parseItemId(payload);
      const access = parseCompanionAccess((payload as Record<string, unknown>).companion);
      // A retrieval that is stopped tells the companion by itself.
      if (!(await stop(itemId)) && access) {
        await createCompanionClient({ ...access, ...(deps.fetch ? { fetch: deps.fetch } : {}) })
          .deleteImport(itemId, { timeoutMs: 3000 })
          .catch(() => undefined);
      }
      memory.delete(itemId);
      const root = await deps.getDirectory();
      const removed = root ? await removeStoredImport(root, itemId) : false;
      return { removed };
    },
    /** The stored media of an item whose download finished, or null if none is stored. */
    open: async (payload): Promise<File | null> => {
      const itemId = parseItemId(payload);
      if (active.has(itemId)) return null;
      const root = await deps.getDirectory();
      return root ? readStoredImport(root, itemId) : null;
    },
    list: async (): Promise<StoredImport[]> => {
      const root = await deps.getDirectory();
      if (!root) return [];
      const stored = await listStoredImports(root);
      return stored.filter((entry) => !active.has(entry.itemId) && ITEM_ID.test(entry.itemId));
    },
    capabilities: async (): Promise<ImportCapabilities> => ({
      disk: await diskAvailable(),
      memoryLimitBytes: MEMORY_IMPORT_LIMIT,
    }),
    ...companionHandlers(deps.fetch),
  };
}
