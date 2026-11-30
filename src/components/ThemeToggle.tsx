import { Monitor, Moon, Sun } from 'lucide-react';
import { nextThemePreference, themeLabel, type ThemePreference } from '../lib/theme';

interface ThemeToggleProps {
  preference: ThemePreference;
  onChange: (preference: ThemePreference) => void;
}

const ICONS = { system: Monitor, light: Sun, dark: Moon } as const;

/** Cycles System → Light → Dark. The label always names the current setting and the next one. */
export function ThemeToggle({ preference, onChange }: ThemeToggleProps) {
  const Icon = ICONS[preference];
  const next = nextThemePreference(preference);
  return (
    <button
      type="button"
      className="icon-button"
      onClick={() => onChange(next)}
      aria-label={`Theme: ${themeLabel(preference)}. Switch to ${themeLabel(next).toLowerCase()}`}
      title={`Theme: ${themeLabel(preference)}`}
    >
      <Icon size={18} aria-hidden="true" />
    </button>
  );
}
