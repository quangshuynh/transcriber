import { vi } from 'vitest';
import {
  DEFAULT_COMPANION_PORT,
  type CompanionAudio,
  type CompanionImport,
  type CompanionMetadata,
} from '../../src/lib/companion/protocol';
import { chunked, respond } from './fake-fetch';

/**
 * The local companion as its protocol describes it, behind a fake `fetch`: pairing with a code,
 * session tokens that end with a restart, imports that move on each time they are asked about,
 * and audio with byte ranges. The real one is tested against the same contract in companion/.
 */

type State = CompanionImport['state'];

export interface FakeRecording {
  /** States reported one after the other before the audio is ready. */
  states?: State[];
  metadata?: Partial<CompanionMetadata>;
  audio?: Uint8Array;
  audioInfo?: Partial<CompanionAudio>;
  /** Fails with this error once the states are through. */
  error?: { code: string; retryable?: boolean };
  /** Drops the connection after this many bytes of audio, once. */
  dropAfterBytes?: number;
}

interface FakeImport {
  url: string;
  recording: FakeRecording;
  step: number;
  modified: string;
}

export interface FakeCompanionOptions {
  version?: string;
  protocol?: { current: number; minimum: number };
  ffmpeg?: boolean;
  /** Already paired with the token `companion.token`. */
  paired?: boolean;
  /** Answers requests to every other address. */
  elsewhere?: typeof globalThis.fetch;
}

export const FAKE_CODE = 'ABCD-EFGH';

export function fakeCompanion(options: FakeCompanionOptions = {}) {
  const version = options.version ?? '2.1.0';
  const protocol = options.protocol ?? { current: 1, minimum: 1 };
  const requests: { method: string; path: string; headers: Headers; body: unknown }[] = [];
  const recordings = new Map<string, FakeRecording>();
  const imports = new Map<string, FakeImport>();
  const refusals: { path: RegExp; code: string; status: number; extra?: object }[] = [];
  let running = true;
  let held: (() => void)[] | null = null;
  let sessions = 0;
  let pairings = 0;
  let started = 0;
  let pending: { id: string; attempts: number } | null = null;
  let token = options.paired ? 'fake-session-token-0' : null;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const refuse = (status: number, code: string, extra: object = {}) =>
    json(status, {
      error: {
        code,
        message: `The companion says: ${code}.`,
        retryable: false,
        retryAfterSeconds: null,
        attemptsLeft: null,
        ...extra,
      },
    });

  const statusOf = (id: string, known: FakeImport): CompanionImport => {
    const { recording, step } = known;
    const states = recording.states ?? [];
    const audio = recording.audio ?? new Uint8Array();
    const state: State = states[step] ?? (recording.error ? 'failed' : 'ready');
    const underWay = state === 'retrieving' || state === 'preparing';
    return {
      id,
      state,
      progress: {
        receivedBytes: underWay ? 1000 * (step + 1) : 0,
        totalBytes: underWay ? 10_000 : null,
        preparedSeconds: state === 'preparing' ? 5 : null,
      },
      metadata:
        underWay || state === 'ready'
          ? {
              source: { id: 'media-file', name: 'Direct media link', kind: 'file' },
              title: null,
              creator: null,
              webpageUrl: null,
              durationSeconds: null,
              ...recording.metadata,
            }
          : null,
      audio:
        state === 'ready'
          ? {
              bytes: audio.byteLength,
              contentType: 'audio/mpeg',
              extension: 'mp3',
              container: 'mp3',
              codec: 'mp3',
              durationSeconds: 11,
              preparation: 'original',
              ...recording.audioInfo,
            }
          : null,
      error:
        state === 'failed' && recording.error
          ? {
              code: recording.error.code,
              message: `The companion says: ${recording.error.code}.`,
              retryable: recording.error.retryable ?? false,
              retryAfterSeconds: null,
              attemptsLeft: null,
            }
          : null,
    };
  };

  const sendAudio = (known: FakeImport, headers: Headers, signal?: AbortSignal | null) => {
    const audio = known.recording.audio ?? new Uint8Array();
    const start = Number(/^bytes=(\d+)-$/.exec(headers.get('range') ?? '')?.[1] ?? 0);
    const part = audio.slice(start);
    const drop = known.recording.dropAfterBytes;
    delete known.recording.dropAfterBytes;
    const size = 16 * 1024;
    return respond(
      {
        status: start > 0 ? 206 : 200,
        headers: {
          'content-type': known.recording.audioInfo?.contentType ?? 'audio/mpeg',
          'content-length': String(part.byteLength),
          'last-modified': known.modified,
          ...(start > 0
            ? { 'content-range': `bytes ${start}-${audio.byteLength - 1}/${audio.byteLength}` }
            : {}),
        },
        chunks: chunked(part, size),
        ...(drop === undefined ? {} : { failAfter: Math.ceil(drop / size) }),
      },
      signal,
    );
  };

  const answer = (
    method: string,
    path: string,
    headers: Headers,
    body: unknown,
    signal?: AbortSignal | null,
  ): Response => {
    const refusal = refusals.findIndex((entry) => entry.path.test(`${method} ${path}`));
    if (refusal >= 0) {
      const [{ status, code, extra }] = refusals.splice(refusal, 1) as [(typeof refusals)[0]];
      return refuse(status, code, extra);
    }
    const route = `${method} ${path}`;
    if (route === 'GET /health') {
      return json(200, { service: 'transcriber-companion', version, protocol });
    }
    if (route === 'POST /v1/pairing') {
      pending = { id: `pairing-${++pairings}`, attempts: 5 };
      return json(201, { pairingId: pending.id, expiresInSeconds: 300 });
    }
    if (route === 'POST /v1/pairing/confirm') {
      const { pairingId, code } = body as { pairingId: string; code: string };
      if (!pending || pending.id !== pairingId) return refuse(410, 'pairing-expired');
      if (code.replace(/[\s-]/g, '').toUpperCase() !== FAKE_CODE.replace('-', '')) {
        pending.attempts--;
        if (pending.attempts <= 0) pending = null;
        return pending
          ? refuse(403, 'pairing-code-wrong', { attemptsLeft: pending.attempts })
          : refuse(410, 'pairing-expired');
      }
      pending = null;
      token = `fake-session-token-${++sessions}`;
      return json(201, { token, expiresAt: Date.now() + 12 * 3_600_000 });
    }
    if (!token || headers.get('authorization') !== `Bearer ${token}`) {
      return refuse(401, 'not-paired');
    }
    if (route === 'GET /v1/capabilities') {
      return json(200, {
        version,
        protocol,
        sessionExpiresAt: Date.now() + 12 * 3_600_000,
        ytDlp: { available: true, version: '2026.12.12' },
        ffmpeg:
          options.ffmpeg === false
            ? { available: false, version: null }
            : { available: true, version: '8.1.2' },
        sources: [
          { id: 'internet-archive', name: 'Internet Archive', kind: 'page' },
          { id: 'wikimedia-commons', name: 'Wikimedia Commons', kind: 'page' },
          { id: 'media-file', name: 'Direct media link', kind: 'file' },
        ],
        limits: { maxFileBytes: 4 * 1024 ** 3, maxActive: 2, retainSeconds: 21_600 },
      });
    }
    if (route === 'DELETE /v1/session') {
      token = null;
      imports.clear();
      return json(204, null);
    }
    const [, id, part] = /^\/v1\/imports\/([\w-]+)(\/audio)?$/.exec(path) ?? [];
    if (!id) return refuse(404, 'not-found');
    if (method === 'PUT') {
      const { url } = body as { url: string };
      const known = imports.get(id);
      if (known?.url === url) {
        if (statusOf(id, known).state === 'failed') known.step = 0;
        return json(200, statusOf(id, known));
      }
      const recording = recordings.get(url);
      if (!recording) return refuse(422, 'unavailable');
      const created: FakeImport = {
        url,
        recording: { ...recording },
        step: 0,
        modified: new Date(Date.UTC(2026, 0, 1, 0, 0, ++started)).toUTCString(),
      };
      imports.set(id, created);
      return json(201, statusOf(id, created));
    }
    const known = imports.get(id);
    if (!known) return refuse(404, 'not-found');
    if (method === 'DELETE') {
      imports.delete(id);
      return json(204, null);
    }
    if (part) {
      return statusOf(id, known).state === 'ready'
        ? sendAudio(known, headers, signal)
        : refuse(409, 'audio-not-ready');
    }
    known.step++;
    return json(200, statusOf(id, known));
  };

  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.origin !== `http://127.0.0.1:${DEFAULT_COMPANION_PORT}`) {
      if (options.elsewhere) return options.elsewhere(input, init);
      throw new TypeError('Failed to fetch');
    }
    const aborted = () => new DOMException('The operation was aborted.', 'AbortError');
    if (init.signal?.aborted) throw aborted();
    const waiting = held;
    if (waiting) {
      await new Promise<void>((resolve, reject) => {
        waiting.push(resolve);
        init.signal?.addEventListener('abort', () => reject(aborted()));
      });
    }
    if (!running) throw new TypeError('Failed to fetch');
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, path: url.pathname, headers, body });
    return answer(method, url.pathname, headers, body, init.signal);
  });

  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    /** Requests that reached the companion, in order. */
    requests,
    routes: () => requests.map((request) => `${request.method} ${request.path}`),
    imports,
    token: 'fake-session-token-0',
    /** Publishes a recording under a link. */
    publish: (url: string, recording: FakeRecording) => recordings.set(url, recording),
    /** Refuses the next request that matches, e.g. `/^POST /`. */
    refuseNext: (path: RegExp, status: number, code: string, extra?: object) =>
      refusals.push({ path, status, code, ...(extra ? { extra } : {}) }),
    stop: () => {
      running = false;
    },
    /** Answers again as if nothing had happened, like after the computer slept. */
    resume: () => {
      running = true;
    },
    /** Starts it (again): sessions do not survive that. */
    start: () => {
      running = true;
      token = null;
      pending = null;
    },
    /** Leaves requests unanswered, like a browser that is asking for permission. */
    hold: () => {
      held = [];
    },
    release: () => {
      const waiting = held ?? [];
      held = null;
      for (const resolve of waiting) resolve();
    },
  };
}

export type FakeCompanion = ReturnType<typeof fakeCompanion>;
