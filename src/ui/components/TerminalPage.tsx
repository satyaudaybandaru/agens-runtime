import { useEffect, useRef, useState } from "react";
import { Loader2, Minus, RotateCw, Terminal as TerminalIcon, X } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import { api } from "../api";
import { useSession } from "../hooks";
import { NotificationCenter } from "./NotificationCenter";
import { ShareSwitch } from "./ShareSwitch";
import { StatusPill, isRunning, statusOf } from "./StatusPill";
import type { Notify } from "./Toast";
import type { SessionRecord } from "../types";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function textToBase64(value: string): string {
  return bytesToBase64(new TextEncoder().encode(value));
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function TerminalPage({
  sessionId,
  onToast,
  sessions,
}: {
  sessionId: string;
  onToast: Notify;
  sessions: SessionRecord[];
}) {
  const { session, refresh } = useSession(sessionId);
  const host = useRef<HTMLDivElement>(null);
  const [generation, setGeneration] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const running = isRunning(session);
  const collaborating = session?.collaboration?.active === true;
  const sharing = session?.collaboration?.shareActivity !== false;

  useEffect(() => {
    if (!session || !running || session.collaboration?.active) return;
    let alive = true;
    api.collaborate(session.id, true, `terminal-${session.id}`)
      .then(() => { if (alive) void refresh(); })
      .catch((cause) => { if (alive) onToast(cause instanceof Error ? cause.message : String(cause), "error"); });
    return () => { alive = false; };
  }, [session?.id, running, session?.collaboration?.active, refresh, onToast]);

  useEffect(() => {
    if (!host.current) return;
    let disposed = false;
    let terminalId: string | null = null;
    let source: EventSource | null = null;
    let observer: ResizeObserver | null = null;
    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: false,
      fontFamily: '"SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 5000,
      theme: {
        background: "#080808",
        foreground: "#ededed",
        cursor: "#ffffff",
        cursorAccent: "#080808",
        selectionBackground: "#3a3a3a",
        black: "#080808",
        red: "#e6a8a8",
        green: "#d7e6d0",
        yellow: "#e6dfb8",
        blue: "#c9d8e8",
        magenta: "#dfcfe6",
        cyan: "#cde6e2",
        white: "#f2f2f2",
        brightBlack: "#686868",
        brightWhite: "#ffffff",
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.current);
    setReady(false);
    setError(null);

    const fitAndResize = () => {
      if (disposed) return;
      try {
        fit.fit();
        if (terminalId) void api.terminalResize(terminalId, terminal.cols, terminal.rows).catch(() => undefined);
      } catch {
        // The host may be hidden during a resize.
      }
    };

    const boot = async () => {
      try {
        fit.fit();
        const created = await api.createTerminal(sessionId, terminal.cols || 120, terminal.rows || 32);
        if (disposed) {
          void api.closeTerminal(created.terminal.id).catch(() => undefined);
          return;
        }
        terminalId = created.terminal.id;
        terminal.focus();
        setReady(true);
        source = new EventSource(api.terminalEventsUrl(terminalId));
        source.onmessage = (event) => {
          try {
            const payload = JSON.parse(event.data) as { data?: string };
            if (payload.data) terminal.write(base64ToBytes(payload.data));
          } catch {
            // Ignore a malformed terminal frame; the next one still renders.
          }
        };
        source.addEventListener("closed", () => {
          terminal.write("\r\n[SSH session closed]\r\n");
          setReady(false);
        });
        source.onerror = () => {
          if (!disposed) setError("The terminal stream disconnected. Retry to reconnect.");
        };
        terminal.onData((data) => {
          if (!terminalId) return;
          void api.terminalInput(terminalId, textToBase64(data)).catch((cause) => {
            if (!disposed) onToast(cause instanceof Error ? cause.message : String(cause), "error");
          });
        });
        observer = new ResizeObserver(fitAndResize);
        observer.observe(host.current!);
        window.addEventListener("resize", fitAndResize);
        fitAndResize();
      } catch (cause) {
        if (!disposed) {
          setReady(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    };

    void boot();
    return () => {
      disposed = true;
      observer?.disconnect();
      window.removeEventListener("resize", fitAndResize);
      source?.close();
      if (terminalId) void api.closeTerminal(terminalId).catch(() => undefined);
      terminal.dispose();
    };
  }, [sessionId, generation]);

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

  const close = () => {
    if (window.agens) void window.agens.window("close");
    else window.close();
  };

  return (
    <div className="terminal-page">
      <header className="viewer-titlebar terminal-titlebar" onDoubleClick={() => void window.agens?.window("maximize")}>
        <div className="viewer-titlebar-drag">
          <TerminalIcon size={15} className="terminal-title-icon" />
          <span className="viewer-title">SSH — {session?.env ?? "environment"}</span>
          {session ? <StatusPill status={statusOf(session)} /> : null}
        </div>
        <div className="terminal-title-actions">
          <NotificationCenter sessions={sessions} compact inline />
          <ShareSwitch
            checked={collaborating && sharing}
            disabled={!collaborating || shareBusy}
            onChange={(value) => void toggleSharing(value)}
            label="Share activity"
          />
          <button className="window-control" aria-label="Minimize" onClick={() => void window.agens?.window("minimize")}>
            <Minus size={14} />
          </button>
          <button className="window-control window-control-close" aria-label="Close" onClick={close}>
            <X size={14} />
          </button>
        </div>
      </header>
      <div className="terminal-body">
        <div className="terminal-host" ref={host} />
        {!ready && !error ? (
          <div className="terminal-overlay">
            <Loader2 className="spin" size={18} />
            <span>Opening SSH session…</span>
          </div>
        ) : null}
        {error ? (
          <div className="terminal-overlay terminal-error">
            <span>{error}</span>
            <button className="btn btn-small btn-secondary" onClick={() => setGeneration((value) => value + 1)}>
              <RotateCw size={14} /> Retry
            </button>
          </div>
        ) : null}
      </div>
      <footer className="terminal-footer">
        <span>SSH · {session?.container ?? "container not created"}</span>
        <span className="meta-separator">·</span>
        <span>{session?.sshUser ?? "lab"}@127.0.0.1:{session?.sshPort ?? "—"}</span>
        <span className="terminal-footer-spacer" />
        <span>{collaborating ? "Collaboration active" : "Collaboration off"}</span>
      </footer>
    </div>
  );
}
