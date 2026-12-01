import { useRef, useState, type DragEvent } from 'react';
import { Plus, Upload } from 'lucide-react';
import { ACCEPT_ATTRIBUTE } from '../lib/files/kinds';

interface DropZoneProps {
  onFiles: (files: File[]) => void;
  /** True while a file is being dragged anywhere over the window. */
  dragging: boolean;
  /** Compact layout once files are queued. */
  compact: boolean;
  disabled?: boolean;
  /** Replaces the native file input, e.g. with a picker that keeps file handles. */
  onChooseFiles?: () => void;
}

function hasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

/**
 * Where files are added. Files dropped anywhere on the page are accepted (see
 * useWindowFileDrop), and the zone highlights itself while files are dragged over it. Clicking
 * anywhere in the zone opens the file picker; its button is the way in for the keyboard.
 */
export function DropZone({
  onFiles,
  dragging,
  compact,
  disabled = false,
  onChooseFiles,
}: DropZoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  /** Drag events fire for every child entered and left; count them to know when it really left. */
  const depth = useRef(0);

  const openPicker = () => (onChooseFiles ? onChooseFiles() : inputRef.current?.click());
  const title = dragging
    ? over
      ? 'Drop to add these files'
      : 'Drop to add files'
    : compact
      ? 'Drag and drop more video or audio files here.'
      : 'Drag and drop video or audio files here';

  return (
    <div
      className="dropzone"
      data-dragging={dragging || undefined}
      data-over={over || undefined}
      data-compact={compact || undefined}
      data-disabled={disabled || undefined}
      data-testid="dropzone"
      onClick={(event) => {
        // The button inside opens the picker itself.
        if (disabled || (event.target as Element).closest('button, input, a, select')) return;
        openPicker();
      }}
      onDragEnter={(event) => {
        if (!hasFiles(event)) return;
        depth.current += 1;
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (!hasFiles(event)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      // The files themselves are taken by the page-wide drop handler.
      onDrop={() => {
        depth.current = 0;
        setOver(false);
      }}
    >
      <input
        ref={inputRef}
        id="file-input"
        type="file"
        multiple
        accept={ACCEPT_ATTRIBUTE}
        className="visually-hidden"
        tabIndex={-1}
        aria-hidden="true"
        disabled={disabled}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          // Reset so selecting the same file again still fires a change event.
          event.currentTarget.value = '';
          if (files.length > 0) onFiles(files);
        }}
      />
      {compact ? (
        <>
          <p className="dropzone__title">{title}</p>
          <button
            type="button"
            className="button"
            onClick={openPicker}
            disabled={disabled}
            data-add-files
          >
            <Plus size={16} aria-hidden="true" />
            Add files
          </button>
        </>
      ) : (
        <>
          <Upload className="dropzone__icon" size={24} aria-hidden="true" />
          <div className="dropzone__text">
            <p className="dropzone__title">{title}</p>
            <p className="dropzone__hint">
              MP4, MOV, M4V, MKV, WebM, MP3, M4A, AAC, WAV, FLAC, or OGG. Long recordings are
              processed in pieces, so there is no length limit.
            </p>
          </div>
          <button
            type="button"
            className="button button--ghost"
            onClick={openPicker}
            disabled={disabled}
            data-add-files
          >
            Choose files
          </button>
        </>
      )}
    </div>
  );
}
