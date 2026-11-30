import { describe, expect, it } from 'vitest';
import { addFilesToQueue, fileKey, moveInQueue, removeFromQueue, updateInQueue } from './queue';

interface Item {
  id: string;
  name: string;
  size: number;
  lastModified: number;
  label?: string;
}

function makeFile(name: string, size: number, lastModified = 1_700_000_000_000): File {
  const file = new File([new Uint8Array(size)], name, { lastModified });
  return file;
}

let counter = 0;
const create = (file: File): Item => ({
  id: `item-${++counter}`,
  name: file.name,
  size: file.size,
  lastModified: file.lastModified,
});

describe('queue management', () => {
  it('adds files in order and reports what was added', () => {
    const result = addFilesToQueue<Item>([], [makeFile('a.mp4', 3), makeFile('b.mp3', 5)], create);
    expect(result.queue.map((item) => item.name)).toEqual(['a.mp4', 'b.mp3']);
    expect(result.added).toHaveLength(2);
    expect(result.duplicates).toHaveLength(0);
  });

  it('skips files that are already queued or repeated in the same batch', () => {
    const first = addFilesToQueue<Item>([], [makeFile('a.mp4', 3)], create);
    const second = addFilesToQueue<Item>(
      first.queue,
      [makeFile('a.mp4', 3), makeFile('c.wav', 4), makeFile('c.wav', 4)],
      create,
    );
    expect(second.queue.map((item) => item.name)).toEqual(['a.mp4', 'c.wav']);
    expect(second.duplicates.map((file) => file.name)).toEqual(['a.mp4', 'c.wav']);
  });

  it('treats files with the same name but different content metadata as distinct', () => {
    const result = addFilesToQueue<Item>(
      [],
      [makeFile('take.mp4', 3, 1), makeFile('take.mp4', 3, 2), makeFile('take.mp4', 9, 1)],
      create,
    );
    expect(result.queue).toHaveLength(3);
  });

  it('removes and updates items by id without mutating the input', () => {
    const { queue } = addFilesToQueue<Item>(
      [],
      [makeFile('a.mp4', 1), makeFile('b.mp4', 2)],
      create,
    );
    const [first, second] = queue as [Item, Item];
    const removed = removeFromQueue(queue, first.id);
    expect(removed).toEqual([second]);
    expect(queue).toHaveLength(2);

    const updated = updateInQueue(queue, second.id, (item) => ({ ...item, label: 'x' }));
    expect(updated[1]?.label).toBe('x');
    expect(queue[1]?.label).toBeUndefined();
  });

  it('moves items within bounds only', () => {
    const { queue } = addFilesToQueue<Item>(
      [],
      [makeFile('a', 1), makeFile('b', 2), makeFile('c', 3)],
      create,
    );
    const ids = queue.map((item) => item.id);
    expect(moveInQueue(queue, ids[2]!, -1).map((item) => item.name)).toEqual(['a', 'c', 'b']);
    expect(moveInQueue(queue, ids[0]!, -1).map((item) => item.name)).toEqual(['a', 'b', 'c']);
    expect(moveInQueue(queue, 'missing', 1).map((item) => item.name)).toEqual(['a', 'b', 'c']);
  });

  it('builds identity keys that cannot collide through separators in names', () => {
    expect(fileKey({ name: 'a:1', size: 2, lastModified: 3 })).not.toBe(
      fileKey({ name: 'a', size: 12, lastModified: 3 }),
    );
  });
});
