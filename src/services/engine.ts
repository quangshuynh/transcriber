import type { Capabilities } from '../lib/gpu/capabilities';
import {
  cacheUsage,
  deleteModelFiles,
  estimateStorage,
  inspectModelCache,
  type CacheUsage,
  type ModelCacheStatus,
  type StorageEstimate,
} from '../lib/models/cache';
import manifest from '../lib/models/manifest.json';
import { recommendModel, resolveDevice } from '../lib/models/recommend';
import {
  downloadSize,
  dtypesFor,
  getPreset,
  type InferenceDevice,
  type ModelId,
} from '../lib/models/registry';
import { useAppStore } from '../state/store';
import type { Settings } from '../state/settings';
import { MODEL_CACHE_NAME } from '../engine/runtime-constants';
import { EngineManager } from './engine-manager';
import { InferenceClient } from './inference-client';

let manager: EngineManager | null = null;

/** The single engine manager (and inference worker) shared by every job. */
export function getEngineManager(): EngineManager {
  manager ??= new EngineManager(
    () => new InferenceClient(),
    (state) => useAppStore.getState().setEngineState(state),
  );
  return manager;
}

export function effectiveModelId(settings: Settings, caps: Capabilities): ModelId {
  return settings.modelId ?? recommendModel(caps).modelId;
}

export function effectiveDevice(settings: Settings, caps: Capabilities): InferenceDevice {
  return resolveDevice(settings.device, caps).device;
}

export function modelDownloadSize(
  modelId: ModelId,
  device: InferenceDevice,
  caps: Capabilities,
): number {
  const preset = getPreset(modelId);
  return downloadSize(preset, dtypesFor(preset, device, caps.webgpu.shaderF16));
}

function expectedSizes(repo: string): Record<string, number> {
  return (manifest as Record<string, { files: Record<string, number> }>)[repo]?.files ?? {};
}

async function openCache() {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(MODEL_CACHE_NAME);
  } catch {
    return null;
  }
}

export async function modelCacheStatus(
  modelId: ModelId,
  device: InferenceDevice,
  caps: Capabilities,
): Promise<ModelCacheStatus | null> {
  const cache = await openCache();
  if (!cache) return null;
  const preset = getPreset(modelId);
  return inspectModelCache(
    cache,
    preset,
    dtypesFor(preset, device, caps.webgpu.shaderF16),
    expectedSizes(preset.repo),
  );
}

export async function readCacheUsage(): Promise<CacheUsage | null> {
  const cache = await openCache();
  return cache ? cacheUsage(cache) : null;
}

export async function removeModel(modelId: ModelId): Promise<void> {
  const cache = await openCache();
  if (!cache) return;
  const preset = getPreset(modelId);
  await deleteModelFiles(cache, preset.repo);
  if (manager?.current.modelId === modelId) manager.release();
}

export function readStorageEstimate(): Promise<StorageEstimate> {
  return estimateStorage(typeof navigator === 'undefined' ? undefined : navigator.storage);
}

/** Asks the browser not to evict stored models and transcripts when space runs low. */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
