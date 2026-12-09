import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, HardDrive, Loader2, Settings2, Wrench } from "lucide-react";

import { api } from "./api";
import { useAppUpdate, useEnvironments } from "./hooks";
import type { EnvironmentCard, InstallJob, SessionRecord } from "./types";
import { AddEnvironmentDialog, DeleteDialog, StopDialog, UpdateDialog } from "./components/Dialogs";
import { ActivityPage } from "./components/ActivityPage";
import { AppUpdateBanner } from "./components/AppUpdateNotice";
import { EnvironmentDetail } from "./components/EnvironmentDetail";
import { EnvironmentList } from "./components/EnvironmentList";
import { NotificationCenter } from "./components/NotificationCenter";
import { SettingsPage } from "./components/SettingsPage";
import { Sidebar, type NavPage } from "./components/Sidebar";
import { isRunning } from "./components/StatusPill";
import { TitleBar } from "./components/TitleBar";
import { ToastStack, TOAST_DEFAULT_MS, type ToastMessage } from "./components/Toast";
import { ViewerPage } from "./components/ViewerPage";

const TerminalPage = lazy(() => import("./components/TerminalPage").then((module) => ({ default: module.TerminalPage })));

type Route =
  | { page: "environments" }
  | { page: "running" }
  | { page: "storage" }
  | { page: "activity" }
  | { page: "settings" }
  | { page: "detail"; envName: string }
  | { page: "viewer"; sessionId: string }
  | { page: "terminal"; sessionId: string };

function parseRoute(): Route {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [first, second] = raw.split("/").filter(Boolean);
  if (first === "viewer" && second) return { page: "viewer", sessionId: decodeURIComponent(second) };
  if (first === "terminal" && second) return { page: "terminal", sessionId: decodeURIComponent(second) };
  if (first === "env" && second) return { page: "detail", envName: decodeURIComponent(second) };
  if (first === "running") return { page: "running" };
  if (first === "storage") return { page: "storage" };
  if (first === "activity") return { page: "activity" };
  if (first === "settings") return { page: "settings" };
  return { page: "environments" };
}

function navigate(path: string): void {
  const next = path.startsWith("#") ? path : `#${path.startsWith("/") ? path : `/${path}`}`;
  if (window.location.hash === next) return;
  window.location.hash = next;
}

export default function App() {
  const [route, setRoute] = useState<Route>(parseRoute);
  const { environments, sessions, byEnv, health, loading, error, refresh } = useEnvironments(
    true,
    route.page === "viewer" || route.page === "terminal",
  );
  const appUpdate = useAppUpdate();
  const [deleteName, setDeleteName] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteStorage, setDeleteStorage] = useState(false);
  const [stopTarget, setStopTarget] = useState<{ name: string; agentName: string | null } | null>(null);
  const [stopBusy, setStopBusy] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [installJob, setInstallJob] = useState<InstallJob | null>(null);
  const [addMinimized, setAddMinimized] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [startingEnvs, setStartingEnvs] = useState<Set<string>>(new Set());
  const startingRef = useRef<Set<string>>(new Set());
  const [updatingEnvs, setUpdatingEnvs] = useState<Set<string>>(new Set());
  const updatingRef = useRef<Set<string>>(new Set());
  const [updateTarget, setUpdateTarget] = useState<string | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [detailRevision, setDetailRevision] = useState(0);

  useEffect(() => {
    const onChange = () => setRoute(parseRoute());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);

  const notify = useCallback((text: string, tone: ToastMessage["tone"] = "info", durationMs = TOAST_DEFAULT_MS) => {
    const id = Date.now() + Math.random();
    setToasts((current) => [...current, { id, text, tone }]);
    window.setTimeout(() => setToasts((current) => current.filter((toast) => toast.id !== id)), durationMs);
  }, []);

  const activeNav: NavPage = route.page === "detail" || route.page === "viewer" || route.page === "terminal" ? "environments" : route.page;
  const cards = useMemo(() => new Map(environments.map((environment) => [environment.name, environment])), [environments]);
  const deleteSession = deleteName ? byEnv.get(deleteName) : undefined;
  const deleteRunning = isRunning(deleteSession);
  const deleteAgentName = deleteSession?.agentName ?? null;

  const openViewer = (sessionId: string) => {
    if (window.agens) {
      void window.agens.openViewer(sessionId);
      return;
    }
    window.open(`${window.location.pathname}#/viewer/${encodeURIComponent(sessionId)}`, "_blank", "popup,width=1200,height=820");
  };

  const openTerminal = (sessionId: string) => {
    if (window.agens) {
      void window.agens.openTerminal(sessionId);
      return;
    }
    window.open(`${window.location.pathname}#/terminal/${encodeURIComponent(sessionId)}`, "_blank", "popup,width=980,height=700");
  };

  const startEnvironment = async (name: string, mode: "connect" | "inline" = "connect") => {
    if (startingRef.current.has(name)) return;
    const origin = window.location.hash;
    startingRef.current.add(name);
    setStartingEnvs(new Set(startingRef.current));
    try {
      const result = await api.start(name);
      await refresh();
      notify("Environment started.", "success");
      if (mode !== "connect" || window.location.hash !== origin) return;
      if (cards.get(name)?.desktop === false) navigate(`/env/${encodeURIComponent(name)}`);
      else openViewer(result.session.id);
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      startingRef.current.delete(name);
      setStartingEnvs(new Set(startingRef.current));
    }
  };

  const connectEnvironment = (name: string) => {
    const session = byEnv.get(name);
    if (cards.get(name)?.desktop === false) {
      navigate(`/env/${encodeURIComponent(name)}`);
      return;
    }
    if (!session) {
      notify("Start the environment before connecting.", "info");
      return;
    }
    openViewer(session.id);
  };

  const connectSshEnvironment = (name: string) => {
    const session = byEnv.get(name);
    if (!session) {
      notify("Start the environment before opening SSH.", "info");
      return;
    }
    if (!session.sshPort) {
      notify("SSH is not ready for this session. Stop and start the environment once to create the endpoint.", "warning");
      return;
    }
    const leaseId = `ssh-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
    void api.collaborate(session.id, true, leaseId)
      .then(() => openTerminal(session.id))
      .catch((cause) => notify(cause instanceof Error ? cause.message : String(cause), "error"));
  };

  const openStorage = async (name: string) => {
    try {
      await api.openStorage(name);
      notify(`Opened persistent storage for ${name}.`, "info");
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : String(cause), "error");
    }
  };

  const requestStop = (name: string, agentName: string | null) => {
    setStopTarget({ name, agentName });
  };

  const stopEnvironment = async () => {
    if (!stopTarget || stopBusy) return;
    setStopBusy(true);
    try {
      await api.stop(stopTarget.name);
      await refresh();
      notify(
        stopTarget.agentName
          ? `${stopTarget.agentName} was notified. Environment stopped.`
          : "Environment stopped. Persistent storage was kept.",
        "success",
      );
      setStopTarget(null);
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setStopBusy(false);
    }
  };

  const requestDelete = (name: string) => {
    setDeleteStorage(false);
    setDeleteName(name);
  };

  const removeEnvironment = async () => {
    if (!deleteName || deleteBusy) return;
    setDeleteBusy(true);
    try {
      const result = await api.remove(deleteName, deleteStorage);
      if (route.page === "detail" && route.envName === deleteName) navigate("/");
      notify(`${deleteName} deleted. Persistent storage ${result.storageDeleted ? "deleted" : "kept"}.`, "success");
      setDeleteName(null);
      await refresh();
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setDeleteBusy(false);
    }
  };

  const requestUpdate = (name: string) => {
    setUpdateError(null);
    setUpdateTarget(name);
  };

  const checkUpdateFor = async (name: string) => {
    if (updateChecking) return;
    setUpdateChecking(true);
    setUpdateError(null);
    try {
      await api.checkUpdate(name, { deep: true, force: true });
      setDetailRevision((value) => value + 1);
      await refresh();
    } catch (cause) {
      setUpdateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setUpdateChecking(false);
    }
  };

  const confirmUpdate = async (name: string) => {
    if (updateBusy) return;
    setUpdateBusy(true);
    setUpdateError(null);
    updatingRef.current.add(name);
    setUpdatingEnvs(new Set(updatingRef.current));
    try {
      const { result } = await api.applyUpdate(name);
      setDetailRevision((value) => value + 1);
      await refresh();
      notify(
        result.updated
          ? result.toVersion !== result.fromVersion
            ? `${name} updated ${result.fromVersion} → ${result.toVersion}${result.restarted ? " and restarted" : ""}.`
            : `${name} updated from its source${result.restarted ? " and restarted" : ""}.`
          : `${name} was already up to date.`,
        result.updated ? "success" : "info",
      );
      setUpdateTarget(null);
    } catch (cause) {
      setUpdateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      updatingRef.current.delete(name);
      setUpdatingEnvs(new Set(updatingRef.current));
      setUpdateBusy(false);
    }
  };

  const checkAllUpdates = async () => {
    if (checkingUpdates) return;
    setCheckingUpdates(true);
    try {
      const { updates } = await api.checkAllUpdates({ force: true });
      setDetailRevision((value) => value + 1);
      await refresh();
      const available = updates.filter((update) => update.available);
      notify(
        available.length
          ? `${available.length} environment(s) have updates: ${available.map((update) => update.env).join(", ")}.`
          : "Every environment is up to date.",
        available.length ? "warning" : "success",
      );
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setCheckingUpdates(false);
    }
  };

  // Installs run as a server-side job: the POST returns as soon as the job exists,
  // and this effect follows it so the window can show what is happening, be
  // minimized, and survive a re-render of the dashboard.
  useEffect(() => {
    if (!installJob || installJob.phase !== "running") return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const result = await api.installJob(installJob.id);
        if (cancelled) return;
        setInstallJob(result.job);
        if (result.job.phase === "done") {
          await refresh();
          notify(`${result.job.environment?.name ?? "Environment"} installed.`, "success");
        } else if (result.job.phase === "error") {
          await refresh();
          notify(result.job.error ?? "Install failed.", "error");
        }
      } catch {
        // Transient; the next tick retries.
      }
    }, 800);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installJob?.id, installJob?.phase]);

  const installEnvironment = async (input: { source: string; name?: string; remote: boolean; template: string; ref: string }) => {
    if (addBusy) return;
    setAddBusy(true);
    setAddError(null);
    setAddMinimized(false);
    try {
      const result = await api.install({
        source: input.source,
        name: input.name,
        remote: input.remote,
        template: input.template || undefined,
        ref: input.ref || undefined,
      });
      setInstallJob(result.job);
      setAddOpen(true);
    } catch (cause) {
      setAddError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAddBusy(false);
    }
  };

  if (route.page === "viewer") {
    return (
      <>
        <ViewerPage sessionId={route.sessionId} onToast={notify} />
        <NotificationCenter sessions={sessions} compact />
        <ToastStack messages={toasts} onDismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))} />
      </>
    );
  }

  if (route.page === "terminal") {
    return (
      <>
        <Suspense fallback={<div className="viewer-loading">Loading terminal…</div>}>
          <TerminalPage sessionId={route.sessionId} onToast={notify} sessions={sessions} />
        </Suspense>
        <ToastStack messages={toasts} onDismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))} />
      </>
    );
  }

  const sidebar = (
    <Sidebar
      active={activeNav}
      onNavigate={(page) => navigate(page === "environments" ? "/" : `/${page}`)}
      environmentCount={environments.length}
      health={health}
    />
  );

  let content: ReactNode;
  if (route.page === "detail") {
    content = (
      <EnvironmentDetail
        envName={route.envName}
        onBack={() => navigate("/")}
        onRequestDelete={requestDelete}
        onRequestStop={requestStop}
        onOpenViewer={openViewer}
        onOpenTerminal={openTerminal}
        onOpenMcpSettings={() => navigate("/settings")}
        onRequestUpdate={requestUpdate}
        updating={updatingEnvs.has(route.envName)}
        revision={detailRevision}
        onStart={() => startEnvironment(route.envName, "inline")}
        starting={startingEnvs.has(route.envName)}
        onToast={notify}
        healthFreeBytes={health?.diskFreeBytes}
      />
    );
  } else if (route.page === "settings") {
    content = <SettingsPage onToast={notify} appUpdate={appUpdate} />;
  } else if (route.page === "activity") {
    content = <ActivityPage environments={environments} onOpen={(name) => navigate(`/env/${encodeURIComponent(name)}`)} onToast={notify} />;
  } else if (route.page === "storage") {
    content = (
      <PlaceholderPage
        page={route.page}
        environments={environments}
        sessions={sessions}
        onOpen={(name) => navigate(`/env/${encodeURIComponent(name)}`)}
        onOpenStorage={(name) => void openStorage(name)}
      />
    );
  } else {
    content = (
      <EnvironmentList
        environments={environments}
        byEnv={byEnv}
        loading={loading}
        error={error}
        initialStatus={route.page === "running" ? "running" : "all"}
        onOpen={(name) => navigate(`/env/${encodeURIComponent(name)}`)}
        onStart={startEnvironment}
        onConnect={connectEnvironment}
        onSsh={connectSshEnvironment}
        onStop={requestStop}
        startingEnvs={startingEnvs}
        onDelete={requestDelete}
        onUpdate={requestUpdate}
        updatingEnvs={updatingEnvs}
        onCheckUpdates={() => void checkAllUpdates()}
        checkingUpdates={checkingUpdates}
        onOpenMcpSettings={() => navigate("/settings")}
        onOpenProject={(env, project) => {
          void api.openProject(env, project)
            .then((result) => notify(`Opened ${project}: ${result.path}`, "info"))
            .catch((cause) => notify(cause instanceof Error ? cause.message : String(cause), "error"));
        }}
        onAdd={() => { setAddError(null); setAddOpen(true); }}
        onRefresh={() => void refresh()}
      />
    );
  }

  return (
    <div className="app-shell">
      <TitleBar
        updateAvailable={appUpdate.available && Boolean(appUpdate.status?.dismissed) && !appUpdate.bannerOpen}
        onOpenUpdate={appUpdate.reveal}
        updateHint={
          appUpdate.status?.check?.remoteCommit
            ? `Update agens to ${appUpdate.status.check.remoteCommit.slice(0, 10)}`
            : "An agens update is available"
        }
        notifications={<NotificationCenter sessions={sessions} inline />}
      />
      <AppUpdateBanner controller={appUpdate} />
      <div className="app-body">
        {sidebar}
        <main className="main-area">{content}</main>
      </div>
      <DeleteDialog
        open={deleteName !== null}
        name={deleteName ?? ""}
        busy={deleteBusy}
        running={deleteRunning}
        agentName={deleteAgentName}
        deleteStorage={deleteStorage}
        onDeleteStorageChange={setDeleteStorage}
        onCancel={() => !deleteBusy && setDeleteName(null)}
        onConfirm={() => void removeEnvironment()}
      />
      <StopDialog
        open={stopTarget !== null}
        name={stopTarget?.name ?? ""}
        agentName={stopTarget?.agentName ?? null}
        busy={stopBusy}
        onCancel={() => !stopBusy && setStopTarget(null)}
        onConfirm={() => void stopEnvironment()}
      />
      <UpdateDialog
        open={updateTarget !== null}
        name={updateTarget ?? ""}
        update={updateTarget ? cards.get(updateTarget)?.update : undefined}
        busy={updateBusy}
        checking={updateChecking}
        error={updateError}
        onCheck={() => { if (updateTarget) void checkUpdateFor(updateTarget); }}
        onConfirm={() => { if (updateTarget) void confirmUpdate(updateTarget); }}
        onCancel={() => { if (!updateBusy) setUpdateTarget(null); }}
      />
      {installJob && (!addOpen || addMinimized) ? (
        <button
          type="button"
          className={`install-dock phase-${installJob.phase}`}
          onClick={() => { setAddOpen(true); setAddMinimized(false); }}
          title="Open the install window"
        >
          {installJob.phase === "running" ? <Loader2 className="spin" size={15} /> : null}
          {installJob.phase === "done" ? <CheckCircle2 size={15} /> : null}
          {installJob.phase === "error" ? <AlertTriangle size={15} /> : null}
          <span className="install-dock-text">
            <strong>
              {installJob.phase === "running" ? "Installing " : installJob.phase === "done" ? "Installed " : "Failed "}
              {installJob.environment?.name ?? installJob.source.replace(/[\\/]+$/, "").split(/[\\/]/).pop()}
            </strong>
            <small>{installJob.phase === "done" ? "Click to see the details and live screen" : installJob.message}</small>
          </span>
        </button>
      ) : null}
      <AddEnvironmentDialog
        open={addOpen}
        busy={addBusy}
        error={addError}
        job={installJob}
        minimized={addMinimized}
        onClose={() => {
          if (addBusy) return;
          if (installJob?.phase === "running") {
            setAddMinimized(true);
            return;
          }
          setAddOpen(false);
          setAddMinimized(false);
          setInstallJob(null);
        }}
        onMinimize={() => setAddMinimized(true)}
        onInstall={(input) => void installEnvironment(input)}
        onRetry={() => {
          const request = installJob?.request;
          if (!request) return;
          void installEnvironment({
            source: request.source,
            name: request.name,
            remote: request.remote ?? false,
            template: request.template ?? "",
            ref: request.ref ?? "",
          });
        }}
        onOpenEnvironment={(name) => {
          setAddOpen(false);
          setAddMinimized(false);
          setInstallJob(null);
          navigate(`/env/${encodeURIComponent(name)}`);
        }}
        onDismiss={() => {
          setAddOpen(false);
          setAddMinimized(false);
          setInstallJob(null);
        }}
      />
      <ToastStack messages={toasts} onDismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))} />
    </div>
  );
}

function PlaceholderPage({
  page,
  environments,
  sessions,
  onOpen,
  onOpenStorage,
}: {
  page: "storage" | "settings";
  environments: EnvironmentCard[];
  sessions: SessionRecord[];
  onOpen: (name: string) => void;
  onOpenStorage?: (name: string) => void;
}) {
  const titles = {
    storage: ["Storage", "Persistent disks attached to your environments."],
    settings: ["Settings", "agens runtime configuration."],
  } as const;
  const [title, subtitle] = titles[page];

  if (page === "storage") {
    return (
      <section className="list-page">
        <header className="page-heading"><div><h1>{title}</h1><p>{subtitle}</p></div></header>
        <div className="placeholder-grid">
          {environments.map((environment) => {
            const session = sessions.find((candidate) => candidate.env === environment.name);
            return (
              <button
                key={environment.name}
                className="storage-card"
                onClick={() => (onOpenStorage ?? onOpen)(environment.name)}
              >
                <span className="storage-icon"><HardDrive size={18} /></span>
                <span className="storage-name">{environment.name}</span>
                <span className="storage-path">
                  {session?.projectRoot ?? session?.workspaceHost ?? (session ? "Docker-managed volume (not a host folder)" : "Persistent storage")}
                </span>
                <span className="storage-mode">
                  {session?.projectRoot ? "project folder" : session?.workspaceHost ? "host folder" : session ? "in-container volume" : "persistent"}
                </span>
              </button>
            );
          })}
          {environments.length === 0 ? <EmptyPlaceholder icon={<HardDrive size={24} />} text="No environments installed." /> : null}
        </div>
      </section>
    );
  }

  return (
    <section className="list-page">
      <header className="page-heading"><div><h1>{title}</h1><p>{subtitle}</p></div></header>
      <div className="settings-grid">
        <div className="settings-card"><Settings2 size={18} /><div><strong>Runtime</strong><span>agens CLI and Docker runtime are managed automatically.</span></div></div>
        <div className="settings-card"><Wrench size={18} /><div><strong>Templates</strong><span>Install local or GitHub templates from Add Environment.</span></div></div>
      </div>
    </section>
  );
}

function EmptyPlaceholder({ icon, text }: { icon: ReactNode; text: string }) {
  return <div className="table-empty"><span className="empty-icon">{icon}</span><strong>{text}</strong></div>;
}
