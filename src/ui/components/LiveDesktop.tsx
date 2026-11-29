import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type WheelEvent } from "react";
import {
  ExternalLink,
  Hand,
  Loader2,
  Maximize2,
  Minimize2,
  MonitorOff,
  Play,
  Radio,
  Users,
} from "lucide-react";

import { api } from "../api";
import { useLiveFrame } from "../hooks";
import type { InputAction, SessionRecord } from "../types";
import { ShareSwitch } from "./ShareSwitch";
import { TOAST_COLLABORATION_MS, type Notify } from "./Toast";

const SPECIAL_KEYS: Record<string, string> = {
  Enter: "Return",
  Tab: "Tab",
  Backspace: "BackSpace",
  Delete: "Delete",
  Escape: "Escape",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  Insert: "Insert",
};

export function LiveDesktop({
  session,
  title,
  running,
  desktopEnabled = true,
  starting = false,
  collaborating,
  collaborationBusy,
  onStartCollaboration,
  onEndCollaboration,
  onStart,
  onOpenWindow,
  shareActivity = true,
  shareBusy = false,
  onShareActivityChange,
  onToast,
  mode = "panel",
  expanded = false,
  onToggleExpanded,
}: {
  session: SessionRecord | null;
  title: string;
  running: boolean;
  desktopEnabled?: boolean;
  starting?: boolean;
  collaborating: boolean;
  collaborationBusy: boolean;
  onStartCollaboration: () => void;
  onEndCollaboration: () => void;
  onStart: () => void;
  onOpenWindow?: () => void;
  shareActivity?: boolean;
  shareBusy?: boolean;
  onShareActivityChange?: (value: boolean) => void;
  onToast: Notify;
  mode?: "panel" | "window";
  expanded?: boolean;
  onToggleExpanded?: () => void;
}) {
  const { src, status, error, at, retry } = useLiveFrame(session?.id ?? null, Boolean(session) && running && desktopEnabled);
  const feed = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [ripple, setRipple] = useState<{ x: number; y: number; key: number } | null>(null);
  const wheelAt = useRef(0);

  useEffect(() => {
    if (collaborating) feed.current?.focus();
  }, [collaborating]);

  // Collaboration is announced once, when it actually starts. The session arrives a
  // poll after mount, so the first observed state never counts as "just started".
  const wasCollaborating = useRef<boolean | null>(null);
  useEffect(() => {
    if (!session) return;
    const previous = wasCollaborating.current;
    wasCollaborating.current = collaborating;
    if (previous === null) return;
    if (collaborating && !previous) {
      onToast("You are collaborating. Clicks and Enter are visible to the agent.", "success", TOAST_COLLABORATION_MS);
    }
  }, [session, collaborating, onToast]);

  useEffect(() => {
    if (!ripple) return;
    const timer = window.setTimeout(() => setRipple(null), 650);
    return () => window.clearTimeout(timer);
  }, [ripple]);

  const pointer = (event: MouseEvent | WheelEvent): { x: number; y: number } | null => {
    const element = image.current;
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const naturalWidth = element.naturalWidth || 1280;
    const naturalHeight = element.naturalHeight || 800;
    return {
      x: Math.max(0, Math.min(naturalWidth - 1, Math.round(((event.clientX - rect.left) / rect.width) * naturalWidth))),
      y: Math.max(0, Math.min(naturalHeight - 1, Math.round(((event.clientY - rect.top) / rect.height) * naturalHeight))),
    };
  };

  const send = async (action: InputAction) => {
    if (!session || !collaborating) return;
    try {
      const result = await api.input(session.id, action);
      if (result.isError) onToast(result.content.find((item) => item.type === "text")?.text ?? "The desktop did not accept that action.", "error");
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    }
  };

  const click = (event: MouseEvent) => {
    if (!running || !desktopEnabled) return;
    if (!collaborating) {
      onToast("Start collaboration to use this desktop.", "info");
      return;
    }
    const point = pointer(event);
    if (!point) return;
    const rect = feed.current?.getBoundingClientRect();
    if (rect) setRipple({ x: event.clientX - rect.left, y: event.clientY - rect.top, key: Date.now() });
    void send({ kind: "click", x: point.x, y: point.y });
  };

  const rightClick = (event: MouseEvent) => {
    if (!running || !desktopEnabled || !collaborating) return;
    event.preventDefault();
    const point = pointer(event);
    if (point) void send({ kind: "click", x: point.x, y: point.y, button: "right" });
  };

  const wheel = (event: WheelEvent) => {
    if (!running || !desktopEnabled || !collaborating) return;
    event.preventDefault();
    const now = Date.now();
    if (now - wheelAt.current < 90) return;
    wheelAt.current = now;
    const point = pointer(event);
    if (!point) return;
    void send({
      kind: "scroll",
      x: point.x,
      y: point.y,
      direction: event.deltaY < 0 ? "up" : "down",
      amount: 2,
    });
  };

  const keyDown = (event: KeyboardEvent) => {
    if (!running || !desktopEnabled || !collaborating) return;
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      onToggleExpanded?.();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const special = SPECIAL_KEYS[event.key];
    if (special) {
      event.preventDefault();
      void send({ kind: "key", key: special });
      return;
    }
    if (event.key.length === 1) {
      event.preventDefault();
      void send({ kind: "text", text: event.key });
    }
  };

  const statusLabel = !desktopEnabled ? "No desktop" : status === "live" ? "Live" : status === "connecting" ? "Connecting" : status === "reconnecting" ? "Reconnecting" : "Unavailable";

  return (
    <div className={`live-desktop${expanded ? " is-expanded" : ""} mode-${mode}`}>
      <div className="live-heading">
        <div className="live-heading-left">
          <span className={`live-dot ${running ? "on" : ""}`} />
          <span className="live-title">{desktopEnabled ? "Live desktop" : "Environment"}</span>
          <span className="live-meta">{running ? statusLabel : "Stopped"}</span>
        </div>
        <div className="live-actions">
          {desktopEnabled && collaborating && onShareActivityChange ? (
            <ShareSwitch checked={shareActivity} disabled={shareBusy} onChange={onShareActivityChange} label="Share activity" />
          ) : null}
          {running ? (
            desktopEnabled ? (
              <button
                className={`btn btn-small ${collaborating ? "btn-primary" : "btn-secondary"}`}
                onClick={collaborating ? onEndCollaboration : onStartCollaboration}
                disabled={collaborationBusy}
              >
                {collaborationBusy ? <Loader2 className="spin" size={14} /> : collaborating ? <Hand size={14} /> : <Users size={14} />}
                {collaborating ? "End collaboration" : "Collaborate"}
              </button>
            ) : null
          ) : (
            <button className="btn btn-small btn-primary" onClick={onStart} disabled={starting}>
              {starting ? <Loader2 className="spin" size={14} /> : <Play size={14} />}
              {starting ? "Starting…" : "Start"}
            </button>
          )}
          {mode === "panel" && onOpenWindow ? (
            <button className="icon-btn" onClick={onOpenWindow} title="Open live desktop in a new window" aria-label="Open live desktop in a new window">
              <ExternalLink size={16} />
            </button>
          ) : null}
        </div>
      </div>

      <div
        ref={feed}
        className={`live-stage${collaborating ? " collaborating" : ""}`}
        tabIndex={0}
        role="application"
        aria-label={`${title} live desktop${collaborating ? ", collaborating" : ""}`}
        onClick={click}
        onContextMenu={rightClick}
        onWheel={wheel}
        onKeyDown={keyDown}
        onMouseDown={() => feed.current?.focus()}
      >
        {session && running ? (
          desktopEnabled ? (
            <>
              {src ? (
                <img ref={image} src={src} alt={`${title} live desktop`} draggable={false} />
              ) : (
                <div className="live-placeholder">
                  <span className="scan-frame" />
                  <Loader2 className="spin" size={20} />
                  <span>Connecting to the desktop…</span>
                </div>
              )}
              <div className="live-overlay-top">
                <span className={`live-pill ${status === "live" ? "online" : ""}`}>
                  <Radio size={12} />
                  {statusLabel}
                </span>
                <span className="live-time">{at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : ""}</span>
              </div>
              {status !== "live" && src ? (
                <button className="live-reconnect" onClick={(event) => { event.stopPropagation(); retry(); }}>
                  Reconnect feed
                </button>
              ) : null}
              {ripple ? <span key={ripple.key} className="click-ripple" style={{ left: ripple.x, top: ripple.y }} /> : null}
              {mode === "panel" && onToggleExpanded ? (
                <button
                  className="stage-expand"
                  onClick={(event) => { event.stopPropagation(); onToggleExpanded(); }}
                  onKeyDown={(event) => event.stopPropagation()}
                  title={expanded ? "Exit full screen" : "Expand live desktop"}
                  aria-label={expanded ? "Exit full screen" : "Expand live desktop"}
                >
                  {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                </button>
              ) : null}
              {!collaborating ? (
                <div className="collab-banner">
                  <Hand size={14} />
                  <span>{session?.agentName ? "Agent has control. Collaborate to use this screen." : "No agent attached. Collaborate to use this screen."}</span>
                </div>
              ) : null}
              {error ? <span className="live-error" title={error}>Feed issue</span> : null}
            </>
          ) : (
            <div className="live-placeholder stopped">
              <span className="stopped-icon"><MonitorOff size={26} /></span>
              <strong>No desktop configured</strong>
              <span>This environment provides shell and MCP tools only. Use `agens exec` or connect an agent.</span>
            </div>
          )
        ) : (
          <div className="live-placeholder stopped">
            <span className="stopped-icon"><MonitorOff size={26} /></span>
            <strong>Environment is stopped</strong>
            <span>{desktopEnabled ? "Start it to see the desktop and connect your agent." : "Start it to use shell tools and connect an agent."}</span>
            <button className="btn btn-small btn-secondary" onClick={(event) => { event.stopPropagation(); onStart(); }} disabled={starting}>
              {starting ? <Loader2 className="spin" size={14} /> : <Play size={14} />}
              {starting ? "Starting…" : "Start environment"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
