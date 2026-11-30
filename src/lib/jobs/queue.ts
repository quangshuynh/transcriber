/** Identity used to detect the same file being added twice. */
export interface FileIdentityLike {
  name: string;
  size: number;
  lastModified: number;
}

export function fileKey(file: FileIdentityLike): string {
  return `${file.name}\u0000${file.size}\u0000${file.lastModified}`;
}

export interface AddResult<T> {
  queue: T[];
  added: T[];
  duplicates: File[];
}

/**
 * Appends files to the queue in the order given, skipping files that are already queued
 * (same name, size, and modification time) or repeated within the same batch.
 */
export function addFilesToQueue<T extends FileIdentityLike>(
  queue: readonly T[],
  files: readonly File[],
  create: (file: File) => T,
): AddResult<T> {
  const seen = new Set(queue.map((item) => fileKey(item)));
  const added: T[] = [];
  const duplicates: File[] = [];
  for (const file of files) {
    const key = fileKey(file);
    if (seen.has(key)) {
      duplicates.push(file);
      continue;
    }
    seen.add(key);
    added.push(create(file));
  }
  return { queue: [...queue, ...added], added, duplicates };
}

export function removeFromQueue<T extends { id: string }>(queue: readonly T[], id: string): T[] {
  return queue.filter((item) => item.id !== id);
}

/** Moves an item up (-1) or down (+1) by one position. Out-of-range moves are ignored. */
export function moveInQueue<T extends { id: string }>(
  queue: readonly T[],
  id: string,
  direction: -1 | 1,
): T[] {
  const index = queue.findIndex((item) => item.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= queue.length) return [...queue];
  const next = [...queue];
  const [item] = next.splice(index, 1);
  if (item) next.splice(target, 0, item);
  return next;
}

export function updateInQueue<T extends { id: string }>(
  queue: readonly T[],
  id: string,
  update: (item: T) => T,
): T[] {
  return queue.map((item) => (item.id === id ? update(item) : item));
}
