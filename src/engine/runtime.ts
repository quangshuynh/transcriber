import { env, LogLevel } from '@huggingface/transformers';
// ONNX Runtime's WebAssembly binaries are served from this site instead of a CDN, so the only
// external requests the app makes are model downloads from Hugging Face.
import asyncifyMjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import asyncifyWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import plainMjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import plainWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';

/** Name of the Cache API bucket Transformers.js stores downloaded model files in. */
export const MODEL_CACHE_NAME = 'transformers-cache';

let configured = false;

/**
 * Configures Transformers.js and ONNX Runtime for the browser. Must run in the inference worker
 * before the first model load.
 *
 * The WebGPU execution provider needs the "asyncify" build of the runtime; CPU-only inference
 * uses the smaller plain build. Without cross-origin isolation (GitHub Pages cannot send the
 * required headers) SharedArrayBuffer is unavailable and the runtime runs single-threaded.
 */
export function configureRuntime(options: { webgpu: boolean }): void {
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.useBrowserCache = true;
  env.useWasmCache = true;
  env.cacheKey = MODEL_CACHE_NAME;
  env.logLevel = LogLevel.ERROR;

  const wasm = env.backends.onnx.wasm;
  if (wasm && !configured) {
    wasm.wasmPaths = options.webgpu
      ? { mjs: absolute(asyncifyMjsUrl), wasm: absolute(asyncifyWasmUrl) }
      : { mjs: absolute(plainMjsUrl), wasm: absolute(plainWasmUrl) };
    wasm.proxy = false;
    const isolated = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
    wasm.numThreads = isolated ? Math.max(1, Math.min(4, Math.floor(cores / 2))) : 1;
  }
  configured = true;
}

function absolute(url: string): string {
  return new URL(url, self.location.href).href;
}
