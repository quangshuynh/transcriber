import { describe, expect, it, vi } from 'vitest';
import type { EngineWindowResult } from '../engine/whisper-engine';
import type { Capabilities } from '../lib/gpu/capabilities';
import { EngineManager, type EngineState, type InferenceClientLike } from './engine-manager';
import type { LoadRequest } from './inference-client';

const GPU_CAPS: Capabilities = {
  webgpu: {
    available: true,
    reason: null,
    shaderF16: true,
    isFallbackAdapter: false,
    vendor: 'test',
    architecture: '',
    description: '',
    maxBufferSize: 4e9,
    maxStorageBufferBindingSize: 2e9,
  },
  webCodecsAudio: true,
  crossOriginIsolated: false,
  cpuThreads: 1,
  hardwareConcurrency: 8,
  deviceMemoryGB: 8,
  mobile: false,
  opfs: true,
  fileSystemAccess: false,
  persistentStorageApi: true,
  cacheStorage: true,
};

const RESULT: EngineWindowResult = {
  language: 'en',
  languageProbability: 0.9,
  segments: [{ start: 0, end: 2, text: ' Hello.' }],
  advanceSec: 30,
  complete: true,
  noSpeech: false,
  noSpeechProb: 0.01,
  avgLogprob: -0.2,
  compressionRatio: 1.2,
  temperature: 0,
  attempts: 1,
  repetitionTrimmed: false,
  textTokens: [1, 2],
  generatedTokens: 4,
  decodeMs: 10,
};

interface FakeOptions {
  failLoadOn?: 'webgpu';
  failTranscribeWith?: Error;
}

function fakeFactory(options: FakeOptions = {}) {
  const clients: { loads: LoadRequest[]; transcribes: number; terminated: boolean }[] = [];
  let first = true;
  const create = (): InferenceClientLike => {
    const record = { loads: [] as LoadRequest[], transcribes: 0, terminated: false };
    clients.push(record);
    const failTranscribe = first ? options.failTranscribeWith : undefined;
    first = false;
    return {
      get isTerminated() {
        return record.terminated;
      },
      load: async (request, onProgress) => {
        record.loads.push(request);
        if (options.failLoadOn === request.device)
          throw new Error('WebGPU: no available backend found');
        onProgress?.({
          status: 'progress',
          file: 'onnx/encoder_model.onnx',
          loaded: 10,
          total: 100,
        });
        onProgress?.({ status: 'done', file: 'onnx/encoder_model.onnx', total: 100 });
        return { device: request.device, reused: false, loadMs: 1, warmUpMs: 1 };
      },
      transcribe: async (pcm) => {
        record.transcribes += 1;
        expect(pcm.length).toBe(16000);
        if (failTranscribe) throw failTranscribe;
        return RESULT;
      },
      encodePrompt: async () => [7, 8],
      terminate: () => {
        record.terminated = true;
      },
    };
  };
  return { create, clients };
}

const WINDOW_OPTIONS = {
  language: 'en',
  task: 'transcribe' as const,
  promptTokens: [],
  contextTokens: [],
  wordTimestamps: false,
  isLast: true,
};

describe('EngineManager', () => {
  it('loads once and reuses the model for later requests', async () => {
    const fake = fakeFactory();
    const states: EngineState[] = [];
    const manager = new EngineManager(fake.create, (state) => states.push(state));
    expect(await manager.ensure('tiny', 'auto', GPU_CAPS)).toBe('webgpu');
    expect(await manager.ensure('tiny', 'auto', GPU_CAPS)).toBe('webgpu');
    expect(fake.clients[0]?.loads).toHaveLength(1);
    expect(states.at(-1)).toMatchObject({ status: 'ready', modelId: 'tiny', device: 'webgpu' });
    // Download progress is measured against the manifest size of the model.
    const loading = states.find((state) => state.download && state.download.loaded > 0);
    expect(loading?.download?.total).toBeGreaterThan(1e7);
  });

  it('tells whether a job has to wait for its model to load', async () => {
    const fake = fakeFactory({ failTranscribeWith: new Error('GPUDevice lost') });
    const manager = new EngineManager(fake.create, vi.fn());
    expect(manager.needsLoad('tiny', 'auto', GPU_CAPS)).toBe(true);
    await manager.ensure('tiny', 'auto', GPU_CAPS);
    expect(manager.needsLoad('tiny', 'auto', GPU_CAPS)).toBe(false);
    expect(manager.needsLoad('base', 'auto', GPU_CAPS)).toBe(true);
    expect(manager.needsLoad('tiny', 'wasm', GPU_CAPS)).toBe(true);
    // After the GPU is lost the model runs on the CPU, which later jobs reuse.
    await manager.transcribe(new Float32Array(16000), WINDOW_OPTIONS, GPU_CAPS);
    expect(manager.needsLoad('tiny', 'auto', GPU_CAPS)).toBe(false);
  });

  it('falls back to the CPU when the GPU cannot load the model', async () => {
    const fake = fakeFactory({ failLoadOn: 'webgpu' });
    const manager = new EngineManager(fake.create, vi.fn());
    expect(await manager.ensure('base', 'auto', GPU_CAPS)).toBe('wasm');
    expect(fake.clients).toHaveLength(2);
    expect(fake.clients[0]?.terminated).toBe(true);
    expect(manager.current.note).toMatch(/Using the CPU instead/);
  });

  it('retries a window on the CPU after the GPU is lost mid-job', async () => {
    const fake = fakeFactory({ failTranscribeWith: new Error('GPUDevice lost') });
    const manager = new EngineManager(fake.create, vi.fn());
    await manager.ensure('tiny', 'auto', GPU_CAPS);
    const result = await manager.transcribe(new Float32Array(16000), WINDOW_OPTIONS, GPU_CAPS);
    expect(result).toBe(RESULT);
    expect(fake.clients[1]?.loads[0]?.device).toBe('wasm');
    expect(manager.current.device).toBe('wasm');
    // Once the GPU has failed, later loads stay on the CPU.
    expect(await manager.ensure('tiny', 'auto', GPU_CAPS)).toBe('wasm');
  });

  it('does not retry cancelled work', async () => {
    const error = Object.assign(new Error('stopped'), {
      code: 'cancelled',
      name: 'CancelledError',
    });
    const fake = fakeFactory({ failTranscribeWith: error });
    const manager = new EngineManager(fake.create, vi.fn());
    await manager.ensure('tiny', 'wasm', GPU_CAPS);
    await expect(
      manager.transcribe(new Float32Array(16000), WINDOW_OPTIONS, GPU_CAPS),
    ).rejects.toThrow('stopped');
    expect(fake.clients).toHaveLength(1);
  });

  it('keeps the samples it was given when the worker takes its buffer', async () => {
    const received: Float32Array[] = [];
    const fake = fakeFactory();
    const manager = new EngineManager(() => {
      const client = fake.create();
      return {
        ...client,
        get isTerminated() {
          return client.isTerminated;
        },
        // Like postMessage with a transfer list: the sent buffer is detached here.
        transcribe: async (pcm, options, hooks) => {
          const moved = structuredClone(pcm, { transfer: [pcm.buffer as ArrayBuffer] });
          received.push(moved);
          return client.transcribe(moved, options, hooks);
        },
      };
    }, vi.fn());
    await manager.ensure('tiny', 'wasm', GPU_CAPS);
    const pcm = new Float32Array(16000).fill(0.5);
    await manager.transcribe(pcm, WINDOW_OPTIONS, GPU_CAPS);
    expect(pcm.length).toBe(16000);
    expect(pcm[100]).toBe(0.5);
    expect(received[0]?.length).toBe(16000);
  });

  it('never sends a window while the previous one is still running', async () => {
    let release: () => void = () => undefined;
    let running = 0;
    let overlapped = false;
    const fake = fakeFactory();
    let calls = 0;
    const manager = new EngineManager(() => {
      const client = fake.create();
      return {
        ...client,
        get isTerminated() {
          return client.isTerminated;
        },
        transcribe: async (pcm, options, hooks) => {
          running += 1;
          if (running > 1) overlapped = true;
          calls += 1;
          try {
            if (calls === 1) {
              // A cancelled window that takes a moment to stop in the worker.
              await new Promise<void>((resolve) => (release = resolve));
              throw Object.assign(new Error('stopped'), {
                name: 'CancelledError',
                code: 'cancelled',
              });
            }
            return await client.transcribe(pcm, options, hooks);
          } finally {
            running -= 1;
          }
        },
      };
    }, vi.fn());
    await manager.ensure('tiny', 'wasm', GPU_CAPS);
    const first = manager.transcribe(new Float32Array(16000), WINDOW_OPTIONS, GPU_CAPS);
    const second = manager.transcribe(new Float32Array(16000), WINDOW_OPTIONS, GPU_CAPS);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await expect(first).rejects.toThrow('stopped');
    await expect(second).resolves.toBe(RESULT);
    expect(overlapped).toBe(false);
  });

  it('keeps using the GPU after an error that is not a GPU fault', async () => {
    const fake = fakeFactory({ failTranscribeWith: new Error('Unexpected token in the output') });
    const manager = new EngineManager(fake.create, vi.fn());
    await manager.ensure('tiny', 'auto', GPU_CAPS);
    await expect(
      manager.transcribe(new Float32Array(16000), WINDOW_OPTIONS, GPU_CAPS),
    ).rejects.toThrow('Unexpected token');
    expect(manager.current.device).toBe('webgpu');
    expect(await manager.ensure('tiny', 'auto', GPU_CAPS)).toBe('webgpu');
  });

  it('skips prompt encoding for empty prompts', async () => {
    const fake = fakeFactory();
    const manager = new EngineManager(fake.create, vi.fn());
    expect(await manager.encodePrompt('   ')).toEqual([]);
    expect(await manager.encodePrompt('Transformers.js')).toEqual([7, 8]);
  });
});
