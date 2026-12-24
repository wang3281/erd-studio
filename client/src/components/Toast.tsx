export type ToastTone = "success" | "info" | "warning" | "danger";

interface ToastProps {
  tone: ToastTone;
  message: string;
  /** Second, quieter line. */
  detail?: string;
  onDismiss: () => void;
}

export function Toast({ tone, message, detail, onDismiss }: ToastProps) {
  const role = tone === "danger" ? "alert" : "status";

  return (
    <div className={`toast toast-${tone}`} role={role} aria-live="polite">
      <span className="toast-text">
        <span>{message}</span>
        {detail && <small>{detail}</small>}
      </span>
      <button className="toast-dismiss" onClick={onDismiss} aria-label="Dismiss notification">
        Dismiss
      </button>
    </div>
  );
}
