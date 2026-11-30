import { useEffect, useState } from 'react';
import type { Capabilities } from '../lib/gpu/capabilities';
import type { ModelCacheStatus } from '../lib/models/cache';
import type { InferenceDevice, ModelId } from '../lib/models/registry';
import { modelCacheStatus } from '../services/engine';

/**
 * Cache status of one model for the device it would run on. `refreshKey` lets callers re-check
 * after a download finishes or a model is removed.
 */
export function useModelCacheStatus(
  modelId: ModelId | null,
  device: InferenceDevice | null,
  caps: Capabilities | null,
  refreshKey: unknown,
): ModelCacheStatus | null {
  const [status, setStatus] = useState<ModelCacheStatus | null>(null);
  useEffect(() => {
    let active = true;
    if (!modelId || !device || !caps) return undefined;
    void modelCacheStatus(modelId, device, caps).then((result) => {
      if (active) setStatus(result);
    });
    return () => {
      active = false;
    };
  }, [modelId, device, caps, refreshKey]);
  return modelId && device && caps ? status : null;
}
