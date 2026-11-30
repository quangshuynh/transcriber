import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocks } from '../../tests/helpers/locks';
import type { MediaInfo } from '../lib/media/types';
import type { JobRecord, StoredJobStatus } from '../lib/storage/db';
import {
  clearHistory,
  loadJob,
  loadJobs,
  loadSegments,
  saveJob,
  saveWindow,
} from '../lib/storage/jobs-repo';
import { createJobState, type JobStatus } from '../state/job';
import type { QueueItem } from '../state/types';
import { getDb, persistence } from './persistence';

function stored(id: string, status: StoredJobStatus, extra: Partial<JobRecord> = {}): JobRecord {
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
    ...extra,
  };
}

function media(): MediaInfo {
  return {
    container: 'wav',
    containerName: 'WAV',
    mimeType: 'audio/wav',
    durationSec: 60,
    hasVideo: false,
    videoCodec: null,
    audioTracks: [
      {
        id: 1,
        number: 1,
        codec: 'pcm-s16',
        internalCodec: null,
        channels: 1,
        sampleRate: 16000,
        language: null,
        name: null,
        isDefault: true,
        decodable: true,
        durationSec: 60,
      },
    ],
    defaultAudioTrackId: 1,
    encrypted: false,
    truncatedAtSec: null,
  };
}

/** A file in the queue, as the store holds it. */
function queued(id: string, status: JobStatus = 'waiting', extra: Partial<QueueItem> = {}) {
  const item: QueueItem = {
    id,
    file: new File([`contents of ${id}`], `${id}.wav`, { type: 'audio/wav', lastModified: 5 }),
    name: `${id}.wav`,
    size: `contents of ${id}`.length,
    lastModified: 5,
    mimeType: 'audio/wav',
    kind: 'audio',
    addedAt: 1,
    probe: { status: 'ready', info: media() },
    selectedTrackId: 1,
    job: { ...createJobState(60), status },
    ...extra,
  };
  return item;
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

describe('restoring the queue after a reload', () => {
  it('restores every file that was in the queue, in order', async () => {
    const db = await database();
    await saveJob(db, stored('done', 'completed', { queueIndex: 0, processedSec: 120 }));
    await saveWindow(db, 'done', [{ id: 's1', start: 1, end: 2, text: ' Hello.' }], {});
    await saveJob(db, stored('halted', 'running', { queueIndex: 1 }));
    await saveJob(db, stored('later', 'waiting', { queueIndex: 3, processedSec: 0 }));
    await saveJob(db, stored('next', 'waiting', { queueIndex: 2, processedSec: 0 }));
    // Taken out of the queue earlier: it stays in History only.
    await saveJob(db, stored('removed', 'completed', { queueIndex: null }));

    const restored = await persistence.restoreQueue();
    expect(restored.map((item) => `${item.id}:${item.job.status}`)).toEqual([
      'done:completed',
      'halted:interrupted',
      'next:waiting',
      'later:waiting',
    ]);
    expect(restored[0]?.job.segments.map((segment) => segment.text)).toEqual([' Hello.']);
    expect(restored.every((item) => item.file === null)).toBe(true);
    expect((await loadJob(db, 'halted'))?.status).toBe('interrupted');
  });

  it('never restores a finished job as one still to do', async () => {
    const db = await database();
    for (const [index, status] of (
      ['completed', 'incomplete', 'failed', 'cancelled'] as const
    ).entries()) {
      await saveJob(db, stored(status, status, { queueIndex: index }));
    }
    const restored = await persistence.restoreQueue();
    expect(restored.map((item) => item.job.status)).toEqual([
      'completed',
      'incomplete',
      'failed',
      'cancelled',
    ]);
    expect(restored.every((item) => item.job.note === null)).toBe(true);
  });

  it('still recovers unfinished jobs saved by the previous version', async () => {
    const db = await database();
    // Version 1.0 stored no queue position and kept finished jobs in History only.
    await saveJob(db, stored('old-running', 'running'));
    await saveJob(db, stored('old-paused', 'paused'));
    await saveJob(db, stored('old-completed', 'completed'));
    const restored = await persistence.restoreQueue();
    expect(restored.map((item) => `${item.id}:${item.job.status}`).sort()).toEqual([
      'old-paused:paused',
      'old-running:interrupted',
    ]);
  });

  it('leaves jobs that another tab has open alone', async () => {
    const db = await database();
    await saveJob(db, stored('crashed', 'running', { queueIndex: 0 }));
    await saveJob(db, stored('paused', 'paused', { queueIndex: 1 }));
    await saveJob(db, stored('running-elsewhere', 'running', { queueIndex: 0 }));
    await saveJob(db, stored('paused-elsewhere', 'paused'));
    shared.holdElsewhere('transcriber-job-running-elsewhere');
    shared.holdElsewhere('transcriber-job-paused-elsewhere');

    const restored = await persistence.restoreQueue();
    expect(restored.map((item) => item.id)).toEqual(['crashed', 'paused']);
    // Only the job that was running when the page closed is described as interrupted.
    const note = (id: string) => restored.find((item) => item.id === id)?.job.note;
    expect(note('crashed')).toMatch(/interrupted when the page closed/);
    expect(note('paused')).toBeNull();
    expect((await loadJob(db, 'crashed'))?.status).toBe('interrupted');
    expect((await loadJob(db, 'running-elsewhere'))?.status).toBe('running');
    // The restored jobs now belong to this tab.
    expect(shared.isHeld('transcriber-job-crashed')).toBe(true);
    expect(shared.isHeld('transcriber-job-paused')).toBe(true);
  });

  it('still describes a job as interrupted when an earlier visit marked it', async () => {
    const db = await database();
    await saveJob(db, stored('earlier', 'interrupted'));
    const [restored] = await persistence.restoreQueue();
    expect(restored?.job.note).toMatch(/interrupted when the page closed/);
  });

  it('recovers a job once the page that is reloading lets go of it', async () => {
    const db = await database();
    await saveJob(db, stored('reloaded', 'running'));
    const release = shared.holdElsewhere('transcriber-job-reloaded');
    setTimeout(release, 50);
    const restored = await persistence.restoreQueue();
    expect(restored.map((item) => item.id)).toEqual(['reloaded']);
  });
});

describe('saving the queue', () => {
  it('stores waiting files with their place in the queue', async () => {
    const checking = queued('checking', 'waiting', { probe: { status: 'pending' } });
    await persistence.syncQueue([queued('a'), checking, queued('b')]);
    const records = await loadJobs(await database());
    expect(
      records.map((record) => `${record.id}:${record.status}:${record.queueIndex}`).sort(),
    ).toEqual(['a:waiting:0', 'b:waiting:2']);
    // A waiting file is identified like a started one, so it can be matched when reselected.
    const a = records.find((record) => record.id === 'a');
    expect(a?.file).toMatchObject({ name: 'a.wav', size: 13, lastModified: 5 });
    expect(a?.file.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('moves files up when one is taken out, and forgets a file that never started', async () => {
    const db = await database();
    await persistence.syncQueue([queued('a'), queued('b'), queued('c', 'completed')]);
    await saveWindow(db, 'c', [{ id: 's1', start: 1, end: 2, text: ' Done.' }], {
      status: 'completed',
    });
    await persistence.syncQueue([queued('b')]);
    const byId = new Map((await loadJobs(db)).map((record) => [record.id, record]));
    expect(byId.get('a')).toBeUndefined();
    expect(byId.get('b')?.queueIndex).toBe(0);
    // A transcript taken out of the queue stays in History.
    expect(byId.get('c')).toMatchObject({ status: 'completed', queueIndex: null });
    expect(await loadSegments(db, 'c')).toHaveLength(1);
  });

  it('does not overwrite a job that started while the queue was being saved', async () => {
    const db = await database();
    const item = queued('a', 'transcribing');
    await persistence.startJob(item, {
      modelId: 'tiny',
      device: 'auto',
      language: 'en',
      task: 'transcribe',
      wordTimestamps: false,
      initialPrompt: '',
      conditionOnPreviousText: true,
      detectLanguagePerWindow: false,
    });
    await saveWindow(db, 'a', [], { processedSec: 30 });
    await persistence.syncQueue([item]);
    expect(await loadJob(db, 'a')).toMatchObject({
      status: 'running',
      processedSec: 30,
      queueIndex: 0,
    });
  });
});
