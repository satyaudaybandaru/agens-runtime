import { AlertTriangle, Check, Info, X, XCircle } from "lucide-react";

export type ToastTone = "success" | "info" | "warning" | "error";

/** How long a toast stays up before it fades away. */
export const TOAST_DEFAULT_MS = 4_500;
export const TOAST_COLLABORATION_MS = 5_000;

export interface ToastMessage {
  id: number;
  text: string;
  tone: ToastTone;
}

export type Notify = (text: string, tone?: ToastTone, durationMs?: number) => void;

const ICONS: Record<ToastTone, typeof Check> = {
  success: Check,
  info: Info,
  warning: AlertTriangle,
  error: XCircle,
};

export function ToastStack({ messages, onDismiss }: { messages: ToastMessage[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {messages.map((message) => {
        const Icon = ICONS[message.tone] ?? Info;
        return (
          <div key={message.id} className={`toast toast-${message.tone}`}>
            <span className="toast-icon"><Icon size={15} /></span>
            <span className="toast-text">{message.text}</span>
            <button className="toast-close" onClick={() => onDismiss(message.id)} aria-label="Dismiss">
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
