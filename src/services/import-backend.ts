import {
  CompanionError,
  connectionProblem,
  type CallOptions,
  type CompanionAccess,
} from '../lib/companion/client';
import {
  readCapabilities,
  readFailure,
  readHealth,
  readPairing,
  readSession,
  type CompanionCapabilities,
  type CompanionHealth,
  type CompanionSession,
  type PairingStarted,
  type Read,
} from '../lib/companion/protocol';
import type { CompanionStage } from '../lib/companion/retrieve';
import {
  type DownloadJob,
  type DownloadResponseEvent,
  type DownloadResult,
  type ImportCapabilities,
} from '../lib/import/download-handlers';
import { isImportErrorInfo } from '../lib/import/errors';
import type { StoredImport } from '../lib/import/storage';
import type { ImportProgress, RemoteMediaMetadata, SourceDetails } from '../lib/import/types';
import { WorkerClient, type WorkerLike } from '../lib/workers/client';
import { isRecord } from '../lib/workers/protocol';
import type { Handler } from '../lib/workers/server';

export interface DownloadHooks {
  /** The companion reported how far it is, before anything is transferred. */
  onStage?: (stage: CompanionStage) => void;
  onResponse?: (event: DownloadResponseEvent) => void;
  onProgress?: (progress: ImportProgress) => void;
}

/** The steps of connecting to the companion. Each rejects with a CompanionError. */
export interface CompanionBackend {
  health(port: number, options?: CallOptions): Promise<CompanionHealth>;
  startPairing(port: number, options?: CallOptions): Promise<PairingStarted>;
  confirmPairing(
    port: number,
    pairing: { pairingId: string; code: string },
    options?: CallOptions,
  ): Promise<CompanionSession>;
  capabilities(access: CompanionAccess, options?: CallOptions): Promise<CompanionCapabilities>;
  endSession(access: CompanionAccess, options?: CallOptions): Promise<void>;
}

/** Runs downloads and manages their stored files; see download-handlers.ts. */
export interface ImportBackend {
  capabilities(): Promise<ImportCapabilities>;
  /** Resolves with the stored file or the failure; rejects only if the backend itself failed. */
  download(job: DownloadJob, hooks?: DownloadHooks): Promise<DownloadResult>;
  /** Stops a download; resolves once its file is closed. */
  cancel(itemId: string): Promise<void>;
  /**
   * Stops a download if one runs, then deletes what is stored for the item; given access to the
   * companion, also the copy it may still have.
   */
  remove(itemId: string, companion?: CompanionAccess | null): Promise<void>;
  list(): Promise<StoredImport[]>;
  /** The stored media of a finished download, or null when none is stored. */
  open(itemId: string): Promise<File | null>;
  companion: CompanionBackend;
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
    isOptionalString(value.container) &&
    (value.details === undefined || isSourceDetails(value.details))
  );
}

function isSourceDetails(value: unknown): value is SourceDetails {
  return (
    isRecord(value) &&
    [value.platform, value.title, value.creator, value.webpageUrl, value.codec].every(
      isOptionalString,
    ) &&
    isOptionalCount(value.durationSeconds) &&
    ['original', 'extracted', 'converted'].includes(value.preparation as string)
  );
}

function isStage(value: unknown): value is CompanionStage {
  return (
    isRecord(value) &&
    ['waiting', 'checking', 'retrieving', 'preparing'].includes(value.stage as string) &&
    isCount(value.receivedBytes) &&
    [value.totalBytes, value.preparedSeconds, value.durationSeconds].every(isOptionalCount) &&
    isOptionalString(value.title)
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
  if (type === 'stage' && isStage(payload)) hooks.onStage?.(payload);
  else if (type === 'response' && isResponseEvent(payload)) hooks.onResponse?.(payload);
  else if (type === 'progress' && isProgress(payload)) hooks.onProgress?.(payload);
}

/** How long the worker may take on top of the time a request to the companion is given. */
const WORKER_MARGIN_MS = 5000;
const COMPANION_TIMEOUT_MS = 10_000;

/** The connection steps on top of whatever carries a request to the worker's handlers. */
function companionBackend(
  request: (type: string, payload: object, options: CallOptions) => Promise<unknown>,
): CompanionBackend {
  const call = async <T>(
    step: string,
    payload: object,
    read: Read<T>,
    { signal, timeoutMs = COMPANION_TIMEOUT_MS }: CallOptions = {},
  ): Promise<T> => {
    let result: unknown;
    try {
      result = await request(
        `companion-${step}`,
        { ...payload, timeoutMs },
        { ...(signal ? { signal } : {}), timeoutMs: timeoutMs + WORKER_MARGIN_MS },
      );
    } catch {
      throw connectionProblem(signal?.aborted ? 'cancelled' : 'no-answer');
    }
    if (isRecord(result) && result.ok === true) return read(result.value);
    throw new CompanionError(readFailure(isRecord(result) ? result.failure : null));
  };
  return {
    health: (port, options) => call('health', { port }, readHealth, options),
    startPairing: (port, options) => call('start-pairing', { port }, readPairing, options),
    confirmPairing: (port, pairing, options) =>
      call('confirm-pairing', { port, ...pairing }, readSession, options),
    capabilities: (access, options) => call('capabilities', access, readCapabilities, options),
    endSession: (access, options) => call('end-session', access, () => undefined, options),
  };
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
    remove: async (itemId, companion = null) => {
      await worker().request('remove', { itemId, companion }, { timeoutMs: 30_000 });
    },
    list: async () =>
      parseStoredImports(await worker().request('list', null, { timeoutMs: 30_000 })),
    open: async (itemId) =>
      parseOpened(await worker().request('open', { itemId }, { timeoutMs: 30_000 }), itemId),
    companion: companionBackend((type, payload, options) =>
      worker().request(type, payload, options),
    ),
  };
}

let shared: ImportBackend | null = null;

/** This page's import worker, used for downloads as well as for connecting to the companion. */
export function sharedImportBackend(): ImportBackend {
  shared ??= createWorkerImportBackend();
  return shared;
}

/**
 * Runs the import handlers in this thread, for tests and for checking the handlers end to end
 * without a worker.
 */
export function createLocalImportBackend(handlers: Record<string, Handler>): ImportBackend {
  let requests = 0;
  const call = async (
    type: string,
    payload: unknown,
    hooks: DownloadHooks = {},
    signal = new AbortController().signal,
  ) => {
    const handler = handlers[type];
    if (!handler) throw new Error(`Unknown request type "${type}".`);
    return handler(payload, {
      requestId: `local-${++requests}`,
      signal,
      emit: (eventType, eventPayload) => routeEvent(eventType, eventPayload, hooks),
    });
  };
  return {
    capabilities: async () => parseCapabilities(await call('capabilities', null)),
    download: async (job, hooks) => parseDownloadResult(await call('download', job, hooks)),
    cancel: async (itemId) => {
      await call('cancel', { itemId });
    },
    remove: async (itemId, companion = null) => {
      await call('remove', { itemId, companion });
    },
    list: async () => parseStoredImports(await call('list', null)),
    open: async (itemId) => parseOpened(await call('open', { itemId }), itemId),
    companion: companionBackend((type, payload, options) =>
      call(type, payload, {}, options.signal),
    ),
  };
}
