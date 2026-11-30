import { createId } from '../util/id';
import {
  CancelledError,
  WorkerError,
  parseFromWorker,
  type CancelMessage,
  type EventMessage,
  type RequestMessage,
} from './protocol';

/** The subset of the Worker interface the client needs; lets tests supply a fake. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
  terminate(): void;
}

export interface RequestOptions {
  transfer?: Transferable[];
  /** Rejects with a timeout error if no response arrives in time. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Receives events the worker emits while handling this request. */
  onEvent?: (event: EventMessage) => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  onEvent: ((event: EventMessage) => void) | undefined;
  cleanup: () => void;
}

export class WorkerTerminatedError extends Error {
  readonly code = 'worker-terminated';

  constructor(message = 'The background worker stopped.') {
    super(message);
    this.name = 'WorkerTerminatedError';
  }
}

export class WorkerTimeoutError extends Error {
  readonly code = 'timeout';

  constructor(type: string, timeoutMs: number) {
    super(`The worker did not answer "${type}" within ${Math.round(timeoutMs / 1000)} s.`);
    this.name = 'WorkerTimeoutError';
  }
}

/**
 * Request/response client for a dedicated worker. Each request gets a unique id; responses
 * for unknown ids (for example from a request that was already cancelled) are ignored, so a
 * stale reply can never resolve a newer request.
 */
export class WorkerClient {
  private worker: WorkerLike | null;
  private readonly pending = new Map<string, Pending>();
  private readonly globalListeners = new Set<(event: EventMessage) => void>();
  private terminated = false;

  constructor(worker: WorkerLike) {
    this.worker = worker;
    worker.addEventListener('message', (event) => this.handleMessage(event.data));
    worker.addEventListener('error', (event) => {
      const message =
        event instanceof ErrorEvent && event.message ? event.message : 'The worker crashed.';
      this.failAll(new WorkerTerminatedError(message));
    });
    worker.addEventListener('messageerror', () => {
      this.failAll(new WorkerTerminatedError('A worker message could not be read.'));
    });
  }

  get isTerminated(): boolean {
    return this.terminated;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Subscribes to events that are not tied to a specific pending request. */
  onEvent(listener: (event: EventMessage) => void): () => void {
    this.globalListeners.add(listener);
    return () => this.globalListeners.delete(listener);
  }

  request<T>(type: string, payload: unknown, options: RequestOptions = {}): Promise<T> {
    if (this.terminated || !this.worker) {
      return Promise.reject(new WorkerTerminatedError());
    }
    if (options.signal?.aborted) {
      return Promise.reject(new CancelledError());
    }
    const id = createId('req');
    const worker = this.worker;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        this.cancel(id);
        settle();
        reject(new CancelledError());
      };
      const settle = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      this.pending.set(id, {
        resolve: (value) => {
          settle();
          resolve(value as T);
        },
        reject: (reason) => {
          settle();
          reject(reason);
        },
        onEvent: options.onEvent,
        cleanup: settle,
      });
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.cancel(id);
          settle();
          reject(new WorkerTimeoutError(type, options.timeoutMs ?? 0));
        }, options.timeoutMs);
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const message: RequestMessage = { kind: 'request', id, type, payload };
      try {
        worker.postMessage(message, options.transfer ?? []);
      } catch (error) {
        settle();
        reject(error);
      }
    });
  }

  /** Asks the worker to stop work for a request. The request's promise is not settled here. */
  private cancel(id: string): void {
    if (this.terminated || !this.worker) return;
    const message: CancelMessage = { kind: 'cancel', id };
    try {
      this.worker.postMessage(message);
    } catch {
      // The worker may already be gone; nothing else to do.
    }
  }

  /** Stops the worker immediately and rejects every pending request. */
  terminate(reason = 'The background worker was stopped.'): void {
    if (this.terminated) return;
    this.terminated = true;
    this.worker?.terminate();
    this.worker = null;
    this.failAll(new WorkerTerminatedError(reason));
    this.globalListeners.clear();
  }

  private failAll(error: Error): void {
    for (const pending of [...this.pending.values()]) pending.reject(error);
    this.pending.clear();
  }

  private handleMessage(data: unknown): void {
    const message = parseFromWorker(data);
    if (!message) return;
    if (message.kind === 'event') {
      if (message.requestId !== null) {
        const pending = this.pending.get(message.requestId);
        // Events for finished or unknown requests are stale and dropped.
        pending?.onEvent?.(message);
        return;
      }
      for (const listener of this.globalListeners) listener(message);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(new WorkerError(message.error));
    }
  }
}
