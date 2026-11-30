import { describeGpu, type Capabilities } from '../lib/gpu/capabilities';
import type { DevicePreference } from '../lib/models/recommend';
import { SegmentedControl } from './SegmentedControl';

interface ProcessingSettingsProps {
  device: DevicePreference;
  capabilities: Capabilities | null;
  onDeviceChange: (device: DevicePreference) => void;
}

const OPTIONS: { value: DevicePreference; label: string }[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'webgpu', label: 'GPU' },
  { value: 'wasm', label: 'CPU' },
];

export function ProcessingSettings({
  device,
  capabilities,
  onDeviceChange,
}: ProcessingSettingsProps) {
  return (
    <section className="settings-section" aria-labelledby="settings-processing">
      <h3 id="settings-processing" className="settings-section__title">
        Processing
      </h3>
      <SegmentedControl
        name="device"
        label="Run the model on"
        value={device}
        options={OPTIONS}
        onChange={onDeviceChange}
        describedBy="settings-device-hint"
      />
      <p id="settings-device-hint" className="field-hint">
        The GPU (WebGPU) is usually several times faster. The CPU (WebAssembly) works everywhere and
        is used automatically if the GPU fails.
      </p>
      {capabilities ? (
        <dl className="facts" data-testid="capabilities">
          <div>
            <dt>Graphics</dt>
            <dd>{describeGpu(capabilities.webgpu)}</dd>
          </div>
          <div>
            <dt>CPU threads</dt>
            <dd>
              {capabilities.cpuThreads}
              {capabilities.crossOriginIsolated
                ? ''
                : ' (multi-threading needs cross-origin isolation, which this site cannot enable)'}
            </dd>
          </div>
          <div>
            <dt>Audio decoding</dt>
            <dd>
              {capabilities.webCodecsAudio
                ? 'Built-in decoders available'
                : 'Built-in decoders unavailable; only WAV files can be read'}
            </dd>
          </div>
        </dl>
      ) : (
        <p className="field-hint">Checking what this browser supports…</p>
      )}
    </section>
  );
}
