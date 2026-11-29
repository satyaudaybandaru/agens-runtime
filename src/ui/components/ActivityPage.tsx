import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, ArrowDownLeft, Bot, ChevronDown, ChevronRight, CircleUser, Loader2, RefreshCw, Search, Settings2, Trash2, Wrench, X } from "lucide-react";

import { api, relativeTime } from "../api";
import { usePageVisible } from "../hooks";
import type { EnvironmentCard, JournalEvent, JournalMeta } from "../types";
import { Modal } from "./Dialogs";
import { SelectMenu } from "./SelectMenu";
import type { Notify } from "./Toast";

const PAGE = 400;

const ACTOR_ICON = {
  agent: Bot,
  user: CircleUser,
  agens: Settings2,
} as const;

const KIND_GROUP: Record<string, string> = {
  "agent.connect": "agent",
  "agent.attach": "agent",
  "agent.detach": "agent",
  "agent.message": "agent",
  "tool.list": "tools",
  "tool.call": "tools",
  "tool.error": "error",
  "skill.list": "context",
  "skill.read": "context",
  "workflow.list": "context",
  "workflow.read": "context",
  "mcp.session": "context",
  "mcp.call": "tools",
  "mcp.error": "error",
  "collab.start": "human",
  "collab.end": "human",
  "share.on": "human",
  "share.off": "human",
  "user.input": "human",
  "user.terminal": "human",
  "control.take": "human",
  "control.release": "human",
  "terminal.open": "human",
  "terminal.close": "human",
  "session.start": "runtime",
  "session.stop": "runtime",
  "session.recreate": "runtime",
  "session.error": "error",
  "image.pull": "runtime",
  "image.build": "runtime",
  "env.install": "setup",
  "env.remove": "setup",
  "env.update": "setup",
  "update.check": "setup",
  "mcp.link": "setup",
  "mcp.unlink": "setup",
  "file.copy": "files",
  "mcp.configure": "setup",
  "mcp.enable": "setup",
  "mcp.signin": "setup",
  "mcp.test": "setup",
};

function groupOf(kind: string): string {
  return KIND_GROUP[kind] ?? "runtime";
}

export function ActivityPage({
  environments,
  onOpen,
  onToast,
}: {
  environments: EnvironmentCard[];
  onOpen: (name: string) => void;
  onToast: Notify;
}) {
  const [meta, setMeta] = useState<JournalMeta[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [events, setEvents] = useState<JournalEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("all");
  const [live, setLive] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; label: string; events: number } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const visible = usePageVisible();
  const oldest = useRef<number>(Number.MAX_SAFE_INTEGER);
  const request = useRef(0);

  const loadIndex = useCallback(async () => {
    try {
      const result = await api.logs();
      setMeta(result.environments);
      setSelected((current) => {
        if (current) return current;
        const first = result.environments.find((entry) => entry.events > 0) ?? result.environments[0];
        return first?.env ?? null;
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    void loadIndex();
  }, [loadIndex]);

  const fetchEvents = useCallback(async (env: string, options: { before?: number; append?: boolean } = {}) => {
    const token = ++request.current;
    setLoading(true);
    try {
      const result = options.append
        ? await api.logEvents(env, { until: options.before, tail: PAGE, contains: query || undefined })
        : await api.logEvents(env, { tail: PAGE, contains: query || undefined });
      if (token !== request.current) return;
      // The journal API returns a window oldest-to-newest. The page shows the most
      // recent event first, so reverse each window: the live tail is newest-first and
      // "Load older" appends its reversed window at the bottom.
      const ordered = [...result.events].sort((left, right) => right.at - left.at);
      setEvents((current) => (options.append ? [...current, ...ordered] : ordered));
      setTotal(result.meta.events);
      oldest.current = result.events.length ? result.events[0]!.at : options.append ? oldest.current : Number.MAX_SAFE_INTEGER;
      setError(null);
    } catch (cause) {
      if (token === request.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (token === request.current) setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    if (!selected) return;
    oldest.current = Number.MAX_SAFE_INTEGER;
    setExpanded(new Set());
    void fetchEvents(selected);
  }, [selected, fetchEvents]);

  useEffect(() => {
    if (!live || !selected || !visible) return;
    const timer = window.setInterval(() => void fetchEvents(selected), 4_000);
    return () => window.clearInterval(timer);
  }, [live, selected, fetchEvents, visible]);

  const rows = useMemo(() => {
    if (group === "all") return events;
    return events.filter((event) => groupOf(event.kind) === group);
  }, [events, group]);

  const groups = useMemo(() => {
    const counts = new Map<string, number>();
    for (const event of events) counts.set(groupOf(event.kind), (counts.get(groupOf(event.kind)) ?? 0) + 1);
    return [...counts.entries()].sort((left, right) => right[1] - left[1]);
  }, [events]);

  const installed = useMemo(() => new Map(environments.map((environment) => [environment.name, environment])), [environments]);
  const listed = useMemo(() => {
    const names = new Set<string>(meta.map((entry) => entry.env));
    for (const environment of environments) names.add(environment.name);
    return [...names]
      .map((name) => ({ name, entry: meta.find((candidate) => candidate.env === name) }))
      .sort((left, right) => {
        if (left.name === "global") return 1;
        if (right.name === "global") return -1;
        return (right.entry?.lastAt ?? 0) - (left.entry?.lastAt ?? 0) || left.name.localeCompare(right.name);
      });
  }, [meta, environments]);

  const toggle = (id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedEntry = meta.find((entry) => entry.env === selected);

  const confirmDelete = async () => {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteLogs(deleteTarget.name);
      setMeta((current) => current.map((entry) => entry.env === deleteTarget.name
        ? { ...entry, events: 0, firstAt: null, lastAt: null, bytes: 0 }
        : entry));
      if (selected === deleteTarget.name) {
        setEvents([]);
        setTotal(0);
        oldest.current = Number.MAX_SAFE_INTEGER;
        setExpanded(new Set());
      }
      onToast(`Activity logs for ${deleteTarget.label} deleted.`, "success");
      setDeleteTarget(null);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <section className="activity-page">
      <aside className="activity-env-list">
        <div className="activity-env-head">
          <span>Environments</span>
          <button className="icon-btn tiny" onClick={() => { void loadIndex(); if (selected) void fetchEvents(selected); }} aria-label="Refresh activity" title="Refresh">
            <RefreshCw size={14} className={loading ? "spin" : undefined} />
          </button>
        </div>
        {listed.map(({ name, entry }) => {
          const card = installed.get(name);
          const active = name === selected;
          const label = name === "global" ? "agens (global)" : card?.title ?? name;
          const count = entry?.events ?? 0;
          return (
            <div key={name} className={`activity-env${active ? " is-active" : ""}`}>
              <button
                type="button"
                className="activity-env-main"
                onClick={() => setSelected(name)}
                onDoubleClick={() => name !== "global" && onOpen(name)}
                title={`${label} · ${count} events${entry?.lastAt ? ` · last ${relativeTime(entry.lastAt)}` : ""}`}
              >
                <span className="activity-env-icon">{name === "global" ? <Wrench size={15} /> : <Activity size={15} />}</span>
                <span className="activity-env-body">
                  <span className="activity-env-name">{name === "global" ? "agens (global)" : name}</span>
                  <span className="activity-env-meta">{label === name ? `${count} events` : `${label} · ${count} events`}</span>
                </span>
                {entry?.lastAt ? <span className="activity-env-time">{relativeTime(entry.lastAt)}</span> : null}
              </button>
              {name !== "global" ? (
                <button
                  type="button"
                  className="activity-env-delete"
                  onClick={() => {
                    setDeleteError(null);
                    setDeleteTarget({ name, label, events: count });
                  }}
                  disabled={count === 0}
                  title={count ? `Delete activity logs for ${name}` : "No activity to delete"}
                  aria-label={`Delete activity logs for ${name}`}
                >
                  <Trash2 size={14} />
                </button>
              ) : null}
            </div>
          );
        })}
        {listed.length === 0 ? <p className="activity-empty-side">Install an environment to start recording activity.</p> : null}
      </aside>

      <div className="activity-log">
        <header className="activity-log-head">
          <div className="activity-log-title">
            <h1>{selected === "global" ? "agens activity" : selected ?? "Activity"}</h1>
            <p>
              {total} event(s) recorded{selectedEntry?.lastAt ? ` · last activity ${relativeTime(selectedEntry.lastAt)}` : ""}
              {" · "}{selected === "global" ? "MCP servers, updates, and other agens-wide events" : "agent calls, tool calls, skills, workflows, collaboration, and runtime changes"}
            </p>
          </div>
          <div className="activity-tools">
            <label className="search-field small">
              <Search size={14} aria-hidden="true" />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search this log" aria-label="Search activity" />
            </label>
            <SelectMenu
              value={group}
              onChange={setGroup}
              label="Filter by area"
              variant="compact"
              options={[
                { value: "all", label: "All areas" },
                ...groups.map(([name, count]) => ({ value: name, label: `${name} (${count})` })),
              ]}
            />
            <button className={`btn btn-small ${live ? "btn-primary" : "btn-secondary"}`} onClick={() => setLive((value) => !value)} title="Update the list every few seconds">
              <span className={`live-dot ${live ? "on" : ""}`} />
              {live ? "Live" : "Paused"}
            </button>
            <button className="btn btn-small btn-secondary" onClick={() => { if (selected) void fetchEvents(selected); }} disabled={loading || !selected}>
              {loading ? <Loader2 className="spin" size={14} /> : <ArrowDownLeft size={14} />} Latest
            </button>
          </div>
        </header>

        {error ? <div className="inline-error" role="alert">{error}</div> : null}

        <div className="activity-log-body">
          {rows.length === 0 ? (
            <div className="activity-empty">
              <Activity size={22} />
              <strong>{selected ? "Nothing recorded here yet" : "Pick an environment"}</strong>
              <span>{selected ? "Agent calls, tool errors, skill and workflow reads, collaboration, starts, stops, and updates all land here." : "Every installed environment keeps its own activity file."}</span>
            </div>
          ) : (
            <>
              {rows.map((event) => {
                const open = expanded.has(event.id);
                const Icon = ACTOR_ICON[event.actor] ?? Settings2;
                return (
                  <article key={event.id} className={`log-row${open ? " is-open" : ""} actor-${event.actor} group-${groupOf(event.kind)}`}>
                    <button
                      className="log-line"
                      onClick={() => toggle(event.id)}
                      aria-expanded={open}
                      title={open ? "Collapse this entry" : "Expand this entry"}
                    >
                      <span className="log-time">{new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
                      <span className="log-actor"><Icon size={12} /></span>
                      <span className="log-kind">{event.kind}</span>
                      <span className="log-summary">{event.summary}</span>
                      <span className="log-caret">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
                    </button>
                    {open ? (
                      <div className="log-detail">
                        <div className="log-detail-meta">
                          <span>area · {groupOf(event.kind)}</span>
                          <span>actor · {event.actor}</span>
                          {event.agent ? <span>agent · {event.agent}</span> : null}
                          {event.session ? <span>session · {event.session}</span> : null}
                          <span>id · {event.id}</span>
                          <span>{new Date(event.at).toLocaleString()}</span>
                        </div>
                        <p className="log-detail-summary">{event.summary}</p>
                        {event.detail ? <pre className="log-detail-body">{event.detail}</pre> : <p className="log-detail-body empty">No extra detail was recorded for this event.</p>}
                      </div>
                    ) : null}
                  </article>
                );
              })}
              {total > rows.length ? (
                <button className="log-older" onClick={() => { if (selected) void fetchEvents(selected, { before: oldest.current, append: true }); }} disabled={loading}>
                  {loading ? <Loader2 className="spin" size={13} /> : <ChevronDown size={13} />} Load {Math.min(PAGE, total - rows.length)} older events
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>

      {deleteTarget ? (
        <Modal
          onClose={deleteBusy ? () => undefined : () => setDeleteTarget(null)}
          className="log-delete-dialog"
          labelledBy="delete-logs-title"
        >
          <div className="dialog-heading">
            <span className="dialog-icon danger"><Trash2 size={20} /></span>
            <div>
              <h2 id="delete-logs-title">Delete activity logs?</h2>
              <p className="dialog-subtitle">
                {deleteTarget.label === deleteTarget.name ? deleteTarget.name : `${deleteTarget.label} · ${deleteTarget.name}`}
              </p>
            </div>
            <button className="dialog-close" onClick={() => setDeleteTarget(null)} aria-label="Close" disabled={deleteBusy}>
              <X size={15} />
            </button>
          </div>
          <p className="dialog-copy">
            This permanently removes <strong>{deleteTarget.events.toLocaleString()} recorded event{deleteTarget.events === 1 ? "" : "s"}</strong> for{" "}
            <strong>{deleteTarget.name}</strong>. The environment itself is not affected, and new activity will be recorded normally.
          </p>
          {deleteError ? <div className="form-error" role="alert">{deleteError}</div> : null}
          <div className="dialog-actions">
            <button className="btn btn-secondary" onClick={() => setDeleteTarget(null)} disabled={deleteBusy}>Cancel</button>
            <button className="btn btn-danger" onClick={() => void confirmDelete()} disabled={deleteBusy}>
              {deleteBusy ? <Loader2 className="spin" size={14} /> : <Trash2 size={14} />} Delete logs
            </button>
          </div>
        </Modal>
      ) : null}
    </section>
  );
}
