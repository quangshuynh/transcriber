import { useRef } from 'react';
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

export function DropZone({
  onFiles,
  dragging,
  compact,
  disabled = false,
  onChooseFiles,
}: DropZoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  const openPicker = () => (onChooseFiles ? onChooseFiles() : inputRef.current?.click());

  return (
    <div
      className="dropzone"
      data-dragging={dragging || undefined}
      data-compact={compact || undefined}
      data-testid="dropzone"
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
          <p className="dropzone__title">
            {dragging ? 'Drop to add files' : 'Drop more files here, or'}
          </p>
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
            <p className="dropzone__title">
              {dragging ? 'Drop to add files' : 'Drop video or audio files here'}
            </p>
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
