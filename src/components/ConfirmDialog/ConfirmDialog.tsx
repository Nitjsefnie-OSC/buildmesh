import { Modal } from '../shared/Modal';
import { useRef } from 'react';

interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  className?: string;
  /** Set while the confirmed action runs; replaces the confirm label. */
  busyLabel?: string | null;
}

export function ConfirmDialog({ title, message, confirmLabel = 'Delete', onConfirm, onCancel, className, busyLabel = null }: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Modal onClose={onCancel} labelledBy="confirm-dialog-title" maxWidth="max-w-sm" className={className} defaultFocusRef={cancelRef}>
      <h2 id="confirm-dialog-title" className="text-meta font-semibold text-text-primary mb-2">{title}</h2>
      <p className="text-micro text-text-secondary mb-5 break-words">{message}</p>
      <div className="flex justify-end gap-2">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busyLabel !== null}
          className="px-3 py-1.5 text-micro text-on-destructive bg-destructive/80 hover:bg-destructive active:bg-destructive-strong disabled:bg-bg-card-hover disabled:text-text-muted rounded-md transition-colors"
        >
          {busyLabel ?? confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
