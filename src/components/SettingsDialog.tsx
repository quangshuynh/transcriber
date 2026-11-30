import type { ReactNode } from 'react';
import { themeLabel, type ThemePreference } from '../lib/theme';
import { Dialog } from './Dialog';

interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
  themePreference: ThemePreference;
  onThemeChange: (preference: ThemePreference) => void;
  /** Additional sections (processing, models, history) provided by the app. */
  children?: ReactNode;
}

const THEMES: ThemePreference[] = ['system', 'light', 'dark'];

export function SettingsDialog({
  open,
  onClose,
  themePreference,
  onThemeChange,
  children,
}: SettingsDialogProps) {
  return (
    <Dialog open={open} onClose={onClose} title="Settings" size="lg">
      <section className="settings-section" aria-labelledby="settings-appearance">
        <h3 id="settings-appearance" className="settings-section__title">
          Appearance
        </h3>
        <fieldset className="segmented" aria-describedby="settings-theme-hint">
          <legend className="field-label">Theme</legend>
          {THEMES.map((theme) => (
            <label key={theme} className="segmented__option">
              <input
                type="radio"
                name="theme"
                value={theme}
                checked={themePreference === theme}
                onChange={() => onThemeChange(theme)}
              />
              <span>{themeLabel(theme)}</span>
            </label>
          ))}
        </fieldset>
        <p id="settings-theme-hint" className="field-hint">
          System follows your device&apos;s light or dark setting.
        </p>
      </section>
      {children}
    </Dialog>
  );
}
