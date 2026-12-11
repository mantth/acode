import { type ReactNode, useEffect, useRef } from "react";
import { CloseIcon } from "./Icons";

export interface ConfirmDialogProps {
  /** Accessibility label for the dialog. */
  ariaLabel: string;
  /** Title shown in the modal header. */
  title: string;
  /** Main description text. */
  description: ReactNode;
  /** Optional highlighted monospace path shown under the description. */
  path?: string;
  /** Optional secondary note (smaller, muted text). */
  note?: string;
  /** Primary (danger) button label. */
  confirmLabel: string;
  /** Secondary (cancel) button label. */
  cancelLabel: string;
  /** Set when the deletion is in-flight; disables all controls. */
  busy?: boolean;
  /** Busy state label for the primary button (defaults to confirmLabel). */
  busyLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Neutral flat-style confirmation dialog used for destructive actions
 * (delete session, remove worktree, delete project, ...).
 * Renders nothing when closed; the caller owns the open/close state.
 */
export function ConfirmDialog({
  ariaLabel,
  title,
  description,
  path,
  note,
  confirmLabel,
  cancelLabel,
  busy = false,
  busyLabel,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  // Focus the safe action first so an accidental Enter does not trigger the
  // destructive action, and close on Escape like the other modals.
  useEffect(() => {
    cancelRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onCancel]);

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={ariaLabel}>
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={cancelLabel}
        disabled={busy}
        onClick={onCancel}
      />
      <div className="modal-card confirm-modal-card">
        <div className="modal-header">
          <h3 className="modal-title">{title}</h3>
          <button
            type="button"
            className="icon-btn compact-icon-btn"
            title={cancelLabel}
            aria-label={cancelLabel}
            disabled={busy}
            onClick={onCancel}
          >
            <CloseIcon size={14} />
          </button>
        </div>
        <div className="modal-body confirm-modal-body">
          <p className="confirm-modal-desc">{description}</p>
          {path ? <div className="confirm-modal-path mono">{path}</div> : null}
          {note ? <p className="confirm-modal-note">{note}</p> : null}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => onConfirm()}
          >
            {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
