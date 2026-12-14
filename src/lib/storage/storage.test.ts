import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';
import type { MediaInfo } from '../media/types';
import type { TranscriptSegment } from '../transcript/types';
import { openTranscriberDb, type Db, type JobRecord } from './db';
import { compareIdentity, fingerprintFile, identifyFile } from './fingerprint';
import {
  clearHistory,
  deleteJob,
  loadEdits,
  loadImports,
  loadJob,
  loadJobs,
  loadSegments,
  markInterruptedJobs,
  replaceSegments,
  saveEdits,
  saveJob,
  saveWindow,
} from './jobs-repo';

let db: Db;
let counter = 0;

const MEDIA = { container: 'mp4', durationSec: 60 } as unknown as MediaInfo;

function record(id: string, overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id,
    schemaVersion: 1,
    file: { name: `${id}.mp4`, size: 10, lastModified: 1, type: 'video/mp4', fingerprint: 'abc' },
    media: MEDIA,
    trackId: 1,
    settings: { modelId: 'tiny', language: 'auto', task: 'transcribe', wordTimestamps: false },
    status: 'running',
    processedSec: 0,
    totalSec: 60,
    contextTokens: [],
    detectedLanguage: null,
    gaps: [],
    silentRanges: [],
    windowsDone: 0,
    activeMs: 0,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...overrides,
  };
}

const seg = (start: number, text: string): TranscriptSegment => ({
  id: `s${start}`,
  start,
  end: start + 1,
  text,
});

beforeEach(async () => {
  db = await openTranscriberDb(`test-${++counter}`);
});

describe('job storage', () => {
  it('creates the schema and round-trips a job', async () => {
    expect([...db.objectStoreNames].sort()).toEqual(['documents', 'imports', 'jobs', 'segments']);
    await saveJob(db, record('a'));
    expect((await loadJob(db, 'a'))?.file.name).toBe('a.mp4');
  });

  it('stores a window’s segments and checkpoint together', async () => {
    await saveJob(db, record('a'));
    await saveWindow(db, 'a', [seg(0, 'one'), seg(5, 'two')], {
      processedSec: 30,
      contextTokens: [1, 2],
      detectedLanguage: 'en',
    });
    const job = await loadJob(db, 'a');
    expect(job).toMatchObject({ processedSec: 30, contextTokens: [1, 2], detectedLanguage: 'en' });
    expect((await loadSegments(db, 'a')).map((segment) => segment.text)).toEqual(['one', 'two']);
  });

  it('writes nothing when the job record is missing', async () => {
    await expect(saveWindow(db, 'missing', [seg(0, 'x')], { processedSec: 30 })).rejects.toThrow();
    expect(await loadSegments(db, 'missing')).toEqual([]);
  });

  it('returns segments in time order even when a retried range is stored later', async () => {
    await saveJob(db, record('a'));
    await saveWindow(db, 'a', [seg(0, 'first'), seg(60, 'third')], { processedSec: 90 });
    await saveWindow(db, 'a', [seg(30, 'second')], {});
    expect((await loadSegments(db, 'a')).map((segment) => segment.text)).toEqual([
      'first',
      'second',
      'third',
    ]);
  });

  it('keeps jobs separate and deletes a job with its segments', async () => {
    await saveJob(db, record('a', { updatedAt: 1 }));
    await saveJob(db, record('b', { updatedAt: 2 }));
    await saveWindow(db, 'a', [seg(0, 'a1')], {});
    await saveWindow(db, 'b', [seg(0, 'b1')], {});
    expect((await loadJobs(db)).map((job) => job.id)).toEqual(['b', 'a']);
    await deleteJob(db, 'a');
    expect(await loadJob(db, 'a')).toBeUndefined();
    expect(await loadSegments(db, 'a')).toEqual([]);
    expect(await loadSegments(db, 'b')).toHaveLength(1);
    await clearHistory(db);
    expect(await loadJobs(db)).toEqual([]);
  });

  it('replaces all segments of a job', async () => {
    await saveJob(db, record('a'));
    await saveWindow(db, 'a', [seg(0, 'old'), seg(1, 'old2')], {});
    await replaceSegments(db, 'a', [seg(0, 'new')]);
    expect((await loadSegments(db, 'a')).map((segment) => segment.text)).toEqual(['new']);
  });

  it('marks jobs that were running when the page closed as interrupted', async () => {
    await saveJob(db, record('running', { status: 'running' }));
    await saveJob(db, record('done', { status: 'completed' }));
    const interrupted = await markInterruptedJobs(db);
    expect(interrupted.map((job) => job.id)).toEqual(['running']);
    expect((await loadJob(db, 'running'))?.status).toBe('interrupted');
    expect((await loadJob(db, 'done'))?.status).toBe('completed');
  });

  it('leaves jobs that are running in another tab alone', async () => {
    await saveJob(db, record('elsewhere', { status: 'running' }));
    await saveJob(db, record('crashed', { status: 'running' }));
    const interrupted = await markInterruptedJobs(db, new Set(['elsewhere']));
    expect(interrupted.map((job) => job.id)).toEqual(['crashed']);
    expect((await loadJob(db, 'elsewhere'))?.status).toBe('running');
  });

  it('preserves Unicode text exactly', async () => {
    await saveJob(db, record('a'));
    const text = 'Grüße aus Köln — 東京 — مرحبا 👋';
    await saveWindow(db, 'a', [seg(0, text)], {});
    expect((await loadSegments(db, 'a'))[0]?.text).toBe(text);
  });
});

describe('file identity', () => {
  const file = (content: string, name = 'clip.mp4') =>
    new File([content], name, { lastModified: 5, type: 'video/mp4' });

  it('fingerprints content deterministically', async () => {
    expect(await fingerprintFile(file('abc'))).toBe(await fingerprintFile(file('abc')));
    expect(await fingerprintFile(file('abc'))).not.toBe(await fingerprintFile(file('abd')));
  });

  it('accepts the same recording even if it was renamed', async () => {
    const identity = await identifyFile(file('same content'));
    expect(await compareIdentity(identity, file('same content', 'renamed.mp4'))).toBeNull();
  });

  it('rejects a different file by size or content', async () => {
    const identity = await identifyFile(file('original!'));
    expect(await compareIdentity(identity, file('shorter'))).toBe('size');
    expect(await compareIdentity(identity, file('changed!!'))).toBe('content');
  });
});

describe('schema migration', () => {
  it('upgrades a version 1 database to the current version without losing data', async () => {
    const name = `migration-${++counter}`;
    // A database as created by the first released schema (jobs and segments only).
    const v1 = await openDB(name, 1, {
      upgrade(database) {
        const jobs = database.createObjectStore('jobs', { keyPath: 'id' });
        jobs.createIndex('byUpdated', 'updatedAt');
        database.createObjectStore('segments', { keyPath: ['jobId', 'start', 'id'] });
      },
    });
    await v1.put('jobs', record('old'));
    await v1.put('segments', { ...seg(0, 'kept'), jobId: 'old' });
    v1.close();

    const upgraded = await openTranscriberDb(name);
    expect([...upgraded.objectStoreNames].sort()).toEqual([
      'documents',
      'imports',
      'jobs',
      'segments',
    ]);
    expect((await loadJob(upgraded, 'old'))?.file.name).toBe('old.mp4');
    expect((await loadSegments(upgraded, 'old')).map((segment) => segment.text)).toEqual(['kept']);
    upgraded.close();
  });

  it('adds the store for links to a version 2 database, keeping its edits', async () => {
    const name = `migration-${++counter}`;
    const v2 = await openDB(name, 2, {
      upgrade(database) {
        const jobs = database.createObjectStore('jobs', { keyPath: 'id' });
        jobs.createIndex('byUpdated', 'updatedAt');
        database.createObjectStore('segments', { keyPath: ['jobId', 'start', 'id'] });
        database.createObjectStore('documents', { keyPath: 'jobId' });
      },
    });
    await v2.put('jobs', record('old'));
    await v2.put('documents', { jobId: 'old', edits: { s0: 'edited' }, updatedAt: 1 });
    v2.close();

    const upgraded = await openTranscriberDb(name);
    expect(upgraded.objectStoreNames.contains('imports')).toBe(true);
    expect(await loadEdits(upgraded, 'old')).toEqual({ s0: 'edited' });
    expect(await loadImports(upgraded)).toEqual([]);
    upgraded.close();
  });
});

describe('edit storage', () => {
  it('stores edits separately from the original segments and deletes them with the job', async () => {
    await saveJob(db, record('a'));
    await saveWindow(db, 'a', [seg(0, 'original')], {});
    await saveEdits(db, 'a', { s0: 'edited' });
    expect(await loadEdits(db, 'a')).toEqual({ s0: 'edited' });
    expect((await loadSegments(db, 'a'))[0]?.text).toBe('original');
    await saveEdits(db, 'a', {});
    expect(await loadEdits(db, 'a')).toEqual({});
    await saveEdits(db, 'a', { s0: 'again' });
    await deleteJob(db, 'a');
    expect(await loadEdits(db, 'a')).toEqual({});
  });
});
