// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Capabilities } from '../lib/gpu/capabilities';
import { getPreset, MODEL_PRESETS } from '../lib/models/registry';
import { ModelManager } from './ModelManager';

const engine = vi.hoisted(() => ({ cached: {} as Record<string, number> }));

vi.mock('../services/engine', () => ({
  modelDownloadSize: () => 100_000_000,
  readCacheUsage: async () => ({ byRepo: engine.cached, runtimeBytes: 0 }),
  readStorageEstimate: async () => ({ usage: 0, quota: 10_000_000_000, persisted: true }),
  removeModel: async () => undefined,
  requestPersistentStorage: async () => true,
}));

const CAPABILITIES: Capabilities = {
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

function view(locked: boolean) {
  return (
    <ModelManager
      capabilities={CAPABILITIES}
      devicePreference="auto"
      busyModelId={null}
      locked={locked}
      onDownload={() => undefined}
      refreshKey={0}
    />
  );
}

describe('ModelManager', () => {
  it('blocks downloading and removing models while a transcription runs', async () => {
    // Replacing or removing a model would replace or stop the one the running job uses.
    engine.cached = { [getPreset('tiny').repo]: 75_000_000 };
    const { rerender } = render(view(true));
    const remove = await screen.findByRole('button', { name: 'Remove' });
    const downloads = screen.getAllByRole('button', { name: 'Download' });
    expect(downloads).toHaveLength(MODEL_PRESETS.length - 1);
    expect(remove).toBeDisabled();
    for (const button of downloads) expect(button).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Models can be downloaded or removed once the current transcription has finished.',
    );

    rerender(view(false));
    expect(remove).toBeEnabled();
    for (const button of downloads) expect(button).toBeEnabled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
