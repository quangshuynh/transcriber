import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeCompanion, type FakeRecording } from '../../../tests/helpers/fake-companion';
import { fixturePath } from '../../../tests/helpers/fixtures';
import { ImportError } from '../import/errors';
import type { ResumeInfo } from '../import/retrieve';
import { BlobSink } from '../import/storage';
import type { RemoteMediaMetadata } from '../import/types';
import { DEFAULT_COMPANION_PORT } from './protocol';
import { retrieveThroughCompanion, type CompanionStage } from './retrieve';

const SPEECH = new Uint8Array(readFileSync(fixturePath('speech.mp3')));
/** Long enough to be continued: a resumed download overlaps by 64 KB. */
const LONG = new Uint8Array(300_000);
LONG.set(SPEECH.subarray(0, LONG.length));

const LINK = 'https://media.example.com/recordings/Town%20hall.mp4?token=secret';

/** Lets time pass until the work is done, without waiting for it. */
async function passing<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const finish = () => {
    done = true;
  };
  work.then(finish, finish);
  while (!done) await vi.advanceTimersByTimeAsync(100);
  return work;
}

/** The failure a retrieval ends with. */
async function failure(work: Promise<unknown>) {
  const error = await passing(work).then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ImportError);
  return (error as ImportError).info;
}

function setup(recording: FakeRecording = {}, url = LINK) {
  const companion = fakeCompanion({ paired: true });
  companion.publish(url, { audio: SPEECH, ...recording });
  const sink = new BlobSink();
  const controller = new AbortController();
  const stages: CompanionStage[] = [];
  const responses: { metadata: RemoteMediaMetadata; resumedFrom: number }[] = [];
  const run = (resume: ResumeInfo | null = null, token = companion.token) =>
    retrieveThroughCompanion(
      {
        itemId: 'item_1',
        url,
        host: 'media.example.com',
        access: { port: DEFAULT_COMPANION_PORT, token },
        resume,
        maxBytes: null,
      },
      sink,
      {
        signal: controller.signal,
        fetch: companion.fetch,
        onStage: (stage) => stages.push(stage),
        onResponse: (metadata, resumedFrom) => {
          responses.push({ metadata, resumedFrom });
        },
      },
    );
  return { companion, sink, controller, stages, responses, run };
}

describe('retrieveThroughCompanion', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('follows the companion, then stores the audio it prepared', async () => {
    const { companion, sink, stages, responses, run } = setup({
      states: ['queued', 'checking', 'retrieving', 'preparing'],
      metadata: {
        source: { id: 'internet-archive', name: 'Internet Archive', kind: 'page' },
        title: 'Town hall: "questions"\u202e & answers',
        creator: 'City of Example',
        webpageUrl: 'https://archive.org/details/town-hall',
        durationSeconds: 11,
      },
      audioInfo: { extension: 'mp3', codec: 'mp3', preparation: 'extracted' },
    });
    const media = await passing(run());

    expect(stages.map((stage) => stage.stage)).toEqual([
      'waiting',
      'checking',
      'retrieving',
      'preparing',
    ]);
    expect(stages[2]).toEqual({
      stage: 'retrieving',
      receivedBytes: 3000,
      totalBytes: 10_000,
      preparedSeconds: null,
      durationSeconds: 11,
      title: 'Town hall: "questions" & answers',
    });
    expect(new Uint8Array(await sink.blob().arrayBuffer())).toEqual(SPEECH);
    expect(media.bytes).toBe(SPEECH.byteLength);
    expect(media.metadata).toMatchObject({
      filename: 'Town hall questions & answers.mp3',
      contentType: 'audio/mpeg',
      container: 'mp3',
      finalDisplayUrl: null,
      details: {
        platform: 'Internet Archive',
        title: 'Town hall: "questions" & answers',
        creator: 'City of Example',
        webpageUrl: 'https://archive.org/details/town-hall',
        durationSeconds: 11,
        codec: 'mp3',
        preparation: 'extracted',
      },
    });
    expect(responses[0]?.metadata.details).toEqual(media.metadata.details);
    // The companion's copy is not needed any more.
    expect(companion.imports.size).toBe(0);
    expect(companion.routes().at(-1)).toBe('DELETE /v1/imports/item_1');
  });

  it('names a direct link after the link, with the extension of its audio', async () => {
    const { run } = setup({ audioInfo: { extension: 'm4a' } });
    const { metadata } = await passing(run());
    expect(metadata.filename).toBe('Town hall.m4a');
    expect(metadata.details).toMatchObject({ platform: null, title: null, webpageUrl: null });
    expect(JSON.stringify(metadata)).not.toContain('secret');
  });

  it('does not take over a page address that is not a public https link', async () => {
    const { run } = setup({ metadata: { webpageUrl: 'javascript:alert(1)' } });
    expect((await passing(run())).metadata.details?.webpageUrl).toBeNull();
  });

  it('continues a transfer that broke off', async () => {
    const { companion, sink, run } = setup({ audio: LONG, dropAfterBytes: 200_000 });
    expect((await failure(run())).code).toBe('interrupted');
    const stored = sink.size();
    expect(stored).toBeGreaterThan(100_000);
    // The finished audio is still there to continue from.
    expect(companion.imports.size).toBe(1);

    const modified = companion.imports.get('item_1')!.modified;
    const media = await passing(
      run({
        totalBytes: LONG.byteLength,
        lastModified: modified,
        container: 'mp3',
      }),
    );
    expect(media.resumedFrom).toBeGreaterThan(0);
    expect(new Uint8Array(await sink.blob().arrayBuffer())).toEqual(LONG);
    expect(companion.imports.size).toBe(0);
  });

  it('starts over when the companion had to retrieve the media again', async () => {
    const { sink, run } = setup({ audio: LONG });
    sink.write(new Uint8Array(150_000).fill(7));
    const media = await passing(
      run({
        totalBytes: LONG.byteLength,
        lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
        container: 'mp3',
      }),
    );
    expect(media.resumedFrom).toBe(0);
    expect(new Uint8Array(await sink.blob().arrayBuffer())).toEqual(LONG);
  });

  it('explains what the companion could not do, and cleans up after a final refusal', async () => {
    const { companion, run } = setup({
      states: ['checking'],
      error: { code: 'sign-in-required' },
    });
    expect(await failure(run())).toMatchObject({
      code: 'companion-sign-in-required',
      message: 'This media requires signing in.',
      retryable: false,
    });
    expect(companion.imports.size).toBe(0);
  });

  it('leaves what an interrupted retrieval already has, for a retry', async () => {
    const { companion, run } = setup({
      states: ['retrieving'],
      error: { code: 'interrupted', retryable: true },
    });
    expect(await failure(run())).toMatchObject({
      code: 'companion-interrupted',
      retryable: true,
    });
    expect(companion.imports.size).toBe(1);
  });

  it('cancels the import in the companion too', async () => {
    const { companion, controller, stages, run } = setup({
      states: Array(1000).fill('retrieving'),
    });
    const running = run();
    await vi.advanceTimersByTimeAsync(1100);
    expect(stages.length).toBeGreaterThan(1);
    controller.abort();
    expect((await failure(running)).code).toBe('cancelled');
    expect(companion.imports.size).toBe(0);
  });

  it('bridges a short silence, and gives up on a companion that is gone', async () => {
    const { companion, stages, run } = setup({ states: Array(10).fill('retrieving') });
    const running = run();
    await vi.advanceTimersByTimeAsync(1100);
    expect(stages.length).toBeGreaterThan(1);
    companion.stop();
    await vi.advanceTimersByTimeAsync(3000);
    companion.resume();
    expect((await passing(running)).bytes).toBe(SPEECH.byteLength);

    const other = setup({ states: Array(1000).fill('retrieving') });
    const lost = other.run();
    await vi.advanceTimersByTimeAsync(1100);
    other.companion.stop();
    expect(await failure(lost)).toMatchObject({
      code: 'companion-no-answer',
      retryable: true,
    });
  });

  it('waits when the companion asks for it', async () => {
    const { companion, run } = setup({ states: ['queued'] });
    companion.refuseNext(/^GET \/v1\/imports/, 429, 'rate-limited', { retryAfterSeconds: 2 });
    expect((await passing(run())).bytes).toBe(SPEECH.byteLength);
  });

  it('says when the session is over, also during the transfer', async () => {
    const { companion, run } = setup();
    expect(await failure(run(null, 'an-old-session-token'))).toMatchObject({
      code: 'companion-not-paired',
      retryable: true,
    });
    companion.refuseNext(/audio$/, 401, 'not-paired');
    expect((await failure(run())).code).toBe('companion-not-paired');
    companion.refuseNext(/audio$/, 409, 'audio-not-ready');
    expect((await failure(run())).code).toBe('companion-audio-not-ready');
  });

  it('does not wait forever for audio that a confused companion never offers', async () => {
    const { companion, run } = setup();
    companion.publish(LINK, { states: ['failed'] });
    expect((await failure(run())).code).toBe('companion-unexpected-answer');
  });
});
