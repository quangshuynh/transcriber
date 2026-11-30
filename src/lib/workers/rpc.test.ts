import { describe, expect, it, vi } from 'vitest';
import { WorkerClient, WorkerTerminatedError, WorkerTimeoutError, type WorkerLike } from './client';
import {
  CancelledError,
  WorkerError,
  isCancellation,
  parseFromWorker,
  parseToWorker,
} from './protocol';
import { serveWorker, withTransfer, type Handler, type WorkerScopeLike } from './server';

/**
 * Connects a WorkerClient to a serveWorker() instance in-process, with asynchronous delivery and
 * structured cloning, which is how real worker messages behave.
 */
function createPair(handlers: Record<string, Handler>) {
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
  return { client: new WorkerClient(worker), terminate, toMain };
}

describe('worker message validation', () => {
  it('accepts well-formed responses and events', () => {
    expect(parseFromWorker({ kind: 'response', id: 'a', ok: true, result: 1 })).toEqual({
      kind: 'response',
      id: 'a',
      ok: true,
      result: 1,
    });
    expect(
      parseFromWorker({ kind: 'event', requestId: null, type: 'progress', payload: {} }),
    ).not.toBeNull();
  });

  it('rejects malformed messages', () => {
    expect(parseFromWorker(null)).toBeNull();
    expect(parseFromWorker('response')).toBeNull();
    expect(parseFromWorker({ kind: 'response', id: 3, ok: true })).toBeNull();
    expect(parseFromWorker({ kind: 'response', id: 'a', ok: false, error: 'boom' })).toBeNull();
    expect(parseFromWorker({ kind: 'event', requestId: 5, type: 'x' })).toBeNull();
    expect(parseFromWorker({ kind: 'unknown', id: 'a' })).toBeNull();
    expect(parseToWorker({ kind: 'request', id: 'a' })).toBeNull();
    expect(parseToWorker({ kind: 'cancel', id: 'a' })).toEqual({ kind: 'cancel', id: 'a' });
  });
});

describe('WorkerClient and serveWorker', () => {
  it('resolves requests with handler results', async () => {
    const { client } = createPair({
      add: async (payload) => (payload as number[]).reduce((a, b) => a + b, 0),
    });
    await expect(client.request<number>('add', [1, 2, 3])).resolves.toBe(6);
    expect(client.pendingCount).toBe(0);
  });

  it('rejects with the worker error, keeping its code', async () => {
    const { client } = createPair({
      fail: async () => {
        throw Object.assign(new Error('GPU went away'), { code: 'gpu-device-lost' });
      },
    });
    const error = await client.request('fail', null).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(WorkerError);
    expect((error as WorkerError).code).toBe('gpu-device-lost');
    expect((error as WorkerError).message).toBe('GPU went away');
  });

  it('reports unknown request types as errors', async () => {
    const { client } = createPair({});
    await expect(client.request('nope', null)).rejects.toThrow('Unknown request type "nope"');
  });

  it('delivers events only to the request that produced them', async () => {
    const { client } = createPair({
      work: async (_payload, context) => {
        context.emit('progress', 0.5);
        context.emit('progress', 1);
        return 'done';
      },
    });
    const events: unknown[] = [];
    await client.request('work', null, { onEvent: (event) => events.push(event.payload) });
    expect(events).toEqual([0.5, 1]);
  });

  it('cancels in-flight work through the abort signal', async () => {
    let observedAbort = false;
    const { client } = createPair({
      slow: (_payload, context) =>
        new Promise((_resolve, reject) => {
          context.signal.addEventListener('abort', () => {
            observedAbort = true;
            reject(new CancelledError());
          });
        }),
    });
    const controller = new AbortController();
    const promise = client.request('slow', null, { signal: controller.signal });
    controller.abort();
    const error = await promise.catch((reason: unknown) => reason);
    expect(isCancellation(error)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(observedAbort).toBe(true);
  });

  it('ignores stale responses for requests that already settled', async () => {
    const { client, toMain } = createPair({ ok: async () => 1 });
    await client.request('ok', null);
    // A late duplicate response for an unknown id must not throw or resolve anything.
    toMain.dispatchEvent(
      new MessageEvent('message', { data: { kind: 'response', id: 'old', ok: true, result: 2 } }),
    );
    toMain.dispatchEvent(new MessageEvent('message', { data: { kind: 'garbage' } }));
    await expect(client.request('ok', null)).resolves.toBe(1);
  });

  it('times out requests that never answer', async () => {
    const { client } = createPair({ hang: () => new Promise(() => {}) });
    await expect(client.request('hang', null, { timeoutMs: 20 })).rejects.toBeInstanceOf(
      WorkerTimeoutError,
    );
    expect(client.pendingCount).toBe(0);
  });

  it('rejects pending requests and refuses new ones after termination', async () => {
    const { client, terminate } = createPair({ hang: () => new Promise(() => {}) });
    const pending = client.request('hang', null);
    client.terminate();
    await expect(pending).rejects.toBeInstanceOf(WorkerTerminatedError);
    await expect(client.request('hang', null)).rejects.toBeInstanceOf(WorkerTerminatedError);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it('transfers buffers in results instead of copying when asked', async () => {
    const { client } = createPair({
      buffer: async () => {
        const data = new Float32Array([1, 2, 3]);
        return withTransfer({ data }, [data.buffer]);
      },
    });
    const result = await client.request<{ data: Float32Array }>('buffer', null);
    expect(Array.from(result.data)).toEqual([1, 2, 3]);
  });
});
