import { Settings } from 'lucide-react';
import type { ThemePreference } from '../lib/theme';
import { Logo } from './Logo';
import { ThemeToggle } from './ThemeToggle';

export const REPOSITORY_URL = 'https://github.com/quangshuynh/transcriber';

interface HeaderProps {
  themePreference: ThemePreference;
  onThemeChange: (preference: ThemePreference) => void;
  onOpenSettings: () => void;
}

export function Header({ themePreference, onThemeChange, onOpenSettings }: HeaderProps) {
  return (
    <header className="site-header">
      <div className="site-header__inner">
        <a className="brand" href={import.meta.env.BASE_URL} aria-label="Transcriber home">
          <Logo size={26} />
          <span className="brand__name">Transcriber</span>
        </a>
        <nav className="site-header__actions" aria-label="Site">
          <a
            className="header-link"
            href={REPOSITORY_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            GitHub
          </a>
          <button
            type="button"
            className="icon-button"
            onClick={onOpenSettings}
            aria-label="Settings"
            title="Settings"
          >
            <Settings size={18} aria-hidden="true" />
          </button>
          <ThemeToggle preference={themePreference} onChange={onThemeChange} />
        </nav>
      </div>
    </header>
  );
}
