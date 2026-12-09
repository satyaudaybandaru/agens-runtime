import { AlertTriangle, CheckCircle2, Download, Loader2, RefreshCw, X } from "lucide-react";

import type { AppUpdateController } from "../hooks";

function when(at: number | undefined): string {
  if (!at) return "never";
  try {
    return new Date(at).toLocaleString();
  } catch {
    return "unknown";
  }
}

function commitLabel(commit: string | undefined): string {
  return commit ? commit.slice(0, 10) : "unknown";
}

function phaseLabel(controller: AppUpdateController): { tone: "busy" | "done" | "error" | "available"; title: string; detail: string } | null {
  const { status, job, available } = controller;
  const check = status?.check;
  if (job && (job.phase === "preparing" || job.phase === "pulling" || job.phase === "installing")) {
    return { tone: "busy", title: job.message, detail: job.lines.at(-1)?.message ?? `Updating from ${commitLabel(job.fromCommit)}…` };
  }
  if (job?.phase === "error") {
    return {
      tone: "error",
      title: job.manual ? "Close agens to finish the update" : "The agens update failed",
      detail: job.error ?? job.message,
    };
  }
  if (job?.phase === "done") {
    return {
      tone: "done",
      title: job.fake ? "Update preview complete" : "agens was updated",
      detail: job.requiresRestart
        ? `Restart agens to use ${commitLabel(job.toCommit)}${job.toVersion !== job.fromVersion ? ` (v${job.toVersion})` : ""}.`
        : job.message,
    };
  }
  if (controller.error && controller.bannerOpen) {
    return { tone: "error", title: "Could not start the update", detail: controller.error };
  }
  if (available && check) {
    return {
      tone: "available",
      title: "A new agens build is available",
      detail: `${commitLabel(check.currentCommit)} → ${commitLabel(check.remoteCommit)}${check.remoteVersion ? ` · v${check.remoteVersion}` : ""}`,
    };
  }
  return null;
}

export function AppUpdateBanner({ controller }: { controller: AppUpdateController }) {
  const state = phaseLabel(controller);
  if (!state) return null;
  const { status, job, busy, checking, bannerOpen } = controller;
  const dismissed = Boolean(status?.dismissed);
  if (state.tone === "available" && dismissed && !bannerOpen) return null;
  if (state.tone === "error" && job?.manual && !bannerOpen) return null;

  const lines = job?.lines.slice(-4) ?? [];
  const showLines = state.tone === "busy" || state.tone === "error";
  return (
    <aside className={`app-update-banner tone-${state.tone}`} role="status" aria-live="polite">
      <span className="app-update-icon" aria-hidden="true">
        {state.tone === "busy" ? <Loader2 className="spin" size={18} /> : null}
        {state.tone === "done" ? <CheckCircle2 size={18} /> : null}
        {state.tone === "error" ? <AlertTriangle size={18} /> : null}
        {state.tone === "available" ? <Download size={18} /> : null}
      </span>
      <div className="app-update-copy">
        <strong>{state.title}</strong>
        <span>{state.detail}</span>
        {state.tone === "available" && status?.check?.note ? <small>{status.check.note}</small> : null}
        {showLines && lines.length ? (
          <div className="app-update-log">
            {lines.map((line) => <code key={`${line.at}-${line.message}`}>{line.message}</code>)}
          </div>
        ) : null}
      </div>
      <div className="app-update-actions">
        {state.tone === "available" ? (
          <button className="btn btn-primary btn-small" onClick={() => void controller.apply()}>
            Update now
          </button>
        ) : null}
        {state.tone === "done" && job?.requiresRestart ? (
          controller.canRestart ? (
            <button className="btn btn-primary btn-small" onClick={() => void controller.restart()}>
              Restart agens
            </button>
          ) : (
            <button className="btn btn-secondary btn-small" onClick={() => void controller.dismiss()}>
              Got it
            </button>
          )
        ) : null}
        {state.tone === "error" && !job?.manual ? (
          <button className="btn btn-secondary btn-small" onClick={() => void controller.apply()}>
            Retry
          </button>
        ) : null}
        {state.tone === "error" && job?.manual ? (
          <button className="btn btn-secondary btn-small" onClick={() => void controller.dismiss()}>
            Got it
          </button>
        ) : null}
        {state.tone === "done" && !job?.requiresRestart ? (
          <button className="btn btn-secondary btn-small" onClick={() => void controller.dismiss()}>
            Got it
          </button>
        ) : null}
        {!busy && state.tone !== "done" ? (
          <button className="btn btn-secondary btn-small" onClick={() => void controller.dismiss()} disabled={checking}>
            Later
          </button>
        ) : null}
      </div>
      {!busy ? (
        <button className="app-update-close" aria-label="Close update notice" onClick={() => void controller.dismiss()}>
          <X size={15} />
        </button>
      ) : null}
    </aside>
  );
}

export function AppUpdateCard({ controller }: { controller: AppUpdateController }) {
  const { status, job, checking, busy, available, error } = controller;
  const check = status?.check;
  const current = status?.current;
  const tone = job?.phase === "error" || check?.error || error
    ? "error"
    : busy
      ? "busy"
      : available
        ? "available"
        : "current";
  const label = tone === "error"
    ? job?.manual ? "Restart required" : "Could not check"
    : busy
      ? "Updating…"
      : available
        ? "Update available"
        : check
          ? "Up to date"
          : "Not checked";
  const detail = error
    ?? job?.error
    ?? check?.error
    ?? (available
      ? `New commit ${commitLabel(check?.remoteCommit)} is ready to install.`
      : check?.note ?? "Check on demand without restarting anything.");

  return (
    <div className="settings-grid app-update-settings">
      <div className="settings-card settings-card-wide app-update-card">
        <Download size={18} />
        <div>
          <div className="app-update-card-heading">
            <strong>Application updates</strong>
            <span className={`app-update-badge tone-${tone}`}>{label}</span>
          </div>
          <span>
            {current
              ? `agens ${current.version}${current.commit ? ` · ${commitLabel(current.commit)}` : ""}${current.branch ? ` · ${current.branch}` : ""}`
              : "Loading the current build…"}
          </span>
          <span className="app-update-meta">
            {status ? `${status.settings.directory}${status.settings.ref ? ` · ${status.settings.ref}` : ""}` : "—"}
          </span>
          <span className="app-update-meta">
            Last checked {when(check?.checkedAt ?? status?.activeJob?.updatedAt)}.
          </span>
          <span className={tone === "error" ? "settings-warning" : undefined}>{detail}</span>
          <div className="settings-inline-form app-update-actions">
            <button className="btn btn-secondary" onClick={() => void controller.check({ force: true })} disabled={checking || busy}>
              {checking ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}
              {checking ? "Checking…" : "Check now"}
            </button>
            {available ? (
              <button className="btn btn-primary" onClick={() => void controller.apply()} disabled={busy}>
                Update now
              </button>
            ) : null}
            {job?.phase === "done" && job.requiresRestart && controller.canRestart ? (
              <button className="btn btn-primary" onClick={() => void controller.restart()}>
                Restart agens
              </button>
            ) : null}
          </div>
          {busy && job?.lines.length ? (
            <div className="app-update-log inline">
              {job.lines.slice(-3).map((line) => <code key={`${line.at}-${line.message}`}>{line.message}</code>)}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
