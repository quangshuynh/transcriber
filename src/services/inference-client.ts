import { isEngineWindowResult, isLoadProgress } from '../engine/guards';
import type { EngineWindowResult, LoadProgress } from '../engine/whisper-engine';
import type { DtypeConfig, InferenceDevice } from '../lib/models/registry';
import { WorkerClient } from '../lib/workers/client';
import { isRecord } from '../lib/workers/protocol';

export interface LoadRequest {
  repo: string;
  revision: string;
  device: InferenceDevice;
  dtype: DtypeConfig;
  warmUp?: boolean;
}

export interface LoadResult {
  device: InferenceDevice;
  reused: boolean;
  loadMs: number;
  warmUpMs: number;
}

export interface WindowRequestOptions {
  language: string | null;
  task: 'transcribe' | 'translate';
  promptTokens: number[];
  contextTokens: number[];
  wordTimestamps: boolean;
  isLast: boolean;
}

export function createInferenceWorker(): Worker {
  return new Worker(new URL('../workers/inference.worker.ts', import.meta.url), {
    type: 'module',
    name: 'transcriber-inference',
  });
}

/**
 * Main-thread handle to the inference worker. The worker keeps one model loaded and reuses it
 * for every window and every queued file; loading the same model again is a no-op.
 */
export class InferenceClient {
  private client: WorkerClient;
  private readonly createWorker: () => Worker;

  constructor(createWorker: () => Worker = createInferenceWorker) {
    this.createWorker = createWorker;
    this.client = new WorkerClient(createWorker());
  }

  get isTerminated(): boolean {
    return this.client.isTerminated;
  }

  /** Called when the worker reports that its GPU device was lost. */
  onGpuLost(listener: () => void): () => void {
    return this.client.onEvent((event) => {
      if (event.type === 'gpu-device-lost') listener();
    });
  }

  async load(
    request: LoadRequest,
    onProgress?: (progress: LoadProgress) => void,
  ): Promise<LoadResult> {
    this.ensureWorker();
    const result = await this.client.request<unknown>('load', request, {
      onEvent: (event) => {
        if (event.type === 'load-progress' && isLoadProgress(event.payload))
          onProgress?.(event.payload);
      },
    });
    if (
      !isRecord(result) ||
      (result.device !== 'webgpu' && result.device !== 'wasm') ||
      typeof result.reused !== 'boolean'
    ) {
      throw new Error('The inference worker returned an unexpected load result.');
    }
    return {
      device: result.device,
      reused: result.reused,
      loadMs: Number(result.loadMs) || 0,
      warmUpMs: Number(result.warmUpMs) || 0,
    };
  }

  async encodePrompt(text: string): Promise<number[]> {
    const tokens = await this.client.request<unknown>('encode-prompt', { text });
    if (!Array.isArray(tokens) || !tokens.every((token) => Number.isInteger(token))) {
      throw new Error('The inference worker returned malformed prompt tokens.');
    }
    return tokens as number[];
  }

  /** Transcribes one window. The PCM buffer is transferred to the worker (not copied). */
  async transcribe(
    pcm: Float32Array,
    options: WindowRequestOptions,
    { signal, onPartial }: { signal?: AbortSignal; onPartial?: (text: string) => void } = {},
  ): Promise<EngineWindowResult> {
    const result = await this.client.request<unknown>(
      'transcribe',
      { pcm, options },
      {
        transfer: [pcm.buffer as ArrayBuffer],
        ...(signal ? { signal } : {}),
        onEvent: (event) => {
          if (event.type === 'partial' && isRecord(event.payload)) {
            const text = event.payload.text;
            if (typeof text === 'string') onPartial?.(text);
          }
        },
      },
    );
    if (!isEngineWindowResult(result)) {
      throw Object.assign(new Error('The model returned a malformed result for this part.'), {
        code: 'malformed-result',
      });
    }
    return result;
  }

  /** Stops the worker immediately, releasing the model and any GPU memory it held. */
  terminate(reason?: string): void {
    this.client.terminate(reason);
  }

  /** Replaces a terminated worker with a fresh one (the model must be loaded again). */
  private ensureWorker(): void {
    if (this.client.isTerminated) this.client = new WorkerClient(this.createWorker());
  }
}
