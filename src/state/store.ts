import { create } from 'zustand';
import { guessMediaKind } from '../lib/files/kinds';
import { addFilesToQueue, moveInQueue, removeFromQueue, updateInQueue } from '../lib/jobs/queue';
import {
  EMPTY_HISTORY,
  applyChanges,
  recordOperation,
  redo,
  undo,
  type EditHistory,
  type EditOperation,
} from '../lib/editor/edits';
import type { Capabilities } from '../lib/gpu/capabilities';
import { mediaFileName } from '../lib/import/filename';
import { createRemoteSource, type MediaSourceDescriptor } from '../lib/import/types';
import type { ProbeResult } from '../lib/media/types';
import { createId } from '../lib/util/id';
import type { EngineState } from '../services/engine-manager';
import { INITIAL_ENGINE_STATE } from '../services/engine-manager';
import { loadSettings, saveSettings, type Settings } from './settings';
import { createJobState, type JobState } from './job';
import { INITIAL_QUEUE_STATE, type QueueState } from './queue';
import type { QueueItem } from './types';

export interface AddFilesSummary {
  added: QueueItem[];
  duplicates: File[];
}

/** A link to add to the queue. */
export interface RemoteEntry {
  descriptor: MediaSourceDescriptor;
  /** Start transcribing once its media is ready. */
  autoTranscribe: boolean;
}

export interface AddRemoteSummary {
  added: QueueItem[];
  /** Links already in the queue. */
  duplicates: MediaSourceDescriptor[];
}

export interface AppState {
  items: QueueItem[];
  /** Whether the queue is running, paused, or stopping, and how long it has worked. */
  queue: QueueState;
  updateQueue: (update: (queue: QueueState) => QueueState) => void;
  settings: Settings;
  /** Detected browser capabilities; null until detection finishes. */
  capabilities: Capabilities | null;
  engine: EngineState;
  updateSettings: (patch: Partial<Settings>) => void;
  setCapabilities: (capabilities: Capabilities) => void;
  setEngineState: (engine: EngineState) => void;
  /** Item whose transcript is shown. */
  selectedItemId: string | null;
  selectItem: (id: string | null) => void;
  updateJob: (id: string, update: (job: JobState) => JobState) => void;
  /** Adds jobs restored from storage (skipping ids already present). */
  restoreItems: (items: QueueItem[]) => void;
  /** Attaches the reselected original file to a recovered job. */
  attachFile: (id: string, file: File, handle?: FileSystemFileHandle) => void;
  /** Set when progress could not be saved (for example, storage is full). */
  persistenceError: string | null;
  setPersistenceError: (message: string | null) => void;
  /** Undo and redo stacks per item (kept in memory only). */
  editHistory: Record<string, EditHistory>;
  applyEdit: (id: string, operation: EditOperation) => void;
  undoEdit: (id: string) => void;
  redoEdit: (id: string) => void;
  addFiles: (files: readonly File[]) => AddFilesSummary;
  /** Adds links to import, in order, skipping links already in the queue. */
  addRemoteItems: (entries: readonly RemoteEntry[]) => AddRemoteSummary;
  /** Replaces one item; the import manager uses it to record an import's progress. */
  updateItem: (id: string, update: (item: QueueItem) => QueueItem) => void;
  removeItem: (id: string) => void;
  moveItem: (id: string, direction: -1 | 1) => void;
  clearQueue: () => void;
  setProbeResult: (id: string, result: ProbeResult) => void;
  selectTrack: (id: string, trackId: number) => void;
}

export function createQueueItem(file: File): QueueItem {
  return {
    id: createId('item'),
    file,
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    mimeType: file.type,
    kind: guessMediaKind(file),
    addedAt: Date.now(),
    probe: { status: 'pending' },
    selectedTrackId: null,
    job: createJobState(),
  };
}

/**
 * A queue item for media from a link. It has no file until the download is stored; it is named
 * after the link until the server's answer gives a better name.
 */
export function createRemoteItem(
  descriptor: MediaSourceDescriptor,
  autoTranscribe: boolean,
): QueueItem {
  const now = Date.now();
  const hint =
    descriptor.classification.kind === 'direct' ? descriptor.classification.mediaHint : null;
  return {
    id: createId('item'),
    file: null,
    name: mediaFileName({
      disposition: null,
      finalUrl: null,
      url: descriptor.url,
      host: descriptor.host,
      container: null,
    }),
    size: 0,
    lastModified: now,
    mimeType: '',
    kind: hint ?? 'unknown',
    addedAt: now,
    probe: { status: 'pending' },
    selectedTrackId: null,
    job: createJobState(),
    source: createRemoteSource(descriptor, autoTranscribe),
  };
}

/** The link an item was imported from, for spotting the same link added twice. */
function sourceKey(item: QueueItem): string | null {
  return item.source ? (item.source.url ?? item.source.displayUrl) : null;
}

const storage = typeof localStorage === 'undefined' ? undefined : localStorage;

export const useAppStore = create<AppState>()((set, get) => ({
  items: [],
  queue: INITIAL_QUEUE_STATE,
  updateQueue: (update) => set((state) => ({ queue: update(state.queue) })),
  settings: loadSettings(storage),
  capabilities: null,
  engine: INITIAL_ENGINE_STATE,

  updateSettings: (patch) => {
    const settings = { ...get().settings, ...patch };
    saveSettings(storage, settings);
    set({ settings });
  },

  setCapabilities: (capabilities) => set({ capabilities }),

  setEngineState: (engine) => set({ engine }),

  selectedItemId: null,

  selectItem: (id) => set({ selectedItemId: id }),

  restoreItems: (restored) =>
    set((state) => {
      const known = new Set(state.items.map((item) => item.id));
      const fresh = restored.filter((item) => !known.has(item.id));
      return fresh.length > 0 ? { items: [...fresh, ...state.items] } : {};
    }),

  attachFile: (id, file, handle) =>
    set((state) => ({
      items: updateInQueue(state.items, id, (item) => ({
        ...item,
        file,
        ...(handle ? { fileHandle: handle } : {}),
      })),
    })),

  persistenceError: null,

  setPersistenceError: (message) => set({ persistenceError: message }),

  editHistory: {},

  applyEdit: (id, operation) =>
    set((state) => ({
      items: updateInQueue(state.items, id, (item) => ({
        ...item,
        job: { ...item.job, edits: applyChanges(item.job.edits, operation.changes) },
      })),
      editHistory: {
        ...state.editHistory,
        [id]: recordOperation(state.editHistory[id] ?? EMPTY_HISTORY, operation),
      },
    })),

  undoEdit: (id) =>
    set((state) => {
      const item = state.items.find((candidate) => candidate.id === id);
      const result = item && undo(item.job.edits, state.editHistory[id] ?? EMPTY_HISTORY);
      if (!item || !result) return {};
      return {
        items: updateInQueue(state.items, id, (current) => ({
          ...current,
          job: { ...current.job, edits: result.edits },
        })),
        editHistory: { ...state.editHistory, [id]: result.history },
      };
    }),

  redoEdit: (id) =>
    set((state) => {
      const item = state.items.find((candidate) => candidate.id === id);
      const result = item && redo(item.job.edits, state.editHistory[id] ?? EMPTY_HISTORY);
      if (!item || !result) return {};
      return {
        items: updateInQueue(state.items, id, (current) => ({
          ...current,
          job: { ...current.job, edits: result.edits },
        })),
        editHistory: { ...state.editHistory, [id]: result.history },
      };
    }),

  updateJob: (id, update) =>
    set((state) => ({
      items: updateInQueue(state.items, id, (item) => ({ ...item, job: update(item.job) })),
    })),

  addFiles: (files) => {
    const result = addFilesToQueue(get().items, files, createQueueItem);
    if (result.added.length > 0) set({ items: result.queue });
    return { added: result.added, duplicates: result.duplicates };
  },

  addRemoteItems: (entries) => {
    const known = new Set(
      get()
        .items.map(sourceKey)
        .filter((key) => key !== null),
    );
    const added: QueueItem[] = [];
    const duplicates: MediaSourceDescriptor[] = [];
    for (const entry of entries) {
      if (known.has(entry.descriptor.url)) {
        duplicates.push(entry.descriptor);
        continue;
      }
      known.add(entry.descriptor.url);
      added.push(createRemoteItem(entry.descriptor, entry.autoTranscribe));
    }
    if (added.length > 0) set((state) => ({ items: [...state.items, ...added] }));
    return { added, duplicates };
  },

  updateItem: (id, update) => set((state) => ({ items: updateInQueue(state.items, id, update) })),

  removeItem: (id) =>
    set((state) => ({
      items: removeFromQueue(state.items, id),
      selectedItemId: state.selectedItemId === id ? null : state.selectedItemId,
    })),

  moveItem: (id, direction) => set((state) => ({ items: moveInQueue(state.items, id, direction) })),

  clearQueue: () => set({ items: [], selectedItemId: null }),

  setProbeResult: (id, result) =>
    set((state) => ({
      items: updateInQueue(state.items, id, (item) => {
        if (!result.ok) {
          return {
            ...item,
            probe: {
              status: 'failed',
              problem: result.problem,
              ...(result.detectedFormat ? { detectedFormat: result.detectedFormat } : {}),
            },
          };
        }
        const kind = result.info.hasVideo ? 'video' : 'audio';
        return {
          ...item,
          kind,
          probe: { status: 'ready', info: result.info },
          selectedTrackId: item.selectedTrackId ?? result.info.defaultAudioTrackId,
        };
      }),
    })),

  selectTrack: (id, trackId) =>
    set((state) => ({
      items: updateInQueue(state.items, id, (item) => ({ ...item, selectedTrackId: trackId })),
    })),
}));
