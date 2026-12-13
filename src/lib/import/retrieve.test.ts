import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { fixturePath } from '../../../tests/helpers/fixtures';
import { ImportError, importError } from './errors';
import {
  RESUME_OVERLAP,
  retrieveMedia,
  type MediaSink,
  type RetrievalHooks,
  type RetrievalRequest,
} from './retrieve';
import type { ImportProgress, RemoteMediaMetadata } from './types';

const MP4 = new Uint8Array(readFileSync(fixturePath('speech.mp4')));
const AVI = new Uint8Array(readFileSync(fixturePath('sample.avi')));
const LINK = 'https://media.example.com/talks/keynote.mp4';

/** Stores what it is given in memory, recording how it was used. */
class MemorySink implements MediaSink {
  data = new Uint8Array(0);
  flushes = 0;
  truncations: number[] = [];

  constructor(initial?: Uint8Array) {
    if (initial) this.data = initial.slice();
  }

  size() {
    return this.data.byteLength;
  }

  write(chunk: Uint8Array) {
    const next = new Uint8Array(this.data.byteLength + chunk.byteLength);
    next.set(this.data);
    next.set(chunk, this.data.byteLength);
    this.data = next;
  }

  truncate(size: number) {
    this.truncations.push(size);
    this.data = this.data.slice(0, size);
  }

  flush() {
    this.flushes++;
  }
}

function chunked(bytes: Uint8Array, size = 16 * 1024): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < bytes.byteLength; at += size) chunks.push(bytes.slice(at, at + size));
  return chunks;
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Uint8Array[];
  /** The address the response came from after redirects. */
  redirectedTo?: string;
  /** Errors the body after this many chunks, like a dropped connection. */
  failAfter?: number;
  /** Stops sending after the chunks without ending the body. */
  hang?: boolean;
  onCancel?: () => void;
}

/** A response whose body behaves like a network stream: aborting the request errors it. */
function respond(reply: Reply, signal: AbortSignal | null | undefined): Response {
  const chunks = reply.chunks ?? [];
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () => {
        try {
          controller.error(new DOMException('The operation was aborted.', 'AbortError'));
        } catch {
          // Already closed.
        }
      });
    },
    pull(controller) {
      if (reply.failAfter !== undefined && index >= reply.failAfter) {
        controller.error(new TypeError('network error'));
        return;
      }
      const chunk = chunks[index];
      if (chunk) {
        index++;
        controller.enqueue(chunk);
        return;
      }
      if (reply.hang) return new Promise<void>(() => undefined);
      controller.close();
    },
    cancel() {
      reply.onCancel?.();
    },
  });
  const response = new Response(stream, { status: reply.status ?? 200, headers: reply.headers });
  if (reply.redirectedTo) {
    Object.defineProperty(response, 'redirected', { value: true });
    Object.defineProperty(response, 'url', { value: reply.redirectedTo });
  }
  return response;
}

type Step = Reply | Error;

/** A fake server answering requests in order, recording what was asked. */
function server(...steps: Step[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const step = steps.shift();
    if (!step) throw new Error('Unexpected request');
    if (step instanceof Error) throw step;
    return respond(step, init?.signal);
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

function mediaReply(bytes: Uint8Array, headers: Record<string, string> = {}): Reply {
  return {
    headers: {
      'content-type': 'video/mp4',
      'content-length': String(bytes.byteLength),
      ...headers,
    },
    chunks: chunked(bytes),
  };
}

function request(overrides: Partial<RetrievalRequest> = {}): RetrievalRequest {
  return {
    url: LINK,
    host: 'media.example.com',
    allowPrivateNetwork: false,
    resume: null,
    maxBytes: null,
    ...overrides,
  };
}

async function run(
  fake: ReturnType<typeof server>,
  options: {
    sink?: MemorySink;
    request?: Partial<RetrievalRequest>;
    hooks?: Partial<RetrievalHooks>;
  } = {},
) {
  const sink = options.sink ?? new MemorySink();
  const progress: ImportProgress[] = [];
  const responses: { metadata: RemoteMediaMetadata; resumedFrom: number }[] = [];
  const result = await retrieveMedia(request(options.request), sink, {
    signal: new AbortController().signal,
    fetch: fake.fetch,
    onProgress: (update) => progress.push(update),
    onResponse: (metadata, resumedFrom) => responses.push({ metadata, resumedFrom }),
    ...options.hooks,
  });
  return { result, sink, progress, responses };
}

async function failure(promise: Promise<unknown>): Promise<ImportError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ImportError);
    return error as ImportError;
  }
  throw new Error('Expected the import to fail');
}

describe('retrieveMedia', () => {
  it('streams media of known length into the sink with real progress', async () => {
    const fake = server(mediaReply(MP4));
    const { result, sink, progress, responses } = await run(fake);

    expect(sink.data).toEqual(MP4);
    expect(result.bytes).toBe(MP4.byteLength);
    expect(result.resumedFrom).toBe(0);
    expect(result.metadata).toMatchObject({
      filename: 'keynote.mp4',
      contentType: 'video/mp4',
      totalBytes: MP4.byteLength,
      container: 'mp4',
      finalDisplayUrl: null,
    });
    expect(responses).toEqual([
      { metadata: expect.objectContaining({ container: 'mp4' }), resumedFrom: 0 },
    ]);
    expect(progress.length).toBeGreaterThan(1);
    for (let index = 1; index < progress.length; index++) {
      expect(progress[index]!.receivedBytes).toBeGreaterThan(progress[index - 1]!.receivedBytes);
    }
    expect(progress.at(-1)).toEqual({ receivedBytes: MP4.byteLength, totalBytes: MP4.byteLength });
    expect(sink.flushes).toBeGreaterThan(0);
  });

  it('sends one plain GET without credentials, referrer, or cache', async () => {
    const fake = server(mediaReply(MP4));
    await run(fake);

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.url).toBe(LINK);
    expect(fake.calls[0]!.init).toMatchObject({
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow',
      referrerPolicy: 'no-referrer',
    });
    expect(fake.calls[0]!.init.headers).toBeUndefined();
  });

  it('reports progress without a total when the size is unknown', async () => {
    const fake = server({ headers: { 'content-type': 'video/mp4' }, chunks: chunked(MP4) });
    const { result, progress } = await run(fake);

    expect(progress.every((update) => update.totalBytes === null)).toBe(true);
    expect(result.metadata.totalBytes).toBe(MP4.byteLength);
  });

  it('fails as incomplete when fewer bytes arrive than announced', async () => {
    const fake = server(mediaReply(MP4, { 'content-length': String(MP4.byteLength + 1000) }));
    const error = await failure(run(fake));

    expect(error.code).toBe('incomplete');
    expect(error.info.retryable).toBe(true);
  });

  it('accepts more bytes than announced and reports the real size', async () => {
    const fake = server(mediaReply(MP4, { 'content-length': '1000' }));
    const { result, progress } = await run(fake);

    expect(result.bytes).toBe(MP4.byteLength);
    expect(result.metadata.totalBytes).toBe(MP4.byteLength);
    expect(progress.at(-1)).toEqual({ receivedBytes: MP4.byteLength, totalBytes: null });
  });

  it('does not compare a compressed length with the media length', async () => {
    const fake = server(
      mediaReply(MP4, {
        'content-length': String(MP4.byteLength + 500),
        'content-encoding': 'gzip',
      }),
    );
    const { result } = await run(fake);

    expect(result.bytes).toBe(MP4.byteLength);
  });

  it.each(['application/octet-stream', 'text/plain', 'binary/octet-stream'])(
    'judges media by its bytes even when the server calls it %s',
    async (contentType) => {
      const fake = server(mediaReply(MP4, { 'content-type': contentType }));
      const { result } = await run(fake);

      expect(result.metadata.container).toBe('mp4');
    },
  );

  it('recognizes a web page served as video and stores nothing', async () => {
    const page = text(`<!DOCTYPE html><html><head><title>Sign in</title></head>${' '.repeat(600)}`);
    const fake = server({ headers: { 'content-type': 'video/mp4' }, chunks: [page] });
    const sink = new MemorySink();
    const error = await failure(run(fake, { sink }));

    expect(error.code).toBe('webpage');
    expect(sink.data.byteLength).toBe(0);
  });

  it('stops reading once the first bytes show it is not media', async () => {
    const onCancel = vi.fn();
    const page = text(`<html><body>${'x'.repeat(400)}`);
    const fake = server({
      headers: { 'content-type': 'video/mp4' },
      chunks: [page, page, page, page],
      onCancel,
    });
    const error = await failure(run(fake));

    expect(error.code).toBe('webpage');
    expect(onCancel).toHaveBeenCalled();
  });

  it('treats unrecognized bytes labelled as HTML as a web page', async () => {
    const noise = new Uint8Array(2048).map((_, index) => (index * 31) % 256);
    const fake = server({
      headers: { 'content-type': 'text/html; charset=utf-8' },
      chunks: [noise],
    });

    expect((await failure(run(fake))).code).toBe('webpage');
  });

  it('leaves unrecognized binary bytes to the demuxer', async () => {
    const noise = new Uint8Array(2048).map((_, index) => (index * 31) % 256);
    const fake = server({
      headers: { 'content-type': 'application/octet-stream' },
      chunks: [noise],
    });
    const { result } = await run(fake);

    expect(result.metadata.container).toBeNull();
    expect(result.bytes).toBe(2048);
  });

  it('names documents and unsupported containers', async () => {
    const pdf = server({ chunks: [text('%PDF-1.7\n%âãÏÓ\n1 0 obj')] });
    const pdfError = await failure(run(pdf));
    expect(pdfError.code).toBe('unsupported-format');
    expect(pdfError.message).toContain('PDF');

    const avi = server({ headers: { 'content-type': 'video/x-msvideo' }, chunks: chunked(AVI) });
    const aviError = await failure(run(avi));
    expect(aviError.code).toBe('unsupported-format');
    expect(aviError.message).toContain('AVI');
    expect(aviError.info.hint).toContain('Convert');

    const feed = server({ chunks: [text('<?xml version="1.0"?><rss version="2.0"><channel>')] });
    expect((await failure(run(feed))).message).toContain('podcast or news feed');

    const playlist = server({ chunks: [text('#EXTM3U\n#EXT-X-VERSION:3\n')] });
    expect((await failure(run(playlist))).message).toContain('streaming playlist');
  });

  it('stores media smaller than the sniffing window', async () => {
    const tiny = MP4.slice(0, 300);
    const fake = server(mediaReply(tiny));
    const { result, sink } = await run(fake);

    expect(result.bytes).toBe(300);
    expect(sink.data).toEqual(tiny);
  });

  it('fails on an empty body', async () => {
    const fake = server({ headers: { 'content-type': 'video/mp4', 'content-length': '0' } });
    expect((await failure(run(fake))).code).toBe('empty');
  });

  it.each([
    [401, LINK, 'auth-required'],
    [407, LINK, 'auth-required'],
    [403, LINK, 'access-denied'],
    [403, `${LINK}?X-Amz-Signature=abc123&X-Amz-Expires=600`, 'expired'],
    [404, LINK, 'not-found'],
    [410, LINK, 'expired'],
    [408, LINK, 'unavailable'],
    [429, LINK, 'unavailable'],
    [500, LINK, 'unavailable'],
    [503, LINK, 'unavailable'],
    [418, LINK, 'http-error'],
  ])('maps HTTP %i to %s', async (status, url, code) => {
    const fake = server({ status, chunks: [text('error')] });
    const error = await failure(run(fake, { request: { url } }));

    expect(error.code).toBe(code);
    expect(error.info.status).toBe(status);
    expect(error.message).not.toContain('abc123');
  });

  it('reports a request that gets no response as a browser or network block', async () => {
    const fake = server(new TypeError('Failed to fetch'));
    const error = await failure(run(fake));

    expect(error.code).toBe('network');
    expect(error.message).toContain('could not retrieve');
    expect(error.info.retryable).toBe(true);
  });

  it('reports a connection that breaks mid-download as interrupted', async () => {
    const fake = server({ ...mediaReply(MP4), failAfter: 2 });
    const error = await failure(run(fake));

    expect(error.code).toBe('interrupted');
    expect(error.message).toContain('32.8 KB');
    expect(error.info.hint).toContain('continue');
  });

  it('gives up on a connection that stops sending', async () => {
    const fake = server({ ...mediaReply(MP4), chunks: chunked(MP4).slice(0, 1), hang: true });
    const error = await failure(run(fake, { request: { stallTimeoutMs: 30 } }));

    expect(error.code).toBe('interrupted');
  });

  it('gives up on a server that never answers', async () => {
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        }),
    );
    const error = await failure(
      retrieveMedia(request({ stallTimeoutMs: 30 }), new MemorySink(), {
        signal: new AbortController().signal,
        fetch: fetch as unknown as typeof globalThis.fetch,
      }),
    );

    expect(error.code).toBe('unavailable');
  });

  it('does not start when already cancelled', async () => {
    const fake = server(mediaReply(MP4));
    const controller = new AbortController();
    controller.abort();
    const error = await failure(
      retrieveMedia(request(), new MemorySink(), { signal: controller.signal, fetch: fake.fetch }),
    );

    expect(error.code).toBe('cancelled');
    expect(fake.calls).toHaveLength(0);
  });

  it('stops when cancelled mid-download', async () => {
    const controller = new AbortController();
    const fake = server({ ...mediaReply(MP4), chunks: chunked(MP4).slice(0, 2), hang: true });
    const error = await failure(
      retrieveMedia(request(), new MemorySink(), {
        signal: controller.signal,
        fetch: fake.fetch,
        onProgress: () => controller.abort(),
      }),
    );

    expect(error.code).toBe('cancelled');
  });

  it('refuses downloads larger than the sink can hold', async () => {
    const announced = server(mediaReply(MP4));
    const sink = new MemorySink();
    const error = await failure(run(announced, { sink, request: { maxBytes: 50_000 } }));
    expect(error.code).toBe('too-large');
    expect(sink.truncations).toEqual([]);

    const unannounced = server({ headers: { 'content-type': 'video/mp4' }, chunks: chunked(MP4) });
    const streamed = await failure(run(unannounced, { request: { maxBytes: 50_000 } }));
    expect(streamed.code).toBe('too-large');
  });

  it('maps storage failures', async () => {
    const full = new MemorySink();
    full.write = () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    };
    expect((await failure(run(server(mediaReply(MP4)), { sink: full }))).code).toBe('storage-full');

    const explained = new MemorySink();
    explained.write = () => {
      throw importError('too-large', { limitBytes: 1024 });
    };
    expect((await failure(run(server(mediaReply(MP4)), { sink: explained }))).code).toBe(
      'too-large',
    );

    const broken = new MemorySink();
    broken.write = () => {
      throw new Error('disk on fire');
    };
    const unknown = await failure(run(server(mediaReply(MP4)), { sink: broken }));
    expect(unknown.code).toBe('unknown');
    expect(unknown.message).not.toContain('fire');
  });

  it('names the file from a readable Content-Disposition', async () => {
    const fake = server(
      mediaReply(MP4, { 'content-disposition': 'attachment; filename="Keynote 2026.mp4"' }),
    );
    const { result } = await run(fake, { request: { url: 'https://media.example.com/get?id=7' } });

    expect(result.metadata.filename).toBe('Keynote 2026.mp4');
  });

  describe('redirects', () => {
    it('follows a redirect to another secure host, keeping only a redacted address', async () => {
      const fake = server({
        ...mediaReply(MP4),
        redirectedTo:
          'https://cdn.example.net/files/real-name.mp4?X-Amz-Signature=secret123&X-Amz-Credential=key&part=1',
      });
      const { result } = await run(fake, {
        request: { url: 'https://media.example.com/download?id=7' },
      });

      expect(result.metadata.filename).toBe('real-name.mp4');
      expect(result.metadata.finalDisplayUrl).toContain('cdn.example.net/files/real-name.mp4');
      expect(result.metadata.finalDisplayUrl).toContain('part=1');
      expect(result.metadata.finalDisplayUrl).not.toContain('secret123');
      expect(result.metadata.finalDisplayUrl).not.toContain('Credential');
    });

    it('refuses a redirect from https to http', async () => {
      const fake = server({ ...mediaReply(MP4), redirectedTo: 'http://media.example.com/x.mp4' });
      expect((await failure(run(fake))).code).toBe('redirect-blocked');
    });

    it('refuses a redirect into the local network unless allowed', async () => {
      const blocked = server({ ...mediaReply(MP4), redirectedTo: 'https://192.168.1.20/x.mp4' });
      expect((await failure(run(blocked))).code).toBe('redirect-blocked');

      const allowed = server({ ...mediaReply(MP4), redirectedTo: 'https://192.168.1.20/x.mp4' });
      const { result } = await run(allowed, { request: { allowPrivateNetwork: true } });
      expect(result.bytes).toBe(MP4.byteLength);
    });
  });

  describe('resuming', () => {
    const total = MP4.byteLength;
    const stored = 90_000;
    const offset = stored - RESUME_OVERLAP;
    const lastModified = 'Mon, 01 Jun 2026 10:00:00 GMT';
    const resume = { totalBytes: total, lastModified, container: 'mp4' };

    function partial(headers: Record<string, string> = {}): Reply {
      return {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(total - offset),
          'content-range': `bytes ${offset}-${total - 1}/${total}`,
          'last-modified': lastModified,
          ...headers,
        },
        chunks: chunked(MP4.slice(offset)),
      };
    }

    it('continues from where the stored bytes end, re-reading a small overlap', async () => {
      const fake = server(partial());
      const sink = new MemorySink(MP4.slice(0, stored));
      const { result, progress, responses } = await run(fake, { sink, request: { resume } });

      expect(fake.calls[0]!.init.headers).toEqual({ Range: `bytes=${offset}-` });
      expect(sink.truncations).toEqual([offset]);
      expect(sink.data).toEqual(MP4);
      expect(result.resumedFrom).toBe(offset);
      expect(result.metadata.container).toBe('mp4');
      expect(responses[0]!.resumedFrom).toBe(offset);
      expect(progress[0]!.receivedBytes).toBeGreaterThan(offset);
    });

    it('verifies a partial response by its length when Content-Range is hidden', async () => {
      const fake = server(partial({ 'content-range': '' }));
      const sink = new MemorySink(MP4.slice(0, stored));
      const { result } = await run(fake, { sink, request: { resume } });

      expect(result.resumedFrom).toBe(offset);
      expect(sink.data).toEqual(MP4);
    });

    it.each([
      ['the total size differs', { 'content-range': `bytes ${offset}-${total - 1}/${total + 5}` }],
      ['it starts elsewhere', { 'content-range': `bytes 0-${total - 1}/${total}` }],
      ['the file was modified', { 'last-modified': 'Tue, 02 Jun 2026 10:00:00 GMT' }],
    ])('starts over when %s', async (_reason, headers) => {
      const fake = server(partial(headers), mediaReply(MP4));
      const sink = new MemorySink(MP4.slice(0, stored));
      const { result } = await run(fake, { sink, request: { resume } });

      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1]!.init.headers).toBeUndefined();
      expect(result.resumedFrom).toBe(0);
      expect(sink.data).toEqual(MP4);
    });

    it('starts over when nothing proves the partial response is the same file', async () => {
      const fake = server(partial({ 'content-range': '', 'last-modified': '' }), mediaReply(MP4));
      const sink = new MemorySink(MP4.slice(0, stored));
      const { result } = await run(fake, {
        sink,
        request: { resume: { totalBytes: null, lastModified: null, container: 'mp4' } },
      });

      expect(result.resumedFrom).toBe(0);
      expect(sink.data).toEqual(MP4);
    });

    it('uses a full response when the host ignores the range', async () => {
      const fake = server(mediaReply(MP4));
      const sink = new MemorySink(MP4.slice(0, stored));
      const { result } = await run(fake, { sink, request: { resume } });

      expect(fake.calls).toHaveLength(1);
      expect(sink.truncations).toEqual([0]);
      expect(result.resumedFrom).toBe(0);
      expect(sink.data).toEqual(MP4);
    });

    it('starts over when the range cannot be satisfied', async () => {
      const fake = server({ status: 416, chunks: [] }, mediaReply(MP4));
      const sink = new MemorySink(MP4.slice(0, stored));
      const { result } = await run(fake, { sink, request: { resume } });

      expect(fake.calls).toHaveLength(2);
      expect(result.resumedFrom).toBe(0);
      expect(sink.data).toEqual(MP4);
    });

    it('retries without a range when the range request is refused outright', async () => {
      const fake = server(new TypeError('Failed to fetch'), mediaReply(MP4));
      const sink = new MemorySink(MP4.slice(0, stored));
      const { result } = await run(fake, { sink, request: { resume } });

      expect(fake.calls[0]!.init.headers).toEqual({ Range: `bytes=${offset}-` });
      expect(fake.calls[1]!.init.headers).toBeUndefined();
      expect(result.resumedFrom).toBe(0);
      expect(sink.data).toEqual(MP4);
    });

    it('keeps the stored bytes when the fresh request fails too', async () => {
      const fake = server(new TypeError('Failed to fetch'), new TypeError('Failed to fetch'));
      const sink = new MemorySink(MP4.slice(0, stored));
      const error = await failure(run(fake, { sink, request: { resume } }));

      expect(error.code).toBe('network');
      expect(sink.data.byteLength).toBe(stored);
    });

    it('downloads from the start when too little was stored to resume', async () => {
      const fake = server(mediaReply(MP4));
      const sink = new MemorySink(MP4.slice(0, 1000));
      const { result } = await run(fake, { sink, request: { resume } });

      expect(fake.calls[0]!.init.headers).toBeUndefined();
      expect(result.resumedFrom).toBe(0);
      expect(sink.data).toEqual(MP4);
    });

    it('fails as incomplete when a resumed download ends early', async () => {
      const short = partial();
      short.chunks = chunked(MP4.slice(offset, total - 2000));
      const fake = server(short);
      const sink = new MemorySink(MP4.slice(0, stored));
      const error = await failure(run(fake, { sink, request: { resume } }));

      expect(error.code).toBe('incomplete');
    });
  });
});
