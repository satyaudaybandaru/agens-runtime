import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ArrowUpCircle, CheckCircle2, CircleStop, FileUp, GitBranch, Loader2, Minus, Plus, RefreshCw, X } from "lucide-react";

import { api } from "../api";
import { useLiveFrame } from "../hooks";
import type { EnvironmentUpdateView, EnvUpdateResult, InstallJob } from "../types";

export function Modal({
  children,
  onClose,
  className = "",
  labelledBy,
  nonBlocking = false,
  closeOnBackdrop = true,
}: {
  children: ReactNode;
  onClose: () => void;
  className?: string;
  labelledBy?: string;
  /** Show the panel over the page without dimming it or capturing clicks. */
  nonBlocking?: boolean;
  /** Let the visible close control be the only pointer dismissal. */
  closeOnBackdrop?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  // The callback is kept in a ref on purpose: dialogs re-render on every poll and
  // keystroke, and an effect that depended on `onClose` would re-focus the panel
  // every few seconds, pulling the cursor out of whatever input is being typed in.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    const previous = document.activeElement as HTMLElement | null;
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      previous?.focus?.();
    };
  }, []);

  return createPortal(
    <div
      className={nonBlocking ? "modal-layer passive" : "modal-backdrop"}
      onMouseDown={nonBlocking || !closeOnBackdrop ? undefined : (event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={panel}
        className={`dialog ${className}`}
        role="dialog"
        aria-modal={!nonBlocking}
        aria-labelledby={labelledBy}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function StopDialog({
  open,
  name,
  agentName,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  name: string;
  agentName: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!open) return null;
  const agent = agentName?.trim() || null;
  return (
    <Modal onClose={busy ? () => undefined : onCancel} className="stop-dialog" labelledBy="stop-title">
      <div className="dialog-heading">
        <span className={`dialog-icon${agent ? " warning" : ""}`}>
          {agent ? <AlertTriangle size={20} /> : <CircleStop size={20} />}
        </span>
        <div>
          <h2 id="stop-title">{agent ? "Agent is working" : "Stop environment?"}</h2>
        </div>
        <button className="dialog-close" onClick={onCancel} aria-label="Close" disabled={busy}>
          <X size={15} />
        </button>
      </div>
      <p className="dialog-copy">
        {agent ? (
          <>
            <strong>{agent}</strong> is currently working in <strong>“{name}”</strong>. Stopping will disconnect it and
            notify the agent. Do you still want to stop?
          </>
        ) : (
          <>Stop <strong>“{name}”</strong>? Its persistent workspace is kept.</>
        )}
      </p>
      <div className="dialog-actions">
        <button className="btn btn-secondary" onClick={onCancel} disabled={busy}>Cancel</button>
        <button className="btn btn-primary" onClick={onConfirm} disabled={busy}>
          {busy ? <Loader2 className="spin" size={14} /> : <CircleStop size={14} />}
          {agent ? "Stop anyway" : "Stop"}
        </button>
      </div>
    </Modal>
  );
}

export function DeleteDialog({
  open,
  name,
  busy,
  running,
  agentName,
  deleteStorage,
  onDeleteStorageChange,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  name: string;
  busy: boolean;
  running: boolean;
  agentName: string | null;
  deleteStorage: boolean;
  onDeleteStorageChange: (value: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!open) return null;
  const agent = agentName?.trim() || null;
  return (
    <Modal onClose={busy ? () => undefined : onCancel} className="delete-dialog" labelledBy="delete-title" nonBlocking>
      <div className="dialog-heading">
        <span className="dialog-icon danger"><AlertTriangle size={20} /></span>
        <div>
          <h2 id="delete-title">{running ? "Delete running environment?" : "Delete Environment?"}</h2>
        </div>
        <button className="dialog-close" onClick={onCancel} aria-label="Close" disabled={busy}>
          <X size={15} />
        </button>
      </div>
      <p className="dialog-copy">
        {running ? (
          <>
            <strong>“{name}”</strong> is currently running{agent ? <> and <strong>{agent}</strong> is working inside it</> : null}.
            agens will stop the environment first, then delete it.
          </>
        ) : (
          <>Are you sure you want to delete <strong>“{name}”</strong>? This removes the environment configuration and skills.</>
        )}
      </p>
      <label className={`storage-option${deleteStorage ? " selected" : ""}`}>
        <input
          type="checkbox"
          checked={deleteStorage}
          disabled={busy}
          onChange={(event) => onDeleteStorageChange(event.target.checked)}
        />
        <span>
          <strong>Delete persistent storage</strong>
          <small>
            {deleteStorage
              ? "Workspace files and disk data will be permanently removed."
              : "Workspace files and disk data will be kept for a future install."}
          </small>
        </span>
      </label>
      <div className="dialog-actions">
        <button className="btn btn-secondary" onClick={onCancel} disabled={busy}>Cancel</button>
        <button className={`btn ${deleteStorage ? "btn-danger" : "btn-primary"}`} onClick={onConfirm} disabled={busy}>
          {busy ? <Loader2 className="spin" size={14} /> : null}
          {running ? "Stop & Delete" : "Delete"}
        </button>
      </div>
    </Modal>
  );
}

export function UploadEnvDialog({
  open,
  name,
  onClose,
  onUploaded,
}: {
  open: boolean;
  name: string;
  onClose: () => void;
  onUploaded: (result: { appliesOnNextStart: boolean; result: EnvUpdateResult }) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [content, setContent] = useState("");
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<{ file: string; total: number; disclosure: number; nonDisclosure: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setFile(null);
    setContent("");
    setReplace(false);
    setError(null);
    setSummary(null);
    api.envFile(name)
      .then((result) => setSummary({
        file: result.file,
        total: result.total,
        disclosure: result.disclosure.length,
        nonDisclosure: result.nonDisclosure.length,
      }))
      .catch(() => undefined);
  }, [open, name]);

  if (!open) return null;

  const choose = async (selected: File | null) => {
    setFile(selected);
    setError(null);
    if (!selected) {
      setContent("");
      return;
    }
    if (selected.size > 1024 * 1024) {
      setError("The env file is larger than 1 MB.");
      setContent("");
      return;
    }
    try {
      setContent(await selected.text());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setContent("");
    }
  };

  const upload = async (event: FormEvent) => {
    event.preventDefault();
    if (!content.trim() || busy) {
      setError("Choose a .env file first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.updateEnvFile(name, content, { replace });
      onUploaded(result);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={busy ? () => undefined : onClose} className="env-upload-dialog" labelledBy="env-upload-title">
      <form onSubmit={(event) => void upload(event)}>
        <div className="dialog-heading">
          <span className="dialog-icon"><FileUp size={19} /></span>
          <div>
            <h2 id="env-upload-title">Upload env file</h2>
            <p className="dialog-subtitle">{name} · {summary ? `${summary.file} · ${summary.total} variable${summary.total === 1 ? "" : "s"}` : "Loading current variables…"}</p>
          </div>
          <button type="button" className="dialog-close" onClick={onClose} aria-label="Close" disabled={busy}>
            <X size={15} />
          </button>
        </div>
        <p className="dialog-copy">
          Upload a <code>.env</code> file to merge variables into this environment. Non-empty values win;
          empty values keep the existing value. Plain keys are hidden from the agent; use{" "}
          <code># [disclosure]</code> / <code># [non-disclosure]</code> sections to control visibility.
          The new values are applied on the next start.
        </p>
        {summary ? (
          <p className="dialog-copy small muted">
            Currently {summary.disclosure} agent-visible and {summary.nonDisclosure} hidden variable{summary.nonDisclosure === 1 ? "" : "s"}.
          </p>
        ) : null}
        <div className="env-upload-picker">
          <input
            ref={input}
            type="file"
            accept=".env,text/plain"
            onChange={(event) => void choose(event.target.files?.[0] ?? null)}
            hidden
          />
          <button type="button" className="btn btn-secondary" onClick={() => input.current?.click()} disabled={busy}>
            <FileUp size={14} /> Choose .env file
          </button>
          <span className="env-upload-name">{file ? file.name : "No file selected"}</span>
        </div>
        <label className={`storage-option${replace ? " selected" : ""}`}>
          <input type="checkbox" checked={replace} disabled={busy} onChange={(event) => setReplace(event.target.checked)} />
          <span>
            <strong>Replace the installed env file</strong>
            <small>Use the upload as the full env file instead of merging. Manifest defaults may still apply.</small>
          </span>
        </label>
        {error ? <div className="inline-error" role="alert">{error}</div> : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !content.trim()}>
            {busy ? <Loader2 className="spin" size={14} /> : <FileUp size={14} />} Upload env file
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Starts the freshly installed environment once this view is visible, then shows
 * the same live frames the viewer uses. Mounted only while the completed install
 * window is open, so a minimized job does not start a container in the background.
 */
function InstallLivePreview({ name }: { name: string }) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const frame = useLiveFrame(sessionId, Boolean(sessionId));

  useEffect(() => {
    let alive = true;
    setError(null);
    api.start(name)
      .then((result) => { if (alive) setSessionId(result.session.id); })
      .catch((cause) => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { alive = false; };
  }, [name]);

  return (
    <div className="install-live">
      {frame.src ? (
        <img src={frame.src} alt={`Live desktop of ${name}`} />
      ) : (
        <div className="install-live-placeholder">
          {error ?? (sessionId ? "Waiting for the first frame…" : "Starting the environment…")}
        </div>
      )}
      {frame.error && !frame.src ? <div className="install-live-note">{frame.error}</div> : null}
    </div>
  );
}

export function AddEnvironmentDialog({
  open,
  busy,
  error,
  job,
  minimized,
  onClose,
  onMinimize,
  onInstall,
  onRetry,
  onOpenEnvironment,
  onDismiss,
}: {
  open: boolean;
  busy: boolean;
  error: string | null;
  job: InstallJob | null;
  minimized: boolean;
  onClose: () => void;
  onMinimize: () => void;
  onInstall: (input: { source: string; remote: boolean; template: string; ref: string }) => void;
  onRetry: () => void;
  onOpenEnvironment: (name: string) => void;
  onDismiss: () => void;
}) {
  const [source, setSource] = useState("");
  const [remote, setRemote] = useState(false);
  const [template, setTemplate] = useState("");
  const [ref, setRef] = useState("");
  const [clock, setClock] = useState(Date.now());
  const logRef = useRef<HTMLOListElement>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    if (!open) {
      setSource("");
      setRemote(false);
      setTemplate("");
      setRef("");
    }
  }, [open]);

  useEffect(() => {
    if (!job || job.phase !== "running") return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [job?.id, job?.phase]);

  useEffect(() => {
    stickToBottom.current = true;
  }, [job?.id, minimized]);

  useEffect(() => {
    if (!stickToBottom.current) return;
    const frame = window.requestAnimationFrame(() => {
      const element = logRef.current;
      if (!element || !stickToBottom.current) return;
      element.scrollTop = element.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [job?.lines.length, minimized]);

  if (!open || minimized) return null;

  if (job && job.phase === "running") {
    const elapsed = formatElapsed(clock - job.startedAt);
    return (
      <Modal onClose={onMinimize} className="add-dialog install-dialog" labelledBy="install-title">
        <div className="dialog-heading">
          <span className="dialog-icon"><Loader2 className="spin" size={20} /></span>
          <div>
            <h2 id="install-title">Installing</h2>
            <p className="dialog-subtitle">{job.source}</p>
          </div>
          <button className="dialog-close" onClick={onMinimize} aria-label="Minimize">
            <Minus size={15} />
          </button>
        </div>
        <div className="install-progress">
          <div className="install-phase" role="status" aria-live="polite">
            <Loader2 className="spin" size={13} />
            <span className="install-phase-text">{job.message}</span>
            <span className="install-elapsed">{elapsed}</span>
          </div>
          <div className="progress-track"><div className="progress-fill" /></div>
          <ol
            className="install-lines"
            ref={logRef}
            aria-label="Install log"
            onScroll={() => {
              const element = logRef.current;
              if (!element) return;
              stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
            }}
          >
            {job.lines.slice(-80).map((line, index) => {
              const tone = /(failed|failure|error|could not|timed out)/i.test(line.message)
                ? " is-error"
                : line.message.startsWith("Image ·") ? " is-image"
                  : line.message.startsWith("Skills ·") ? " is-skills"
                    : "";
              return <li key={`${line.at}-${index}`} className={`install-line${tone}`}>{line.message}</li>;
            })}
          </ol>
        </div>
        <div className="dialog-actions">
          <span className="install-hint">You can keep using agens; this window stays in the corner.</span>
          <button type="button" className="btn btn-secondary" onClick={onMinimize}>
            <Minus size={14} /> Minimize
          </button>
        </div>
      </Modal>
    );
  }

  if (job && job.phase === "done" && job.environment) {
    const done = job.environment;
    return (
      <Modal onClose={onDismiss} className="add-dialog install-dialog" labelledBy="install-title">
        <div className="dialog-heading">
          <span className="dialog-icon ok"><CheckCircle2 size={20} /></span>
          <div>
            <h2 id="install-title">Installed</h2>
            <p className="dialog-subtitle">{done.title ?? done.name} · completed in {formatElapsed(job.updatedAt - job.startedAt)}</p>
          </div>
          <button className="dialog-close" onClick={onDismiss} aria-label="Close"><X size={15} /></button>
        </div>
        <dl className="install-summary">
          <div><dt>Name</dt><dd>{done.name}</dd></div>
          <div><dt>Version</dt><dd>{done.version}</dd></div>
          <div><dt>Image</dt><dd className="mono">{done.image}</dd></div>
          <div><dt>Desktop</dt><dd>{done.desktop ? "yes" : "headless"}</dd></div>
          <div><dt>Skills</dt><dd>{done.skills}</dd></div>
          <div><dt>Workflows</dt><dd>{done.workflows}</dd></div>
        </dl>
        {done.desktop ? <InstallLivePreview name={done.name} /> : (
          <p className="install-hint">This environment is headless. Open it to see its status and tools.</p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onDismiss}>Done</button>
          <button type="button" className="btn btn-primary" onClick={() => onOpenEnvironment(done.name)}>
            Open environment
          </button>
        </div>
      </Modal>
    );
  }

  if (job && job.phase === "error") {
    return (
      <Modal onClose={onDismiss} className="add-dialog install-dialog" labelledBy="install-title">
        <div className="dialog-heading">
          <span className="dialog-icon bad"><AlertTriangle size={20} /></span>
          <div>
            <h2 id="install-title">Install failed</h2>
            <p className="dialog-subtitle">{job.source}</p>
          </div>
          <button className="dialog-close" onClick={onDismiss} aria-label="Close"><X size={15} /></button>
        </div>
        <div className="form-error" role="alert">{job.error ?? "The install did not finish."}</div>
        {job.lines.length ? (
          <ol className="install-lines">
            {job.lines.slice(-40).map((line, index) => <li key={`${line.at}-${index}`} className="install-line">{line.message}</li>)}
          </ol>
        ) : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onDismiss}>Back</button>
          <button type="button" className="btn btn-primary" onClick={onRetry}>Retry install</button>
        </div>
      </Modal>
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!source.trim() || busy) return;
    onInstall({ source: source.trim(), remote, template: template.trim(), ref: ref.trim() });
  };

  return (
    <Modal onClose={busy ? () => undefined : onClose} className="add-dialog" labelledBy="add-title">
      <div className="dialog-heading">
        <span className="dialog-icon"><Plus size={20} /></span>
        <div>
          <h2 id="add-title">Add Environment</h2>
          <p className="dialog-subtitle">Install a local template, archive, image, or GitHub repository.</p>
        </div>
        <button className="dialog-close" onClick={onClose} aria-label="Close" disabled={busy}>
          <X size={15} />
        </button>
      </div>
      <form onSubmit={submit} className="dialog-form">
        <label className="field">
          <span>Source</span>
          <input
            autoFocus
            value={source}
            onChange={(event) => setSource(event.target.value)}
            placeholder="./template.agens  ·  owner/repo  ·  docker.io/image:tag"
            spellCheck={false}
          />
        </label>
        <label className="check-row">
          <input type="checkbox" checked={remote} onChange={(event) => setRemote(event.target.checked)} />
          <GitBranch size={14} />
          <span>Clone as a GitHub repository</span>
        </label>
        <div className="form-grid">
          <label className="field">
            <span>Template name or path</span>
            <input value={template} onChange={(event) => setTemplate(event.target.value)} placeholder="my-environment" spellCheck={false} />
          </label>
          <label className="field">
            <span>Git ref</span>
            <input value={ref} onChange={(event) => setRef(event.target.value)} placeholder="main" spellCheck={false} />
          </label>
        </div>
        {error ? <div className="form-error" role="alert">{error}</div> : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !source.trim()}>
            {busy ? <Loader2 className="spin" size={14} /> : <Plus size={14} />}
            Install
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function UpdateDialog({
  open,
  name,
  update,
  busy,
  checking,
  error,
  onCheck,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  name: string;
  update?: EnvironmentUpdateView;
  busy: boolean;
  checking: boolean;
  error: string | null;
  onCheck: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (!open) return null;
  const current = update?.currentVersion ?? "?";
  const version = update?.remoteVersion && update.remoteVersion !== current
    ? `v${current} → v${update.remoteVersion}`
    : `v${current}`;
  return (
    <Modal onClose={busy ? () => undefined : onCancel} className="update-dialog" labelledBy="update-title">
      <div className="dialog-heading">
        <span className="dialog-icon"><ArrowUpCircle size={20} /></span>
        <div>
          <h2 id="update-title">Update “{name}”?</h2>
          <p className="dialog-subtitle">{version} · {update?.kind ?? "unknown"} · {update?.source ?? ""}</p>
        </div>
        <button className="dialog-close" onClick={onCancel} aria-label="Close" disabled={busy}>
          <X size={15} />
        </button>
      </div>
      <p className="dialog-copy">
        agens replaces the template, skill files, and workflow files from the source, links any new MCP servers, and
        unlinks removed ones for this environment only. The container is recreated when its settings changed.
        Your persistent workspace and stored credentials are kept. A running environment is restarted.
      </p>
      {update?.summary?.length ? (
        <ul className="update-summary">
          {update.summary.map((line) => <li key={line}>{line}</li>)}
        </ul>
      ) : (
        <p className="dialog-copy muted">Run “Check changes” to list exactly what the source changed.</p>
      )}
      {update?.note ? <p className="dialog-copy small muted">{update.note}</p> : null}
      {update?.error ? <div className="form-error" role="alert">{update.error}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}
      <div className="dialog-actions">
        <button className="btn btn-secondary" onClick={onCheck} disabled={busy || checking}>
          {checking ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />} Check changes
        </button>
        <button className="btn btn-secondary" onClick={onCancel} disabled={busy}>Cancel</button>
        <button className="btn btn-primary" onClick={onConfirm} disabled={busy}>
          {busy ? <Loader2 className="spin" size={14} /> : <ArrowUpCircle size={14} />} Update now
        </button>
      </div>
    </Modal>
  );
}

export function SkillDialog({
  open,
  path,
  content,
  loading,
  error,
  onClose,
}: {
  open: boolean;
  path: string;
  content: string;
  loading: boolean;
  error: string | null;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <Modal onClose={onClose} className="skill-dialog" labelledBy="skill-title">
      <div className="dialog-heading">
        <div>
          <h2 id="skill-title">{path || "Skill"}</h2>
          <p className="dialog-subtitle">Environment skill</p>
        </div>
        <button className="dialog-close" onClick={onClose} aria-label="Close">
          <X size={15} />
        </button>
      </div>
      {loading ? (
        <div className="skill-loading"><Loader2 className="spin" size={16} /> Loading skill…</div>
      ) : error ? (
        <div className="form-error" role="alert">{error}</div>
      ) : (
        <pre className="skill-content">{content}</pre>
      )}
      <div className="dialog-actions">
        <button className="btn btn-secondary" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}
