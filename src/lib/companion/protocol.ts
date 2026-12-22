import { isRecord } from '../workers/protocol';

/**
 * The messages of the local companion, as documented in docs/companion.md. Whatever answers on
 * the companion's port is another program, so every message is read field by field: a field that
 * is missing or of the wrong type makes the whole answer unexpected, and fields this version does
 * not know are left out. `companion/tests/contract.json` has an example of each message, checked
 * from both sides.
 */

export interface ProtocolRange {
  /** The newest protocol a side speaks. */
  current: number;
  /** The oldest one it still understands. */
  minimum: number;
}

/** What this website speaks. */
export const PROTOCOL: ProtocolRange = { current: 1, minimum: 1 };

export const DEFAULT_COMPANION_PORT = 28726;

export function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536;
}

export interface CompanionHealth {
  service: 'transcriber-companion';
  version: string;
  protocol: ProtocolRange;
}

export interface PairingStarted {
  pairingId: string;
  expiresInSeconds: number;
}

export interface CompanionSession {
  token: string;
  /** Milliseconds since 1970. */
  expiresAt: number;
}

export interface CompanionTool {
  available: boolean;
  version: string | null;
}

export interface CompanionSource {
  id: string;
  name: string;
  /** Links to a page of this website, or links straight to a media file. */
  kind: 'page' | 'file';
}

export interface CompanionCapabilities {
  version: string;
  protocol: ProtocolRange;
  sessionExpiresAt: number;
  ytDlp: CompanionTool;
  ffmpeg: CompanionTool;
  sources: CompanionSource[];
  limits: { maxFileBytes: number; maxActive: number; retainSeconds: number };
}

export interface CompanionFailure {
  /** One of the codes explained in errors.ts, or one a newer companion added. */
  code: string;
  message: string;
  retryable: boolean;
  retryAfterSeconds: number | null;
  attemptsLeft: number | null;
}

export interface CompanionMetadata {
  source: CompanionSource;
  title: string | null;
  creator: string | null;
  webpageUrl: string | null;
  durationSeconds: number | null;
}

export type AudioPreparation = 'original' | 'extracted' | 'converted';

export interface CompanionAudio {
  bytes: number;
  contentType: string;
  extension: string;
  container: string;
  codec: string | null;
  durationSeconds: number | null;
  preparation: AudioPreparation;
}

export type CompanionImportState =
  'queued' | 'checking' | 'retrieving' | 'preparing' | 'ready' | 'failed';

export interface CompanionImport {
  id: string;
  state: CompanionImportState;
  progress: {
    receivedBytes: number;
    totalBytes: number | null;
    preparedSeconds: number | null;
  };
  metadata: CompanionMetadata | null;
  audio: CompanionAudio | null;
  error: CompanionFailure | null;
}

/** Something answered, but not the way the companion does. */
export class UnexpectedAnswerError extends Error {
  constructor() {
    super('The answer does not follow the companion protocol.');
    this.name = 'UnexpectedAnswerError';
  }
}

/** Reads a value out of a message, or throws an UnexpectedAnswerError. */
export type Read<T> = (value: unknown) => T;

function refuse(): never {
  throw new UnexpectedAnswerError();
}

const MAX_TEXT_LENGTH = 4096;

const text: Read<string> = (value) =>
  typeof value === 'string' && value.length <= MAX_TEXT_LENGTH ? value : refuse();

const matching =
  (pattern: RegExp): Read<string> =>
  (value) =>
    typeof value === 'string' && pattern.test(value) ? value : refuse();

const flag: Read<boolean> = (value) => (typeof value === 'boolean' ? value : refuse());

/** Counts, sizes, and times: never negative, never infinite. */
const amount: Read<number> = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : refuse();

const oneOf =
  <T extends string>(...allowed: readonly T[]): Read<T> =>
  (value) =>
    allowed.find((option) => option === value) ?? refuse();

const orNull =
  <T>(read: Read<T>): Read<T | null> =>
  (value) =>
    value === null || value === undefined ? null : read(value);

const listOf =
  <T>(read: Read<T>): Read<T[]> =>
  (value) =>
    Array.isArray(value) ? value.map(read) : refuse();

const message =
  <T extends object>(fields: { [Name in keyof T]: Read<T[Name]> }): Read<T> =>
  (value) => {
    if (!isRecord(value)) return refuse();
    const entries = Object.entries<Read<unknown>>(fields);
    return Object.fromEntries(entries.map(([name, read]) => [name, read(value[name])])) as T;
  };

/** Shown before anyone has connected, so it must not be a place for someone else's words. */
const readVersion = matching(/^[\w.+-]{1,40}$/);

const readRange = message<ProtocolRange>({ current: amount, minimum: amount });

const readTool = message<CompanionTool>({ available: flag, version: orNull(text) });

const readSource = message<CompanionSource>({
  id: text,
  name: text,
  kind: oneOf('page', 'file'),
});

export const readHealth = message<CompanionHealth>({
  service: oneOf('transcriber-companion'),
  version: readVersion,
  protocol: readRange,
});

export const readPairing = message<PairingStarted>({
  pairingId: matching(/^[\w-]{8,64}$/),
  expiresInSeconds: amount,
});

export const readSession = message<CompanionSession>({
  // Sent back in a header, where nothing but plain characters may end up.
  token: matching(/^[\w-]{16,256}$/),
  expiresAt: amount,
});

export const readCapabilities = message<CompanionCapabilities>({
  version: readVersion,
  protocol: readRange,
  sessionExpiresAt: amount,
  ytDlp: readTool,
  ffmpeg: readTool,
  sources: listOf(readSource),
  limits: message({ maxFileBytes: amount, maxActive: amount, retainSeconds: amount }),
});

export const readFailure = message<CompanionFailure>({
  code: matching(/^[a-z][a-z0-9-]{0,63}$/),
  message: text,
  retryable: flag,
  retryAfterSeconds: orNull(amount),
  attemptsLeft: orNull(amount),
});

const readErrorAnswer = message<{ error: CompanionFailure }>({ error: readFailure });

/** The body of an answer with an error status. */
export const readRefusal: Read<CompanionFailure> = (value) => readErrorAnswer(value).error;

export const readImport = message<CompanionImport>({
  id: text,
  state: oneOf('queued', 'checking', 'retrieving', 'preparing', 'ready', 'failed'),
  progress: message({
    receivedBytes: amount,
    totalBytes: orNull(amount),
    preparedSeconds: orNull(amount),
  }),
  metadata: orNull(
    message<CompanionMetadata>({
      source: readSource,
      title: orNull(text),
      creator: orNull(text),
      webpageUrl: orNull(text),
      durationSeconds: orNull(amount),
    }),
  ),
  audio: orNull(
    message<CompanionAudio>({
      bytes: amount,
      contentType: text,
      // Becomes part of a file name.
      extension: matching(/^[a-z0-9]{1,8}$/),
      container: text,
      codec: orNull(text),
      durationSeconds: orNull(amount),
      preparation: oneOf('original', 'extracted', 'converted'),
    }),
  ),
  error: orNull(readFailure),
});

/** Whether two sides share a protocol, and if not, which of them has to be updated. */
export type Compatibility = 'compatible' | 'companion-outdated' | 'website-outdated';

export function compatibility(
  companion: ProtocolRange,
  website: ProtocolRange = PROTOCOL,
): Compatibility {
  if (companion.current < website.minimum) return 'companion-outdated';
  if (companion.minimum > website.current) return 'website-outdated';
  return 'compatible';
}
