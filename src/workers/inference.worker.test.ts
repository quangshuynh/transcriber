import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerClient, type WorkerLike } from '../lib/workers/client';
import { CancelledError } from '../lib/workers/protocol';
import type { WorkerScopeLike } from '../lib/workers/server';

/*
 * Runs the real inference worker module with a stand-in for the speech model, connected to a
 * WorkerClient the way a page is connected to its worker (asynchronous, structured-cloned
 * messages). A one-sample window runs until it is interrupted and then needs a moment to stop,
 * like the model finishing its current step; any other window finishes quickly.
 */

const model = vi.hoisted(() => ({
  /** Windows inside the model right now. */
  running: 0,
  /** Most windows that were inside the model at the same time. */
  mostAtOnce: 0,
  /** Lengths of the windows the model was given. */
  windows: [] as number[],
  /** Models disposed while a window was still inside them. */
  disposedWhileRunning: 0,
  stopMs: 100,
}));

vi.mock('@huggingface/transformers', () => ({ env: { backends: { onnx: {} } } }));
vi.mock('../engine/runtime', () => ({ configureRuntime: () => undefined }));
vi.mock('../engine/whisper-engine', () => ({
  WhisperEngine: {
    load: async () => {
      let stop: () => void = () => undefined;
      return {
        device: 'wasm',
        warmUp: async () => undefined,
        dispose: async () => {
          if (model.running > 0) model.disposedWhileRunning += 1;
        },
        encodePrompt: () => [],
        interrupt: () => stop(),
        transcribe: (pcm: Float32Array) => {
          model.running += 1;
          model.mostAtOnce = Math.max(model.mostAtOnce, model.running);
          model.windows.push(pcm.length);
          return new Promise((resolve, reject) => {
            const finish = (settle: () => void) => {
              model.running -= 1;
              settle();
            };
            if (pcm.length === 1) {
              stop = () =>
                setTimeout(() => finish(() => reject(new Error('interrupted'))), model.stopMs);
            } else {
              setTimeout(() => finish(() => resolve({ samples: pcm.length })), 5);
            }
          });
        },
      };
    },
  },
}));

const toWorker = new EventTarget();
const toMain = new EventTarget();
const deliver = (target: EventTarget, data: unknown) =>
  queueMicrotask(() =>
    target.dispatchEvent(new MessageEvent('message', { data: structuredClone(data) })),
  );
const scope: WorkerScopeLike = {
  postMessage: (message) => deliver(toMain, message),
  addEventListener: (type, listener) => toWorker.addEventListener(type, listener as EventListener),
};
vi.stubGlobal('self', scope);
await import('./inference.worker');

const worker: WorkerLike = {
  postMessage: (message) => deliver(toWorker, message),
  addEventListener: (type: string, listener: (event: never) => void) =>
    toMain.addEventListener(type, listener as EventListener),
  terminate: () => undefined,
};
const client = new WorkerClient(worker);

const LOAD = { repo: 'test/whisper', revision: 'abc', device: 'wasm', dtype: {}, warmUp: false };

function transcribe(samples: number, signal?: AbortSignal) {
  return client.request(
    'transcribe',
    { pcm: new Float32Array(samples), options: {} },
    signal ? { signal } : {},
  );
}

/** Starts a slow window and cancels it; resolves once the page has stopped waiting for it. */
async function cancelSlowWindow(): Promise<void> {
  const controller = new AbortController();
  const slow = transcribe(1, controller.signal);
  await vi.waitFor(() => expect(model.running).toBe(1));
  controller.abort();
  await expect(slow).rejects.toBeInstanceOf(CancelledError);
  // The model has not stopped yet.
  expect(model.running).toBe(1);
}

beforeEach(async () => {
  await vi.waitFor(() => expect(model.running).toBe(0));
  Object.assign(model, { running: 0, mostAtOnce: 0, windows: [], disposedWhileRunning: 0 });
  await client.request('load', LOAD);
});

describe('inference worker', () => {
  it('runs a window that arrives while a cancelled one is still stopping', async () => {
    await cancelSlowWindow();
    // The next window waits for the model instead of failing as "already transcribing".
    await expect(transcribe(2)).resolves.toEqual({ samples: 2 });
    expect(model.mostAtOnce).toBe(1);
  });

  it('does not replace the model while a cancelled window is still stopping', async () => {
    await cancelSlowWindow();
    await client.request('load', { ...LOAD, revision: 'other' });
    expect(model.disposedWhileRunning).toBe(0);
  });

  it('skips a window that was cancelled while it waited', async () => {
    await cancelSlowWindow();
    const controller = new AbortController();
    const waiting = transcribe(3, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(CancelledError);
    await expect(transcribe(2)).resolves.toEqual({ samples: 2 });
    expect(model.windows).toEqual([1, 2]);
  });
});
