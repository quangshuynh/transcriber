import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocks } from '../../tests/helpers/locks';
import type { MediaInfo } from '../lib/media/types';
import type { JobRecord, StoredJobStatus } from '../lib/storage/db';
import { clearHistory, loadJob, saveJob } from '../lib/storage/jobs-repo';
import { getDb, persistence } from './persistence';

function stored(id: string, status: StoredJobStatus): JobRecord {
  return {
    id,
    schemaVersion: 1,
    file: { name: `${id}.wav`, size: 1, lastModified: 1, type: 'audio/wav', fingerprint: null },
    media: { durationSec: 120, hasVideo: false } as unknown as MediaInfo,
    trackId: 1,
    settings: { modelId: 'tiny', language: 'auto', task: 'transcribe', wordTimestamps: false },
    status,
    processedSec: 30,
    totalSec: 120,
    contextTokens: [],
    detectedLanguage: null,
    gaps: [],
    silentRanges: [],
    windowsDone: 1,
    activeMs: 0,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
}

let shared: ReturnType<typeof createLocks>;

async function database() {
  const db = await getDb();
  if (!db) throw new Error('IndexedDB is unavailable');
  return db;
}

beforeEach(async () => {
  shared = createLocks();
  vi.stubGlobal('navigator', { locks: shared.locks });
  await clearHistory(await database());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('recovery after a reload', () => {
  it('leaves jobs that another tab has open alone', async () => {
    const db = await database();
    await saveJob(db, stored('crashed', 'running'));
    await saveJob(db, stored('paused', 'paused'));
    await saveJob(db, stored('running-elsewhere', 'running'));
    await saveJob(db, stored('paused-elsewhere', 'paused'));
    shared.holdElsewhere('transcriber-job-running-elsewhere');
    shared.holdElsewhere('transcriber-job-paused-elsewhere');

    const recovered = await persistence.recover();
    expect(recovered.map((item) => item.id).sort()).toEqual(['crashed', 'paused']);
    // Only the job that was running when the page closed is described as interrupted.
    const note = (id: string) => recovered.find((item) => item.id === id)?.job.note;
    expect(note('crashed')).toMatch(/interrupted when the page closed/);
    expect(note('paused')).toBeNull();
    expect((await loadJob(db, 'crashed'))?.status).toBe('interrupted');
    expect((await loadJob(db, 'running-elsewhere'))?.status).toBe('running');
    // The recovered jobs now belong to this tab.
    expect(shared.isHeld('transcriber-job-crashed')).toBe(true);
    expect(shared.isHeld('transcriber-job-paused')).toBe(true);
  });

  it('still describes a job as interrupted when an earlier visit marked it', async () => {
    const db = await database();
    await saveJob(db, stored('earlier', 'interrupted'));
    const [recovered] = await persistence.recover();
    expect(recovered?.job.note).toMatch(/interrupted when the page closed/);
  });

  it('recovers a job once the page that is reloading lets go of it', async () => {
    const db = await database();
    await saveJob(db, stored('reloaded', 'running'));
    const release = shared.holdElsewhere('transcriber-job-reloaded');
    setTimeout(release, 50);
    const recovered = await persistence.recover();
    expect(recovered.map((item) => item.id)).toEqual(['reloaded']);
  });
});
