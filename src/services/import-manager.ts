import { announce } from '../lib/announcer';
import type { CompanionAccess } from '../lib/companion/client';
import { companionRequired, needsConnection } from '../lib/companion/errors';
import { companionPage } from '../lib/companion/pages';
import { guessMediaKind } from '../lib/files/kinds';
import type { DownloadResult, StorageKind } from '../lib/import/download-handlers';
import { describeImportError } from '../lib/import/errors';
import {
  IMPORT_IN_PROGRESS,
  RESUME_OVERLAP,
  createImportState,
  type ImportErrorInfo,
  type ImportState,
  type MediaSourceDescriptor,
  type RemoteMediaMetadata,
  type RemoteSource,
} from '../lib/import/types';
import type { ResumeInfo } from '../lib/import/retrieve';
import { importFolderExists } from '../lib/import/storage';
import { tryTransition } from '../lib/jobs/state-machine';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { isConnected, useCompanion } from '../state/companion';
import type { JobState } from '../state/job';
import { canRetryImport, canUseCompanion, isImporting, needsImport } from '../state/selectors';
import { IMPORT_CONCURRENCY_CHOICES } from '../state/settings';
import { useAppStore, type AddRemoteSummary } from '../state/store';
import type { QueueItem } from '../state/types';
import { companion } from './companion';
import { sharedImportBackend, type ImportBackend } from './import-backend';
import { jobsOpenElsewhere } from './job-locks';
import { transcriptionController } from './transcription-controller';

/** What the import manager needs from the transcription queue. */
export interface QueueControl {
  /** Starts the queue if it is idle (a paused or stopping queue is left alone). */
  startIfIdle(): void;
  /** Cancels a job through the queue, so it is recorded like any other cancellation. */
  cancelJob(itemId: string): void;
}

/** What the import manager needs from the connection to the companion. */
export interface CompanionLink {
  /** How to reach the companion; null while this tab has no session with it. */
  access(): CompanionAccess | null;
  /** Reports the failure of an import, which may mean that the connection is gone. */
  noticeLoss(code: string): void;
}

const NO_COMPANION: CompanionLink = { access: () => null, noticeLoss: () => undefined };

export interface ImportManagerOptions {
  queue: QueueControl;
  /** The optional companion, for links that the browser cannot download itself. */
  companion?: CompanionLink;
  /** Creates the download backend on first use (by default, the import worker). */
  createBackend?: () => ImportBackend;
  /**
   * Whether anything may be stored from an earlier visit, checked before the backend is started
   * just to look (by default, whether the imports folder exists).
   */
  storedMediaMayExist?: () => Promise<boolean>;
}

function findItem(itemId: string): QueueItem | undefined {
  return useAppStore.getState().items.find((item) => item.id === itemId);
}

/** The media type the server named, when it names audio or video; otherwise none. */
function mediaType(contentType: string | null): string {
  const match = contentType ? /^\s*((?:audio|video)\/[\w.+-]+)/i.exec(contentType) : null;
  return match?.[1]?.toLowerCase() ?? '';
}

/** True when part of the recording was already transcribed. */
function hasProgress(job: JobState): boolean {
  return job.segments.length > 0 || job.progress.processedSec > 0;
}

/** What a download needs to continue from what is stored, when anything usable is. */
function resumeInfo(metadata: RemoteMediaMetadata | null, storedBytes: number): ResumeInfo | null {
  return metadata && storedBytes > 0
    ? {
        totalBytes: metadata.totalBytes,
        lastModified: metadata.lastModified,
        container: metadata.container,
      }
    : null;
}

/** True while an import is under way but has not delivered anything yet. */
function awaitingResponse(state: ImportState): boolean {
  return state.status === 'connecting' || state.status === 'retrieving';
}

/** True while an item's import has not been cancelled, removed, or finished meanwhile. */
function stillImporting(itemId: string): boolean {
  const item = findItem(itemId);
  return item !== undefined && isImporting(item);
}

function clampConcurrency(value: number): number {
  const max = Math.max(...IMPORT_CONCURRENCY_CHOICES);
  return Math.min(max, Math.max(1, Math.round(value) || 1));
}

/**
 * Imports media from links into the transcription queue. An imported link is an ordinary queue
 * item whose file arrives later: the manager downloads it (a few at a time), stores it, and
 * attaches it; from then on the item is inspected and transcribed like a file the user picked,
 * by the same queue. Downloads continue while the queue transcribes, a failed download only
 * fails its own item, and every change is driven through the store so the interface, the queue,
 * and persistence all see the same state.
 *
 * Some links are imported through the companion, an optional app on the user's computer: pages
 * it knows, and links the user passes on to it after the browser could not download them. An
 * import that fails because the companion is not connected continues once it is.
 *
 * Stored media is released when it is no longer needed: when its item is removed or its job is
 * cancelled. Media of a finished transcript stays for this session (for playback while editing)
 * and is cleaned up the next time the app starts.
 */
export class ImportManager {
  private readonly queue: QueueControl;
  private readonly companion: CompanionLink;
  private readonly createBackend: () => ImportBackend;
  private readonly storedMediaMayExist: () => Promise<boolean>;
  private backendInstance: ImportBackend | null = null;
  /** Downloads in progress, by item. */
  private readonly running = new Map<string, Promise<void>>();
  /** Items whose stored media is being attached again after a reload (not announced). */
  private readonly reattaching = new Set<string>();
  /** Items to import as soon as the companion is connected (in this visit; not after a reload). */
  private readonly awaitingCompanion = new Set<string>();

  constructor(options: ImportManagerOptions) {
    this.queue = options.queue;
    this.companion = options.companion ?? NO_COMPANION;
    this.createBackend = options.createBackend ?? sharedImportBackend;
    this.storedMediaMayExist = options.storedMediaMayExist ?? importFolderExists;
  }

  private backend(): ImportBackend {
    this.backendInstance ??= this.createBackend();
    return this.backendInstance;
  }

  /**
   * Starts queued downloads and releases storage as items are removed or cancelled. Returns a
   * function that disconnects.
   */
  connect(): () => void {
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.items !== previous.items) this.reconcile(state.items, previous.items);
      if (
        state.items !== previous.items ||
        state.settings.importConcurrency !== previous.settings.importConcurrency
      ) {
        queueMicrotask(() => this.schedule());
      }
    });
    const unsubscribeCompanion = useCompanion.subscribe((state, previous) => {
      if (!isConnected(state) || isConnected(previous)) return;
      const waiting = [...this.awaitingCompanion];
      this.awaitingCompanion.clear();
      for (const itemId of waiting) void this.importWithCompanion(itemId);
    });
    queueMicrotask(() => this.schedule());
    return () => {
      unsubscribe();
      unsubscribeCompanion();
    };
  }

  /**
   * Adds links to the queue and starts downloading them. With `autoTranscribe`, the queue also
   * starts (if it is idle), so each recording is transcribed as soon as its media is ready.
   */
  importUrls(
    descriptors: readonly MediaSourceDescriptor[],
    autoTranscribe: boolean,
  ): AddRemoteSummary {
    const summary = useAppStore
      .getState()
      .addRemoteItems(descriptors.map((descriptor) => ({ descriptor, autoTranscribe })));
    if (summary.added.length > 0) {
      this.schedule();
      if (autoTranscribe) this.queue.startIfIdle();
    }
    return summary;
  }

  /** Stops an import in progress; the item stays in the list, cancelled. */
  cancel(itemId: string): void {
    const item = findItem(itemId);
    if (item && isImporting(item)) this.queue.cancelJob(itemId);
  }

  /** Stops every import in progress; returns how many were stopped. */
  cancelAll(): number {
    const importing = useAppStore.getState().items.filter(isImporting);
    for (const item of importing) this.queue.cancelJob(item.id);
    return importing.length;
  }

  /**
   * Imports an item's media again: after a failed, cancelled, or interrupted download, or when
   * its stored copy is gone. A download that stopped part-way continues where it can. Returns
   * false when the item has no link to import from (it needs a replacement link).
   */
  retry(itemId: string): boolean {
    const item = findItem(itemId);
    if (!item?.source || !canRetryImport(item)) return false;
    this.awaitingCompanion.delete(itemId);
    useAppStore.getState().updateItem(itemId, (current) => {
      if (!current.source) return current;
      const status = current.job.status;
      const requeue = status === 'failed' || status === 'cancelled';
      return {
        ...current,
        // A job that was partly transcribed keeps its place; only the import's error goes.
        job: requeue
          ? {
              ...current.job,
              status: tryTransition(status, 'requeue'),
              resumeMode: 'continue',
              error: null,
              note: null,
              finishedAt: null,
            }
          : { ...current.job, error: null },
        source: {
          ...current.source,
          import: { ...current.source.import, status: 'queued', error: null, finishedAt: null },
        },
      };
    });
    this.schedule();
    if (item.source.import.autoTranscribe) this.queue.startIfIdle();
    return true;
  }

  /**
   * Imports an item through the companion: one that needs it, or one whose link the browser could
   * not download itself. Without a connection the item is left as it is, `waiting`, and imported
   * as soon as there is one. Returns null when it cannot be imported that way.
   */
  async importWithCompanion(itemId: string): Promise<'started' | 'waiting' | null> {
    const item = findItem(itemId);
    if (!item?.source || !canRetryImport(item)) return null;
    const switching = item.source.provider !== 'companion';
    if (switching && !canUseCompanion(item)) return null;
    if (!isConnected(useCompanion.getState()) || !this.companion.access()) {
      this.awaitingCompanion.add(itemId);
      return 'waiting';
    }
    if (switching) {
      // What the browser got of it may not be the start of what the companion delivers.
      await this.backend()
        .remove(itemId)
        .catch(() => undefined);
      this.updateSource(itemId, (source) => ({
        ...source,
        provider: 'companion',
        metadata: null,
        import: { ...source.import, receivedBytes: 0, totalBytes: null, storage: null },
      }));
    }
    return this.retry(itemId) ? 'started' : null;
  }

  /** Imports again every link whose download failed or was interrupted; returns how many. */
  retryAll(): number {
    const failed = useAppStore
      .getState()
      .items.filter(
        (item) =>
          canRetryImport(item) &&
          (item.source?.import.status === 'failed' || item.source?.import.status === 'interrupted'),
      );
    return failed.filter((item) => this.retry(item.id)).length;
  }

  /**
   * Gives an item a new link (for example after its signed link expired) and imports from it.
   * What was stored from the old link is discarded. A recording that was partly transcribed has
   * to come back unchanged, which is checked when the download finishes.
   */
  async replaceUrl(itemId: string, descriptor: MediaSourceDescriptor): Promise<boolean> {
    const item = findItem(itemId);
    if (!item?.source || !needsImport(item)) return false;
    const taken = useAppStore
      .getState()
      .items.some(
        (other) =>
          other.id !== itemId && (other.source?.url ?? other.source?.displayUrl) === descriptor.url,
      );
    if (taken) return false;
    await this.backend()
      .remove(itemId, this.accessToCopy(item))
      .catch(() => undefined);
    useAppStore.getState().updateItem(itemId, (current) =>
      current.source
        ? {
            ...current,
            source: {
              ...current.source,
              provider: descriptor.provider,
              url: descriptor.url,
              displayUrl: descriptor.displayUrl,
              host: descriptor.host,
              redacted: descriptor.redacted,
              metadata: null,
              import: {
                ...createImportState(current.source.import.autoTranscribe),
                attempts: current.source.import.attempts,
                status: 'failed',
              },
            },
          }
        : current,
    );
    return this.retry(itemId);
  }

  /**
   * Runs once the queue has been restored after a reload. Media that is still stored is
   * attached again (when it is the same size as before), media that is gone is explained, a
   * download that stopped part-way keeps what it stored to continue from, and stored media that
   * nothing needs any more is deleted: that of finished transcripts (kept only for playback
   * while the page was open), and that of items no tab has in its queue.
   */
  async recover(): Promise<void> {
    const hasLinks = useAppStore.getState().items.some((item) => item.source !== undefined);
    if (!hasLinks && !(await this.storedMediaMayExist().catch(() => false))) return;
    let stored: Map<string, number>;
    try {
      stored = new Map((await this.backend().list()).map((entry) => [entry.itemId, entry.size]));
    } catch {
      return;
    }
    for (const item of useAppStore.getState().items) {
      const source = item.source;
      if (!source || item.file !== null || isImporting(item) || this.running.has(item.id)) {
        continue;
      }
      const size = stored.get(item.id) ?? 0;
      if (item.job.status === 'completed' || source.import.status === 'cancelled') {
        // Not needed: a finished transcript, or a download that was cancelled (it starts over).
        if (size > 0 || source.import.storage !== null) {
          await this.dropMedia(
            item.id,
            source.import.status === 'cancelled' ? { receivedBytes: 0 } : {},
          );
        }
        continue;
      }
      if (source.import.status === 'ready') {
        await this.reattach(item, size);
        continue;
      }
      // A download that did not finish: what is really stored is what it can continue from.
      this.updateImport(item.id, (state) => ({
        ...state,
        receivedBytes: size,
        storage: size > 0 ? 'opfs' : null,
        error:
          state.error?.code === 'interrupted'
            ? describeImportError('interrupted', {
                pageClosed: true,
                receivedBytes: size,
                resumable: size > RESUME_OVERLAP,
              })
            : state.error,
      }));
    }
    // Stored media of items that are in no queue: removed while the page was closed, or kept
    // from a visit whose queue was not saved.
    const needed = new Set(useAppStore.getState().items.map((item) => item.id));
    const elsewhere = await jobsOpenElsewhere();
    for (const itemId of stored.keys()) {
      if (needed.has(itemId) || elsewhere.has(itemId)) continue;
      await this.backend()
        .remove(itemId)
        .catch(() => undefined);
    }
  }

  /** Attaches the stored media of a restored link whose download had finished. */
  private async reattach(item: QueueItem, storedSize: number): Promise<void> {
    const source = item.source;
    if (!source) return;
    const file =
      storedSize > 0
        ? await this.backend()
            .open(item.id)
            .catch(() => null)
        : null;
    // The size it had when it was imported: anything else is not the same media.
    const expected = item.size > 0 ? item.size : (source.metadata?.totalBytes ?? null);
    if (!file || (expected !== null && file.size !== expected)) {
      if (storedSize > 0) {
        await this.backend()
          .remove(item.id)
          .catch(() => undefined);
      }
      this.updateImport(item.id, (state) => ({
        ...state,
        status: 'failed',
        receivedBytes: 0,
        storage: null,
        error: describeImportError('media-missing', { storage: source.import.storage }),
      }));
      return;
    }
    this.reattaching.add(item.id);
    useAppStore.getState().updateItem(item.id, (latest) =>
      latest.source
        ? {
            ...latest,
            file: new File([file], latest.name, {
              type: latest.mimeType || mediaType(latest.source.metadata?.contentType ?? null),
              lastModified: latest.lastModified,
            }),
            size: file.size,
            // Inspected again before it is used, like any media that arrives.
            probe: { status: 'pending' },
            source: {
              ...latest.source,
              import: {
                ...latest.source.import,
                status: 'validating',
                receivedBytes: file.size,
                totalBytes: file.size,
                storage: 'opfs',
                error: null,
              },
            },
          }
        : latest,
    );
  }

  /** Starts queued downloads, in queue order, up to the concurrency setting. */
  private schedule(): void {
    const { items, settings } = useAppStore.getState();
    const limit = clampConcurrency(settings.importConcurrency);
    for (const item of items) {
      if (this.running.size >= limit) break;
      if (item.source?.import.status !== 'queued' || this.running.has(item.id)) continue;
      const download = this.run(item.id).finally(() => {
        this.running.delete(item.id);
        this.schedule();
      });
      this.running.set(item.id, download);
    }
  }

  private updateSource(itemId: string, update: (source: RemoteSource) => RemoteSource): void {
    useAppStore
      .getState()
      .updateItem(itemId, (item) =>
        item.source ? { ...item, source: update(item.source) } : item,
      );
  }

  private updateImport(itemId: string, update: (state: ImportState) => ImportState): void {
    this.updateSource(itemId, (source) => ({ ...source, import: update(source.import) }));
  }

  /**
   * Access to the companion when it may still have a copy of an item's media, to delete it. It
   * does that by itself once the media is here.
   */
  private accessToCopy(item: QueueItem): CompanionAccess | null {
    const source = item.source;
    return source?.provider === 'companion' &&
      !['validating', 'ready', 'cancelled'].includes(source.import.status)
      ? this.companion.access()
      : null;
  }

  /** Downloads an item's media once; a worker that stops counts as an interrupted download. */
  private async attempt(
    request: { itemId: string; url: string; host: string; companion: CompanionAccess | null },
    resume: ResumeInfo | null,
    storage: StorageKind | null,
  ): Promise<DownloadResult> {
    const { itemId } = request;
    this.updateImport(itemId, (state) => ({ ...state, status: 'connecting', companion: null }));
    try {
      return await this.backend().download(
        {
          ...request,
          allowPrivateNetwork: useAppStore.getState().settings.allowLocalNetworkImports,
          resume,
        },
        {
          onStage: ({ title, ...companion }) =>
            useAppStore.getState().updateItem(itemId, (item) =>
              item.source && awaitingResponse(item.source.import)
                ? {
                    ...item,
                    name: title ?? item.name,
                    source: {
                      ...item.source,
                      import: { ...item.source.import, status: 'retrieving', companion },
                    },
                  }
                : item,
            ),
          onResponse: (event) =>
            this.updateSource(itemId, (current) =>
              awaitingResponse(current.import)
                ? {
                    ...current,
                    metadata: event.metadata,
                    import: {
                      ...current.import,
                      status: 'downloading',
                      companion: null,
                      receivedBytes: event.resumedFrom,
                      totalBytes: event.metadata.totalBytes,
                      storage: event.storage,
                    },
                  }
                : current,
            ),
          onProgress: (progress) =>
            this.updateImport(itemId, (state) =>
              state.status === 'downloading'
                ? {
                    ...state,
                    receivedBytes: progress.receivedBytes,
                    totalBytes: progress.totalBytes,
                  }
                : state,
            ),
        },
      );
    } catch {
      // The worker stopped (it crashed or was shut down): what it stored is kept for a retry.
      const received = findItem(itemId)?.source?.import.receivedBytes ?? 0;
      return {
        outcome: 'failed',
        storage: storage ?? 'opfs',
        error: describeImportError('interrupted', {
          receivedBytes: received,
          resumable: received > RESUME_OVERLAP,
        }),
        storedBytes: received,
      };
    }
  }

  private async run(itemId: string): Promise<void> {
    const source = findItem(itemId)?.source;
    if (!source) return;
    const url = source.url;
    if (!url) {
      this.fail(itemId, describeImportError('expired'), 0);
      return;
    }
    const access = source.provider === 'companion' ? this.companion.access() : null;
    if (source.provider === 'companion' && !access) {
      const { receivedBytes, storage } = source.import;
      const page = companionPage(new URL(url));
      this.fail(
        itemId,
        companionRequired(page?.sourceName ?? null),
        receivedBytes,
        storage ?? undefined,
      );
      return;
    }
    this.updateImport(itemId, (state) => ({
      ...state,
      attempts: state.attempts + 1,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    }));
    const request = { itemId, url, host: source.host, companion: access };
    let result = await this.attempt(
      request,
      resumeInfo(source.metadata, source.import.receivedBytes),
      source.import.storage,
    );
    // Out of space: media kept only for playback goes first, then the download is tried again.
    if (
      result.outcome === 'failed' &&
      result.error.code === 'storage-full' &&
      (await this.freeFinishedMedia(itemId)) &&
      stillImporting(itemId)
    ) {
      const latest = findItem(itemId)?.source;
      result = await this.attempt(
        request,
        resumeInfo(latest?.metadata ?? null, result.storedBytes),
        result.storage,
      );
    }

    // Removed or cancelled meanwhile: the reconciliation that noticed has cleaned up.
    const current = findItem(itemId);
    if (!current?.source || !IMPORT_IN_PROGRESS.includes(current.source.import.status)) return;
    if (result.outcome === 'failed') {
      this.fail(itemId, result.error, result.storedBytes, result.storage);
      return;
    }
    // A recording that was partly transcribed must come back unchanged to be continued.
    if (hasProgress(current.job) && current.size > 0 && result.bytes !== current.size) {
      await this.backend()
        .remove(itemId)
        .catch(() => undefined);
      this.fail(itemId, describeImportError('changed'), 0);
      return;
    }
    const importedAt = Date.now();
    const file = new File([result.file], result.metadata.filename, {
      type: mediaType(result.metadata.contentType),
      lastModified: importedAt,
    });
    useAppStore.getState().updateItem(itemId, (latest) =>
      latest.source
        ? {
            ...latest,
            file,
            name: file.name,
            size: file.size,
            mimeType: file.type,
            lastModified: file.lastModified,
            kind: latest.probe.status === 'ready' ? latest.kind : guessMediaKind(file),
            // Inspected again: the media must be checked whatever was known before.
            probe: { status: 'pending' },
            source: {
              ...latest.source,
              metadata: result.metadata,
              importedAt,
              import: {
                ...latest.source.import,
                status: 'validating',
                receivedBytes: result.bytes,
                totalBytes: result.bytes,
                error: null,
                storage: result.storage,
                finishedAt: importedAt,
              },
            },
          }
        : latest,
    );
  }

  /** Records a failed import on its item; what was stored is kept only if a retry can use it. */
  private fail(
    itemId: string,
    error: ImportErrorInfo,
    storedBytes: number,
    storage: StorageKind = 'opfs',
  ): void {
    const keep = error.retryable && storedBytes > 0;
    const finishedAt = Date.now();
    useAppStore.getState().updateItem(itemId, (item) =>
      item.source
        ? {
            ...item,
            job: {
              ...item.job,
              status: tryTransition(item.job.status, 'fail'),
              error: error.message,
              finishedAt,
            },
            source: {
              ...item.source,
              import: {
                ...item.source.import,
                status: 'failed',
                error,
                companion: null,
                receivedBytes: keep ? storedBytes : 0,
                storage: keep ? storage : null,
                finishedAt,
              },
            },
          }
        : item,
    );
    if (!keep) {
      // Only what is stored here: the companion keeps its copy for a retry, if one makes sense.
      void this.backend()
        .remove(itemId)
        .catch(() => undefined);
    }
    if (needsConnection(error)) this.awaitingCompanion.add(itemId);
    this.companion.noticeLoss(error.code);
    const name = sanitizeDisplayName(findItem(itemId)?.name ?? 'Import');
    announce(`${name}: ${error.message}`, 'assertive');
  }

  /**
   * Reacts to changes made elsewhere: a removed item's download is stopped and its media
   * deleted; a cancelled job releases its media; an import whose media finished inspection is
   * ready.
   */
  private reconcile(items: readonly QueueItem[], previous: readonly QueueItem[]): void {
    const current = new Map(items.map((item) => [item.id, item]));
    for (const before of previous) {
      if (!before.source) continue;
      const after = current.get(before.id);
      if (!after?.source) {
        this.awaitingCompanion.delete(before.id);
        void this.backend()
          .remove(before.id, this.accessToCopy(before))
          .catch(() => undefined);
        continue;
      }
      if (after.job.status === 'cancelled' && before.job.status !== 'cancelled') {
        this.awaitingCompanion.delete(after.id);
        queueMicrotask(() => void this.release(after.id));
      } else if (
        after.job.status === 'completed' &&
        before.job.status !== 'completed' &&
        after.source.import.storage === 'memory'
      ) {
        // Kept in memory, the media would hold that much memory for as long as the page is open.
        queueMicrotask(() => void this.dropMedia(after.id, {}));
      } else if (
        before.probe.status === 'pending' &&
        after.probe.status !== 'pending' &&
        after.source.import.status === 'validating'
      ) {
        queueMicrotask(() => this.ready(after.id));
      }
    }
  }

  /** A cancelled job releases its media: the download stops and the stored file is deleted. */
  private async release(itemId: string): Promise<void> {
    const item = findItem(itemId);
    if (
      !item?.source ||
      (item.file === null && item.source.import.storage === null && !isImporting(item))
    ) {
      return;
    }
    await this.dropMedia(itemId, {
      status: 'cancelled',
      error: null,
      receivedBytes: 0,
      finishedAt: Date.now(),
    });
  }

  /** Detaches an item's media and deletes the stored copy (stopping its download first). */
  private async dropMedia(itemId: string, update: Partial<ImportState>): Promise<void> {
    const item = findItem(itemId);
    const access = item ? this.accessToCopy(item) : null;
    useAppStore.getState().updateItem(itemId, (latest) =>
      latest.source
        ? {
            ...latest,
            file: null,
            source: {
              ...latest.source,
              import: { ...latest.source.import, companion: null, ...update, storage: null },
            },
          }
        : latest,
    );
    await this.backend()
      .remove(itemId, access)
      .catch(() => undefined);
  }

  /**
   * Frees the space held by media of finished transcripts, which is kept only for playback while
   * editing, for a download that needs it. Returns whether anything was freed.
   */
  private async freeFinishedMedia(exceptId: string): Promise<boolean> {
    const finished = useAppStore
      .getState()
      .items.filter(
        (item) =>
          item.id !== exceptId &&
          item.file !== null &&
          item.source?.import.storage === 'opfs' &&
          item.job.status === 'completed',
      );
    await Promise.all(finished.map((item) => this.dropMedia(item.id, {})));
    return finished.length > 0;
  }

  private ready(itemId: string): void {
    const item = findItem(itemId);
    const reattached = this.reattaching.delete(itemId);
    if (item?.source?.import.status !== 'validating') return;
    this.updateImport(itemId, (state) => ({ ...state, status: 'ready' }));
    if (item.probe.status === 'ready' && !reattached) {
      announce(`${sanitizeDisplayName(item.name)}: imported.`);
    }
  }
}

export const importManager = new ImportManager({ queue: transcriptionController, companion });
