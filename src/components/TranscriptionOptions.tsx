import type { ReactNode } from 'react';
import { formatBytes } from '../lib/format/bytes';
import type { Capabilities } from '../lib/gpu/capabilities';
import { recommendModel, resolveDevice } from '../lib/models/recommend';
import { MODEL_PRESETS, getPreset, type ModelId } from '../lib/models/registry';
import { modelSupportsLanguage, sortedLanguages } from '../lib/whisper/languages';
import { modelDownloadSize } from '../services/engine';
import type { Settings } from '../state/settings';
import type { ModelCacheStatus } from '../lib/models/cache';
import { SegmentedControl } from './SegmentedControl';

interface TranscriptionOptionsProps {
  settings: Settings;
  capabilities: Capabilities | null;
  cacheStatus: ModelCacheStatus | null;
  disabled: boolean;
  onChange: (patch: Partial<Settings>) => void;
  /** Model status and the primary action, rendered under the options. */
  children?: ReactNode;
}

const LANGUAGES = sortedLanguages();
const TASKS = [
  { value: 'transcribe', label: 'Original language' },
  { value: 'translate', label: 'Translate to English' },
] as const;

export function TranscriptionOptions({
  settings,
  capabilities,
  cacheStatus,
  disabled,
  onChange,
  children,
}: TranscriptionOptionsProps) {
  const recommendation = capabilities ? recommendModel(capabilities) : null;
  const modelId: ModelId = settings.modelId ?? recommendation?.modelId ?? 'base';
  const preset = getPreset(modelId);
  const device = capabilities ? resolveDevice(settings.device, capabilities).device : null;
  const sizeFor = (id: ModelId) =>
    capabilities && device ? formatBytes(modelDownloadSize(id, device, capabilities)) : '';

  let availability: string;
  if (!capabilities || !device) {
    availability = 'Checking what this device supports…';
  } else if (cacheStatus?.complete) {
    availability = 'Downloaded. Works offline.';
  } else {
    const remaining = cacheStatus && cacheStatus.cachedBytes > 0 ? cacheStatus.missingBytes : null;
    availability = `Downloads once from Hugging Face (${
      remaining !== null ? `${formatBytes(remaining)} remaining` : sizeFor(modelId)
    }), then stays in this browser.`;
  }

  return (
    <section className="panel options" aria-labelledby="options-title">
      <div className="section-heading">
        <h2 id="options-title" className="section-heading__title">
          Transcription
        </h2>
      </div>
      <div className="options__grid">
        <div className="options__field options__field--wide">
          <label htmlFor="model-select" className="field-label">
            Model
          </label>
          <select
            id="model-select"
            className="select"
            value={settings.modelId ?? 'recommended'}
            disabled={disabled}
            aria-describedby="model-hint"
            onChange={(event) => {
              const value = event.currentTarget.value;
              onChange({ modelId: value === 'recommended' ? null : (value as ModelId) });
            }}
          >
            <option value="recommended">
              {recommendation
                ? `Recommended for this device: ${getPreset(recommendation.modelId).name}`
                : 'Recommended for this device'}
            </option>
            {MODEL_PRESETS.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.tier}: {candidate.name}
                {sizeFor(candidate.id) ? `, ${sizeFor(candidate.id)}` : ''}
              </option>
            ))}
          </select>
          <p id="model-hint" className="field-hint">
            {preset.name}. {preset.description} {availability}
            {settings.modelId === null && recommendation ? ` ${recommendation.reason}` : ''}
          </p>
        </div>

        <div className="options__field">
          <label htmlFor="language-select" className="field-label">
            Spoken language
          </label>
          <select
            id="language-select"
            className="select"
            value={settings.language}
            disabled={disabled}
            onChange={(event) => onChange({ language: event.currentTarget.value })}
          >
            <option value="auto">Detect automatically</option>
            {LANGUAGES.map((language) => (
              <option key={language.code} value={language.code}>
                {language.name}
              </option>
            ))}
          </select>
          {!modelSupportsLanguage(modelId, settings.language) ? (
            <p className="field-hint" role="status">
              Only Whisper Large v3 Turbo has Cantonese. With this model the language is detected
              automatically.
            </p>
          ) : null}
        </div>

        <div className="options__field">
          <SegmentedControl
            name="task"
            label="Output"
            value={settings.task}
            options={TASKS}
            onChange={(task) => onChange({ task })}
          />
          {settings.task === 'translate' && modelId === 'large-v3-turbo' ? (
            <p className="field-hint">
              Large v3 Turbo was not trained to translate. Use Medium or a smaller model for
              translation.
            </p>
          ) : null}
        </div>
      </div>

      <details className="more-options">
        <summary>More options</summary>
        <div className="more-options__body">
          <label className="checkbox">
            <input
              type="checkbox"
              checked={settings.wordTimestamps}
              disabled={disabled}
              onChange={(event) => onChange({ wordTimestamps: event.currentTarget.checked })}
            />
            <span>
              Word-level timestamps
              <span className="checkbox__hint">
                Times each word for subtitles and click-to-seek. Slightly slower; timing is
                approximate.
              </span>
            </span>
          </label>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={settings.conditionOnPreviousText}
              disabled={disabled}
              onChange={(event) =>
                onChange({ conditionOnPreviousText: event.currentTarget.checked })
              }
            />
            <span>
              Use earlier text as context
              <span className="checkbox__hint">
                Keeps spelling and punctuation consistent across the recording. Turn off if the
                transcript starts repeating itself.
              </span>
            </span>
          </label>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={settings.detectLanguagePerWindow}
              disabled={disabled || settings.language !== 'auto'}
              onChange={(event) =>
                onChange({ detectLanguagePerWindow: event.currentTarget.checked })
              }
            />
            <span>
              Detect the language for every 30 seconds
              <span className="checkbox__hint">
                For recordings that switch languages. Requires automatic language detection.
              </span>
            </span>
          </label>
          <div>
            <label htmlFor="prompt-input" className="field-label">
              Vocabulary and spelling hints
            </label>
            <textarea
              id="prompt-input"
              className="textarea"
              rows={2}
              maxLength={1000}
              placeholder="Names, terms, or acronyms, e.g. Mediabunny, WebGPU, Dr. Okonkwo"
              value={settings.initialPrompt}
              disabled={disabled}
              aria-describedby="prompt-hint"
              onChange={(event) => onChange({ initialPrompt: event.currentTarget.value })}
            />
            <p id="prompt-hint" className="field-hint">
              Given to the model as preceding text to guide spelling. It is never added to the
              transcript.
            </p>
          </div>
        </div>
      </details>
      {children}
    </section>
  );
}
