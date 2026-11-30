import type { Capabilities } from '../gpu/capabilities';
import type { InferenceDevice, ModelId } from './registry';

export type DevicePreference = 'auto' | 'webgpu' | 'wasm';

export interface DeviceChoice {
  device: InferenceDevice;
  /** Explanation shown when the preferred device cannot be used. */
  note: string | null;
}

/** Turns the user's device preference into the device that will actually be used. */
export function resolveDevice(preference: DevicePreference, caps: Capabilities): DeviceChoice {
  if (preference === 'wasm') return { device: 'wasm', note: null };
  if (caps.webgpu.available) return { device: 'webgpu', note: null };
  const reason = caps.webgpu.reason ?? 'WebGPU is unavailable.';
  return {
    device: 'wasm',
    note:
      preference === 'webgpu'
        ? `GPU acceleration was requested, but it cannot be used here: ${reason} Using the CPU instead.`
        : null,
  };
}

export interface Recommendation {
  modelId: ModelId;
  device: InferenceDevice;
  reason: string;
}

/**
 * A conservative default: the most accurate model that should run at a practical speed on this
 * device. Larger models remain available in the picker. The heuristics only use reported
 * capabilities; actual speed varies, so the app shows measured speed while it runs.
 */
export function recommendModel(caps: Capabilities): Recommendation {
  const lowMemory = caps.deviceMemoryGB !== null && caps.deviceMemoryGB < 4;
  if (caps.mobile || lowMemory) {
    return {
      modelId: 'tiny',
      device: caps.webgpu.available && !lowMemory ? 'webgpu' : 'wasm',
      reason: caps.mobile
        ? 'Phones and tablets have limited memory, so the smallest model is the safest choice.'
        : 'This device reports little memory, so the smallest model is the safest choice.',
    };
  }
  if (!caps.webgpu.available) {
    return {
      modelId: 'base',
      device: 'wasm',
      reason:
        caps.cpuThreads > 1
          ? 'Without GPU acceleration, Base is the best balance of speed and accuracy on the CPU.'
          : 'Without GPU acceleration the model runs on one CPU thread, so Base keeps processing practical.',
    };
  }
  const roomyGpu = caps.webgpu.maxBufferSize >= 1024 * 1024 * 1024 && caps.webgpu.shaderF16;
  if (roomyGpu) {
    return {
      modelId: 'small',
      device: 'webgpu',
      reason: 'Your GPU supports fast 16-bit math, so Small gives better accuracy at a good speed.',
    };
  }
  return {
    modelId: 'base',
    device: 'webgpu',
    reason: 'GPU acceleration is available; Base is a safe balance of speed and accuracy.',
  };
}
