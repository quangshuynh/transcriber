import { IMPORT_CONCURRENCY_CHOICES } from '../state/settings';

interface ImportSettingsProps {
  concurrency: number;
  allowLocalNetwork: boolean;
  onChange: (patch: { importConcurrency?: number; allowLocalNetworkImports?: boolean }) => void;
}

/** How media is imported from links: downloads at a time, and whether local addresses work. */
export function ImportSettings({ concurrency, allowLocalNetwork, onChange }: ImportSettingsProps) {
  return (
    <section className="settings-section" aria-labelledby="settings-imports">
      <h3 id="settings-imports" className="settings-section__title">
        Imports from links
      </h3>
      <div className="settings-field">
        <label htmlFor="settings-import-concurrency" className="field-label">
          Downloads at a time
        </label>
        <select
          id="settings-import-concurrency"
          className="select select--small"
          value={concurrency}
          aria-describedby="settings-import-concurrency-hint"
          onChange={(event) => onChange({ importConcurrency: Number(event.currentTarget.value) })}
        >
          {IMPORT_CONCURRENCY_CHOICES.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
        <p id="settings-import-concurrency-hint" className="field-hint">
          More downloads at once can finish a batch of links sooner on a fast connection.
          Transcription still runs one file at a time.
        </p>
      </div>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={allowLocalNetwork}
          onChange={(event) => onChange({ allowLocalNetworkImports: event.currentTarget.checked })}
        />
        <span>
          Allow links to this device and the local network
          <span className="checkbox__hint">
            Off by default, so a pasted link cannot reach devices on your network, such as a router
            or printer. Turn it on only to import from a server you run yourself, for example
            http://localhost:8000/recording.mp4.
          </span>
        </span>
      </label>
    </section>
  );
}
