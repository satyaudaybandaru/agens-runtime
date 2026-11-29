import { useEffect, useState } from "react";
import { Loader2, Minus, X } from "lucide-react";

import { api } from "../api";
import { useSession } from "../hooks";
import type { Manifest } from "../types";
import { LiveDesktop } from "./LiveDesktop";
import { StatusPill, isRunning, statusOf } from "./StatusPill";
import type { Notify } from "./Toast";

export function ViewerPage({
  sessionId,
  onToast,
}: {
  sessionId: string;
  onToast: Notify;
}) {
  const { session, refresh } = useSession(sessionId);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [starting, setStarting] = useState(false);
  const [collaborationBusy, setCollaborationBusy] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = isRunning(session);
  const collaborating = session?.collaboration?.active === true;
  const leaseId = `viewer-${sessionId}`;

  useEffect(() => {
    if (!session?.env) return;
    let alive = true;
    api.env(session.env)
      .then((result) => { if (alive) setManifest(result.manifest); })
      .catch((cause) => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { alive = false; };
  }, [session?.env]);

  const start = async () => {
    if (!session || starting) return;
    setStarting(true);
    try {
      await api.start(session.env);
      await refresh();
      onToast("Environment started.", "success");
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setStarting(false);
    }
  };

  const collaborate = async () => {
    if (!session || collaborationBusy) return;
    setCollaborationBusy(true);
    try {
      await api.collaborate(session.id, !collaborating, collaborating ? session.collaboration?.leaseId ?? leaseId : leaseId);
      await refresh();
      if (collaborating) onToast("Collaboration ended. The agent has been notified.", "success");
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setCollaborationBusy(false);
    }
  };

  const close = () => {
    if (window.agens) void window.agens.window("close");
    else window.close();
  };

  const toggleSharing = async (share: boolean) => {
    if (!session || !collaborating || shareBusy) return;
    setShareBusy(true);
    try {
      await api.shareActivity(session.id, share);
      await refresh();
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setShareBusy(false);
    }
  };

  return (
    <div className="viewer-page">
      <header className="viewer-titlebar" onDoubleClick={() => void window.agens?.window("maximize")}>
        <div className="viewer-titlebar-drag">
          <span className="viewer-title">{manifest?.metadata.title ?? session?.env ?? "Live desktop"}</span>
          {session ? <StatusPill status={statusOf(session)} /> : null}
        </div>
        <div className="window-controls">
          <button className="window-control" aria-label="Minimize" onClick={() => void window.agens?.window("minimize")}>
            <Minus size={14} />
          </button>
          <button className="window-control window-control-close" aria-label="Close" onClick={close}>
            <X size={14} />
          </button>
        </div>
      </header>
      <div className="viewer-body">
        {error ? <div className="inline-error" role="alert">{error}</div> : null}
        {session ? (
          <LiveDesktop
            session={session}
            title={manifest?.metadata.title ?? session.env}
            running={running}
            desktopEnabled={manifest?.spec.desktop.enabled ?? true}
            starting={starting}
            collaborating={collaborating}
            collaborationBusy={collaborationBusy}
            onStartCollaboration={() => void collaborate()}
            onEndCollaboration={() => void collaborate()}
            shareActivity={session?.collaboration?.shareActivity !== false}
            shareBusy={shareBusy}
            onShareActivityChange={(value) => void toggleSharing(value)}
            onStart={() => void start()}
            onToast={onToast}
            mode="window"
            expanded
          />
        ) : (
          <div className="viewer-loading"><Loader2 className="spin" size={20} /> Loading session…</div>
        )}
      </div>
    </div>
  );
}
