import { CircleX, Cpu, Gauge } from 'lucide-react';
import { formatBytes } from '../lib/format/bytes';
import { deviceLabel } from '../lib/gpu/labels';
import { getPreset } from '../lib/models/registry';
import type { EngineState } from '../services/engine-manager';
import { ProgressBar } from './ProgressBar';

interface ModelStatusProps {
  engine: EngineState;
  onRetry?: () => void;
}

/** Live status of the speech model: download, preparation, readiness, or failure. */
export function ModelStatus({ engine, onRetry }: ModelStatusProps) {
  if (engine.status === 'idle') return null;
  const name = engine.modelId ? getPreset(engine.modelId).name : 'the model';
  const Icon = engine.device === 'webgpu' ? Gauge : Cpu;

  if (engine.status === 'error') {
    return (
      <div className="notice notice--error" role="alert">
        <CircleX size={16} aria-hidden="true" />
        <div>
          <p>
            {name} could not be loaded. {engine.error}
          </p>
          {onRetry ? (
            <button type="button" className="button button--small" onClick={onRetry}>
              Retry download
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const download = engine.download;
  return (
    <div className="model-status" data-testid="model-status">
      <p className="model-status__line">
        <Icon size={16} aria-hidden="true" />
        {engine.status === 'loading' && download ? (
          <span>
            Loading {name}:{' '}
            <span className="tabular">
              {formatBytes(download.loaded)} of {formatBytes(download.total)}
            </span>
          </span>
        ) : engine.status === 'warming-up' ? (
          <span>
            Preparing {name} on the {deviceLabel(engine.device)}…
          </span>
        ) : (
          <span>
            {name} is ready on the {deviceLabel(engine.device)}.
          </span>
        )}
      </p>
      {engine.status === 'loading' && download ? (
        <ProgressBar
          label={`Loading ${name}`}
          value={download.total > 0 ? download.loaded / download.total : null}
          valueText={`${formatBytes(download.loaded)} of ${formatBytes(download.total)}`}
        />
      ) : null}
      {engine.note ? <p className="field-hint">{engine.note}</p> : null}
    </div>
  );
}
