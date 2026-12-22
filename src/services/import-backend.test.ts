import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FAKE_CODE, fakeCompanion } from '../../tests/helpers/fake-companion';
import { chunked, fakeServer, mediaReply } from '../../tests/helpers/fake-fetch';
import { fixturePath } from '../../tests/helpers/fixtures';
import { createFakeStorage } from '../../tests/helpers/opfs';
import { createWorkerPair } from '../../tests/helpers/worker-pair';
import { CompanionError } from '../lib/companion/client';
import { DEFAULT_COMPANION_PORT } from '../lib/companion/protocol';
import type { CompanionStage } from '../lib/companion/retrieve';
import { createImportHandlers } from '../lib/import/download-handlers';
import type { ImportProgress } from '../lib/import/types';
import {
  createLocalImportBackend,
  createWorkerImportBackend,
  parseDownloadResult,
  type ImportBackend,
} from './import-backend';

const MP4 = new Uint8Array(readFileSync(fixturePath('speech.mp4')));

function backends(replies: Parameters<typeof fakeServer>) {
  const storage = createFakeStorage();
  const server = fakeServer(...replies);
  const handlers = createImportHandlers({
    getDirectory: async () => storage.root,
    estimate: storage.estimate,
    fetch: server.fetch,
    progressIntervalMs: 0,
  });
  return { storage, server, handlers };
}

const job = {
  itemId: 'item_one',
  url: 'https://media.example.com/talk.mp4',
  host: 'media.example.com',
  allowPrivateNetwork: false,
  resume: null,
};

describe.each([
  [
    'worker',
    (handlers: ReturnType<typeof backends>['handlers']): ImportBackend => {
      const pair = createWorkerPair(handlers);
      return createWorkerImportBackend(() => pair.worker);
    },
  ],
  ['local', createLocalImportBackend],
])('%s import backend', (_name, create) => {
  it('downloads with progress and returns the stored file', async () => {
    const { handlers, storage } = backends([mediaReply(MP4)]);
    const backend = create(handlers);
    const progress: ImportProgress[] = [];
    const responses: unknown[] = [];

    const result = await backend.download(job, {
      onResponse: (event) => responses.push(event),
      onProgress: (update) => progress.push(update),
    });

    expect(result.outcome).toBe('stored');
    if (result.outcome !== 'stored') throw new Error('Expected a stored download');
    expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(MP4);
    expect(result.metadata.filename).toBe('talk.mp4');
    expect(responses).toEqual([expect.objectContaining({ storage: 'opfs', resumedFrom: 0 })]);
    expect(progress.at(-1)).toEqual({ receivedBytes: MP4.byteLength, totalBytes: MP4.byteLength });
    expect(await backend.capabilities()).toMatchObject({ disk: true });
    expect(await backend.list()).toEqual([expect.objectContaining({ itemId: 'item_one' })]);

    await backend.remove('item_one');
    expect(storage.stored('item_one')).toBeUndefined();
    expect(await backend.list()).toEqual([]);
  });

  it('passes failures through with their explanation', async () => {
    const { handlers } = backends([{ status: 403, chunks: [] }]);
    const result = await create(handlers).download(job);

    expect(result).toMatchObject({
      outcome: 'failed',
      error: { code: 'access-denied', status: 403, retryable: false },
      storedBytes: 0,
    });
  });

  it('connects to the companion and retrieves media through it', async () => {
    const MP3 = new Uint8Array(readFileSync(fixturePath('speech.mp3')));
    const companion = fakeCompanion();
    companion.publish('https://archive.org/details/town-hall', {
      states: ['checking', 'retrieving'],
      metadata: { title: 'Town hall', creator: 'City of Example' },
      audio: MP3,
    });
    const storage = createFakeStorage();
    const backend = create(
      createImportHandlers({
        getDirectory: async () => storage.root,
        fetch: companion.fetch,
        companionPollMs: 1,
      }),
    );
    const port = DEFAULT_COMPANION_PORT;
    const code = async (call: Promise<unknown>) => {
      const error = await call.then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(CompanionError);
      return (error as CompanionError).failure.code;
    };

    expect(await backend.companion.health(port)).toMatchObject({ version: '2.1.0' });
    const { pairingId } = await backend.companion.startPairing(port);
    expect(
      await code(backend.companion.confirmPairing(port, { pairingId, code: 'WRON-GONE' })),
    ).toBe('pairing-code-wrong');
    const session = await backend.companion.confirmPairing(port, { pairingId, code: FAKE_CODE });
    const access = { port, token: session.token };
    expect((await backend.companion.capabilities(access)).ytDlp.available).toBe(true);

    const stages: CompanionStage[] = [];
    const result = await backend.download(
      {
        ...job,
        url: 'https://archive.org/details/town-hall',
        host: 'archive.org',
        companion: access,
      },
      { onStage: (stage) => stages.push(stage) },
    );
    expect(stages.map((stage) => [stage.stage, stage.title])).toEqual([
      ['checking', null],
      ['retrieving', 'Town hall'],
    ]);
    if (result.outcome !== 'stored') throw new Error('Expected a stored download');
    expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(MP3);
    expect(result.metadata.details).toMatchObject({ creator: 'City of Example' });

    await backend.companion.endSession(access);
    expect(await code(backend.companion.capabilities(access))).toBe('not-paired');
    companion.stop();
    expect(await code(backend.companion.health(port))).toBe('no-answer');
    companion.start();
    companion.hold();
    const controller = new AbortController();
    const waiting = code(backend.companion.health(port, { signal: controller.signal }));
    controller.abort();
    expect(await waiting).toBe('cancelled');
  });

  it('cancels a running download', async () => {
    const { handlers, storage } = backends([
      { ...mediaReply(MP4), chunks: chunked(MP4).slice(0, 2), hang: true },
    ]);
    const backend = create(handlers);
    let received = 0;
    const running = backend.download(job, {
      onProgress: (update) => {
        received = update.receivedBytes;
      },
    });
    while (received === 0) await new Promise((resolve) => setTimeout(resolve, 5));

    await backend.cancel('item_one');
    expect(await running).toMatchObject({ outcome: 'failed', error: { code: 'cancelled' } });
    expect(storage.stored('item_one')?.locked).toBe(false);
  });
});

describe('parseDownloadResult', () => {
  it('rejects malformed results', () => {
    expect(() => parseDownloadResult(null)).toThrow('unexpected result');
    expect(() =>
      parseDownloadResult({ outcome: 'stored', storage: 'opfs', file: 'not a blob' }),
    ).toThrow('unexpected result');
    expect(() =>
      parseDownloadResult({
        outcome: 'failed',
        storage: 'disk',
        error: { code: 'unknown', message: 'x', retryable: true },
        storedBytes: 0,
      }),
    ).toThrow('unexpected result');
    const details = {
      platform: 'Internet Archive',
      title: 'Town hall',
      creator: null,
      webpageUrl: null,
      durationSeconds: 11,
      codec: 'mp3',
      preparation: 'original',
    };
    const stored = (changes: object) => ({
      outcome: 'stored',
      storage: 'opfs',
      file: new Blob(['x']),
      bytes: 1,
      resumedFrom: 0,
      metadata: {
        filename: 'a.mp3',
        contentType: null,
        totalBytes: 1,
        lastModified: null,
        finalDisplayUrl: null,
        container: 'mp3',
        details: { ...details, ...changes },
      },
    });
    expect(parseDownloadResult(stored({}))).toMatchObject({ metadata: { details } });
    expect(() => parseDownloadResult(stored({ title: { evil: true } }))).toThrow(
      'unexpected result',
    );
    expect(() => parseDownloadResult(stored({ preparation: 'guessed' }))).toThrow(
      'unexpected result',
    );
  });
});
