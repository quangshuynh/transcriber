import { vi } from 'vitest';
import { WorkerClient, type WorkerLike } from '../../src/lib/workers/client';
import { serveWorker, type Handler, type WorkerScopeLike } from '../../src/lib/workers/server';

/**
 * Connects a worker client to request handlers in-process, with asynchronous delivery and
 * structured cloning, which is how messages to and from a real worker behave.
 */
export function createWorkerPair(handlers: Record<string, Handler>) {
  const toWorker = new EventTarget();
  const toMain = new EventTarget();
  const deliver = (target: EventTarget, data: unknown) =>
    queueMicrotask(() =>
      target.dispatchEvent(new MessageEvent('message', { data: structuredClone(data) })),
    );

  const scope: WorkerScopeLike = {
    postMessage: (message) => deliver(toMain, message),
    addEventListener: (type, listener) =>
      toWorker.addEventListener(type, listener as EventListener),
  };
  serveWorker(scope, handlers);

  const terminate = vi.fn();
  const worker: WorkerLike = {
    postMessage: (message) => deliver(toWorker, message),
    addEventListener: (type: string, listener: (event: never) => void) =>
      toMain.addEventListener(type, listener as EventListener),
    terminate,
  };
  return { worker, client: new WorkerClient(worker), terminate };
}
