import { describe, expect, it } from 'vitest';
import manifest from './manifest.json';
import {
  MODEL_PRESETS,
  downloadSize,
  dtypesFor,
  getPreset,
  isModelId,
  modelFileUrl,
  modelFiles,
} from './registry';

describe('model registry', () => {
  it('pins every preset to a manifest entry at the same revision', () => {
    for (const preset of MODEL_PRESETS) {
      const entry = (manifest as Record<string, { revision: string }>)[preset.repo];
      expect(entry?.revision).toBe(preset.revision);
      expect(preset.revision).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it('lists only files that exist in the pinned repository', () => {
    for (const preset of MODEL_PRESETS) {
      const files = (manifest as Record<string, { files: Record<string, number> }>)[preset.repo]
        ?.files;
      for (const device of ['webgpu', 'wasm'] as const) {
        for (const f16 of [true, false]) {
          for (const file of modelFiles(preset, dtypesFor(preset, device, f16))) {
            expect(files, `${preset.id} ${file}`).toHaveProperty([file]);
          }
        }
      }
    }
  });

  it('chooses quantization by runtime and GPU capability', () => {
    const tiny = getPreset('tiny');
    expect(dtypesFor(tiny, 'wasm', true)).toEqual({
      encoder_model: 'q8',
      decoder_model_merged: 'q8',
    });
    const turbo = getPreset('large-v3-turbo');
    expect(dtypesFor(turbo, 'webgpu', true).encoder_model).toBe('fp16');
    // Without shader-f16 the 2.5 GB fp32 encoder is never chosen.
    expect(dtypesFor(turbo, 'webgpu', false).encoder_model).toBe('q4');
  });

  it('reports download sizes that grow with model size', () => {
    const sizes = MODEL_PRESETS.map((preset) =>
      downloadSize(preset, dtypesFor(preset, 'wasm', false)),
    );
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    // Whisper Tiny on CPU: about 41 MB of weights plus tokenizer files.
    expect(sizes[0]).toBeGreaterThan(40e6);
    expect(sizes[0]).toBeLessThan(50e6);
  });

  it('builds revision-pinned download URLs', () => {
    const tiny = getPreset('tiny');
    expect(modelFileUrl(tiny, 'config.json')).toBe(
      `https://huggingface.co/${tiny.repo}/resolve/${tiny.revision}/config.json`,
    );
  });

  it('validates model ids', () => {
    expect(isModelId('base')).toBe(true);
    expect(isModelId('huge')).toBe(false);
    expect(() => getPreset('huge' as never)).toThrow();
  });
});
