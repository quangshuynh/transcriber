export type Politeness = 'polite' | 'assertive';

export interface Announcement {
  id: number;
  message: string;
  politeness: Politeness;
}

type Listener = (announcement: Announcement) => void;

const listeners = new Set<Listener>();
let counter = 0;

/**
 * Sends a message to the screen-reader live regions rendered by <Announcer />.
 * Use "assertive" only for errors that need immediate attention.
 */
export function announce(message: string, politeness: Politeness = 'polite'): void {
  const trimmed = message.trim();
  if (!trimmed) return;
  counter += 1;
  const announcement: Announcement = { id: counter, message: trimmed, politeness };
  for (const listener of listeners) listener(announcement);
}

export function subscribeToAnnouncements(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
