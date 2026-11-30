import {
  CancelledError,
  parseToWorker,
  serializeError,
  type EventMessage,
  type ResponseMessage,
} from './protocol';

/** The subset of DedicatedWorkerGlobalScope used by worker servers. */
export interface WorkerScopeLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface HandlerContext {
  requestId: string;
  /** Aborted when the main thread cancels this request. */
  signal: AbortSignal;
  /** Sends a progress or partial-result event tied to this request. */
  emit: (type: string, payload: unknown, transfer?: Transferable[]) => void;
}

export interface HandlerResult {
  result: unknown;
  transfer?: Transferable[];
}

export type Handler = (
  payload: unknown,
  context: HandlerContext,
) => Promise<unknown | HandlerResult>;

export function withTransfer(result: unknown, transfer: Transferable[]): HandlerResult {
  return { result, transfer };
}

function isHandlerResult(value: unknown): value is HandlerResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'result' in value &&
    'transfer' in value &&
    Array.isArray((value as HandlerResult).transfer)
  );
}

/**
 * Dispatches validated requests to handlers and posts exactly one response per request.
 * Cancellation aborts the handler's signal; the handler decides where it can stop safely.
 */
export interface WorkerServer {
  /** Sends an event that is not tied to a request (for example "the GPU was lost"). */
  broadcast: (type: string, payload: unknown) => void;
}

export function serveWorker(
  scope: WorkerScopeLike,
  handlers: Record<string, Handler>,
): WorkerServer {
  const controllers = new Map<string, AbortController>();

  const post = (message: ResponseMessage | EventMessage, transfer: Transferable[] = []) => {
    scope.postMessage(message, transfer);
  };

  scope.addEventListener('message', (event) => {
    const message = parseToWorker(event.data);
    if (!message) return;

    if (message.kind === 'cancel') {
      controllers.get(message.id)?.abort(new CancelledError());
      return;
    }

    const handler = Object.hasOwn(handlers, message.type) ? handlers[message.type] : undefined;
    if (!handler) {
      post({
        kind: 'response',
        id: message.id,
        ok: false,
        error: { name: 'Error', message: `Unknown request type "${message.type}".` },
      });
      return;
    }

    const controller = new AbortController();
    controllers.set(message.id, controller);
    const context: HandlerContext = {
      requestId: message.id,
      signal: controller.signal,
      emit: (type, payload, transfer) =>
        post({ kind: 'event', requestId: message.id, type, payload }, transfer),
    };

    handler(message.payload, context)
      .then((value) => {
        if (isHandlerResult(value)) {
          post(
            { kind: 'response', id: message.id, ok: true, result: value.result },
            value.transfer,
          );
        } else {
          post({ kind: 'response', id: message.id, ok: true, result: value });
        }
      })
      .catch((error: unknown) => {
        const serialized = controller.signal.aborted
          ? { name: 'CancelledError', message: 'The operation was cancelled.', code: 'cancelled' }
          : serializeError(error);
        post({ kind: 'response', id: message.id, ok: false, error: serialized });
      })
      .finally(() => {
        controllers.delete(message.id);
      });
  });

  return {
    broadcast: (type, payload) => post({ kind: 'event', requestId: null, type, payload }),
  };
}
