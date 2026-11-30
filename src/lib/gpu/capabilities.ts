/**
 * Feature detection for the APIs Transformer relies on. Everything is detected by capability,
 * never by browser name, and every probe tolerates the API being missing or throwing.
 */

export interface WebGpuInfo {
  available: boolean;
  /** Why WebGPU cannot be used, when it is unavailable. */
  reason: string | null;
  shaderF16: boolean;
  isFallbackAdapter: boolean;
  vendor: string;
  architecture: string;
  description: string;
  maxBufferSize: number;
  maxStorageBufferBindingSize: number;
}

export interface Capabilities {
  webgpu: WebGpuInfo;
  /** WebCodecs audio decoding, used for AAC, MP3, Opus, FLAC, and Vorbis. */
  webCodecsAudio: boolean;
  crossOriginIsolated: boolean;
  /** Threads ONNX Runtime will use for CPU inference. */
  cpuThreads: number;
  hardwareConcurrency: number;
  /** Approximate device memory in GB (Chromium only, capped at 8), or null. */
  deviceMemoryGB: number | null;
  mobile: boolean;
  /** Origin private file system. */
  opfs: boolean;
  /** Persistent file handles (File System Access API). */
  fileSystemAccess: boolean;
  persistentStorageApi: boolean;
  cacheStorage: boolean;
}

/** The subset of `navigator` used here, so tests can pass a stand-in. */
export interface NavigatorLike {
  gpu?: {
    requestAdapter: (options?: { powerPreference?: string }) => Promise<GpuAdapterLike | null>;
  };
  hardwareConcurrency?: number;
  deviceMemory?: number;
  maxTouchPoints?: number;
  userAgentData?: { mobile?: boolean };
  storage?: { getDirectory?: unknown; persist?: unknown };
}

export interface GpuAdapterLike {
  features: { has: (feature: string) => boolean };
  limits: { maxBufferSize?: number; maxStorageBufferBindingSize?: number };
  info?: {
    vendor?: string;
    architecture?: string;
    description?: string;
    isFallbackAdapter?: boolean;
  };
  isFallbackAdapter?: boolean;
}

export interface GlobalsLike {
  crossOriginIsolated?: boolean;
  AudioDecoder?: unknown;
  showOpenFilePicker?: unknown;
  caches?: unknown;
  matchMedia?: (query: string) => { matches: boolean };
}

const NO_WEBGPU: WebGpuInfo = {
  available: false,
  reason: 'This browser does not support WebGPU.',
  shaderF16: false,
  isFallbackAdapter: false,
  vendor: '',
  architecture: '',
  description: '',
  maxBufferSize: 0,
  maxStorageBufferBindingSize: 0,
};

export async function detectWebGpu(nav: NavigatorLike): Promise<WebGpuInfo> {
  if (!nav.gpu || typeof nav.gpu.requestAdapter !== 'function') return NO_WEBGPU;
  let adapter: GpuAdapterLike | null;
  try {
    adapter = await nav.gpu.requestAdapter({ powerPreference: 'high-performance' });
  } catch {
    adapter = null;
  }
  if (!adapter) {
    return {
      ...NO_WEBGPU,
      reason: 'WebGPU is supported, but no compatible graphics adapter was found.',
    };
  }
  const info = adapter.info ?? {};
  const isFallbackAdapter = Boolean(info.isFallbackAdapter ?? adapter.isFallbackAdapter);
  return {
    available: !isFallbackAdapter,
    reason: isFallbackAdapter
      ? 'Only a software (fallback) graphics adapter is available, which is slower than the CPU path.'
      : null,
    shaderF16: safeHas(adapter, 'shader-f16'),
    isFallbackAdapter,
    vendor: info.vendor ?? '',
    architecture: info.architecture ?? '',
    description: info.description ?? '',
    maxBufferSize: adapter.limits.maxBufferSize ?? 0,
    maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize ?? 0,
  };
}

function safeHas(adapter: GpuAdapterLike, feature: string): boolean {
  try {
    return adapter.features.has(feature);
  } catch {
    return false;
  }
}

export function detectMobile(nav: NavigatorLike, globals: GlobalsLike): boolean {
  if (typeof nav.userAgentData?.mobile === 'boolean') return nav.userAgentData.mobile;
  const coarse = globals.matchMedia?.('(pointer: coarse)').matches ?? false;
  return coarse && (nav.maxTouchPoints ?? 0) > 1;
}

export async function detectCapabilities(
  nav: NavigatorLike = navigator as unknown as NavigatorLike,
  globals: GlobalsLike = globalThis as unknown as GlobalsLike,
): Promise<Capabilities> {
  const webgpu = await detectWebGpu(nav);
  const isolated = globals.crossOriginIsolated === true;
  const cores =
    nav.hardwareConcurrency && nav.hardwareConcurrency > 0 ? nav.hardwareConcurrency : 2;
  return {
    webgpu,
    webCodecsAudio: typeof globals.AudioDecoder === 'function',
    crossOriginIsolated: isolated,
    cpuThreads: isolated ? Math.max(1, Math.min(4, Math.floor(cores / 2))) : 1,
    hardwareConcurrency: cores,
    deviceMemoryGB: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
    mobile: detectMobile(nav, globals),
    opfs: typeof nav.storage?.getDirectory === 'function',
    fileSystemAccess: typeof globals.showOpenFilePicker === 'function',
    persistentStorageApi: typeof nav.storage?.persist === 'function',
    cacheStorage: typeof globals.caches === 'object' && globals.caches !== null,
  };
}

export function describeGpu(info: WebGpuInfo): string {
  if (!info.available) return info.reason ?? 'Unavailable';
  const name = [info.vendor, info.architecture].filter(Boolean).join(' ');
  return `${name || 'Graphics adapter'}${info.shaderF16 ? ', 16-bit floats supported' : ''}`;
}
