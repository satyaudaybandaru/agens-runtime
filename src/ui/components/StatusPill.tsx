import type { SessionRecord } from "../types";

export type DisplayStatus = "Running" | "Stopped" | "Starting" | "Error" | "Collaborating";

export function statusOf(session: SessionRecord | null | undefined): DisplayStatus {
  if (!session) return "Stopped";
  if (session.state === "error") return "Error";
  if (session.state === "starting" || session.state === "stopping") return "Starting";
  if (session.state === "stopped") return "Stopped";
  if (session.collaboration?.active) return "Collaborating";
  return "Running";
}

export function isRunning(session: SessionRecord | null | undefined): boolean {
  if (!session) return false;
  return !["stopped", "error", "stopping"].includes(session.state);
}

export function StatusPill({ status }: { status: DisplayStatus }) {
  const kind = status.toLowerCase();
  return (
    <span className={`status-pill status-${kind}`}>
      <span className="status-dot" />
      {status}
    </span>
  );
}
