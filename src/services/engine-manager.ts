import type { EngineWindowResult, LoadProgress } from '../engine/whisper-engine';
import { classifyInferenceError } from '../lib/gpu/errors';
import type { Capabilities } from '../lib/gpu/capabilities';
import {
  downloadSize,
  dtypesFor,
  getPreset,
  type InferenceDevice,
  type ModelId,
} from '../lib/models/registry';
import { resolveDevice, type DevicePreference } from '../lib/models/recommend';
import type {
  InferenceClient,
  LoadRequest,
  LoadResult,
  WindowRequestOptions,
} from './inference-client';

/** The parts of InferenceClient the manager needs; tests provide a fake. */
export type InferenceClientLike = Pick<
  InferenceClient,
  'load' | 'transcribe' | 'encodePrompt' | 'terminate' | 'isTerminated'
> & {
  onGpuLost?: (listener: () => void) => () => void;
};

export interface DownloadProgress {
  /** Bytes received across all files of this model. */
  loaded: number;
  /** Expected bytes, from the pinned manifest. */
  total: number;
  currentFile: string | null;
}

export type EngineStatus = 'idle' | 'loading' | 'warming-up' | 'ready' | 'error';

export interface EngineState {
  status: EngineStatus;
  modelId: ModelId | null;
  device: InferenceDevice | null;
  download: DownloadProgress | null;
  /** Explains a device change, e.g. a fallback from GPU to CPU. */
  note: string | null;
  error: string | null;
}

export const INITIAL_ENGINE_STATE: EngineState = {
  status: 'idle',
  modelId: null,
  device: null,
  download: null,
  note: null,
  error: null,
};

/**
 * Owns the inference worker: loads the chosen model on the best available device, falls back
 * from WebGPU to the CPU when the GPU cannot be used, and recovers from GPU failures in the
 * middle of a job by reloading on the CPU and retrying the same window.
 */
export class EngineManager {
  private client: InferenceClientLike;
  private readonly createClient: () => InferenceClientLike;
  private readonly onState: (state: EngineState) => void;
  private state: EngineState = INITIAL_ENGINE_STATE;
  private loaded: { modelId: ModelId; device: InferenceDevice } | null = null;
  /** Settles when the model's current request has finished, successfully or not. */
  private inFlight: Promise<void> = Promise.resolve();

  /** Device the loaded model runs on (it can change when the GPU fails mid-job). */
  get device(): InferenceDevice | null {
    return this.loaded?.device ?? null;
  }
  private gpuLost = false;
  private unsubscribeGpu: (() => void) | null = null;
  private loading: Promise<InferenceDevice> | null = null;

  constructor(createClient: () => InferenceClientLike, onState: (state: EngineState) => void) {
    this.createClient = createClient;
    this.onState = onState;
    this.client = this.attach(createClient());
  }

  get current(): EngineState {
    return this.state;
  }

  /** The device a model would run on for this preference (the CPU once the GPU has failed). */
  private targetDevice(preference: DevicePreference, caps: Capabilities): InferenceDevice {
    return this.gpuLost ? 'wasm' : resolveDevice(preference, caps).device;
  }

  /** True when `ensure` would have to load (or download) the model first. */
  needsLoad(modelId: ModelId, preference: DevicePreference, caps: Capabilities): boolean {
    const device = this.targetDevice(preference, caps);
    return !(this.loaded && this.loaded.modelId === modelId && this.loaded.device === device);
  }

  /** Loads the model if it is not already loaded on a suitable device. */
  ensure(
    modelId: ModelId,
    preference: DevicePreference,
    caps: Capabilities,
  ): Promise<InferenceDevice> {
    const choice = resolveDevice(preference, caps);
    const device = this.targetDevice(preference, caps);
    if (!this.needsLoad(modelId, preference, caps)) return Promise.resolve(device);
    if (this.loading) return this.loading.then(() => this.ensure(modelId, preference, caps));
    this.loading = this.load(modelId, device, caps, choice.note).finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  async encodePrompt(text: string): Promise<number[]> {
    if (!text.trim()) return [];
    return this.client.encodePrompt(text);
  }

  /**
   * Transcribes one window. If the GPU fails (device lost, out of memory, crash), the model is
   * reloaded on the CPU and the same window is retried once, so no audio is skipped.
   */
  async transcribe(
    pcm: Float32Array,
    options: WindowRequestOptions,
    caps: Capabilities,
    hooks: { signal?: AbortSignal; onPartial?: (text: string) => void } = {},
  ): Promise<EngineWindowResult> {
    // Windows are sent one at a time and in order: the slot is taken before waiting. A window
    // that was just cancelled may still be finishing in the worker, which queues the next one.
    const previous = this.inFlight;
    let finished: () => void = () => undefined;
    this.inFlight = new Promise<void>((resolve) => {
      finished = resolve;
    });
    try {
      await previous;
      const loaded = this.loaded;
      if (!loaded) throw new Error('No model is loaded.');
      // The worker receives a transferred copy, so the caller's samples stay intact for retries.
      const send = () => this.client.transcribe(pcm.slice(), options, hooks);
      try {
        return await send();
      } catch (error) {
        const onGpu = loaded.device === 'webgpu';
        const classified = classifyInferenceError(error, onGpu);
        if (classified.kind === 'cancelled' || hooks.signal?.aborted) throw error;
        if (onGpu && (classified.tryCpu || this.gpuLost)) {
          this.gpuLost = true;
          await this.load(
            loaded.modelId,
            'wasm',
            caps,
            `${classified.message} Continuing on the CPU.`,
          );
          return await send();
        }
        if (classified.kind === 'worker-crashed') {
          await this.load(loaded.modelId, loaded.device, caps, null);
          return await send();
        }
        throw error;
      }
    } finally {
      finished();
    }
  }

  /** Stops the worker and frees the model (for example when the user removes it). */
  release(): void {
    this.client.terminate('The model was unloaded.');
    this.loaded = null;
    this.setState({ ...INITIAL_ENGINE_STATE });
  }

  private attach(client: InferenceClientLike): InferenceClientLike {
    this.unsubscribeGpu?.();
    this.unsubscribeGpu =
      client.onGpuLost?.(() => {
        this.gpuLost = true;
      }) ?? null;
    return client;
  }

  private async load(
    modelId: ModelId,
    device: InferenceDevice,
    caps: Capabilities,
    note: string | null,
  ): Promise<InferenceDevice> {
    const preset = getPreset(modelId);
    if (this.client.isTerminated) this.client = this.attach(this.createClient());
    if (this.loaded && this.loaded.device !== device) {
      // Switching devices: start from a clean worker so GPU memory is released.
      this.client.terminate('Switching devices.');
      this.client = this.attach(this.createClient());
    }
    this.loaded = null;

    const attempt = async (target: InferenceDevice): Promise<LoadResult> => {
      const dtype = dtypesFor(preset, target, caps.webgpu.shaderF16);
      const total = downloadSize(preset, dtype);
      const files = new Map<string, number>();
      this.setState({
        status: 'loading',
        modelId,
        device: target,
        download: { loaded: 0, total, currentFile: null },
        note,
        error: null,
      });
      const request: LoadRequest = {
        repo: preset.repo,
        revision: preset.revision,
        device: target,
        dtype,
      };
      return this.client.load(request, (progress: LoadProgress) => {
        if (progress.status === 'warming-up') {
          this.setState({ ...this.state, status: 'warming-up' });
          return;
        }
        if (progress.file && typeof progress.loaded === 'number') {
          files.set(progress.file, progress.loaded);
        }
        if (progress.status === 'done' && progress.file && typeof progress.total === 'number') {
          files.set(progress.file, progress.total);
        }
        let loaded = 0;
        for (const value of files.values()) loaded += value;
        this.setState({
          ...this.state,
          download: { loaded: Math.min(loaded, total), total, currentFile: progress.file ?? null },
        });
      });
    };

    try {
      const result = await attempt(device);
      this.loaded = { modelId, device: result.device };
    } catch (error) {
      const classified = classifyInferenceError(error, device === 'webgpu');
      if (
        device === 'webgpu' &&
        classified.kind !== 'network' &&
        classified.kind !== 'storage-quota'
      ) {
        this.client.terminate('Falling back to the CPU.');
        this.client = this.attach(this.createClient());
        note = `GPU acceleration could not start (${classified.message}) Using the CPU instead.`;
        try {
          const result = await attempt('wasm');
          this.loaded = { modelId, device: result.device };
        } catch (fallbackError) {
          const fallback = classifyInferenceError(fallbackError, false);
          this.setState({ ...this.state, status: 'error', error: fallback.message });
          throw fallbackError;
        }
      } else {
        this.setState({ ...this.state, status: 'error', error: classified.message });
        throw error;
      }
    }
    this.setState({
      status: 'ready',
      modelId,
      device: this.loaded.device,
      download: null,
      note,
      error: null,
    });
    return this.loaded.device;
  }

  private setState(state: EngineState): void {
    this.state = state;
    this.onState(state);
  }
}
