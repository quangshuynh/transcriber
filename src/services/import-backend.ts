import {
  type DownloadJob,
  type DownloadResponseEvent,
  type DownloadResult,
  type ImportCapabilities,
} from '../lib/import/download-handlers';
import { isImportErrorInfo } from '../lib/import/errors';
import type { StoredImport } from '../lib/import/storage';
import type { ImportProgress, RemoteMediaMetadata } from '../lib/import/types';
import { WorkerClient, type WorkerLike } from '../lib/workers/client';
import { isRecord } from '../lib/workers/protocol';
import type { Handler } from '../lib/workers/server';

export interface DownloadHooks {
  onResponse?: (event: DownloadResponseEvent) => void;
  onProgress?: (progress: ImportProgress) => void;
}

/** Runs downloads and manages their stored files; see download-handlers.ts. */
export interface ImportBackend {
  capabilities(): Promise<ImportCapabilities>;
  /** Resolves with the stored file or the failure; rejects only if the backend itself failed. */
  download(job: DownloadJob, hooks?: DownloadHooks): Promise<DownloadResult>;
  /** Stops a download; resolves once its file is closed. */
  cancel(itemId: string): Promise<void>;
  /** Stops a download if one runs, then deletes what is stored for the item. */
  remove(itemId: string): Promise<void>;
  list(): Promise<StoredImport[]>;
  /** The stored media of a finished download, or null when none is stored. */
  open(itemId: string): Promise<File | null>;
}

function parseOpened(value: unknown, itemId: string): File | null {
  if (value instanceof File) return value;
  if (value instanceof Blob) return new File([value], itemId);
  if (value === null) return null;
  throw new Error('The import worker returned an unexpected file.');
}

export function createImportWorker(): Worker {
  return new Worker(new URL('../workers/import.worker.ts', import.meta.url), {
    type: 'module',
    name: 'transcriber-import',
  });
}

function isOptionalString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isOptionalCount(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isStorageKind(value: unknown): value is 'opfs' | 'memory' {
  return value === 'opfs' || value === 'memory';
}

export function isRemoteMediaMetadata(value: unknown): value is RemoteMediaMetadata {
  return (
    isRecord(value) &&
    typeof value.filename === 'string' &&
    isOptionalString(value.contentType) &&
    isOptionalCount(value.totalBytes) &&
    isOptionalString(value.lastModified) &&
    isOptionalString(value.finalDisplayUrl) &&
    isOptionalString(value.container)
  );
}

function isProgress(value: unknown): value is ImportProgress {
  return isRecord(value) && isCount(value.receivedBytes) && isOptionalCount(value.totalBytes);
}

function isResponseEvent(value: unknown): value is DownloadResponseEvent {
  return (
    isRecord(value) &&
    isRemoteMediaMetadata(value.metadata) &&
    isCount(value.resumedFrom) &&
    isStorageKind(value.storage)
  );
}

/** Checks a download result received from the worker. */
export function parseDownloadResult(value: unknown): DownloadResult {
  if (isRecord(value) && isStorageKind(value.storage)) {
    if (
      value.outcome === 'stored' &&
      value.file instanceof Blob &&
      isRemoteMediaMetadata(value.metadata) &&
      isCount(value.bytes) &&
      isCount(value.resumedFrom)
    ) {
      return {
        outcome: 'stored',
        storage: value.storage,
        file: value.file,
        metadata: value.metadata,
        bytes: value.bytes,
        resumedFrom: value.resumedFrom,
      };
    }
    if (
      value.outcome === 'failed' &&
      isImportErrorInfo(value.error) &&
      isCount(value.storedBytes)
    ) {
      return {
        outcome: 'failed',
        storage: value.storage,
        error: value.error,
        storedBytes: value.storedBytes,
      };
    }
  }
  throw new Error('The import worker returned an unexpected result.');
}

function parseCapabilities(value: unknown): ImportCapabilities {
  if (isRecord(value) && typeof value.disk === 'boolean' && isCount(value.memoryLimitBytes)) {
    return { disk: value.disk, memoryLimitBytes: value.memoryLimitBytes };
  }
  throw new Error('The import worker returned unexpected capabilities.');
}

function parseStoredImports(value: unknown): StoredImport[] {
  if (!Array.isArray(value)) throw new Error('The import worker returned an unexpected list.');
  return value.filter(
    (entry): entry is StoredImport =>
      isRecord(entry) &&
      typeof entry.itemId === 'string' &&
      isCount(entry.size) &&
      isCount(entry.lastModified),
  );
}

function routeEvent(type: string, payload: unknown, hooks: DownloadHooks): void {
  if (type === 'response' && isResponseEvent(payload)) hooks.onResponse?.(payload);
  else if (type === 'progress' && isProgress(payload)) hooks.onProgress?.(payload);
}

/** Downloads in the import worker, started on first use and restarted if it stops. */
export function createWorkerImportBackend(
  createWorker: () => WorkerLike = createImportWorker,
): ImportBackend {
  let client: WorkerClient | null = null;
  const worker = () => {
    if (!client || client.isTerminated) client = new WorkerClient(createWorker());
    return client;
  };
  return {
    capabilities: async () =>
      parseCapabilities(await worker().request('capabilities', null, { timeoutMs: 30_000 })),
    download: async (job, hooks = {}) =>
      parseDownloadResult(
        await worker().request('download', job, {
          onEvent: (event) => routeEvent(event.type, event.payload, hooks),
        }),
      ),
    cancel: async (itemId) => {
      await worker().request('cancel', { itemId }, { timeoutMs: 30_000 });
    },
    remove: async (itemId) => {
      await worker().request('remove', { itemId }, { timeoutMs: 30_000 });
    },
    list: async () =>
      parseStoredImports(await worker().request('list', null, { timeoutMs: 30_000 })),
    open: async (itemId) =>
      parseOpened(await worker().request('open', { itemId }, { timeoutMs: 30_000 }), itemId),
  };
}

/**
 * Runs the import handlers in this thread, for tests and for checking the handlers end to end
 * without a worker.
 */
export function createLocalImportBackend(handlers: Record<string, Handler>): ImportBackend {
  let requests = 0;
  const call = async (type: string, payload: unknown, hooks: DownloadHooks = {}) => {
    const handler = handlers[type];
    if (!handler) throw new Error(`Unknown request type "${type}".`);
    return handler(payload, {
      requestId: `local-${++requests}`,
      signal: new AbortController().signal,
      emit: (eventType, eventPayload) => routeEvent(eventType, eventPayload, hooks),
    });
  };
  return {
    capabilities: async () => parseCapabilities(await call('capabilities', null)),
    download: async (job, hooks) => parseDownloadResult(await call('download', job, hooks)),
    cancel: async (itemId) => {
      await call('cancel', { itemId });
    },
    remove: async (itemId) => {
      await call('remove', { itemId });
    },
    list: async () => parseStoredImports(await call('list', null)),
    open: async (itemId) => parseOpened(await call('open', { itemId }), itemId),
  };
}
