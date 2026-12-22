import { DEFAULT_COMPANION_PORT, isPort } from '../lib/companion/protocol';
import { isModelId, type ModelId } from '../lib/models/registry';
import type { DevicePreference } from '../lib/models/recommend';
import { isWhisperLanguage } from '../lib/whisper/languages';
import type { ExportFormat } from '../lib/export';
import type { MarkdownPreset } from '../lib/export/markdown';

export const EXPORT_FORMATS: readonly ExportFormat[] = ['md', 'txt', 'srt', 'vtt', 'json'];
export const MARKDOWN_PRESETS: readonly MarkdownPreset[] = ['clean', 'timestamped', 'minimal'];
/** Seconds between timestamps in timestamped exports; 0 means every segment. */
export const TIMESTAMP_INTERVALS: readonly number[] = [0, 15, 30, 60, 300];
/** How many links may download at the same time. */
export const IMPORT_CONCURRENCY_CHOICES: readonly number[] = [1, 2, 3, 4];

export const SETTINGS_STORAGE_KEY = 'transcriber.settings';
export const SETTINGS_VERSION = 1;

export interface Settings {
  /** Chosen model, or null to use the recommendation for this device. */
  modelId: ModelId | null;
  /** Whisper language code, or "auto" to detect it. */
  language: string;
  task: 'transcribe' | 'translate';
  device: DevicePreference;
  wordTimestamps: boolean;
  /** Names, terms, or style hints given to the model as a prompt. */
  initialPrompt: string;
  /** Pass the previous text to the model for continuity across 30-second windows. */
  conditionOnPreviousText: boolean;
  /** Detect the language of every window (for recordings that switch languages). */
  detectLanguagePerWindow: boolean;
  /** Keep transcripts and progress in this browser for crash recovery. */
  persistHistory: boolean;
  /** Ask to keep access to selected files so interrupted jobs can resume without reselecting. */
  rememberFileAccess: boolean;
  exportFormat: ExportFormat;
  markdownPreset: MarkdownPreset;
  /** Title, source, duration, and language at the top of Markdown exports. */
  exportMetadata: boolean;
  timestampInterval: number;
  /** [HH:MM:SS] markers in plain-text exports. */
  textTimestamps: boolean;
  /**
   * Include the link an imported recording came from in exports (without credentials or
   * access tokens); otherwise only its file name.
   */
  exportSourceUrl: boolean;
  /** Links downloaded at the same time. */
  importConcurrency: number;
  /** Allow importing from this device or the local network (blocked by default). */
  allowLocalNetworkImports: boolean;
  /** Where the optional companion listens on this computer. */
  companionPort: number;
}

export const DEFAULT_SETTINGS: Settings = {
  modelId: null,
  language: 'auto',
  task: 'transcribe',
  device: 'auto',
  wordTimestamps: false,
  initialPrompt: '',
  conditionOnPreviousText: true,
  detectLanguagePerWindow: false,
  persistHistory: true,
  rememberFileAccess: false,
  exportFormat: 'md',
  markdownPreset: 'timestamped',
  exportMetadata: true,
  timestampInterval: 15,
  textTimestamps: false,
  exportSourceUrl: true,
  importConcurrency: 2,
  allowLocalNetworkImports: false,
  companionPort: DEFAULT_COMPANION_PORT,
};

const MAX_PROMPT_LENGTH = 1000;

/**
 * Validates stored settings field by field, keeping valid values and replacing anything
 * missing or invalid with defaults. Older stored versions are upgraded here.
 */
export function migrateSettings(raw: unknown): Settings {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_SETTINGS };
  const data = raw as Record<string, unknown>;
  const version = typeof data.version === 'number' ? data.version : 0;
  const source =
    version >= 1 && typeof data.settings === 'object' && data.settings !== null
      ? (data.settings as Record<string, unknown>)
      : data;

  const settings: Settings = { ...DEFAULT_SETTINGS };
  if (source.modelId === null || isModelId(source.modelId)) settings.modelId = source.modelId;
  if (source.language === 'auto' || isWhisperLanguage(source.language)) {
    settings.language = source.language as string;
  }
  if (source.task === 'transcribe' || source.task === 'translate') settings.task = source.task;
  if (source.device === 'auto' || source.device === 'webgpu' || source.device === 'wasm') {
    settings.device = source.device;
  }
  for (const key of [
    'wordTimestamps',
    'conditionOnPreviousText',
    'detectLanguagePerWindow',
    'persistHistory',
    'rememberFileAccess',
    'exportMetadata',
    'textTimestamps',
    'exportSourceUrl',
    'allowLocalNetworkImports',
  ] as const) {
    if (typeof source[key] === 'boolean') settings[key] = source[key] as boolean;
  }
  if (EXPORT_FORMATS.includes(source.exportFormat as ExportFormat)) {
    settings.exportFormat = source.exportFormat as ExportFormat;
  }
  if (MARKDOWN_PRESETS.includes(source.markdownPreset as MarkdownPreset)) {
    settings.markdownPreset = source.markdownPreset as MarkdownPreset;
  }
  if (TIMESTAMP_INTERVALS.includes(source.timestampInterval as number)) {
    settings.timestampInterval = source.timestampInterval as number;
  }
  if (IMPORT_CONCURRENCY_CHOICES.includes(source.importConcurrency as number)) {
    settings.importConcurrency = source.importConcurrency as number;
  }
  if (isPort(source.companionPort)) settings.companionPort = source.companionPort;
  if (typeof source.initialPrompt === 'string') {
    settings.initialPrompt = source.initialPrompt.slice(0, MAX_PROMPT_LENGTH);
  }
  return settings;
}

export function loadSettings(storage: Pick<Storage, 'getItem'> | undefined): Settings {
  try {
    const stored = storage?.getItem(SETTINGS_STORAGE_KEY);
    return migrateSettings(stored ? JSON.parse(stored) : null);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(
  storage: Pick<Storage, 'setItem'> | undefined,
  settings: Settings,
): void {
  try {
    storage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ version: SETTINGS_VERSION, settings }));
  } catch {
    // Storage may be full or disabled; settings still apply for this session.
  }
}
