import { Dialog } from './Dialog';

export interface Confirmation {
  title: string;
  description: string;
  /** Label of the button that carries out the action, e.g. "Start over". */
  confirmLabel: string;
  /** Label of the button that keeps things as they are, e.g. "Keep transcript". */
  cancelLabel: string;
  onConfirm: () => void;
}

interface ConfirmDialogProps {
  confirmation: Confirmation | null;
  onClose: () => void;
}

/** Asks before an action that discards work. The safe choice comes first. */
export function ConfirmDialog({ confirmation, onClose }: ConfirmDialogProps) {
  return (
    <Dialog
      open={confirmation !== null}
      onClose={onClose}
      title={confirmation?.title ?? ''}
      {...(confirmation ? { description: confirmation.description } : {})}
    >
      <div className="dialog__actions">
        <button type="button" className="button" onClick={onClose}>
          {confirmation?.cancelLabel}
        </button>
        <button
          type="button"
          className="button button--danger"
          onClick={() => {
            onClose();
            confirmation?.onConfirm();
          }}
        >
          {confirmation?.confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
