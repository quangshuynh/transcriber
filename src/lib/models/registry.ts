import manifest from './manifest.json';

export type ModelId = 'tiny' | 'base' | 'small' | 'medium' | 'large-v3-turbo';
export type InferenceDevice = 'webgpu' | 'wasm';
export type Dtype = 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16';

export interface DtypeConfig {
  encoder_model: Dtype;
  decoder_model_merged: Dtype;
}

export interface ModelPreset {
  id: ModelId;
  /** What the preset is for, shown in the model picker. */
  tier: string;
  name: string;
  repo: string;
  /** Pinned commit of the Hugging Face repository, so downloads never change underneath us. */
  revision: string;
  /** Parameter count in millions. */
  parameters: number;
  license: 'Apache-2.0' | 'MIT';
  description: string;
  /** Quantization per runtime. WebGPU uses fp16 weights only when the GPU supports shader-f16. */
  dtypes: {
    webgpuF16: DtypeConfig;
    webgpu: DtypeConfig;
    wasm: DtypeConfig;
  };
}

/**
 * Whisper checkpoints converted to ONNX by the onnx-community organization on Hugging Face.
 * The "_timestamped" exports also return cross-attention weights, which enables word-level
 * timestamps without a second download. Weights come from OpenAI's Whisper releases.
 */
export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: 'tiny',
    tier: 'Fastest',
    name: 'Whisper Tiny',
    repo: 'onnx-community/whisper-tiny_timestamped',
    revision: '517244293732ee2d58139af5814231b7e6830a0d',
    parameters: 39,
    license: 'Apache-2.0',
    description: 'Quick drafts and slower devices. Expect more mistakes on names and noisy audio.',
    dtypes: {
      webgpuF16: { encoder_model: 'fp16', decoder_model_merged: 'q4f16' },
      webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
      wasm: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    },
  },
  {
    id: 'base',
    tier: 'Balanced',
    name: 'Whisper Base',
    repo: 'onnx-community/whisper-base_timestamped',
    revision: '608c49e61301901684bc36cac8f74b95ff6b5a8e',
    parameters: 74,
    license: 'Apache-2.0',
    description: 'A good default for clear speech on most computers.',
    dtypes: {
      webgpuF16: { encoder_model: 'fp16', decoder_model_merged: 'q4f16' },
      webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
      wasm: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    },
  },
  {
    id: 'small',
    tier: 'Accurate',
    name: 'Whisper Small',
    repo: 'onnx-community/whisper-small_timestamped',
    revision: '65caa70f294b46e1c33ff820aae6b16d048ab818',
    parameters: 244,
    license: 'Apache-2.0',
    description: 'Noticeably more accurate, especially for accents and other languages.',
    dtypes: {
      webgpuF16: { encoder_model: 'fp16', decoder_model_merged: 'q4f16' },
      webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
      wasm: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    },
  },
  {
    id: 'medium',
    tier: 'High accuracy',
    name: 'Whisper Medium',
    repo: 'onnx-community/whisper-medium_timestamped',
    revision: '9fe933aaa6b0244316eb961f36d33dfedf0c0b0c',
    parameters: 769,
    license: 'MIT',
    description: 'High accuracy for difficult audio. Needs a capable GPU to be practical.',
    dtypes: {
      webgpuF16: { encoder_model: 'fp16', decoder_model_merged: 'q4f16' },
      webgpu: { encoder_model: 'q4', decoder_model_merged: 'q4' },
      wasm: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    },
  },
  {
    id: 'large-v3-turbo',
    tier: 'Maximum accuracy',
    name: 'Whisper Large v3 Turbo',
    repo: 'onnx-community/whisper-large-v3-turbo_timestamped',
    revision: 'b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a',
    parameters: 809,
    license: 'MIT',
    description: 'The most accurate option. Large download; intended for desktop GPUs.',
    dtypes: {
      webgpuF16: { encoder_model: 'fp16', decoder_model_merged: 'q4f16' },
      webgpu: { encoder_model: 'q4', decoder_model_merged: 'q4' },
      wasm: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    },
  },
];

export function getPreset(id: ModelId): ModelPreset {
  const preset = MODEL_PRESETS.find((candidate) => candidate.id === id);
  if (!preset) throw new Error(`Unknown model ${id}`);
  return preset;
}

export function isModelId(value: unknown): value is ModelId {
  return MODEL_PRESETS.some((preset) => preset.id === value);
}

export function dtypesFor(
  preset: ModelPreset,
  device: InferenceDevice,
  shaderF16: boolean,
): DtypeConfig {
  if (device === 'wasm') return preset.dtypes.wasm;
  return shaderF16 ? preset.dtypes.webgpuF16 : preset.dtypes.webgpu;
}

const DTYPE_SUFFIX: Record<Dtype, string> = {
  fp32: '',
  fp16: '_fp16',
  q8: '_quantized',
  q4: '_q4',
  q4f16: '_q4f16',
};

/** Configuration and tokenizer files Transformers.js downloads for Whisper. */
export const MODEL_CONFIG_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
] as const;

/** Every file (relative to the repository root) needed to run a preset with these dtypes. */
export function modelFiles(preset: ModelPreset, dtypes: DtypeConfig): string[] {
  const files: string[] = [...MODEL_CONFIG_FILES];
  const sizes = manifestFiles(preset);
  for (const [session, dtype] of Object.entries(dtypes) as [string, Dtype][]) {
    const name = `onnx/${session}${DTYPE_SUFFIX[dtype]}.onnx`;
    files.push(name);
    if (`${name}_data` in sizes) files.push(`${name}_data`);
  }
  return files;
}

function manifestFiles(preset: ModelPreset): Record<string, number> {
  const entry = (manifest as Record<string, { revision: string; files: Record<string, number> }>)[
    preset.repo
  ];
  if (!entry || entry.revision !== preset.revision) {
    throw new Error(`Model manifest is out of date for ${preset.repo}`);
  }
  return entry.files;
}

/** Total download size in bytes for a preset and dtype combination. */
export function downloadSize(preset: ModelPreset, dtypes: DtypeConfig): number {
  const sizes = manifestFiles(preset);
  return modelFiles(preset, dtypes).reduce((sum, file) => sum + (sizes[file] ?? 0), 0);
}

/** URL of a model file on the Hugging Face Hub at the pinned revision. */
export function modelFileUrl(preset: ModelPreset, file: string): string {
  return `https://huggingface.co/${preset.repo}/resolve/${preset.revision}/${file}`;
}
