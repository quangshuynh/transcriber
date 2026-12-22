import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocks } from '../../tests/helpers/locks';
import { describeImportError } from '../lib/import/errors';
import { createRemoteSource, type ImportState } from '../lib/import/types';
import { checkMediaUrl } from '../lib/import/url';
import type { MediaInfo } from '../lib/media/types';
import type { ImportRecord, JobRecord, StoredJobStatus } from '../lib/storage/db';
import {
  clearHistory,
  loadImports,
  loadJob,
  loadJobs,
  loadSegments,
  saveImport,
  saveJob,
  saveWindow,
} from '../lib/storage/jobs-repo';
import { createJobState, type JobStatus } from '../state/job';
import type { QueueItem } from '../state/types';
import { getDb, persistence, storedSource } from './persistence';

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

/** A link in the queue, its import in the given state; with `arrived`, its media is inspected. */
function link(
  id: string,
  url: string,
  state: Partial<ImportState> = {},
  arrived = false,
): QueueItem {
  const check = checkMediaUrl(url, { allowPrivateNetwork: false, pageProtocol: 'https:' });
  if (!check.ok) throw new Error(check.error.message);
  const source = createRemoteSource(check.descriptor, true);
  const base = queued(id);
  return {
    ...base,
    ...(arrived ? {} : { file: null, size: 0, probe: { status: 'pending' as const } }),
    name: 'talk.mp4',
    kind: 'video',
    source: {
      ...source,
      ...(arrived ? { importedAt: 7 } : {}),
      import: { ...source.import, ...state },
    },
  };
}

const SIGNED = 'https://bucket.example.com/talk.mp4?X-Amz-Signature=secret&X-Amz-Expires=600';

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

describe('links in the saved queue', () => {
  it('stores a link before its media arrives, but never a signed link', async () => {
    await persistence.syncQueue([
      link('signed-1', SIGNED, { status: 'downloading', receivedBytes: 1000 }),
      link('plain-1', 'https://example.com/talk.mp4', { status: 'queued' }),
    ]);
    const db = await database();
    const records = new Map((await loadImports(db)).map((record) => [record.id, record]));
    expect(await loadJobs(db)).toHaveLength(0);
    expect(records.get('signed-1')).toMatchObject({
      queueIndex: 0,
      name: 'talk.mp4',
      jobStatus: 'waiting',
      source: {
        url: null,
        displayUrl: 'https://bucket.example.com/talk.mp4',
        redacted: true,
        import: { status: 'downloading', autoTranscribe: true },
      },
    });
    expect(JSON.stringify(records.get('signed-1'))).not.toContain('secret');
    // A link without access parameters is kept, so its import can be retried after a reload.
    expect(records.get('plain-1')?.source.url).toBe('https://example.com/talk.mp4');
  });

  it('keeps where imported media came from with its transcript', async () => {
    await persistence.syncQueue([link('arrived-1', SIGNED, { status: 'ready' }, true)]);
    const db = await database();
    expect(await loadImports(db)).toHaveLength(0);
    expect((await loadJob(db, 'arrived-1'))?.source).toMatchObject({
      url: null,
      displayUrl: 'https://bucket.example.com/talk.mp4',
      importedAt: 7,
      import: { status: 'ready' },
    });
  });

  it('moves a link from the imports to the jobs once its media is inspected', async () => {
    const waiting = link('moving-1', 'https://example.com/talk.mp4', { status: 'downloading' });
    await persistence.syncQueue([waiting]);
    const db = await database();
    expect(await loadImports(db)).toHaveLength(1);
    await persistence.syncQueue([link('moving-1', 'https://example.com/talk.mp4', {}, true)]);
    expect(await loadImports(db)).toHaveLength(0);
    expect(await loadJob(db, 'moving-1')).toMatchObject({ queueIndex: 0, status: 'waiting' });
  });

  it('forgets a link taken out of the queue before its media arrived', async () => {
    await persistence.syncQueue([link('gone-1', 'https://example.com/talk.mp4')]);
    await persistence.syncQueue([]);
    expect(await loadImports(await database())).toHaveLength(0);
  });

  it('restores links in their place, with downloads under way interrupted', async () => {
    const db = await database();
    await saveJob(db, stored('local', 'waiting', { queueIndex: 0, processedSec: 0 }));
    const downloading = link('restored-1', SIGNED, { status: 'downloading', receivedBytes: 500 });
    const failed = link('restored-2', 'https://example.com/missing.mp4', {
      status: 'failed',
      error: describeImportError('not-found', { status: 404 }),
    });
    const record = (item: QueueItem, queueIndex: number, jobStatus: ImportRecord['jobStatus']) => ({
      id: item.id,
      queueIndex,
      name: item.name,
      kind: item.kind,
      jobStatus,
      source: storedSource(item.source!),
      createdAt: 1,
      updatedAt: 1,
    });
    await saveImport(db, record(failed, 2, 'failed'));
    await saveImport(db, record(downloading, 1, 'waiting'));

    const restored = await persistence.restoreQueue();
    expect(restored.map((item) => item.id)).toEqual(['local', 'restored-1', 'restored-2']);
    const [, first, second] = restored;
    expect(first).toMatchObject({
      file: null,
      probe: { status: 'pending' },
      job: { status: 'waiting' },
      source: {
        url: null,
        displayUrl: 'https://bucket.example.com/talk.mp4',
        import: { status: 'interrupted', autoTranscribe: true, storage: null },
      },
    });
    expect(first?.source?.import.error?.message).toBe('The import stopped when the page closed.');
    expect(second).toMatchObject({
      job: { status: 'failed', error: expect.stringContaining('Nothing was found') },
      source: { url: 'https://example.com/missing.mp4', import: { status: 'failed' } },
    });
  });

  it('keeps what the companion found out about a recording, but not its connection', async () => {
    const page = 'https://archive.org/details/town-hall';
    const details = {
      platform: 'Internet Archive',
      title: 'Town hall',
      creator: 'City of Example',
      webpageUrl: page,
      durationSeconds: 120,
      codec: 'mp3',
      preparation: 'original' as const,
    };
    const item = link('companion-1', page, { status: 'ready' }, true);
    item.source!.metadata = {
      filename: 'Town hall.mp3',
      contentType: 'audio/mpeg',
      totalBytes: 1000,
      lastModified: null,
      finalDisplayUrl: null,
      container: 'mp3',
      details,
    };
    await persistence.syncQueue([item]);
    const [restored] = await persistence.restoreQueue();
    expect(restored?.source).toMatchObject({ provider: 'companion', url: page });
    expect(restored?.source?.metadata?.details).toEqual(details);

    // What the companion was doing when the page closed says nothing about it now.
    const companion = {
      stage: 'retrieving' as const,
      receivedBytes: 1,
      totalBytes: 2,
      preparedSeconds: null,
      durationSeconds: null,
    };
    await persistence.syncQueue([link('companion-2', page, { status: 'retrieving', companion })]);
    const again = (await persistence.restoreQueue()).find((entry) => entry.id === 'companion-2');
    expect(again?.source?.import).toMatchObject({ status: 'interrupted' });
    expect(again?.source?.import.companion ?? null).toBeNull();
  });

  it('restores the source of an imported transcript', async () => {
    const db = await database();
    const item = link('restored-3', 'https://example.com/talk.mp4', { status: 'ready' }, true);
    await saveJob(
      db,
      stored('restored-3', 'completed', { queueIndex: 0, source: storedSource(item.source!) }),
    );
    const [restored] = await persistence.restoreQueue();
    expect(restored?.source).toMatchObject({
      url: 'https://example.com/talk.mp4',
      displayUrl: 'https://example.com/talk.mp4',
      import: { status: 'ready' },
    });
  });
});
