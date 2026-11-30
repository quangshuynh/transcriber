import { create } from 'zustand';
import { guessMediaKind } from '../lib/files/kinds';
import { addFilesToQueue, moveInQueue, removeFromQueue, updateInQueue } from '../lib/jobs/queue';
import type { Capabilities } from '../lib/gpu/capabilities';
import type { ProbeResult } from '../lib/media/types';
import { createId } from '../lib/util/id';
import type { EngineState } from '../services/engine-manager';
import { INITIAL_ENGINE_STATE } from '../services/engine-manager';
import { loadSettings, saveSettings, type Settings } from './settings';
import { createJobState, type JobState } from './job';
import type { QueueItem } from './types';

export interface AddFilesSummary {
  added: QueueItem[];
  duplicates: File[];
}

export interface AppState {
  items: QueueItem[];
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
  addFiles: (files: readonly File[]) => AddFilesSummary;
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

const storage = typeof localStorage === 'undefined' ? undefined : localStorage;

export const useAppStore = create<AppState>()((set, get) => ({
  items: [],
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

  updateJob: (id, update) =>
    set((state) => ({
      items: updateInQueue(state.items, id, (item) => ({ ...item, job: update(item.job) })),
    })),

  addFiles: (files) => {
    const result = addFilesToQueue(get().items, files, createQueueItem);
    if (result.added.length > 0) set({ items: result.queue });
    return { added: result.added, duplicates: result.duplicates };
  },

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
