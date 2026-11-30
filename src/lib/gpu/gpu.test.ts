import { describe, expect, it } from 'vitest';
import { recommendModel, resolveDevice } from '../models/recommend';
import {
  describeGpu,
  detectCapabilities,
  type Capabilities,
  type GpuAdapterLike,
  type NavigatorLike,
} from './capabilities';
import { classifyInferenceError } from './errors';
import { CancelledError } from '../workers/protocol';

function adapter(overrides: Partial<GpuAdapterLike> & { f16?: boolean } = {}): GpuAdapterLike {
  const { f16 = true, ...rest } = overrides;
  return {
    features: { has: (feature: string) => f16 && feature === 'shader-f16' },
    limits: { maxBufferSize: 4 * 1024 ** 3, maxStorageBufferBindingSize: 2 * 1024 ** 3 },
    info: { vendor: 'nvidia', architecture: 'lovelace', description: '', isFallbackAdapter: false },
    ...rest,
  };
}

function nav(gpuAdapter: GpuAdapterLike | null | 'throw' | 'none', extra: NavigatorLike = {}) {
  const navigator: NavigatorLike = { hardwareConcurrency: 16, ...extra };
  if (gpuAdapter !== 'none') {
    navigator.gpu = {
      requestAdapter: async () => {
        if (gpuAdapter === 'throw') throw new Error('blocked');
        return gpuAdapter;
      },
    };
  }
  return navigator;
}

async function caps(navigator: NavigatorLike, globals = {}): Promise<Capabilities> {
  return detectCapabilities(navigator, globals);
}

describe('capability detection', () => {
  it('reports a usable GPU with 16-bit float support', async () => {
    const result = await caps(nav(adapter()));
    expect(result.webgpu.available).toBe(true);
    expect(result.webgpu.shaderF16).toBe(true);
    expect(describeGpu(result.webgpu)).toBe('nvidia lovelace, 16-bit floats supported');
  });

  it('explains why WebGPU is unavailable', async () => {
    expect((await caps(nav('none'))).webgpu).toMatchObject({ available: false });
    expect((await caps(nav(null))).webgpu.reason).toMatch(/no compatible graphics adapter/);
    expect((await caps(nav('throw'))).webgpu.available).toBe(false);
  });

  it('does not use software fallback adapters', async () => {
    const result = await caps(
      nav(
        adapter({
          info: { vendor: 'google', architecture: 'swiftshader', isFallbackAdapter: true },
        }),
      ),
    );
    expect(result.webgpu.available).toBe(false);
    expect(result.webgpu.reason).toMatch(/software/);
  });

  it('uses one CPU thread unless the page is cross-origin isolated', async () => {
    expect((await caps(nav('none'))).cpuThreads).toBe(1);
    expect((await caps(nav('none'), { crossOriginIsolated: true })).cpuThreads).toBe(4);
  });

  it('detects mobile devices and optional storage APIs', async () => {
    const result = await caps(
      nav('none', {
        userAgentData: { mobile: true },
        storage: { getDirectory: () => 0, persist: () => 0 },
      }),
      { showOpenFilePicker: () => 0, AudioDecoder: function AudioDecoder() {} },
    );
    expect(result.mobile).toBe(true);
    expect(result.opfs).toBe(true);
    expect(result.persistentStorageApi).toBe(true);
    expect(result.fileSystemAccess).toBe(true);
    expect(result.webCodecsAudio).toBe(true);
  });
});

describe('device and model recommendation', () => {
  it('prefers the GPU when it works and honours an explicit CPU choice', async () => {
    const gpu = await caps(nav(adapter()));
    expect(resolveDevice('auto', gpu)).toEqual({ device: 'webgpu', note: null });
    expect(resolveDevice('wasm', gpu).device).toBe('wasm');
  });

  it('falls back to the CPU with an explanation when GPU was requested but unavailable', async () => {
    const choice = resolveDevice('webgpu', await caps(nav('none')));
    expect(choice.device).toBe('wasm');
    expect(choice.note).toMatch(/Using the CPU instead/);
  });

  it('recommends conservatively for each class of device', async () => {
    expect(recommendModel(await caps(nav(adapter()))).modelId).toBe('small');
    expect(recommendModel(await caps(nav(adapter({ f16: false })))).modelId).toBe('base');
    expect(recommendModel(await caps(nav('none')))).toMatchObject({
      modelId: 'base',
      device: 'wasm',
    });
    expect(
      recommendModel(await caps(nav(adapter(), { userAgentData: { mobile: true } }))).modelId,
    ).toBe('tiny');
    expect(recommendModel(await caps(nav('none', { deviceMemory: 2 }))).modelId).toBe('tiny');
  });
});

describe('classifyInferenceError', () => {
  it('recognizes GPU device loss and suggests the CPU', () => {
    const result = classifyInferenceError(
      new Error('GPUDevice was lost: The device was lost.'),
      true,
    );
    expect(result).toMatchObject({ kind: 'gpu-device-lost', tryCpu: true });
    expect(
      classifyInferenceError(Object.assign(new Error('x'), { code: 'gpu-device-lost' })).kind,
    ).toBe('gpu-device-lost');
  });

  it('distinguishes GPU and CPU memory exhaustion', () => {
    const gpu = classifyInferenceError(new Error('Failed to allocate buffer: out of memory'), true);
    expect(gpu).toMatchObject({ kind: 'gpu-out-of-memory', tryCpu: true });
    const cpu = classifyInferenceError(new RangeError('Array buffer allocation failed'), false);
    expect(cpu).toMatchObject({ kind: 'out-of-memory', tryCpu: false });
  });

  it('recognizes network, quota, cancellation, and malformed output', () => {
    expect(classifyInferenceError(new TypeError('Failed to fetch')).kind).toBe('network');
    expect(classifyInferenceError(new DOMException('full', 'QuotaExceededError')).kind).toBe(
      'storage-quota',
    );
    expect(classifyInferenceError(new CancelledError()).kind).toBe('cancelled');
    expect(
      classifyInferenceError(Object.assign(new Error('bad'), { code: 'malformed-result' })).kind,
    ).toBe('malformed-result');
  });

  it('treats unexplained GPU shader failures as GPU problems', () => {
    expect(
      classifyInferenceError(new Error('WebGPU validation error in shader module'), true),
    ).toMatchObject({
      kind: 'gpu-unsupported',
      tryCpu: true,
    });
    expect(classifyInferenceError(new Error('weird'), false)).toMatchObject({
      kind: 'unknown',
      tryCpu: false,
    });
  });

  it('does not move to the CPU for errors that are not GPU faults', () => {
    // Switching to the CPU lasts for the whole session, so only GPU faults may cause it.
    expect(classifyInferenceError(new Error('Unexpected token'), true)).toMatchObject({
      kind: 'unknown',
      tryCpu: false,
      retryable: true,
    });
  });

  it('treats an unsupported language as a setting to change, not something to retry', () => {
    const error = Object.assign(new Error('This model cannot transcribe Cantonese.'), {
      code: 'unsupported-language',
    });
    expect(classifyInferenceError(error, true)).toMatchObject({
      kind: 'unsupported-language',
      tryCpu: false,
      retryable: false,
      message: 'This model cannot transcribe Cantonese.',
    });
  });
});
