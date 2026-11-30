import { useCallback, useEffect, useState } from 'react';
import { Download, Trash } from 'lucide-react';
import { announce } from '../lib/announcer';
import { formatBytes } from '../lib/format/bytes';
import type { Capabilities } from '../lib/gpu/capabilities';
import type { CacheUsage, StorageEstimate } from '../lib/models/cache';
import { hasRoomFor } from '../lib/models/cache';
import { resolveDevice, type DevicePreference } from '../lib/models/recommend';
import { MODEL_PRESETS, type ModelId } from '../lib/models/registry';
import {
  modelDownloadSize,
  readCacheUsage,
  readStorageEstimate,
  removeModel,
  requestPersistentStorage,
} from '../services/engine';

interface ModelManagerProps {
  capabilities: Capabilities | null;
  devicePreference: DevicePreference;
  /** Model currently loading. */
  busyModelId: ModelId | null;
  /** A transcription is running: models cannot be downloaded or removed until it ends. */
  locked: boolean;
  onDownload: (modelId: ModelId) => void;
  /** Changes whenever a download finishes, so usage is re-read. */
  refreshKey: unknown;
}

export function ModelManager({
  capabilities,
  devicePreference,
  busyModelId,
  locked,
  onDownload,
  refreshKey,
}: ModelManagerProps) {
  const [usage, setUsage] = useState<CacheUsage | null>(null);
  const [estimate, setEstimate] = useState<StorageEstimate | null>(null);
  const [persistResult, setPersistResult] = useState<boolean | null>(null);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let active = true;
    void Promise.all([readCacheUsage(), readStorageEstimate()]).then(
      ([nextUsage, nextEstimate]) => {
        if (!active) return;
        setUsage(nextUsage);
        setEstimate(nextEstimate);
      },
    );
    return () => {
      active = false;
    };
  }, [revision, refreshKey]);

  const device = capabilities ? resolveDevice(devicePreference, capabilities).device : null;

  return (
    <section className="settings-section" aria-labelledby="settings-models">
      <h3 id="settings-models" className="settings-section__title">
        Speech models
      </h3>
      <p className="field-hint">
        Models download once from Hugging Face and stay in this browser, so later transcriptions
        work offline. Your audio is never sent anywhere.
      </p>
      {locked ? (
        <p className="field-hint" role="status">
          Models can be downloaded or removed once the current transcription has finished.
        </p>
      ) : null}
      {estimate && estimate.quota !== null && estimate.usage !== null ? (
        <p className="field-hint" data-testid="storage-usage">
          This site is using {formatBytes(estimate.usage)} of the {formatBytes(estimate.quota)} the
          browser allows it.
        </p>
      ) : null}
      <ul className="model-list" role="list">
        {MODEL_PRESETS.map((preset) => {
          const cachedBytes = usage?.byRepo[preset.repo] ?? 0;
          const size =
            capabilities && device ? modelDownloadSize(preset.id, device, capabilities) : null;
          const enoughRoom = estimate && size !== null ? hasRoomFor(estimate, size) : true;
          return (
            <li key={preset.id} className="model-list__item">
              <div className="model-list__main">
                <p className="model-list__name">
                  {preset.name}
                  <span className="model-list__tier">{preset.tier}</span>
                </p>
                <p className="field-hint">
                  {cachedBytes > 0
                    ? `Downloaded: ${formatBytes(cachedBytes)}`
                    : size !== null
                      ? `Not downloaded. ${formatBytes(size)} for this device.`
                      : 'Not downloaded.'}
                  {cachedBytes === 0 && !enoughRoom
                    ? ' There may not be enough browser storage to keep it.'
                    : ''}
                </p>
              </div>
              {cachedBytes > 0 ? (
                <button
                  type="button"
                  className="button button--small"
                  disabled={locked || busyModelId === preset.id}
                  onClick={async () => {
                    await removeModel(preset.id);
                    announce(`${preset.name} removed from this browser.`);
                    refresh();
                  }}
                >
                  <Trash size={14} aria-hidden="true" />
                  Remove
                </button>
              ) : (
                <button
                  type="button"
                  className="button button--small"
                  disabled={locked || !capabilities || busyModelId !== null}
                  onClick={() => onDownload(preset.id)}
                >
                  <Download size={14} aria-hidden="true" />
                  Download
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {usage && usage.runtimeBytes > 0 ? (
        <p className="field-hint">
          The speech runtime itself takes {formatBytes(usage.runtimeBytes)} and is kept with the
          models.
        </p>
      ) : null}
      {estimate?.persisted === false ? (
        <div className="settings-inline">
          <p className="field-hint">
            Browsers may delete stored models and transcripts when the device runs low on space.
          </p>
          <button
            type="button"
            className="button button--small"
            onClick={async () => {
              const granted = await requestPersistentStorage();
              setPersistResult(granted);
              announce(
                granted
                  ? 'Downloads and transcripts will be kept.'
                  : 'The browser declined to keep data permanently.',
              );
              refresh();
            }}
          >
            Keep stored data
          </button>
        </div>
      ) : null}
      {persistResult === false ? (
        <p className="field-hint">
          The browser declined the request. It may grant it later, for example after you bookmark or
          install the site.
        </p>
      ) : null}
      {estimate?.persisted === true ? (
        <p className="field-hint">The browser will keep stored models and transcripts.</p>
      ) : null}
    </section>
  );
}
