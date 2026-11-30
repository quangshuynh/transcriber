import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaInfo } from '../lib/media/types';
import { identifyFile } from '../lib/storage/fingerprint';
import { saveJob } from '../lib/storage/jobs-repo';
import { createJobState } from '../state/job';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';

const picked = vi.hoisted(() => ({ file: null as File | null, handleFile: null as File | null }));

vi.mock('./file-access', () => ({
  pickFile: async () => picked.file,
  fileFromHandle: async () => picked.handleFile,
}));

const { ensureFile, reattachFiles } = await import('./recovery');
const { getDb } = await import('./persistence');

// 2 MiB, so the fingerprint covers distinct first and last mebibytes.
function recording(fill: number, lastModified = 1): File {
  const bytes = new Uint8Array(2 * 1024 * 1024).fill(fill);
  return new File([bytes], 'interview.mp4', { type: 'video/mp4', lastModified });
}

async function recoveredItem(original: File, withHandle = false): Promise<QueueItem> {
  const db = await getDb();
  if (!db) throw new Error('no database');
  await saveJob(db, {
    id: 'job-1',
    schemaVersion: 1,
    file: await identifyFile(original),
    media: { durationSec: 60, hasVideo: true } as unknown as MediaInfo,
    trackId: 1,
    settings: { modelId: 'tiny', language: 'auto', task: 'transcribe', wordTimestamps: false },
    status: 'interrupted',
    processedSec: 30,
    totalSec: 60,
    contextTokens: [],
    detectedLanguage: 'en',
    gaps: [],
    silentRanges: [],
    windowsDone: 1,
    activeMs: 1000,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  });
  const item: QueueItem = {
    id: 'job-1',
    file: null,
    name: original.name,
    size: original.size,
    lastModified: original.lastModified,
    mimeType: original.type,
    kind: 'video',
    addedAt: 1,
    probe: { status: 'pending' },
    selectedTrackId: 1,
    job: { ...createJobState(60), status: 'paused' },
    recovered: true,
    ...(withHandle ? { fileHandle: {} as FileSystemFileHandle } : {}),
  };
  useAppStore.setState({ items: [item] });
  return item;
}

function stored(): QueueItem {
  return useAppStore.getState().items[0]!;
}

beforeEach(() => {
  picked.file = null;
  picked.handleFile = null;
});

describe('reselecting the file of a recovered job', () => {
  it('accepts the original file, even when it was renamed', async () => {
    const original = recording(7);
    const item = await recoveredItem(original);
    picked.file = new File([original], 'renamed.mp4', { lastModified: 99 });
    await expect(ensureFile(item)).resolves.toBe(true);
    expect(stored().file?.name).toBe('renamed.mp4');
    expect(stored().job.error).toBeNull();
  });

  it('rejects a different recording with the same name and size', async () => {
    const item = await recoveredItem(recording(7));
    picked.file = recording(8);
    await expect(ensureFile(item)).resolves.toBe(false);
    expect(stored().file).toBeNull();
    expect(stored().job.error).toMatch(/contents differ/);
  });

  it('rejects a file of a different size', async () => {
    const item = await recoveredItem(recording(7));
    picked.file = new File([new Uint8Array(10)], 'interview.mp4');
    await expect(ensureFile(item)).resolves.toBe(false);
    expect(stored().job.error).toMatch(/different size/);
  });

  it('does nothing when the picker is dismissed', async () => {
    const item = await recoveredItem(recording(7));
    await expect(ensureFile(item)).resolves.toBe(false);
    expect(stored().file).toBeNull();
    expect(stored().job.error).toBeNull();
  });

  it('attaches a file added again to its restored entry instead of adding it twice', async () => {
    const original = recording(7);
    await recoveredItem(original);
    const other = new File(['other'], 'other.mp4', { lastModified: 3 });
    const result = await reattachFiles([new File([original], original.name, original), other]);
    expect(result.attached.map((item) => item.id)).toEqual(['job-1']);
    expect(result.unmatched).toEqual([other]);
    expect(result.mismatched).toEqual([]);
    expect(stored().file?.name).toBe('interview.mp4');
  });

  it('does not attach a different recording that only looks the same', async () => {
    await recoveredItem(recording(7));
    const lookalike = recording(8);
    const result = await reattachFiles([lookalike]);
    expect(result.attached).toEqual([]);
    expect(result.mismatched).toEqual([lookalike]);
    expect(stored().file).toBeNull();
  });

  it('reopens a remembered file handle without asking, after verifying it', async () => {
    const original = recording(7);
    const item = await recoveredItem(original, true);
    picked.handleFile = original;
    await expect(ensureFile(item)).resolves.toBe(true);
    expect(stored().file).toBe(original);
    expect(stored().fileHandle).toBeDefined();
  });
});
