import { env } from '@huggingface/transformers';
import { configureRuntime } from '../engine/runtime';
import { WhisperEngine, type EngineDevice } from '../engine/whisper-engine';
import type { DtypeConfig } from '../lib/models/registry';
import { CancelledError, isRecord } from '../lib/workers/protocol';
import { serveWorker, type HandlerContext, type WorkerScopeLike } from '../lib/workers/server';

interface LoadPayload {
  repo: string;
  revision: string;
  device: EngineDevice;
  dtype: DtypeConfig;
  warmUp: boolean;
}

function parseLoad(payload: unknown): LoadPayload {
  if (
    !isRecord(payload) ||
    typeof payload.repo !== 'string' ||
    typeof payload.revision !== 'string' ||
    (payload.device !== 'webgpu' && payload.device !== 'wasm') ||
    !isRecord(payload.dtype)
  ) {
    throw new TypeError('Invalid model load request.');
  }
  return {
    repo: payload.repo,
    revision: payload.revision,
    device: payload.device,
    dtype: payload.dtype as unknown as DtypeConfig,
    warmUp: payload.warmUp !== false,
  };
}

let engine: WhisperEngine | null = null;
let engineKey = '';
let watchedDevice: unknown = null;

/**
 * Model work runs one request at a time, in order. The page stops waiting for a cancelled
 * request at once, but the model only stops at its next step: a request that arrives meanwhile
 * waits for it instead of failing, and a model is never replaced while a request still uses it.
 */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Listens for loss of the GPU device ONNX Runtime created (driver reset, GPU removed, or the
 * browser reclaiming memory) so the main thread can switch to the CPU instead of hanging.
 */
async function watchGpuDevice(onLost: (reason: string) => void): Promise<void> {
  try {
    const flags = (env.backends.onnx as { webgpu?: { device?: unknown } }).webgpu;
    if (!flags) return;
    // Depending on the runtime build this is a GPUDevice or a promise of one.
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000));
    const device = (await Promise.race([Promise.resolve(flags.device), timeout])) as {
      lost?: Promise<{ reason?: string; message?: string }>;
    } | null;
    if (!device?.lost || device === watchedDevice) return;
    watchedDevice = device;
    void device.lost.then((info) => {
      if (info?.reason === 'destroyed') return; // Released on purpose when unloading.
      onLost(info?.message || info?.reason || 'unknown');
    });
  } catch {
    // Device-loss detection is best effort; failures surface as inference errors instead.
  }
}

const server = serveWorker(self as unknown as WorkerScopeLike, {
  load: (payload, context) => serial(() => load(payload, context)),
  'encode-prompt': (payload) =>
    serial(async () => {
      if (!engine) throw new Error('No model is loaded.');
      const text = isRecord(payload) && typeof payload.text === 'string' ? payload.text : '';
      return engine.encodePrompt(text);
    }),
  transcribe: (payload, context) => serial(() => transcribe(payload, context)),
  unload: () =>
    serial(async () => {
      if (engine) await engine.dispose().catch(() => undefined);
      engine = null;
      engineKey = '';
      return null;
    }),
});

async function load(payload: unknown, context: HandlerContext) {
  const request = parseLoad(payload);
  const key = `${request.repo}@${request.revision}:${request.device}:${JSON.stringify(request.dtype)}`;
  if (engine && engineKey === key) {
    return { device: engine.device, reused: true, loadMs: 0, warmUpMs: 0 };
  }
  if (engine) {
    await engine.dispose().catch(() => undefined);
    engine = null;
    engineKey = '';
  }
  configureRuntime({ webgpu: request.device === 'webgpu' });
  const started = performance.now();
  const loaded = await WhisperEngine.load({
    repo: request.repo,
    revision: request.revision,
    device: request.device,
    dtype: request.dtype,
    onProgress: (progress) => context.emit('load-progress', progress),
  });
  const loadMs = performance.now() - started;
  let warmUpMs = 0;
  if (request.warmUp) {
    context.emit('load-progress', { status: 'warming-up' });
    const warmStarted = performance.now();
    try {
      await loaded.warmUp();
    } catch (error) {
      await loaded.dispose().catch(() => undefined);
      throw error;
    }
    warmUpMs = performance.now() - warmStarted;
  }
  engine = loaded;
  engineKey = key;
  if (request.device === 'webgpu') {
    void watchGpuDevice((reason) => {
      server.broadcast('gpu-device-lost', { reason });
    });
  }
  return { device: loaded.device, reused: false, loadMs, warmUpMs };
}

async function transcribe(payload: unknown, context: HandlerContext) {
  if (!engine) throw new Error('No model is loaded.');
  if (!isRecord(payload) || !(payload.pcm instanceof Float32Array) || !isRecord(payload.options)) {
    throw new TypeError('Invalid transcription request.');
  }
  // Cancelled while it waited for an earlier request.
  if (context.signal.aborted) throw new CancelledError();
  const options = payload.options;
  const current = engine;
  const onAbort = () => current.interrupt();
  context.signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await current.transcribe(payload.pcm, {
      language: typeof options.language === 'string' ? options.language : null,
      task: options.task === 'translate' ? 'translate' : 'transcribe',
      promptTokens: Array.isArray(options.promptTokens) ? (options.promptTokens as number[]) : [],
      contextTokens: Array.isArray(options.contextTokens)
        ? (options.contextTokens as number[])
        : [],
      wordTimestamps: options.wordTimestamps === true,
      isLast: options.isLast === true,
      ...(Array.isArray(options.temperatures)
        ? { temperatures: options.temperatures as number[] }
        : {}),
      onPartial: (text) => context.emit('partial', { text }),
    });
  } finally {
    context.signal.removeEventListener('abort', onAbort);
  }
}
