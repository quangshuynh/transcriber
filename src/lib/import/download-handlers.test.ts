import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FAKE_CODE, fakeCompanion } from '../../../tests/helpers/fake-companion';
import { chunked, fakeServer, mediaReply } from '../../../tests/helpers/fake-fetch';
import { fixturePath } from '../../../tests/helpers/fixtures';
import { createFakeStorage, type FakeStorage } from '../../../tests/helpers/opfs';
import { DEFAULT_COMPANION_PORT } from '../companion/protocol';
import type { Handler } from '../workers/server';
import {
  createImportHandlers,
  parseDownloadJob,
  type DownloadJob,
  type DownloadResult,
  type ImportHandlerDeps,
} from './download-handlers';
import { RESUME_OVERLAP } from './retrieve';
import { IMPORT_DIRECTORY, MEMORY_IMPORT_LIMIT } from './storage';

const MP4 = new Uint8Array(readFileSync(fixturePath('speech.mp4')));

function job(overrides: Partial<DownloadJob> = {}): DownloadJob {
  return {
    itemId: 'item_one',
    url: 'https://media.example.com/talk.mp4',
    host: 'media.example.com',
    allowPrivateNetwork: false,
    resume: null,
    ...overrides,
  };
}

function setup(
  options: {
    storage?: FakeStorage;
    deps?: Partial<ImportHandlerDeps>;
    replies?: Parameters<typeof fakeServer>;
  } = {},
) {
  const storage = options.storage ?? createFakeStorage();
  const server = fakeServer(...(options.replies ?? []));
  const handlers = createImportHandlers({
    getDirectory: async () => storage.root,
    estimate: storage.estimate,
    fetch: server.fetch,
    ...options.deps,
  });
  const events: { type: string; payload: unknown }[] = [];
  const call = (type: string, payload: unknown) =>
    (handlers[type] as Handler)(payload, {
      requestId: `request-${type}`,
      signal: new AbortController().signal,
      emit: (eventType, eventPayload) => events.push({ type: eventType, payload: eventPayload }),
    });
  return {
    storage,
    server,
    events,
    call,
    download: (overrides: Partial<DownloadJob> = {}) =>
      call('download', job(overrides)) as Promise<DownloadResult>,
  };
}

async function contents(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

/** Waits until the condition holds, checking between macrotasks. */
async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting');
}

describe('import worker handlers', () => {
  it('stores a download on disk and returns the stored file', async () => {
    const { download, storage, events } = setup({ replies: [mediaReply(MP4)] });
    const result = await download();

    expect(result).toMatchObject({ outcome: 'stored', storage: 'opfs', bytes: MP4.byteLength });
    if (result.outcome !== 'stored') throw new Error('Expected a stored download');
    expect(await contents(result.file)).toEqual(MP4);
    expect(storage.stored('item_one')?.data).toEqual(MP4);
    expect(storage.stored('item_one')?.locked).toBe(false);
    expect(events[0]).toMatchObject({
      type: 'response',
      payload: { storage: 'opfs', resumedFrom: 0 },
    });
    expect(events.at(-1)).toEqual({
      type: 'progress',
      payload: { receivedBytes: MP4.byteLength, totalBytes: MP4.byteLength },
    });
  });

  it('keeps downloads in memory where files cannot be written in place', async () => {
    const storage = createFakeStorage({ syncHandles: false });
    const { download, call } = setup({ storage, replies: [mediaReply(MP4)] });

    expect(await call('capabilities', null)).toEqual({
      disk: false,
      memoryLimitBytes: MEMORY_IMPORT_LIMIT,
    });
    const result = await download();
    expect(result).toMatchObject({ outcome: 'stored', storage: 'memory' });
    if (result.outcome !== 'stored') throw new Error('Expected a stored download');
    expect(await contents(result.file)).toEqual(MP4);
    expect(storage.stored('item_one')).toBeUndefined();
  });

  it('keeps downloads in memory when the browser offers no private file system', async () => {
    const { download, call } = setup({
      deps: { getDirectory: async () => null },
      replies: [mediaReply(MP4)],
    });
    expect(await call('capabilities', null)).toMatchObject({ disk: false });
    expect(await download()).toMatchObject({ outcome: 'stored', storage: 'memory' });
  });

  it('reports disk storage when it works', async () => {
    const { call, storage } = setup();
    expect(await call('capabilities', null)).toMatchObject({ disk: true });
    // The check leaves nothing behind.
    expect(await call('list', null)).toEqual([]);
    expect(storage.quota.used).toBe(0);
  });

  it('throttles progress events', async () => {
    const { download, events } = setup({
      deps: { now: () => 0, progressIntervalMs: 1_000 },
      replies: [mediaReply(MP4)],
    });
    await download();

    const progress = events.filter((event) => event.type === 'progress');
    // The first update, then the final one; the chunks in between are not sent.
    expect(progress).toHaveLength(2);
    expect(chunked(MP4).length).toBeGreaterThan(2);
  });

  it('refuses a download the storage quota cannot hold, before storing anything', async () => {
    const storage = createFakeStorage({ quota: 50_000 });
    const { download, events } = setup({ storage, replies: [mediaReply(MP4)] });
    const result = await download();

    expect(result).toMatchObject({ outcome: 'failed', storage: 'opfs', storedBytes: 0 });
    if (result.outcome !== 'failed') throw new Error('Expected a failure');
    expect(result.error.code).toBe('storage-full');
    expect(result.error.message).toContain('95.1 KB');
    expect(result.error.message).toContain('50 KB');
    expect(events.some((event) => event.type === 'response')).toBe(false);
  });

  it('reports a disk that fills up during the download', async () => {
    const storage = createFakeStorage({ quota: 40_000 });
    const { download } = setup({
      storage,
      // No usable estimate: the quota is only discovered by writing.
      deps: { estimate: async () => ({}) },
      replies: [mediaReply(MP4)],
    });
    const result = await download();

    expect(result).toMatchObject({ outcome: 'failed', error: { code: 'storage-full' } });
  });

  it('keeps an interrupted download and continues it later', async () => {
    const lastModified = 'Mon, 01 Jun 2026 10:00:00 GMT';
    const headers = { 'last-modified': lastModified };
    const { download, storage, server } = setup({
      replies: [{ ...mediaReply(MP4, headers), failAfter: 5 }],
    });
    const first = await download();
    expect(first).toMatchObject({ outcome: 'failed', error: { code: 'interrupted' } });
    if (first.outcome !== 'failed') throw new Error('Expected a failure');
    expect(first.storedBytes).toBe(5 * 16 * 1024);
    expect(storage.stored('item_one')?.data.byteLength).toBe(first.storedBytes);

    const offset = first.storedBytes - RESUME_OVERLAP;
    server.queue({
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(MP4.byteLength - offset),
        'content-range': `bytes ${offset}-${MP4.byteLength - 1}/${MP4.byteLength}`,
        ...headers,
      },
      chunks: chunked(MP4.slice(offset)),
    });
    const second = await download({
      resume: { totalBytes: MP4.byteLength, lastModified, container: 'mp4' },
    });

    expect(server.calls[1]!.init.headers).toEqual({ Range: `bytes=${offset}-` });
    expect(second).toMatchObject({ outcome: 'stored', resumedFrom: offset });
    expect(storage.stored('item_one')?.data).toEqual(MP4);
  });

  it('continues an interrupted in-memory download within the session', async () => {
    const storage = createFakeStorage({ syncHandles: false });
    const { download, server } = setup({
      storage,
      replies: [{ ...mediaReply(MP4), failAfter: 5 }],
    });
    const first = await download();
    expect(first).toMatchObject({ outcome: 'failed', storage: 'memory', storedBytes: 81_920 });

    const offset = 81_920 - RESUME_OVERLAP;
    server.queue({
      status: 206,
      headers: {
        'content-length': String(MP4.byteLength - offset),
        'content-range': `bytes ${offset}-${MP4.byteLength - 1}/${MP4.byteLength}`,
      },
      chunks: chunked(MP4.slice(offset)),
    });
    const second = await download({
      resume: { totalBytes: MP4.byteLength, lastModified: null, container: 'mp4' },
    });
    expect(second).toMatchObject({ outcome: 'stored', storage: 'memory', resumedFrom: offset });
    if (second.outcome !== 'stored') throw new Error('Expected a stored download');
    expect(await contents(second.file)).toEqual(MP4);
  });

  it('cancels a running download and answers once its file is closed', async () => {
    const { download, call, storage, server } = setup({
      replies: [{ ...mediaReply(MP4), chunks: chunked(MP4).slice(0, 2), hang: true }],
    });
    const running = download();
    await until(() => (storage.stored('item_one')?.data.byteLength ?? 0) > 0);

    expect(await call('cancel', { itemId: 'item_one' })).toEqual({ cancelled: true });
    const result = await running;
    expect(result).toMatchObject({ outcome: 'failed', error: { code: 'cancelled' } });
    expect(storage.stored('item_one')?.locked).toBe(false);
    expect(server.calls).toHaveLength(1);
    expect(await call('cancel', { itemId: 'item_one' })).toEqual({ cancelled: false });
  });

  it('removes a download, stopping it first', async () => {
    const { download, call, storage } = setup({
      replies: [{ ...mediaReply(MP4), chunks: chunked(MP4).slice(0, 2), hang: true }],
    });
    const running = download();
    await until(() => (storage.stored('item_one')?.data.byteLength ?? 0) > 0);

    expect(await call('remove', { itemId: 'item_one' })).toEqual({ removed: true });
    expect((await running).outcome).toBe('failed');
    expect(storage.stored('item_one')).toBeUndefined();
    expect(storage.quota.used).toBe(0);
    expect(await call('remove', { itemId: 'item_one' })).toEqual({ removed: false });
  });

  it('forgets a removed in-memory partial download', async () => {
    const storage = createFakeStorage({ syncHandles: false });
    const { download, call, server } = setup({
      storage,
      replies: [{ ...mediaReply(MP4), failAfter: 5 }],
    });
    await download();
    await call('remove', { itemId: 'item_one' });
    server.queue(mediaReply(MP4));
    const result = await download({
      resume: { totalBytes: MP4.byteLength, lastModified: null, container: 'mp4' },
    });

    expect(server.calls[1]!.init.headers).toBeUndefined();
    expect(result).toMatchObject({ outcome: 'stored', resumedFrom: 0 });
  });

  it('lists stored downloads except those still running', async () => {
    const { download, call, storage } = setup({
      replies: [
        mediaReply(MP4),
        { ...mediaReply(MP4), chunks: chunked(MP4).slice(0, 1), hang: true },
      ],
    });
    await download({ itemId: 'item_done' });
    const running = download({ itemId: 'item_running' });
    await until(() => (storage.stored('item_running')?.data.byteLength ?? 0) > 0);

    expect(await call('list', null)).toEqual([
      expect.objectContaining({ itemId: 'item_done', size: MP4.byteLength }),
    ]);
    await call('cancel', { itemId: 'item_running' });
    await running;
  });

  it('opens a finished download again, but not one that is running or missing', async () => {
    const { download, call, storage } = setup({
      replies: [
        mediaReply(MP4),
        { ...mediaReply(MP4), chunks: chunked(MP4).slice(0, 1), hang: true },
      ],
    });
    await download({ itemId: 'item_done' });
    const opened = (await call('open', { itemId: 'item_done' })) as File;
    expect(await contents(opened)).toEqual(MP4);

    const running = download({ itemId: 'item_running' });
    await until(() => (storage.stored('item_running')?.data.byteLength ?? 0) > 0);
    expect(await call('open', { itemId: 'item_running' })).toBeNull();
    expect(await call('open', { itemId: 'item_missing' })).toBeNull();
    await expect(call('open', { itemId: '../escape' })).rejects.toThrow();
    await call('cancel', { itemId: 'item_running' });
    await running;
  });

  it('refuses a second download of the same item at the same time', async () => {
    const { download, call, storage } = setup({
      replies: [{ ...mediaReply(MP4), chunks: chunked(MP4).slice(0, 1), hang: true }],
    });
    const running = download();
    await until(() => (storage.stored('item_one')?.data.byteLength ?? 0) > 0);

    await expect(download()).rejects.toThrow('already being downloaded');
    await call('cancel', { itemId: 'item_one' });
    await running;
  });

  it('explains a failure instead of throwing it', async () => {
    const { download } = setup({ replies: [{ status: 404, chunks: [] }] });
    const result = await download();

    expect(result).toMatchObject({
      outcome: 'failed',
      error: { code: 'not-found', status: 404, retryable: false },
    });
  });

  it('validates requests', () => {
    expect(() => parseDownloadJob({ ...job(), itemId: '../escape' })).toThrow('Invalid item id');
    expect(() => parseDownloadJob({ ...job(), itemId: '' })).toThrow('Invalid item id');
    expect(() => parseDownloadJob({ ...job(), url: 42 })).toThrow('Invalid download request');
    expect(() => parseDownloadJob({ ...job(), resume: { totalBytes: -1 } })).toThrow(
      'Invalid resume details',
    );
    expect(parseDownloadJob({ ...job(), allowPrivateNetwork: 'yes' }).allowPrivateNetwork).toBe(
      false,
    );
    expect(IMPORT_DIRECTORY).toBe('transcriber-imports');
  });
});

describe('import worker handlers with the companion', () => {
  const MP3 = new Uint8Array(readFileSync(fixturePath('speech.mp3')));
  const PAGE = 'https://archive.org/details/town-hall';
  const port = DEFAULT_COMPANION_PORT;

  function companionSetup(recording: Parameters<ReturnType<typeof fakeCompanion>['publish']>[1]) {
    const companion = fakeCompanion({ paired: true });
    companion.publish(PAGE, { audio: MP3, ...recording });
    const access = { port, token: companion.token };
    const worker = setup({ deps: { fetch: companion.fetch, companionPollMs: 1 } });
    return {
      ...worker,
      companion,
      access,
      download: (overrides: Partial<DownloadJob> = {}) =>
        worker.download({ url: PAGE, host: 'archive.org', companion: access, ...overrides }),
    };
  }

  it('stores what the companion retrieved, reporting each stage', async () => {
    const { download, storage, events, companion } = companionSetup({
      states: ['queued', 'checking', 'retrieving', 'preparing'],
      metadata: { title: 'Town hall' },
    });
    const result = await download();

    expect(result).toMatchObject({
      outcome: 'stored',
      storage: 'opfs',
      bytes: MP3.byteLength,
      metadata: { filename: 'Town hall.mp3', details: { title: 'Town hall' } },
    });
    expect(storage.stored('item_one')?.data).toEqual(MP3);
    const types = events.map((event) => event.type);
    expect(types.slice(0, 6)).toEqual(['stage', 'stage', 'stage', 'stage', 'response', 'progress']);
    expect(companion.imports.size).toBe(0);
  });

  it('explains what the companion could not do', async () => {
    const { download } = companionSetup({ error: { code: 'protected' } });
    expect(await download()).toMatchObject({
      outcome: 'failed',
      error: { code: 'companion-protected', retryable: false },
      storedBytes: 0,
    });
  });

  it('stops the companion too when the download is cancelled', async () => {
    const { download, call, events, companion } = companionSetup({
      states: Array<'retrieving'>(10_000).fill('retrieving'),
    });
    const running = download();
    await until(() => events.length > 1);
    expect(await call('cancel', { itemId: 'item_one' })).toEqual({ cancelled: true });
    expect(await running).toMatchObject({ outcome: 'failed', error: { code: 'cancelled' } });
    expect(companion.imports.size).toBe(0);
  });

  it("deletes the companion's copy with the item, when it is given access", async () => {
    const { download, call, companion, access } = companionSetup({
      states: ['retrieving'],
      error: { code: 'interrupted', retryable: true },
    });
    await download();
    expect(companion.imports.size).toBe(1);

    await call('remove', { itemId: 'item_one' });
    expect(companion.imports.size).toBe(1);
    await call('remove', { itemId: 'item_one', companion: access });
    expect(companion.imports.size).toBe(0);

    // Not being able to reach it is no reason to fail: it deletes old media by itself.
    companion.stop();
    await expect(call('remove', { itemId: 'item_one', companion: access })).resolves.toBeDefined();
  });

  it('checks the connection details it is given', () => {
    const valid = { ...job(), companion: { port, token: 'token' } };
    expect(parseDownloadJob(valid).companion).toEqual({ port, token: 'token' });
    expect(parseDownloadJob(job()).companion).toBeNull();
    for (const companion of [
      'token',
      {},
      { port: '28726', token: 'token' },
      { port: 0, token: 'token' },
      { port: 65536, token: 'token' },
      { port: 80.5, token: 'token' },
      { port, token: null },
    ]) {
      expect(() => parseDownloadJob({ ...valid, companion })).toThrow('companion connection');
    }
  });

  it('connects step by step, and hands failures over with their details', async () => {
    const companion = fakeCompanion();
    const { call } = setup({ deps: { fetch: companion.fetch } });
    expect(await call('companion-health', { port })).toMatchObject({
      ok: true,
      value: { version: '2.1.0' },
    });
    const started = (await call('companion-start-pairing', { port })) as {
      value: { pairingId: string };
    };
    const { pairingId } = started.value;
    expect(
      await call('companion-confirm-pairing', { port, pairingId, code: 'WRON-GONE' }),
    ).toMatchObject({ ok: false, failure: { code: 'pairing-code-wrong', attemptsLeft: 4 } });
    const confirmed = (await call('companion-confirm-pairing', {
      port,
      pairingId,
      code: FAKE_CODE,
    })) as { value: { token: string } };
    const access = { port, token: confirmed.value.token };
    expect(await call('companion-capabilities', access)).toMatchObject({
      ok: true,
      value: { ffmpeg: { available: true } },
    });
    expect(await call('companion-end-session', access)).toEqual({ ok: true, value: undefined });
    expect(await call('companion-capabilities', access)).toMatchObject({
      ok: false,
      failure: { code: 'not-paired' },
    });
    companion.stop();
    expect(await call('companion-health', { port })).toMatchObject({
      ok: false,
      failure: { code: 'no-answer' },
    });
  });

  it('only ever contacts the companion on a port', async () => {
    const { call, server } = setup();
    for (const payload of [null, {}, { port: 'evil.example.com' }, { port: -1 }, { port: 1e9 }]) {
      await expect(call('companion-health', payload)).rejects.toThrow('Invalid companion request');
    }
    expect(server.calls).toHaveLength(0);
  });
});
