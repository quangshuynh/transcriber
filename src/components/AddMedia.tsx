import { Link, Upload, type LucideIcon } from 'lucide-react';
import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

export type AddMode = 'files' | 'url';

const TABS: readonly { mode: AddMode; label: string; icon: LucideIcon }[] = [
  { mode: 'files', label: 'Upload files', icon: Upload },
  { mode: 'url', label: 'Import from URL', icon: Link },
];

interface AddMediaProps {
  mode: AddMode;
  onModeChange: (mode: AddMode) => void;
  /** True while files are dragged over the window: the drop zone is shown whatever the tab. */
  dragging: boolean;
  compact: boolean;
  files: ReactNode;
  url: ReactNode;
}

/**
 * Where media is added: from this device (the drop zone) or from a link. Both panels stay
 * mounted, so a half-typed link survives switching tabs; the tabs follow the ARIA tabs pattern
 * (arrow keys move between them).
 */
export function AddMedia({ mode, onModeChange, dragging, compact, files, url }: AddMediaProps) {
  const id = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const shown: AddMode = dragging ? 'files' : mode;

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = TABS.length - 1;
    const next =
      event.key === 'ArrowRight'
        ? index === last
          ? 0
          : index + 1
        : event.key === 'ArrowLeft'
          ? index === 0
            ? last
            : index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    const tab = TABS[next];
    if (!tab) return;
    onModeChange(tab.mode);
    tabs.current[next]?.focus();
  };

  return (
    <section className="add-media" data-compact={compact || undefined} aria-label="Add media">
      <div className="tabs" role="tablist" aria-label="How to add media">
        {TABS.map((tab, index) => {
          const selected = shown === tab.mode;
          const Icon = tab.icon;
          return (
            <button
              key={tab.mode}
              ref={(element) => {
                tabs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${tab.mode}`}
              className="tabs__tab"
              aria-selected={selected}
              aria-controls={`${id}-panel-${tab.mode}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onModeChange(tab.mode)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              <Icon size={16} aria-hidden="true" />
              {tab.label}
            </button>
          );
        })}
      </div>
      {TABS.map((tab) => (
        <div
          key={tab.mode}
          role="tabpanel"
          id={`${id}-panel-${tab.mode}`}
          aria-labelledby={`${id}-tab-${tab.mode}`}
          className="add-media__panel"
          hidden={shown !== tab.mode}
        >
          {tab.mode === 'files' ? files : url}
        </div>
      ))}
    </section>
  );
}
