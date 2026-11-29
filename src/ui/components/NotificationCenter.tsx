import { Bell, CheckCheck, ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { SessionRecord } from "../types";

type NotificationItem = {
  id: string;
  at: number;
  text: string;
  env: string;
  agentName?: string;
  source?: "agent" | "agens";
};

const SEEN_KEY = "agens.notification.seen.v2";

function loadSeen(): Set<string> {
  try {
    const raw = window.localStorage.getItem(SEEN_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []);
  } catch {
    return new Set();
  }
}

function saveSeen(seen: Set<string>): void {
  try {
    window.localStorage.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-500)));
  } catch {
    // Notification history is a convenience; a denied localStorage must not break the app.
  }
}

function shortText(text: string): string {
  const words = text.trim().split(/\s+/);
  return words.length > 15 ? `${words.slice(0, 15).join(" ")}…` : text;
}

/**
 * Only messages the agent sent to the person land here. Shared terminal and
 * desktop activity goes to the agent alone, so it is not listed as a notification.
 */
function itemsFromSessions(sessions: SessionRecord[]): NotificationItem[] {
  const items: NotificationItem[] = [];
  for (const session of sessions) {
    for (const message of session.agentMessages ?? []) {
      items.push({
        id: message.id,
        at: message.at,
        text: message.text,
        env: message.env,
        agentName: message.agentName,
        source: message.source,
      });
    }
  }
  return items.sort((left, right) => right.at - left.at).slice(0, 100);
}

export function NotificationCenter({
  sessions,
  compact = false,
  inline = false,
}: {
  sessions: SessionRecord[];
  compact?: boolean;
  inline?: boolean;
}) {
  const items = useMemo(() => itemsFromSessions(sessions), [sessions]);
  const [seen, setSeen] = useState<Set<string>>(loadSeen);
  const [open, setOpen] = useState(false);
  const [popup, setPopup] = useState<NotificationItem | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const popupId = useRef<string | null>(null);
  const unread = items.filter((item) => !seen.has(item.id)).length;

  useEffect(() => {
    const latest = items[0];
    if (!latest || latest.id === popupId.current) return;
    popupId.current = latest.id;
    if (seen.has(latest.id)) return;
    setPopup(latest);
    const timer = window.setTimeout(() => setPopup((current) => (current?.id === latest.id ? null : current)), 10_000);
    return () => window.clearTimeout(timer);
  }, [items, seen]);

  useEffect(() => {
    if (!open || !items.length) return;
    setSeen((current) => {
      const next = new Set(current);
      for (const item of items) next.add(item.id);
      saveSeen(next);
      return next;
    });
  }, [open, items]);

  const toggleExpanded = (id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const markAllRead = () => {
    const next = new Set(items.map((item) => item.id));
    setSeen(next);
    saveSeen(next);
  };

  return (
    <div className={`notification-center${compact ? " compact" : ""}${inline ? " inline" : ""}`}>
      <button
        className={`notification-bell${open ? " is-open" : ""}`}
        onClick={() => setOpen((value) => !value)}
        aria-label={unread ? `${unread} unread notifications` : "Notifications"}
        title="Notifications"
      >
        <Bell size={17} />
        {unread > 0 ? <span className="notification-badge">{unread > 99 ? "99+" : unread}</span> : null}
      </button>

      {popup && !open ? (
        <div className="notification-popup" role="status">
          <span className="notification-popup-icon"><Bell size={15} /></span>
          <div className="notification-popup-body">
            <div className="notification-popup-meta">{popup.source === "agens" ? "agens" : `Agent${popup.agentName ? ` · ${popup.agentName}` : ""}`} · {popup.env}</div>
            <div className="notification-popup-text">{popup.text}</div>
          </div>
          <button className="notification-popup-close" onClick={() => setPopup(null)} aria-label="Dismiss notification">
            <X size={13} />
          </button>
        </div>
      ) : null}

      {open ? (
        <div className="notification-panel">
          <div className="notification-panel-head">
            <span><Bell size={15} /> Notifications</span>
            <div className="notification-panel-actions">
              <button className="notification-link" onClick={markAllRead} title="Mark all as read" aria-label="Mark all as read">
                <CheckCheck size={14} />
              </button>
              <button className="notification-link" onClick={() => setOpen(false)} aria-label="Close notifications"><X size={14} /></button>
            </div>
          </div>
          <div className="notification-list">
            {items.length ? items.map((item) => {
              const isExpanded = expanded.has(item.id);
              const shortened = shortText(item.text);
              const canExpand = shortened !== item.text;
              return (
                <div
                  key={item.id}
                  className={`notification-item source-agent${canExpand ? " expandable" : ""}`}
                  onClick={() => canExpand && toggleExpanded(item.id)}
                  role={canExpand ? "button" : undefined}
                  tabIndex={canExpand ? 0 : undefined}
                  onKeyDown={(event) => {
                    if (canExpand && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault();
                      toggleExpanded(item.id);
                    }
                  }}
                >
                  <span className="notification-item-icon"><Bell size={13} /></span>
                  <div className="notification-item-body">
                    <div className="notification-item-meta">
                      {item.source === "agens" ? "agens" : `Agent${item.agentName ? ` · ${item.agentName}` : ""}`} · {item.env}
                      <span>{new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                    </div>
                    <div className="notification-item-text">{isExpanded ? item.text : shortened}</div>
                    {canExpand ? (
                      <span className="notification-expand-hint">
                        {isExpanded ? <><ChevronUp size={11} /> Show less</> : <><ChevronDown size={11} /> Show full message</>}
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            }) : (
              <div className="notification-empty"><Bell size={18} /><span>No notifications yet.</span></div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
