/**
 * Message envelopes shared by the main thread and the workers. Every message is validated on
 * receipt so a malformed or stale message can never be mistaken for a valid response.
 */

export interface SerializedError {
  name: string;
  message: string;
  /** Machine-readable reason, e.g. "cancelled", "gpu-device-lost", "out-of-memory". */
  code?: string;
}

export interface RequestMessage {
  kind: 'request';
  id: string;
  type: string;
  payload: unknown;
}

export interface CancelMessage {
  kind: 'cancel';
  /** Id of the request to cancel. */
  id: string;
}

export type ResponseMessage =
  | { kind: 'response'; id: string; ok: true; result: unknown }
  | { kind: 'response'; id: string; ok: false; error: SerializedError };

export interface EventMessage {
  kind: 'event';
  /** Request that produced the event, when it belongs to one. */
  requestId: string | null;
  type: string;
  payload: unknown;
}

export type ToWorkerMessage = RequestMessage | CancelMessage;
export type FromWorkerMessage = ResponseMessage | EventMessage;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSerializedError(value: unknown): value is SerializedError {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.message === 'string' &&
    (value.code === undefined || typeof value.code === 'string')
  );
}

/** Validates a message received from a worker. Returns null for anything malformed. */
export function parseFromWorker(data: unknown): FromWorkerMessage | null {
  if (!isRecord(data)) return null;
  if (data.kind === 'response') {
    if (typeof data.id !== 'string' || typeof data.ok !== 'boolean') return null;
    if (data.ok) return { kind: 'response', id: data.id, ok: true, result: data.result };
    if (!isSerializedError(data.error)) return null;
    return { kind: 'response', id: data.id, ok: false, error: data.error };
  }
  if (data.kind === 'event') {
    if (typeof data.type !== 'string') return null;
    if (data.requestId !== null && typeof data.requestId !== 'string') return null;
    return { kind: 'event', requestId: data.requestId, type: data.type, payload: data.payload };
  }
  return null;
}

/** Validates a message received by a worker. Returns null for anything malformed. */
export function parseToWorker(data: unknown): ToWorkerMessage | null {
  if (!isRecord(data) || typeof data.id !== 'string') return null;
  if (data.kind === 'request') {
    if (typeof data.type !== 'string') return null;
    return { kind: 'request', id: data.id, type: data.type, payload: data.payload };
  }
  if (data.kind === 'cancel') return { kind: 'cancel', id: data.id };
  return null;
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    return {
      name: error.name || 'Error',
      message: error.message || 'Unknown error',
      ...(typeof code === 'string' ? { code } : {}),
    };
  }
  return { name: 'Error', message: typeof error === 'string' ? error : 'Unknown error' };
}

/** An Error reconstructed from a worker, keeping the machine-readable code. */
export class WorkerError extends Error {
  readonly code: string | undefined;

  constructor(serialized: SerializedError) {
    super(serialized.message);
    this.name = serialized.name;
    this.code = serialized.code;
  }
}

export class CancelledError extends Error {
  readonly code = 'cancelled';

  constructor(message = 'The operation was cancelled.') {
    super(message);
    this.name = 'CancelledError';
  }
}

export function isCancellation(error: unknown): boolean {
  return (
    error instanceof CancelledError ||
    (error instanceof WorkerError && error.code === 'cancelled') ||
    (error instanceof DOMException && error.name === 'AbortError')
  );
}
