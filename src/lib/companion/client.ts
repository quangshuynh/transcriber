import {
  UnexpectedAnswerError,
  readCapabilities,
  readHealth,
  readImport,
  readPairing,
  readRefusal,
  readSession,
  type CompanionCapabilities,
  type CompanionFailure,
  type CompanionHealth,
  type CompanionImport,
  type CompanionSession,
  type PairingStarted,
  type Read,
} from './protocol';

/** Where the companion listens, and the token that shows this website was paired with it. */
export interface CompanionAccess {
  port: number;
  token: string;
}

/** Ways a request can fail without the companion refusing it. */
export type ConnectionProblem =
  /** Nothing answered: not running, stopped, or out of the browser's reach. */
  | 'no-answer'
  /** Something else answered, or a companion this version does not understand. */
  | 'unexpected-answer'
  | 'cancelled';

/** A request to the companion that failed: refused by it, or never properly answered. */
export class CompanionError extends Error {
  readonly failure: CompanionFailure;

  constructor(failure: CompanionFailure) {
    super(failure.message);
    this.name = 'CompanionError';
    this.failure = failure;
  }
}

const PROBLEMS: Record<ConnectionProblem, string> = {
  'no-answer': 'The companion did not answer.',
  'unexpected-answer': 'The answer was not understood.',
  cancelled: 'Cancelled.',
};

export function connectionProblem(code: ConnectionProblem): CompanionError {
  return new CompanionError({
    code,
    message: PROBLEMS[code],
    retryable: code !== 'cancelled',
    retryAfterSeconds: null,
    attemptsLeft: null,
  });
}

export interface CompanionClientOptions {
  port: number;
  token?: string;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CompanionClient {
  health(options?: CallOptions): Promise<CompanionHealth>;
  /** Makes the companion show a code in its window. */
  startPairing(options?: CallOptions): Promise<PairingStarted>;
  confirmPairing(pairingId: string, code: string, options?: CallOptions): Promise<CompanionSession>;
  capabilities(options?: CallOptions): Promise<CompanionCapabilities>;
  endSession(options?: CallOptions): Promise<void>;
  /** Starts an import, or finds the one with this id again. */
  requestImport(id: string, url: string, options?: CallOptions): Promise<CompanionImport>;
  importStatus(id: string, options?: CallOptions): Promise<CompanionImport>;
  /** Cancels an import and deletes its files. */
  deleteImport(id: string, options?: CallOptions): Promise<void>;
  /** Where the finished audio is downloaded from, with the headers that takes. */
  audio(id: string): { url: string; headers: Record<string, string> };
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** Far more than the companion ever has to say. */
const MAX_ANSWER_BYTES = 1024 * 1024;

/** Reads the JSON of an answer, unless whatever sent it goes on and on. */
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_ANSWER_BYTES) {
      await reader.cancel();
      throw new UnexpectedAnswerError();
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

/**
 * Talks to the companion over the loopback interface, which never leaves this computer. It has to
 * run in a worker: the page's own security policy only lets the page itself contact a few hosts,
 * and stays that way. Every request is an ordinary CORS request without cookies. The companion
 * checks where it comes from, and everything beyond pairing needs the session token.
 */
export function createCompanionClient(options: CompanionClientOptions): CompanionClient {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const base = `http://127.0.0.1:${options.port}`;
  const authorization: Record<string, string> = options.token
    ? { Authorization: `Bearer ${options.token}` }
    : {};

  const send = async <T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    read: Read<T>,
    { signal, timeoutMs = DEFAULT_TIMEOUT_MS }: CallOptions = {},
    body?: object,
  ): Promise<T> => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort);
    const timer = setTimeout(abort, timeoutMs);
    try {
      const response = await doFetch(`${base}${path}`, {
        method,
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        // The companion never redirects. Whatever does is not the companion.
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
        headers: { ...authorization, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const answer = response.status === 204 ? null : await readJson(response);
      if (!response.ok) throw new CompanionError(readRefusal(answer));
      return read(answer);
    } catch (error) {
      if (error instanceof CompanionError) throw error;
      if (signal?.aborted) throw connectionProblem('cancelled');
      const misunderstood = error instanceof UnexpectedAnswerError || error instanceof SyntaxError;
      throw connectionProblem(misunderstood ? 'unexpected-answer' : 'no-answer');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  };

  const nothing: Read<void> = () => undefined;
  const importPath = (id: string) => `/v1/imports/${encodeURIComponent(id)}`;

  return {
    health: (call) => send('GET', '/health', readHealth, call),
    startPairing: (call) => send('POST', '/v1/pairing', readPairing, call, {}),
    confirmPairing: (pairingId, code, call) =>
      send('POST', '/v1/pairing/confirm', readSession, call, { pairingId, code }),
    capabilities: (call) => send('GET', '/v1/capabilities', readCapabilities, call),
    endSession: (call) => send('DELETE', '/v1/session', nothing, call),
    requestImport: (id, url, call) => send('PUT', importPath(id), readImport, call, { url }),
    importStatus: (id, call) => send('GET', importPath(id), readImport, call),
    deleteImport: (id, call) => send('DELETE', importPath(id), nothing, call),
    audio: (id) => ({ url: `${base}${importPath(id)}/audio`, headers: authorization }),
  };
}
