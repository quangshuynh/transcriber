import { SNIFF_BYTES, sniffContent, type ContentSniff } from '../media/sniff';
import { ImportError, importError } from './errors';
import { mediaFileName } from './filename';
import { RESUME_OVERLAP, type ImportProgress, type RemoteMediaMetadata } from './types';
import { checkRedirectTarget, looksSigned, redactUrl } from './url';

/**
 * Where downloaded bytes go: a file in the browser's private storage, or (as a fallback) memory.
 * Writes are awaited one at a time, so a slow disk slows the download down instead of letting
 * chunks pile up in memory. A sink may throw an ImportError to explain a failure of its own (the
 * in-memory fallback running out of room, say); a QuotaExceededError means storage is full.
 */
export interface MediaSink {
  /** Bytes stored so far. */
  size(): number | Promise<number>;
  /** Appends bytes at the end. */
  write(chunk: Uint8Array): void | Promise<void>;
  /** Cuts what is stored down to `size` bytes (0 to start over). */
  truncate(size: number): void | Promise<void>;
  /** Makes what is stored durable, so a crash keeps it for a resumed download. */
  flush(): void | Promise<void>;
}

/** What was learned when a download started, to check that a continued one is the same file. */
export interface ResumeInfo {
  /** The size the server reported; null if it did not say. */
  totalBytes: number | null;
  lastModified: string | null;
  /** Container recognized from the first bytes. */
  container: string | null;
}

export interface RetrievalRequest {
  url: string;
  host: string;
  allowPrivateNetwork: boolean;
  /** Continue a download whose first bytes the sink holds; null starts from the beginning. */
  resume: ResumeInfo | null;
  /** The largest download the sink can hold (the in-memory fallback), or null for no limit. */
  maxBytes: number | null;
  /** Sent along to the companion, which needs them. Web hosts never get any extra headers. */
  headers?: Record<string, string>;
  /** Names the file, instead of the response or the link. */
  filename?: string;
  /** Give up when no data arrives for this long. */
  stallTimeoutMs?: number;
}

export interface RetrievalHooks {
  signal: AbortSignal;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
  /**
   * The server answered and the content looks like media; storing starts once this settles. It
   * may throw (an ImportError) to stop before anything is stored, e.g. when space is short.
   */
  onResponse?: (metadata: RemoteMediaMetadata, resumedFrom: number) => void | Promise<void>;
  /** Called as bytes are stored, with real counts (the total is null while unknown). */
  onProgress?: (progress: ImportProgress) => void;
}

export interface RetrievedMedia {
  metadata: RemoteMediaMetadata;
  /** Bytes stored, including any kept from an earlier attempt. */
  bytes: number;
  /** Where this attempt continued from (0 when it started at the beginning). */
  resumedFrom: number;
}

export { RESUME_OVERLAP };
/** How often stored data is made durable during a download. */
const FLUSH_EVERY_BYTES = 8 * 1024 * 1024;
const DEFAULT_STALL_TIMEOUT_MS = 60_000;

const DOCUMENT_NAMES: Record<Extract<ContentSniff, { kind: 'document' }>['document'], string> = {
  html: 'a web page',
  xml: 'a text document (XML)',
  json: 'a data file (JSON)',
  text: 'a text document',
  pdf: 'a PDF document',
  image: 'an image',
  archive: 'an archive (ZIP or similar)',
  playlist: 'a streaming playlist (HLS or DASH)',
};

/** Rejects content that is not media, judged by its first bytes and, failing that, its type. */
function judgeContent(header: Uint8Array, contentType: string | null): ContentSniff {
  const sniff = sniffContent(header);
  switch (sniff.kind) {
    case 'media':
      return sniff;
    case 'unsupported-media':
      throw importError('unsupported-format', {
        formatName: `${/^[AEIOU]/i.test(sniff.name) ? 'an' : 'a'} ${sniff.name} file`,
        convertible: true,
      });
    case 'document': {
      if (sniff.document === 'html') throw importError('webpage');
      const text = new TextDecoder().decode(header.subarray(0, 512)).toLowerCase();
      const feed = sniff.document === 'xml' && /<(rss|feed)[\s>]/.test(text);
      throw importError('unsupported-format', {
        formatName: feed ? 'a podcast or news feed' : DOCUMENT_NAMES[sniff.document],
      });
    }
    case 'unknown':
      // Unrecognized bytes are left to the demuxer, unless the server says it is a web page.
      if (contentType && /^\s*(text\/html|application\/xhtml)/i.test(contentType)) {
        throw importError('webpage');
      }
      return sniff;
  }
}

function headerNumber(headers: Headers, name: string): number | null {
  const value = headers.get(name)?.trim();
  return value && /^\d+$/.test(value) ? Number(value) : null;
}

interface ContentRange {
  start: number;
  total: number | null;
}

/** "bytes 100-199/1000" (or ".../*" when the total is unknown). */
function parseContentRange(value: string | null): ContentRange | null {
  const match = value ? /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(value) : null;
  if (!match) return null;
  return { start: Number(match[1]), total: match[3] === '*' ? null : Number(match[3]) };
}

function statusError(status: number, url: string): ImportError {
  if (status === 401 || status === 407) return importError('auth-required', { status });
  if (status === 403)
    return importError(looksSigned(url) ? 'expired' : 'access-denied', { status });
  if (status === 404) return importError('not-found', { status });
  if (status === 410) return importError('expired', { status });
  if (status === 408 || status === 429 || status >= 500) {
    return importError('unavailable', { status });
  }
  return importError('http-error', { status });
}

function isQuotaError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'QuotaExceededError'
  );
}

/**
 * Whether a partial response verifiably continues the file a download started with: it must
 * start where asked (shown by Content-Range, or by a length that adds up to the size seen
 * before), and the file must be recognizably the same (same size or same modification date, and
 * neither differing). Hosts that hide these headers from the page get a fresh download instead.
 */
function continuesSameFile(
  offset: number,
  resume: ResumeInfo,
  range: ContentRange | null,
  length: number | null,
  lastModified: string | null,
): boolean {
  if (resume.lastModified && lastModified && resume.lastModified !== lastModified) return false;
  const sameDate = resume.lastModified !== null && resume.lastModified === lastModified;
  if (range) {
    if (range.start !== offset) return false;
    if (range.total === null || resume.totalBytes === null) return sameDate;
    return range.total === resume.totalBytes;
  }
  return length !== null && resume.totalBytes !== null && offset + length === resume.totalBytes;
}

/**
 * Downloads the media behind a direct link into a sink, the way a browser can without help from
 * a server: one GET request (no HEAD, which some hosts reject), without cookies or credentials,
 * without a referrer, bypassing the HTTP cache so the media is not stored twice, following
 * redirects and checking where they led. The body is streamed chunk by chunk into the sink; the
 * first bytes are checked before anything is stored, so a web page or document returned in place
 * of the file is recognized right away.
 *
 * Progress reports real byte counts; the total is only known when the server says. A download
 * that ends before the announced size fails as incomplete, never as a success. A download can
 * continue where an earlier one stopped when the server honours byte ranges and the file is
 * verifiably the same; otherwise it starts over.
 */
export async function retrieveMedia(
  request: RetrievalRequest,
  sink: MediaSink,
  hooks: RetrievalHooks,
): Promise<RetrievedMedia> {
  const doFetch = hooks.fetch ?? globalThis.fetch.bind(globalThis);
  const outer = hooks.signal;
  if (outer.aborted) throw importError('cancelled');
  // Aborted by the caller (cancel) or when the connection stalls.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  outer.addEventListener('abort', onAbort);
  const stallMs = request.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  let stalled = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const watchStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, stallMs);
  };

  const send = async (from: number): Promise<Response> => {
    watchStall();
    try {
      return await doFetch(request.url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        // The companion never redirects, and what it is sent must not travel on.
        redirect: request.headers ? 'error' : 'follow',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
        // A single open-ended range is a CORS-safelisted header, so it needs no preflight.
        ...(from > 0 || request.headers
          ? { headers: { ...request.headers, ...(from > 0 ? { Range: `bytes=${from}-` } : {}) } }
          : {}),
      });
    } catch {
      if (outer.aborted) throw importError('cancelled');
      throw importError(stalled ? 'unavailable' : 'network');
    }
  };
  const discard = (response: Response) => {
    void response.body?.cancel().catch(() => undefined);
  };

  try {
    const stored = request.resume ? await sink.size() : 0;
    let offset = request.resume ? Math.max(0, stored - RESUME_OVERLAP) : 0;
    let response: Response;
    try {
      response = await send(offset);
    } catch (error) {
      // A host may refuse the range request itself; try once from the beginning. What is stored
      // is kept until a response arrives.
      if (offset === 0 || (error instanceof ImportError && error.code === 'cancelled')) throw error;
      offset = 0;
      response = await send(0);
    }
    if (offset > 0 && request.resume) {
      if (response.status === 200) {
        // The host ignored the range: this response is the whole file.
        offset = 0;
      } else if (response.status === 206 || response.status === 416) {
        const continues =
          response.status === 206 &&
          continuesSameFile(
            offset,
            request.resume,
            parseContentRange(response.headers.get('content-range')),
            headerNumber(response.headers, 'content-length'),
            response.headers.get('last-modified') || null,
          );
        if (!continues) {
          discard(response);
          offset = 0;
          response = await send(0);
        }
      }
    }
    if (response.redirected && !checkRedirectTarget(request.url, response.url, request)) {
      discard(response);
      throw importError('redirect-blocked');
    }
    if (!response.ok) {
      discard(response);
      throw statusError(response.status, request.url);
    }

    const headers = response.headers;
    const contentType = headers.get('content-type');
    const lastModified = headers.get('last-modified') || null;
    const length = headerNumber(headers, 'content-length');
    const encoding = headers.get('content-encoding')?.trim().toLowerCase() ?? '';
    // A compressed response announces its compressed length, not the length of the media.
    const lengthIsMedia = encoding === '' || encoding === 'identity';
    const range = parseContentRange(headers.get('content-range'));
    const totalBytes =
      response.status === 206
        ? (range?.total ??
          request.resume?.totalBytes ??
          (length !== null && lengthIsMedia ? offset + length : null))
        : lengthIsMedia
          ? length
          : null;
    const finalUrl = response.redirected && response.url ? response.url : null;
    const metadata: RemoteMediaMetadata = {
      filename: '',
      contentType,
      totalBytes,
      lastModified,
      finalDisplayUrl: finalUrl ? redactUrl(finalUrl).displayUrl : null,
      container: offset > 0 ? (request.resume?.container ?? null) : null,
    };
    const fileName = (container: string | null) =>
      mediaFileName({
        disposition: headers.get('content-disposition'),
        finalUrl,
        url: request.url,
        host: request.host,
        container,
      });
    if (request.maxBytes !== null && totalBytes !== null && totalBytes > request.maxBytes) {
      discard(response);
      throw importError('too-large', { limitBytes: request.maxBytes });
    }
    await sink.truncate(offset);

    const reader = response.body?.getReader() ?? null;
    let written = 0;
    let sinceFlush = 0;
    let started = false;
    const pending: Uint8Array[] = [];
    let pendingBytes = 0;
    // Past an announced size that turned out wrong, progress continues without a percentage.
    const report = () => {
      const receivedBytes = offset + written;
      hooks.onProgress?.({
        receivedBytes,
        totalBytes: totalBytes !== null && receivedBytes <= totalBytes ? totalBytes : null,
      });
    };
    const store = async (chunk: Uint8Array) => {
      if (request.maxBytes !== null && offset + written + chunk.byteLength > request.maxBytes) {
        throw importError('too-large', { limitBytes: request.maxBytes });
      }
      await sink.write(chunk);
      written += chunk.byteLength;
      sinceFlush += chunk.byteLength;
    };
    const begin = async () => {
      if (offset === 0) {
        const header = new Uint8Array(pendingBytes);
        let at = 0;
        for (const chunk of pending) {
          header.set(chunk, at);
          at += chunk.byteLength;
        }
        const sniff = judgeContent(header, contentType);
        metadata.container = sniff.kind === 'media' ? sniff.container : null;
      }
      metadata.filename = request.filename ?? fileName(metadata.container);
      await hooks.onResponse?.({ ...metadata }, offset);
      started = true;
      for (const chunk of pending.splice(0)) await store(chunk);
      pendingBytes = 0;
    };
    if (offset > 0) await begin();

    try {
      while (reader) {
        watchStall();
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } catch {
          if (outer.aborted) throw importError('cancelled');
          throw importError('interrupted', {
            receivedBytes: offset + written,
            resumable: offset + written > RESUME_OVERLAP,
          });
        }
        if (result.done) break;
        if (started) {
          await store(result.value);
        } else {
          pending.push(result.value);
          pendingBytes += result.value.byteLength;
          if (pendingBytes >= SNIFF_BYTES) await begin();
        }
        if (started) {
          if (sinceFlush >= FLUSH_EVERY_BYTES) {
            await sink.flush();
            sinceFlush = 0;
          }
          report();
        }
      }
      if (!started) {
        if (pendingBytes === 0) throw importError('empty');
        await begin();
        report();
      }
    } catch (error) {
      await reader?.cancel().catch(() => undefined);
      throw error;
    }
    await sink.flush();
    const bytes = offset + written;
    if (bytes === 0) throw importError('empty');
    if (totalBytes !== null && bytes < totalBytes) {
      throw importError('incomplete', { receivedBytes: bytes, totalBytes });
    }
    return {
      metadata: { ...metadata, totalBytes: bytes },
      bytes,
      resumedFrom: offset,
    };
  } catch (error) {
    if (outer.aborted) throw importError('cancelled');
    if (error instanceof ImportError) throw error;
    if (isQuotaError(error)) throw importError('storage-full');
    throw importError('unknown');
  } finally {
    clearTimeout(stallTimer);
    outer.removeEventListener('abort', onAbort);
  }
}
