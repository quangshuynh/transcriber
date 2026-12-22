import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  loadSettings,
  migrateSettings,
  saveSettings,
} from './settings';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
}

describe('settings persistence', () => {
  it('round-trips through storage with a version envelope', () => {
    const storage = memoryStorage();
    const settings = {
      ...DEFAULT_SETTINGS,
      modelId: 'small' as const,
      language: 'fr',
      device: 'wasm' as const,
    };
    saveSettings(storage, settings);
    expect(JSON.parse(storage.data.get(SETTINGS_STORAGE_KEY) ?? '{}').version).toBe(1);
    expect(loadSettings(storage)).toEqual(settings);
  });

  it('keeps valid fields and replaces invalid ones with defaults', () => {
    const migrated = migrateSettings({
      version: 1,
      settings: {
        modelId: 'gigantic',
        language: 'xx',
        task: 'summarize',
        device: 'webgpu',
        wordTimestamps: 'yes',
        persistHistory: false,
        initialPrompt: 'a'.repeat(5000),
      },
    });
    expect(migrated.modelId).toBeNull();
    expect(migrated.language).toBe('auto');
    expect(migrated.task).toBe('transcribe');
    expect(migrated.device).toBe('webgpu');
    expect(migrated.wordTimestamps).toBe(false);
    expect(migrated.persistHistory).toBe(false);
    expect(migrated.initialPrompt).toHaveLength(1000);
  });

  it('only keeps a port on which a companion can be reached', () => {
    const portOf = (companionPort: unknown) =>
      migrateSettings({ version: 1, settings: { companionPort } }).companionPort;
    expect(portOf(undefined)).toBe(28726);
    expect(portOf(28800)).toBe(28800);
    for (const nonsense of [0, 65536, 28800.5, '28800', null, -1]) {
      expect(portOf(nonsense)).toBe(28726);
    }
  });

  it('validates export preferences', () => {
    expect(
      migrateSettings({
        version: 1,
        settings: {
          exportFormat: 'srt',
          markdownPreset: 'minimal',
          timestampInterval: 60,
          exportMetadata: false,
        },
      }),
    ).toMatchObject({
      exportFormat: 'srt',
      markdownPreset: 'minimal',
      timestampInterval: 60,
      exportMetadata: false,
    });
    expect(
      migrateSettings({
        version: 1,
        settings: { exportFormat: 'docx', markdownPreset: 'fancy', timestampInterval: 7 },
      }),
    ).toMatchObject({ exportFormat: 'md', markdownPreset: 'timestamped', timestampInterval: 15 });
  });

  it('validates import preferences', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({
      exportSourceUrl: true,
      importConcurrency: 2,
      allowLocalNetworkImports: false,
    });
    expect(
      migrateSettings({
        version: 1,
        settings: { exportSourceUrl: false, importConcurrency: 4, allowLocalNetworkImports: true },
      }),
    ).toMatchObject({
      exportSourceUrl: false,
      importConcurrency: 4,
      allowLocalNetworkImports: true,
    });
    expect(
      migrateSettings({
        version: 1,
        settings: { exportSourceUrl: 'no', importConcurrency: 64, allowLocalNetworkImports: 1 },
      }),
    ).toMatchObject({
      exportSourceUrl: true,
      importConcurrency: 2,
      allowLocalNetworkImports: false,
    });
    expect(
      migrateSettings({ version: 1, settings: { importConcurrency: 0 } }).importConcurrency,
    ).toBe(2);
  });

  it('reads an unversioned object as the current shape', () => {
    expect(migrateSettings({ language: 'de', task: 'translate' })).toMatchObject({
      language: 'de',
      task: 'translate',
    });
  });

  it('falls back to defaults for corrupt or missing data', () => {
    expect(loadSettings(memoryStorage({ [SETTINGS_STORAGE_KEY]: '{not json' }))).toEqual(
      DEFAULT_SETTINGS,
    );
    expect(loadSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(migrateSettings('nonsense')).toEqual(DEFAULT_SETTINGS);
  });
});
