import { create } from 'zustand';
import { guessMediaKind } from '../lib/files/kinds';
import { addFilesToQueue, moveInQueue, removeFromQueue } from '../lib/jobs/queue';
import { createId } from '../lib/util/id';
import type { QueueItem } from './types';

export interface AddFilesSummary {
  added: QueueItem[];
  duplicates: File[];
}

export interface AppState {
  items: QueueItem[];
  addFiles: (files: readonly File[]) => AddFilesSummary;
  removeItem: (id: string) => void;
  moveItem: (id: string, direction: -1 | 1) => void;
  clearQueue: () => void;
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
  };
}

export const useAppStore = create<AppState>()((set, get) => ({
  items: [],

  addFiles: (files) => {
    const result = addFilesToQueue(get().items, files, createQueueItem);
    if (result.added.length > 0) set({ items: result.queue });
    return { added: result.added, duplicates: result.duplicates };
  },

  removeItem: (id) => set((state) => ({ items: removeFromQueue(state.items, id) })),

  moveItem: (id, direction) => set((state) => ({ items: moveInQueue(state.items, id, direction) })),

  clearQueue: () => set({ items: [] }),
}));
