import { configureRuntime } from '../engine/runtime';
import { WhisperEngine, type EngineDevice } from '../engine/whisper-engine';
import type { DtypeConfig } from '../lib/models/registry';
import { CancelledError, isRecord } from '../lib/workers/protocol';
import { serveWorker, type WorkerScopeLike } from '../lib/workers/server';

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
let busy = false;

serveWorker(self as unknown as WorkerScopeLike, {
  load: async (payload, context) => {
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
    return { device: loaded.device, reused: false, loadMs, warmUpMs };
  },

  'encode-prompt': async (payload) => {
    if (!engine) throw new Error('No model is loaded.');
    const text = isRecord(payload) && typeof payload.text === 'string' ? payload.text : '';
    return engine.encodePrompt(text);
  },

  transcribe: async (payload, context) => {
    if (!engine) throw new Error('No model is loaded.');
    if (busy) throw new Error('The model is already transcribing.');
    if (
      !isRecord(payload) ||
      !(payload.pcm instanceof Float32Array) ||
      !isRecord(payload.options)
    ) {
      throw new TypeError('Invalid transcription request.');
    }
    const options = payload.options;
    const current = engine;
    const onAbort = () => current.interrupt();
    context.signal.addEventListener('abort', onAbort, { once: true });
    busy = true;
    try {
      if (context.signal.aborted) throw new CancelledError();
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
      busy = false;
      context.signal.removeEventListener('abort', onAbort);
    }
  },

  unload: async () => {
    if (engine) await engine.dispose().catch(() => undefined);
    engine = null;
    engineKey = '';
    return null;
  },
});
