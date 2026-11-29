import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, LogIn, PlugZap, RefreshCw, ServerCog, X } from "lucide-react";

import { api } from "../api";
import type { McpServerView, McpSignInStatus } from "../types";
import { Modal } from "./Dialogs";
import type { Notify } from "./Toast";

function openLink(url: string): void {
  if (window.agens?.openExternal) void window.agens.openExternal(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

function fieldLabel(key: string): string {
  return key.replace(/_/g, " ").replace(/\b\w/g, (character) => character.toUpperCase());
}

function McpConfigureDialog({
  server,
  busy,
  error,
  onClose,
  onSubmit,
  onSignIn,
}: {
  server: McpServerView;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (values: Record<string, string>) => void;
  onSignIn: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const keys = server.authKeys.length ? server.authKeys : server.needs;
  const required = server.needs;
  const hasValue = Object.values(values).some((value) => value.trim());
  if (server.authType === "oauth") {
    return (
      <Modal onClose={busy ? () => undefined : onClose} className="mcp-dialog" labelledBy="mcp-signin-title">
        <div className="dialog-heading">
          <span className="dialog-icon"><LogIn size={20} /></span>
          <div>
            <h2 id="mcp-signin-title">Sign in to {server.title ?? server.name}</h2>
            <p className="dialog-subtitle">This MCP server uses OAuth. agens will open your browser and listen on a loopback callback.</p>
          </div>
          <button className="dialog-close" onClick={onClose} aria-label="Close" disabled={busy}><X size={15} /></button>
        </div>
        {error ? <div className="form-error" role="alert">{error}</div> : null}
        <div className="dialog-actions">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" onClick={onSignIn} disabled={busy}>
            {busy ? <Loader2 className="spin" size={14} /> : <LogIn size={14} />} Open sign-in page
          </button>
        </div>
      </Modal>
    );
  }
  return (
    <Modal onClose={busy ? () => undefined : onClose} className="mcp-dialog" labelledBy="mcp-configure-title">
      <div className="dialog-heading">
        <span className="dialog-icon"><ServerCog size={20} /></span>
        <div>
          <h2 id="mcp-configure-title">Configure {server.title ?? server.name}</h2>
          <p className="dialog-subtitle">Credentials stay in agens's local MCP configuration and are never shown again.</p>
        </div>
        <button className="dialog-close" onClick={onClose} aria-label="Close" disabled={busy}><X size={15} /></button>
      </div>
      <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); onSubmit(values); }}>
        {keys.map((key) => (
          <label className="field" key={key}>
            <span>{fieldLabel(key)}</span>
            <input
              autoFocus={key === keys[0]}
              type={/token|key|secret|auth/i.test(key) ? "password" : "text"}
              value={values[key] ?? ""}
              onChange={(event) => setValues((current) => ({ ...current, [key]: event.target.value }))}
              placeholder={required.includes(key) ? `Enter ${fieldLabel(key)}` : "Leave blank to keep the current value"}
              spellCheck={false}
            />
          </label>
        ))}
        {error ? <div className="form-error" role="alert">{error}</div> : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || required.some((key) => !(values[key] ?? "").trim()) || (!required.length && !hasValue)}>
            {busy ? <Loader2 className="spin" size={14} /> : <CheckCircle2 size={14} />} Save credentials
          </button>
        </div>
      </form>
    </Modal>
  );
}

function McpSignInDialog({
  server,
  status,
  busy,
  onClose,
  onRetry,
  onOpen,
}: {
  server: McpServerView;
  status: McpSignInStatus | null;
  busy: boolean;
  onClose: () => void;
  onRetry: () => void;
  onOpen: () => void;
}) {
  const failed = status?.phase === "failed" || status?.phase === "cancelled";
  return (
    <Modal onClose={busy ? () => undefined : onClose} className="mcp-dialog" labelledBy="mcp-wait-title">
      <div className="dialog-heading">
        <span className="dialog-icon"><LogIn size={20} /></span>
        <div>
          <h2 id="mcp-wait-title">Sign in to {server.title ?? server.name}</h2>
          <p className="dialog-subtitle">Complete the sign-in in your browser. agens is listening on a local callback.</p>
        </div>
        <button className="dialog-close" onClick={onClose} aria-label="Close" disabled={busy}><X size={15} /></button>
      </div>
      {failed ? (
        <div className="form-error" role="alert">{status?.message ?? "The sign-in did not complete."}</div>
      ) : (
        <div className="mcp-signin-status">
          <Loader2 className="spin" size={18} />
          <span>Waiting for the sign-in to finish…</span>
        </div>
      )}
      <div className="dialog-actions">
        <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Close</button>
        {status?.authorizationUrl ? (
          <button className="btn btn-secondary" onClick={onOpen} disabled={busy}>Open browser again</button>
        ) : null}
        {failed ? <button className="btn btn-primary" onClick={onRetry} disabled={busy}>Try again</button> : null}
      </div>
    </Modal>
  );
}

export function McpSettings({
  onToast,
  focusName,
}: {
  onToast: Notify;
  focusName?: string | null;
}) {
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [configuring, setConfiguring] = useState<McpServerView | null>(null);
  const [signingIn, setSigningIn] = useState<{ server: McpServerView; status: McpSignInStatus | null; flowId: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [probe, setProbe] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [highlight, setHighlight] = useState<string | null>(focusName ?? null);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const result = await api.mcps();
      setServers(result.mcps);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(true), 5_000);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => setHighlight(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [highlight]);

  useEffect(() => {
    if (!signingIn) return;
    const flowId = signingIn.flowId;
    const tick = async () => {
      try {
        const result = await api.mcpSignInStatus(flowId);
        setSigningIn((current) => current?.flowId === flowId ? { ...current, status: result.status } : current);
        if (result.status.phase === "succeeded") {
          setSigningIn(null);
          setBusy(null);
          await load(true);
          onToast(`${signingIn.server.title ?? signingIn.server.name} connected.`, "success");
        } else if (result.status.phase === "failed" || result.status.phase === "cancelled") {
          setBusy(null);
        }
      } catch (cause) {
        setBusy(null);
        setDialogError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    const timer = window.setInterval(() => void tick(), 1_500);
    return () => window.clearInterval(timer);
  }, [signingIn, load, onToast]);

  const startSignIn = async (server: McpServerView) => {
    setBusy(server.name);
    setDialogError(null);
    try {
      const result = await api.startMcpSignIn(server.name);
      if (result.status.authorizationUrl) openLink(result.status.authorizationUrl);
      setConfiguring(null);
      setSigningIn({ server, status: result.status, flowId: result.status.flowId });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setDialogError(message);
      onToast(message, "error");
      setBusy(null);
    }
  };

  const configure = async (server: McpServerView, values: Record<string, string>) => {
    setBusy(server.name);
    setDialogError(null);
    try {
      const result = await api.configureMcp(server.name, values);
      setServers(result.mcps);
      setConfiguring(null);
      onToast(`${server.title ?? server.name} credentials saved.`, "success");
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const test = async (server: McpServerView) => {
    setBusy(`test:${server.name}`);
    try {
      const result = await api.testMcp(server.name);
      setProbe((current) => ({
        ...current,
        [server.name]: {
          ok: result.ok,
          text: result.ok ? `Connected · ${result.tools?.length ?? 0} tools` : result.error ?? "Could not connect",
        },
      }));
      if (result.ok) onToast(`${server.name}: ${result.tools?.length ?? 0} tools available.`, "success");
      else onToast(`${server.name}: ${result.error ?? "Could not connect"}`, "error");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setProbe((current) => ({ ...current, [server.name]: { ok: false, text: message } }));
      onToast(message, "error");
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (server: McpServerView) => {
    setBusy(`toggle:${server.name}`);
    try {
      const result = await api.setMcpEnabled(server.name, !server.enabled);
      setServers(result.mcps);
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setBusy(null);
    }
  };

  const sorted = useMemo(() => {
    if (!servers) return [];
    return [...servers].sort((left, right) => {
      if (left.configured !== right.configured) return left.configured ? 1 : -1;
      if (highlight === left.name) return -1;
      if (highlight === right.name) return 1;
      return left.name.localeCompare(right.name);
    });
  }, [servers, highlight]);
  const unconfigured = sorted.filter((server) => !server.configured);
  const configured = sorted.filter((server) => server.configured);

  return (
    <section className="mcp-settings">
      <div className="mcp-settings-head">
        <div>
          <h2>MCP servers</h2>
          <p>MCP servers run outside environments and are linked only to the environments whose templates name them.</p>
        </div>
        <button className="icon-btn" onClick={() => void load()} aria-label="Refresh MCP servers"><RefreshCw size={15} className={loading ? "spin" : undefined} /></button>
      </div>
      {error ? <div className="inline-error" role="alert">{error}</div> : null}
      {loading && !servers ? <div className="mcp-loading"><Loader2 className="spin" size={17} /> Loading MCP servers…</div> : null}
      {unconfigured.length ? (
        <div className="mcp-group">
          <h3 className="mcp-group-title warning-title"><AlertTriangle size={14} /> Needs setup <span>{unconfigured.length}</span></h3>
          {unconfigured.map((server) => <McpRow key={server.name} server={server} probe={probe[server.name]} busy={busy} onConnect={() => { setDialogError(null); setConfiguring(server); }} onSignIn={() => { void startSignIn(server); }} onTest={() => void test(server)} onToggle={() => void toggle(server)} highlight={highlight === server.name} />)}
        </div>
      ) : null}
      {configured.length ? (
        <div className="mcp-group">
          <h3 className="mcp-group-title"><CheckCircle2 size={14} /> Configured <span>{configured.length}</span></h3>
          {configured.map((server) => <McpRow key={server.name} server={server} probe={probe[server.name]} busy={busy} onConnect={() => { setDialogError(null); setConfiguring(server); }} onSignIn={() => { void startSignIn(server); }} onTest={() => void test(server)} onToggle={() => void toggle(server)} highlight={highlight === server.name} />)}
        </div>
      ) : null}
      {servers && servers.length === 0 ? (
        <div className="mcp-empty"><PlugZap size={22} /><strong>No MCP servers yet</strong><span>Install an environment whose template includes an MCP section.</span></div>
      ) : null}

      {configuring ? (
        <McpConfigureDialog
          server={configuring}
          busy={busy === configuring.name || busy === `test:${configuring.name}`}
          error={dialogError}
          onClose={() => { if (!busy) { setConfiguring(null); setDialogError(null); } }}
          onSubmit={(values) => void configure(configuring, values)}
          onSignIn={() => { void startSignIn(configuring); }}
        />
      ) : null}
      {signingIn ? (
        <McpSignInDialog
          server={signingIn.server}
          status={signingIn.status}
          busy={busy === signingIn.server.name}
          onClose={() => { void api.cancelMcpSignIn(signingIn.flowId).catch(() => undefined); setSigningIn(null); setBusy(null); }}
          onRetry={() => { void startSignIn(signingIn.server); }}
          onOpen={() => { if (signingIn.status?.authorizationUrl) openLink(signingIn.status.authorizationUrl); }}
        />
      ) : null}
    </section>
  );
}

function McpRow({
  server,
  probe,
  busy,
  onConnect,
  onSignIn,
  onTest,
  onToggle,
  highlight,
}: {
  server: McpServerView;
  probe?: { ok: boolean; text: string };
  busy: string | null;
  onConnect: () => void;
  onSignIn: () => void;
  onTest: () => void;
  onToggle: () => void;
  highlight: boolean;
}) {
  return (
    <div className={`mcp-row${server.configured ? "" : " needs-setup"}${highlight ? " highlight" : ""}`}>
      <span className={`mcp-status-dot${server.configured ? " ready" : ""}`} />
      <div className="mcp-main">
        <div className="mcp-name-line">
          <strong>{server.title ?? server.name}</strong>
          <span className="mcp-transport">{server.transport === "http" ? "HTTP" : "stdio"}</span>
          {!server.enabled ? <span className="tag">disabled</span> : null}
        </div>
        <div className="mcp-description">{server.description ?? server.command ?? server.url ?? server.name}</div>
        <div className="mcp-meta">
          {server.needs.length ? <span className="mcp-needs"><AlertTriangle size={11} /> {server.needs.join(", ")}</span> : null}
          {server.linkedEnvs.length ? <span>Used by {server.linkedEnvs.join(", ")}</span> : <span>Not linked to an environment</span>}
          {probe ? <span className={probe.ok ? "mcp-probe-ok" : "mcp-probe-error"}>{probe.text}</span> : null}
        </div>
      </div>
      <div className="mcp-actions">
        {!server.configured ? (
          <button className="btn btn-small btn-primary" onClick={server.authType === "oauth" ? onSignIn : onConnect}>
            <LogIn size={13} /> Connect
          </button>
        ) : (
          <>
            <button className="btn btn-small btn-secondary" onClick={onTest} disabled={busy === `test:${server.name}`}>
              {busy === `test:${server.name}` ? <Loader2 className="spin" size={13} /> : <PlugZap size={13} />} Test
            </button>
            {server.authType === "oauth" || server.envKeys.length || server.headerKeys.length ? (
              <button className="btn btn-small btn-secondary" onClick={server.authType === "oauth" ? onSignIn : onConnect}>
                {server.authType === "oauth" ? "Reconnect" : "Configure"}
              </button>
            ) : null}
            <button className="btn btn-small btn-secondary" onClick={onToggle} disabled={busy === `toggle:${server.name}`}>
              {server.enabled ? "Disable" : "Enable"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
