import type { InferenceDevice } from '../models/registry';

export function deviceLabel(device: InferenceDevice | null): string {
  if (device === 'webgpu') return 'GPU (WebGPU)';
  if (device === 'wasm') return 'CPU (WebAssembly)';
  return 'Not started';
}
