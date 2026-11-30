import { describe, expect, it } from 'vitest';
import manifest from './manifest.json';
import {
  cacheUsage,
  deleteModelFiles,
  estimateStorage,
  hasRoomFor,
  inspectModelCache,
  type CacheLike,
} from './cache';
import { dtypesFor, getPreset, modelFileUrl, modelFiles } from './registry';

/** In-memory Cache API stand-in keyed by URL. */
function memoryCache(entries: Record<string, number>): CacheLike & { size: () => number } {
  const store = new Map(Object.entries(entries));
  const url = (request: RequestInfo) => (typeof request === 'string' ? request : request.url);
  return {
    keys: async () => [...store.keys()].map((key) => new Request(key)),
    match: async (request) => {
      const bytes = store.get(url(request));
      return bytes === undefined
        ? undefined
        : new Response(null, { headers: { 'content-length': String(bytes) } });
    },
    delete: async (request) => store.delete(url(request)),
    size: () => store.size,
  };
}

const tiny = getPreset('tiny');
const base = getPreset('base');
const wasmDtypes = dtypesFor(tiny, 'wasm', false);
const sizes = (manifest as Record<string, { files: Record<string, number> }>)[tiny.repo]!.files;

describe('model cache inspection', () => {
  it('reports a model as missing when nothing is cached', async () => {
    const status = await inspectModelCache(memoryCache({}), tiny, wasmDtypes, sizes);
    expect(status.complete).toBe(false);
    expect(status.cachedBytes).toBe(0);
    expect(status.missingBytes).toBeGreaterThan(40e6);
  });

  it('reports partial and complete downloads', async () => {
    const files = modelFiles(tiny, wasmDtypes);
    const partial = Object.fromEntries(
      files.slice(0, 3).map((file) => [modelFileUrl(tiny, file), sizes[file] ?? 0]),
    );
    const partialStatus = await inspectModelCache(memoryCache(partial), tiny, wasmDtypes, sizes);
    expect(partialStatus.complete).toBe(false);
    expect(partialStatus.files.filter((file) => file.cached)).toHaveLength(3);

    const all = Object.fromEntries(
      files.map((file) => [modelFileUrl(tiny, file), sizes[file] ?? 0]),
    );
    const complete = await inspectModelCache(memoryCache(all), tiny, wasmDtypes, sizes);
    expect(complete.complete).toBe(true);
    expect(complete.missingBytes).toBe(0);
  });

  it('totals usage per model and for runtime files', async () => {
    const cache = memoryCache({
      [modelFileUrl(tiny, 'config.json')]: 100,
      [modelFileUrl(tiny, 'onnx/encoder_model.onnx')]: 1000,
      [modelFileUrl(base, 'config.json')]: 50,
      'https://example.test/transcriber/assets/ort-wasm.wasm': 7,
    });
    const usage = await cacheUsage(cache);
    expect(usage.byRepo[tiny.repo]).toBe(1100);
    expect(usage.byRepo[base.repo]).toBe(50);
    expect(usage.runtimeBytes).toBe(7);
  });

  it('removes only the chosen model, across revisions', async () => {
    const cache = memoryCache({
      [modelFileUrl(tiny, 'config.json')]: 1,
      [`https://huggingface.co/${tiny.repo}/resolve/oldrevision/config.json`]: 1,
      [modelFileUrl(base, 'config.json')]: 1,
    });
    expect(await deleteModelFiles(cache, tiny.repo)).toBe(2);
    expect(cache.size()).toBe(1);
  });
});

describe('storage checks', () => {
  it('reads the storage estimate and persistence state', async () => {
    const estimate = await estimateStorage({
      estimate: async () => ({ usage: 100, quota: 1000 }),
      persisted: async () => true,
    });
    expect(estimate).toEqual({ usage: 100, quota: 1000, persisted: true });
    expect(await estimateStorage(undefined)).toEqual({ usage: null, quota: null, persisted: null });
  });

  it('detects insufficient space with a safety margin', () => {
    const estimate = { usage: 900, quota: 1000, persisted: false };
    expect(hasRoomFor(estimate, 50)).toBe(true);
    expect(hasRoomFor(estimate, 95)).toBe(false);
    expect(hasRoomFor({ usage: null, quota: null, persisted: null }, 1e12)).toBe(true);
  });
});
