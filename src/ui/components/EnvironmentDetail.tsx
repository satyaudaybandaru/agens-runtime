import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpCircle,
  Ban,
  Check,
  ChevronRight,
  Circle,
  CircleStop,
  ClipboardCheck,
  Cpu,
  ExternalLink,
  FolderDown,
  FolderOpen,
  GitBranch,
  HardDrive,
  Layers3,
  Loader2,
  MemoryStick,
  MessageSquare,
  Ellipsis,
  Network,
  Play,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  Users,
  X,
} from "lucide-react";

import { api, formatBytes, relativeTime } from "../api";
import { useSession, useStats } from "../hooks";
import type { EnvironmentDetailPayload, EnvUpdateResult, Manifest, McpServerView } from "../types";
import { EnvironmentIcon } from "./EnvironmentIcon";
import { LiveDesktop } from "./LiveDesktop";
import { Modal, UploadEnvDialog } from "./Dialogs";
import { ShareSwitch } from "./ShareSwitch";
import { StatusPill, isRunning, statusOf } from "./StatusPill";
import type { Notify } from "./Toast";

export function EnvironmentDetail({
  envName,
  onBack,
  onRequestDelete,
  onRequestStop,
  onRequestUpdate,
  onOpenViewer,
  onOpenTerminal,
  onOpenMcpSettings,
  onStart,
  starting,
  updating,
  revision = 0,
  onToast,
  healthFreeBytes,
}: {
  envName: string;
  onBack: () => void;
  onRequestDelete: (name: string) => void;
  onRequestStop: (name: string, agentName: string | null) => void;
  onRequestUpdate: (name: string) => void;
  onOpenViewer: (sessionId: string) => void;
  onOpenTerminal: (sessionId: string) => void;
  onOpenMcpSettings: () => void;
  onStart: () => Promise<void>;
  starting: boolean;
  updating: boolean;
  revision?: number;
  onToast: Notify;
  healthFreeBytes?: number | null;
}) {
  const [detail, setDetail] = useState<EnvironmentDetailPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mcps, setMcps] = useState<McpServerView[]>([]);
  const [collaborationBusy, setCollaborationBusy] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [sshBusy, setSshBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [envUploadOpen, setEnvUploadOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [rootBusy, setRootBusy] = useState(false);
  const [deliverBusy, setDeliverBusy] = useState(false);
  const [folderBusy, setFolderBusy] = useState<"skills" | "workflows" | null>(null);
  const [reviewBusyAction, setReviewBusyAction] = useState<"approve" | "interrupt" | "reject" | "talk" | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewMessage, setReviewMessage] = useState("");
  const lastReviewNotice = useRef<string | null>(null);
  const [loopFiles, setLoopFiles] = useState<{ loopId: string; iteration?: number; files: Record<string, string>; loading: boolean; error?: string } | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { session, refresh: refreshSession } = useSession(envName);
  const running = isRunning(session);
  const startingNow = starting || session?.state === "starting";
  const { stats } = useStats(session?.id ?? null, running);

  useEffect(() => {
    let alive = true;
    let inFlight = false;
    let timer: number | undefined;
    const load = async () => {
      if (document.visibilityState === "hidden" || inFlight) return;
      inFlight = true;
      try {
        const result = await api.env(envName);
        if (!alive) return;
        setDetail(result);
        setError(null);
      } catch (cause) {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        inFlight = false;
      }
    };
    void load();
    // Stage answers are written by the agent through MCP, not through the UI, so
    // the detail view has to pull to notice a new clearance request.
    timer = window.setInterval(() => void load(), 2_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      alive = false;
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [envName, revision]);

  useEffect(() => {
    let alive = true;
    api.mcps()
      .then((result) => { if (alive) setMcps(result.mcps); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [envName]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (expanded) setExpanded(false);
      if (menuOpen) setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && !menuRef.current?.contains(target)) setMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointer);
    return () => window.removeEventListener("mousedown", onPointer);
  }, [menuOpen]);

  const manifest: Manifest | null = detail?.manifest ?? null;
  const skills = useMemo(() => manifest?.spec.skills ?? [], [manifest]);
  const workflows = detail?.installed.workflows ?? [];
  const linkedMcp = detail?.installed.mcp ?? [];
  const mcpViews = linkedMcp.map((name) => mcps.find((entry) => entry.name === name)).filter((entry): entry is McpServerView => Boolean(entry));
  const missingMcp = linkedMcp.filter((name) => !mcpViews.some((entry) => entry.name === name));
  const mcpIssues = [...mcpViews.filter((server) => !server.configured), ...missingMcp];
  const collaboration = session?.collaboration?.active === true;
  const allowRoot = detail?.installed.settings?.allowRoot === true;
  const project = detail?.project ?? null;
  const currentStage = project?.stages.find((stage) => stage.id === project.currentStage) ?? null;
  const review = currentStage?.review ?? null;
  const reviewStage = project?.stages.find((stage) => stage.review?.state === "user_review") ?? null;
  const pendingReview = reviewStage?.review ?? null;
  const reviewBusy = reviewBusyAction !== null;
  const leaseId = useMemo(() => `collab-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`, [envName]);
  const update = detail?.installed.update;

  useEffect(() => {
    if (!reviewStage || !pendingReview) {
      lastReviewNotice.current = null;
      if (reviewOpen) setReviewOpen(false);
      return;
    }
    const key = `${reviewStage.id}:${pendingReview.submittedAt ?? ""}:${pendingReview.answers.length}`;
    if (lastReviewNotice.current === key) return;
    lastReviewNotice.current = key;
    onToast(`Stage clearance requested: ${reviewStage.title} is ready for review.`, "info");
  }, [onToast, pendingReview, reviewOpen, reviewStage]);

  const reloadDetail = async () => {
    try {
      setDetail(await api.env(envName));
    } catch {
      // The next poll brings the environment back.
    }
  };

  const checkForUpdate = async () => {
    if (updateBusy) return;
    setUpdateBusy(true);
    try {
      const result = await api.checkUpdate(envName, { deep: true, force: true });
      await reloadDetail();
      onToast(
        result.update.error
          ? `${envName}: ${result.update.error}`
          : result.update.available
            ? `Update available for ${envName}${result.update.remoteVersion ? ` (v${result.update.remoteVersion})` : ""}.`
            : `${envName} is up to date.`,
        result.update.error ? "error" : result.update.available ? "warning" : "success",
      );
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setUpdateBusy(false);
    }
  };

  const start = async () => {
    await onStart();
    await refreshSession();
  };

  const collaborate = async () => {
    if (!session || collaborationBusy) return;
    setCollaborationBusy(true);
    try {
      if (collaboration) {
        await api.collaborate(session.id, false, session.collaboration?.leaseId ?? leaseId);
        onToast("Collaboration ended. The agent has been notified.", "success");
      } else {
        await api.collaborate(session.id, true, leaseId);
        // LiveDesktop shows the collaboration toast.
      }
      await refreshSession();
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setCollaborationBusy(false);
    }
  };

  const toggleSharing = async (share: boolean) => {
    if (!session || !collaboration || shareBusy) return;
    setShareBusy(true);
    try {
      await api.shareActivity(session.id, share);
      await refreshSession();
      onToast(share ? "Activity sharing enabled." : "Activity sharing paused for the agent.", share ? "success" : "info");
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setShareBusy(false);
    }
  };

  const toggleRoot = async (value: boolean) => {
    if (rootBusy) return;
    setRootBusy(true);
    try {
      const result = await api.setEnvSettings(envName, { allowRoot: value });
      setDetail((current) => current ? { ...current, installed: result.installed } : current);
      onToast(
        value
          ? "Root access enabled. The agent can now run shell tools as root inside this environment."
          : "Root access disabled. Root shell calls and chmod are refused.",
        value ? "warning" : "success",
      );
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setRootBusy(false);
    }
  };

  const deliverProject = async () => {
    if (deliverBusy) return;
    setDeliverBusy(true);
    try {
      const result = await api.deliverProject(envName);
      await reloadDetail();
      onToast(`Delivered ${result.files} files to ${result.destination}.`, "success");
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setDeliverBusy(false);
    }
  };

  const loadLoopFiles = async (loopId: string, iteration?: number) => {
    if (!project) return;
    setLoopFiles({ loopId, iteration, files: {}, loading: true });
    try {
      const result = await api.loopFiles(envName, project.slug, loopId, iteration);
      setLoopFiles({ loopId, iteration, files: result.files, loading: false });
    } catch (cause) {
      setLoopFiles({ loopId, iteration, files: {}, loading: false, error: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const openProjectFolder = async () => {
    if (!project) return;
    try {
      const result = await api.openProject(envName, project.slug);
      onToast(`Opened ${result.path}`, "info");
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    }
  };

  const reviewAction = async (action: "approve" | "interrupt" | "reject" | "talk") => {
    if (!project || reviewBusy) return;
    if (action === "talk" && !reviewMessage.trim()) {
      onToast("Write a message before talking to the agent.", "warning");
      return;
    }
    setReviewBusyAction(action);
    try {
      await api.reviewProject(envName, project.slug, action, {
        ...(reviewStage ? { stage: reviewStage.id } : project.currentStage ? { stage: project.currentStage } : {}),
        ...(reviewMessage.trim() ? { message: reviewMessage.trim() } : {}),
      });
      setReviewMessage("");
      if (action !== "talk") setReviewOpen(false);
      await reloadDetail();
      onToast(
        action === "approve" ? "Stage approved." : action === "interrupt" ? "Stage interrupted; agent notified." : action === "reject" ? "Answers rejected; agent notified." : "Message sent to the agent.",
        action === "reject" ? "warning" : "success",
      );
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setReviewBusyAction(null);
    }
  };

  const connectSsh = async () => {
    if (!session || sshBusy) return;
    if (!session.sshPort) {
      onToast("SSH is not ready for this session. Stop and start the environment once to create the SSH endpoint.", "warning");
      return;
    }
    setSshBusy(true);
    try {
      if (!collaboration) {
        await api.collaborate(session.id, true, leaseId);
        await refreshSession();
        onToast("Opening the SSH terminal.", "info");
      }
      onOpenTerminal(session.id);
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setSshBusy(false);
    }
  };

  const uploadedEnv = (payload: { appliesOnNextStart: boolean; result: EnvUpdateResult }) => {
    const { result, appliesOnNextStart } = payload;
    void reloadDetail();
    const changes = [
      result.added.length ? `${result.added.length} added` : "",
      result.updated.length ? `${result.updated.length} updated` : "",
      result.removed.length ? `${result.removed.length} removed` : "",
    ].filter(Boolean).join(", ");
    onToast(
      `Saved ${result.total} variable${result.total === 1 ? "" : "s"} to ${result.file}${changes ? ` (${changes})` : ""}. ${appliesOnNextStart ? "Restart the environment to apply them." : "They will be applied on the next start."}`,
      "success",
    );
  };

  const openEnvironmentFolder = async (folder: "skills" | "workflows") => {
    if (folderBusy) return;
    setFolderBusy(folder);
    try {
      await api.openEnvFolder(envName, folder);
      onToast(`Opened ${folder} folder.`, "info");
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      setFolderBusy(null);
    }
  };

  if (error && !detail) {
    return (
      <section className="detail-page">
        <button className="back-link" onClick={onBack}><ArrowLeft size={15} /> Environments</button>
        <div className="inline-error" role="alert">{error}</div>
      </section>
    );
  }

  if (!detail || !manifest) {
    return (
      <section className="detail-page detail-loading">
        <Loader2 className="spin" size={22} />
        Loading environment…
      </section>
    );
  }

  const status = statusOf(session);
  const uptime = session?.createdAt ? formatDuration(Date.now() - session.createdAt) : "—";
  const templateSource = detail.installed.source;

  return (
    <section className={`detail-page${expanded ? " is-expanded" : ""}`}>
      <header className="detail-header">
        <div className="detail-heading-left">
          <button className="icon-btn" onClick={onBack} aria-label="Back to environments" title="Back">
            <ArrowLeft size={17} />
          </button>
          <span className="detail-icon"><EnvironmentIcon name={manifest.metadata.name} size={21} /></span>
          <div className="detail-identity">
            <h1>{manifest.metadata.name}</h1>
            <div className="detail-subline">
              <span>v{manifest.metadata.version}</span>
              <span className="meta-separator">·</span>
              <span>{manifest.metadata.title}</span>
              {update?.available ? (
                <button className="update-badge" onClick={() => onRequestUpdate(envName)} title={update.summary?.[0] ?? "Update available"}>
                  <ArrowUpCircle size={11} /> Update
                </button>
              ) : null}
            </div>
          </div>
          <StatusPill status={status} />
        </div>
        <div className="detail-actions">
          {update?.available ? (
            <button className="btn btn-secondary" onClick={() => onRequestUpdate(envName)} disabled={updating}>
              {updating ? <Loader2 className="spin" size={15} /> : <ArrowUpCircle size={15} />} Update environment
            </button>
          ) : null}
          {startingNow ? (
            <button className="btn btn-primary" disabled>
              <Loader2 className="spin" size={15} /> Starting…
            </button>
          ) : !running ? (
            <button className="btn btn-primary" onClick={() => void start()}>
              <Play size={15} /> Start environment
            </button>
          ) : (
            <>
              <button className="btn btn-secondary" onClick={() => onRequestStop(envName, session?.agentName ?? null)}>
                <CircleStop size={15} /> Stop
              </button>
              <button className="btn btn-secondary" onClick={() => void connectSsh()} disabled={sshBusy}>
                {sshBusy ? <Loader2 className="spin" size={15} /> : <Terminal size={15} />} Connect with SSH
              </button>
              {manifest.spec.desktop.enabled ? (
                <button className="btn btn-secondary" onClick={() => session && onOpenViewer(session.id)}>
                  <ExternalLink size={15} /> Open in new window
                </button>
              ) : null}
            </>
          )}
          <div className="env-menu" ref={menuRef}>
            <button
              className="icon-btn"
              onClick={() => setMenuOpen((value) => !value)}
              title="More actions"
              aria-label="More actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
            >
              <Ellipsis size={17} />
            </button>
            {menuOpen ? (
              <div className="env-menu-popover" role="menu">
                {running ? (
                  <button role="menuitem" onClick={() => { setMenuOpen(false); void connectSsh(); }}>
                    <Terminal size={14} /> Connect with SSH
                  </button>
                ) : null}
                <button role="menuitem" onClick={() => { setMenuOpen(false); setEnvUploadOpen(true); }}>
                  <Upload size={14} /> Upload env file
                </button>
                {update?.available ? (
                  <button role="menuitem" onClick={() => { setMenuOpen(false); onRequestUpdate(envName); }}>
                    <ArrowUpCircle size={14} /> Update environment
                  </button>
                ) : null}
                <button role="menuitem" className="danger" onClick={() => { setMenuOpen(false); onRequestDelete(envName); }}>
                  <Trash2 size={14} /> Delete environment
                </button>
              </div>
            ) : null}
          </div>
          <button className="icon-btn danger" onClick={() => onRequestDelete(envName)} title="Delete environment" aria-label="Delete environment">
            <Trash2 size={17} />
          </button>
        </div>
      </header>

      {pendingReview && reviewStage ? (
        <button
          type="button"
          className="review-callout"
          onClick={() => setReviewOpen(true)}
          aria-haspopup="dialog"
        >
          <span className="review-callout-icon"><ClipboardCheck size={20} /></span>
          <span className="review-callout-copy">
            <span className="review-callout-kicker">Stage clearance requested</span>
            <span className="review-callout-title">
              <span className="review-callout-title-text">{reviewStage.title}</span>
              <small>{reviewStage.id}</small>
            </span>
            <span className="review-callout-meta">
              <span className="review-callout-dot" />
              {pendingReview.answers.length} answer{pendingReview.answers.length === 1 ? "" : "s"} submitted
              {pendingReview.submittedAt ? <> · {relativeTime(pendingReview.submittedAt)}</> : null}
              {" · waiting for your decision"}
            </span>
          </span>
          <span className="review-callout-cta">Review answers <ChevronRight size={15} /></span>
        </button>
      ) : null}

      {reviewOpen && pendingReview && reviewStage ? (
        <Modal
          onClose={() => setReviewOpen(false)}
          className="stage-review-dialog"
          labelledBy="stage-review-title"
          closeOnBackdrop={false}
        >
          <header className="stage-review-dialog-head">
            <span className="stage-review-dialog-icon"><ClipboardCheck size={20} /></span>
            <div className="stage-review-dialog-heading">
              <span className="stage-review-dialog-kicker">Stage clearance</span>
              <h2 id="stage-review-title">{reviewStage.title} <small>{reviewStage.id}</small></h2>
              <p className="stage-review-dialog-subtitle">Review the agent’s answers before promoting the stage.</p>
            </div>
            <button
              type="button"
              className="stage-review-dialog-close"
              onClick={() => setReviewOpen(false)}
              aria-label="Close stage review"
            >
              <X size={16} />
            </button>
          </header>

          <div className="stage-review-dialog-body">
            <div className="stage-review-dialog-meta">
              <span className="stage-review-dialog-state"><span className="review-callout-dot" /> Review required</span>
              <span>{pendingReview.answers.length} answer{pendingReview.answers.length === 1 ? "" : "s"}</span>
              {pendingReview.submittedAt ? <span>Submitted {relativeTime(pendingReview.submittedAt)}</span> : null}
            </div>
            <div className="stage-review-qa-list">
              {pendingReview.questions.map((question) => {
                const answer = pendingReview.answers.find((entry) => entry.questionId === question.id);
                const answerText = answer?.text?.trim();
                return (
                  <article className="stage-review-qa" key={question.id}>
                    <div className="stage-review-qline">
                      <span className="stage-review-qbadge">{question.id}</span>
                      <span className="stage-review-qtext">{question.text}</span>
                    </div>
                    {question.description ? <p className="stage-review-qdescription">{question.description}</p> : null}
                    <div className={`stage-review-answer-box${answerText ? "" : " is-missing"}`}>
                      <span className="stage-review-answer-label">Agent answer</span>
                      <div className="stage-review-answer-text">{answerText || "No answer submitted"}</div>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>

          <footer className="stage-review-dialog-footer">
            <label className="stage-review-message">
              <span>Message to the agent <em>optional</em></span>
              <textarea
                value={reviewMessage}
                onChange={(event) => setReviewMessage(event.target.value)}
                rows={2}
                placeholder="Add context for Talk, Interrupt, or Reject…"
              />
            </label>
            <p className="stage-review-dialog-note">
              Approve promotes the stage. Reject answers sends the answers back to the agent. Interrupt pauses the stage and shares your feedback.
            </p>
            <div className="stage-review-actions">
              <button className="btn btn-secondary" onClick={() => void reviewAction("talk")} disabled={reviewBusy}>
                {reviewBusyAction === "talk" ? <Loader2 className="spin" size={14} /> : <MessageSquare size={14} />}
                Talk
              </button>
              <button className="btn btn-secondary" onClick={() => void reviewAction("interrupt")} disabled={reviewBusy}>
                {reviewBusyAction === "interrupt" ? <Loader2 className="spin" size={14} /> : <CircleStop size={14} />}
                Interrupt
              </button>
              <button className="btn btn-danger" onClick={() => void reviewAction("reject")} disabled={reviewBusy}>
                {reviewBusyAction === "reject" ? <Loader2 className="spin" size={14} /> : <Ban size={14} />}
                Reject answers
              </button>
              <button className="btn btn-primary" onClick={() => void reviewAction("approve")} disabled={reviewBusy}>
                {reviewBusyAction === "approve" ? <Loader2 className="spin" size={14} /> : <Check size={14} />}
                Approve
              </button>
            </div>
          </footer>
        </Modal>
      ) : null}

      <div className="detail-grid">
        <aside className="detail-pane">
          <section className="detail-section">
            <div className="section-title">About</div>
            <p className="detail-copy">{manifest.metadata.description}</p>
            {manifest.metadata.useFor ? <p className="detail-use">{manifest.metadata.useFor}</p> : null}
            <div className="tag-row">
              {manifest.metadata.tags.map((tag) => <span key={tag} className="tag">{tag}</span>)}
            </div>
          </section>

          <section className="detail-section">
            <div className="section-title">Agent</div>
            <div className="detail-line">
              <Users size={15} />
              <span>{running ? (session?.agentName ?? "No agent attached") : "—"}</span>
              {collaboration ? <span className="collab-badge">Collaborating</span> : null}
            </div>
            <div className="detail-line subtle">
              <Circle size={9} fill="currentColor" />
              <span>{running ? (session?.agentName ? (session.lastAgentAt ? `Last agent action ${relativeTime(session.lastAgentAt)}` : "Agent has control") : "Waiting for an agent to connect") : "No active agent"}</span>
            </div>
            {running ? (
              <button className={`btn btn-small ${collaboration ? "btn-primary" : "btn-secondary"} collab-button`} onClick={() => void collaborate()} disabled={collaborationBusy}>
                {collaborationBusy ? <Loader2 className="spin" size={14} /> : collaboration ? <Check size={14} /> : <Users size={14} />}
                {collaboration ? "End collaboration" : "Collaborate"}
              </button>
            ) : null}
          </section>

          <section className="detail-section">
            <div className="section-title">Agent permissions</div>
            <div className="detail-line">
              <AlertTriangle size={15} />
              <span>Root inside the environment</span>
            </div>
            <p className="detail-copy small muted">
              Lets the agent run <code>shell.exec</code> with <code>root: true</code> and use <code>shell.chmod</code>.
              Off by default. This gives the agent full control inside this container.
            </p>
            <ShareSwitch
              checked={allowRoot}
              disabled={rootBusy}
              onChange={(value) => void toggleRoot(value)}
              label={allowRoot ? "Root enabled" : "Root disabled"}
            />
          </section>

          {project ? (
            <section className="detail-section">
              <div className="section-title">
                Project <span className="section-count">{project.status}</span>
              </div>
              <div className="kv">
                <span>Name</span><span>{project.title}</span>
                <span>Current stage</span><span>{project.currentStage}</span>
                <span>Root</span><span className="truncate" title={project.root}>{project.root}</span>
                {project.deliveryPath ? <><span>Delivered</span><span className="truncate" title={project.deliveryPath}>{project.deliveryPath}</span></> : null}
              </div>
              {project.loopGate ? (
                <div className="stage-review-panel" style={{ borderColor: "var(--warning, #b7791f)" }}>
                  <div className="section-title">
                    Loop gate <span className="section-count">{project.loopGate.stage}</span>
                  </div>
                  <p className="detail-copy small">
                    Promotion is blocked. The agent must resolve every loop with
                    <code> loop_over </code> or <code> loop_exit </code>.
                  </p>
                  {project.loopGate.loopIds.map((loopId) => {
                    const loop = project.loops?.find((entry) => entry.id === loopId);
                    if (!loop) return null;
                    return (
                      <div key={loop.id} className="stage-review-item">
                        <div className="stage-review-question">
                          <GitBranch size={13} /> {loop.id} <small>iteration {loop.iteration}/{loop.maxIterations}</small>
                        </div>
                        {loop.conditions?.length ? (
                          <div className="stage-review-description">
                            {loop.conditions.map((condition) => `${condition.id}: ${condition.text}${condition.action ? ` → ${condition.action}` : ""}`).join(" · ")}
                          </div>
                        ) : null}
                        <button className="btn btn-secondary btn-small" onClick={() => void loadLoopFiles(loop.id)}>
                          Read iteration files
                        </button>
                      </div>
                    );
                  })}
                  {project.loopGate.pendingLoopIds?.length ? (
                    <p className="detail-copy small muted">
                      Already archived at this gate: {project.loopGate.pendingLoopIds.join(", ")}.
                    </p>
                  ) : null}
                </div>
              ) : null}
              {project.loops?.length ? (
                <div className="stage-review-panel">
                  <div className="section-title">Loops</div>
                  {project.loops.map((loop) => (
                    <div key={loop.id} className="stage-review-item">
                      <div className="stage-review-question">
                        <GitBranch size={13} /> {loop.id}
                        <small> · iteration {loop.iteration}/{loop.maxIterations} · {loop.status} · {loop.source}</small>
                      </div>
                      <div className="stage-review-description">
                        {loop.start} → {loop.end}
                        {loop.conditions?.length ? ` · ${loop.conditions.map((condition) => condition.id).join(", ")}` : ""}
                      </div>
                      <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                        <button className="btn btn-secondary btn-small" onClick={() => void loadLoopFiles(loop.id)}>
                          Current iteration files
                        </button>
                        {loop.iterations?.length ? (
                          <button className="btn btn-secondary btn-small" onClick={() => void loadLoopFiles(loop.id, loop.iterations.at(-1)!.iteration)}>
                            Latest archived (iter {loop.iterations.at(-1)!.iteration})
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              {loopFiles ? (
                <div className="stage-review-panel">
                  <div className="section-title">
                    Iteration files <span className="section-count">{loopFiles.loopId}{loopFiles.iteration ? ` · iter ${loopFiles.iteration}` : ""}</span>
                  </div>
                  {loopFiles.loading ? <p className="detail-copy small muted">Loading…</p> : null}
                  {loopFiles.error ? <p className="detail-copy small" style={{ color: "var(--danger, #c53030)" }}>{loopFiles.error}</p> : null}
                  {Object.entries(loopFiles.files).map(([name, content]) => (
                    <div key={name} className="stage-review-item">
                      <div className="stage-review-question">{name}</div>
                      <pre className="stage-review-answer" style={{ whiteSpace: "pre-wrap", maxHeight: 240, overflow: "auto" }}>{content}</pre>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="skill-list" style={{ marginTop: 10 }}>
                {project.stages.map((stage) => (
                  <div key={stage.id} className="skill-row" style={{ cursor: "default" }}>
                    <span className="skill-icon">
                      {stage.status === "completed" ? <Check size={15} /> : stage.status === "active" ? <Play size={15} /> : <Circle size={13} />}
                    </span>
                    <span className="skill-label">
                      <span>{stage.title} <small>{stage.id}</small></span>
                      <small>
                        {stage.deliverables.map((entry) => `${entry.present ? "✓" : "○"} ${entry.path}`).join(" · ")}
                        {stage.keyHeld ? " · key held" : ""}
                        {stage.timing?.totalMinutes !== undefined ? ` · ${stage.timing.totalMinutes} min` : ""}
                        {stage.timing?.reviewWaitMinutes !== undefined ? ` (${stage.timing.reviewWaitMinutes} min review wait)` : ""}
                      </small>
                    </span>
                  </div>
                ))}
              </div>
              {project.runs?.latest?.length ? (
                <div className="stage-review-panel">
                  <div className="section-title">Recent runs</div>
                  {project.runs.latest.map((run) => (
                    <div key={run.id} className="stage-review-item">
                      <div className="stage-review-question">{run.name} <small>{run.id}</small></div>
                      <div className="stage-review-description">
                        {run.status} · stage {run.stage} · protocol {run.protocol} · {run.measurements} measurement(s)
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              {review && review.state === "questions_pending" ? (
                <p className="detail-copy small muted">Deliverables passed. Waiting for the agent to answer the stage questions.</p>
              ) : null}
              {review && (review.state === "interrupted" || review.state === "rejected") ? (
                <p className="detail-copy small muted">The stage was returned to the agent. Work is preserved; the same stage remains active.</p>
              ) : null}
              <div className="project-card-actions" style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button className="btn btn-secondary btn-small" onClick={() => void openProjectFolder()}>
                  <FolderDown size={14} />
                  Open folder
                </button>
                {project.status === "completed" ? (
                  <button className="btn btn-secondary btn-small" onClick={() => void deliverProject()} disabled={deliverBusy}>
                    {deliverBusy ? <Loader2 className="spin" size={14} /> : <FolderDown size={14} />}
                    Deliver again
                  </button>
                ) : null}
              </div>
              {project.status !== "completed" ? (
                <p className="detail-copy small muted">Delivery is created automatically when the final stage completes.</p>
              ) : null}
            </section>
          ) : null}

          <section className="detail-section">
            <div className="section-title">
              Skills <span className="section-count">{skills.length}</span>
            </div>
            {skills.length ? (
              <button
                type="button"
                className="folder-row"
                onClick={() => void openEnvironmentFolder("skills")}
                disabled={folderBusy !== null}
              >
                <span className="skill-icon"><FolderOpen size={15} /></span>
                <span className="skill-label">
                  <span>Open skills folder</span>
                  <small>{skills.length} skill file{skills.length === 1 ? "" : "s"} · browse in file manager</small>
                </span>
                {folderBusy === "skills" ? <Loader2 className="spin" size={14} /> : <ChevronRight size={14} />}
              </button>
            ) : <p className="detail-copy muted">No skills in this template.</p>}
          </section>

          <section className="detail-section">
            <div className="section-title">
              Workflows <span className="section-count">{workflows.length}</span>
            </div>
            {workflows.length ? (
              <button
                type="button"
                className="folder-row"
                onClick={() => void openEnvironmentFolder("workflows")}
                disabled={folderBusy !== null}
              >
                <span className="skill-icon"><FolderOpen size={15} /></span>
                <span className="skill-label">
                  <span>Open workflows folder</span>
                  <small>{workflows.length} workflow{workflows.length === 1 ? "" : "s"} · browse in file manager</small>
                </span>
                {folderBusy === "workflows" ? <Loader2 className="spin" size={14} /> : <ChevronRight size={14} />}
              </button>
            ) : <p className="detail-copy muted">No workflows in this template.</p>}
          </section>

          <section className="detail-section">
            <div className="section-title">
              MCP servers <span className="section-count">{linkedMcp.length}</span>
            </div>
            {linkedMcp.length ? (
              <div className="mcp-detail-list">
                {mcpViews.map((server) => (
                  <div key={server.name} className={`mcp-detail-row${server.configured ? "" : " needs-setup"}`}>
                    <span className={`mcp-status-dot${server.configured ? " ready" : ""}`} />
                    <span className="mcp-detail-name">{server.title ?? server.name}</span>
                    <span className="mcp-detail-transport">{server.transport === "http" ? "HTTP" : "stdio"}</span>
                    {!server.configured ? <span className="mcp-detail-needs">{server.needs.join(", ")}</span> : null}
                  </div>
                ))}
                {linkedMcp.filter((name) => !mcpViews.some((entry) => entry.name === name)).map((name) => (
                  <div key={name} className="mcp-detail-row needs-setup">
                    <span className="mcp-status-dot" />
                    <span className="mcp-detail-name">{name}</span>
                    <span className="mcp-detail-needs">missing configuration</span>
                  </div>
                ))}
              </div>
            ) : <p className="detail-copy muted">No MCP servers linked to this environment.</p>}
            {mcpIssues.length ? (
              <button className="mcp-setup-warning" onClick={onOpenMcpSettings}>
                <AlertTriangle size={15} />
                <span>Some MCPs need to be configured for this environment</span>
                <ChevronRight size={14} />
              </button>
            ) : null}
          </section>

          <section className="detail-section">
            <div className="section-title">Installed</div>
            <div className="kv">
              <span>Image</span><code>{manifest.spec.image}</code>
              <span>Desktop</span><span>{manifest.spec.desktop.enabled ? `${manifest.spec.desktop.viewer} on ${manifest.spec.desktop.port}` : "off"}</span>
              <span>Resources</span><span>{manifest.spec.resources.cpus} CPU · {manifest.spec.resources.memory}</span>
              <span>Tools</span><span>{linkedMcp.length + (manifest.spec.runtime.cua ? 1 : 0) + 7} namespaces</span>
              <span>Workspace</span><code>{manifest.spec.workspace.path}</code>
              <span>Disk</span><span className="truncate" title={session?.projectRoot ?? session?.workspaceHost ?? manifest.spec.workspace.hostPath ?? (manifest.spec.workspace.mode === "volume" ? "Docker-managed volume (not a host folder)" : "managed by agens")}>{session?.projectRoot ?? session?.workspaceHost ?? manifest.spec.workspace.hostPath ?? (manifest.spec.workspace.mode === "volume" ? "Docker-managed volume (not a host folder)" : "managed by agens")}</span>
            </div>
          </section>

          <section className="detail-section">
            <div className="section-title">Updates</div>
            {update ? (
              <>
                <div className="kv">
                  <span>State</span>
                  <span>{update.available ? "update available" : update.error ? "not checked" : "up to date"}</span>
                  <span>Source</span>
                  <span className="truncate" title={`${update.kind} · ${update.source}`}>{update.kind} · {update.source}</span>
                  <span>Version</span>
                  <span>
                    v{update.currentVersion}
                    {update.remoteVersion && update.remoteVersion !== update.currentVersion ? ` → v${update.remoteVersion}` : ""}
                  </span>
                  <span>Checked</span>
                  <span>{relativeTime(update.checkedAt)}</span>
                </div>
                {update.summary?.length ? (
                  <ul className="update-change-list">
                    {update.summary.map((line) => <li key={line}>{line}</li>)}
                  </ul>
                ) : null}
                {update.note ? <p className="detail-copy small muted">{update.note}</p> : null}
                {update.error ? <div className="form-error">{update.error}</div> : null}
                <div className="detail-line">
                  <button className="btn btn-small btn-secondary" onClick={() => void checkForUpdate()} disabled={updateBusy}>
                    {updateBusy ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />} Check now
                  </button>
                  {update.available ? (
                    <button className="btn btn-small btn-primary" onClick={() => onRequestUpdate(envName)} disabled={updating}>
                      {updating ? <Loader2 className="spin" size={14} /> : <ArrowUpCircle size={14} />} Apply update
                    </button>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <p className="detail-copy muted">
                  agens compares this environment with its source ({detail.installed.source}) when the app starts, when the
                  environment starts, and here on demand.
                </p>
                <div className="detail-line">
                  <button className="btn btn-small btn-secondary" onClick={() => void checkForUpdate()} disabled={updateBusy}>
                    {updateBusy ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />} Check for updates
                  </button>
                </div>
              </>
            )}
          </section>

          <section className="detail-section">
            <div className="section-title">Template</div>
            <div className="detail-line">
              <GitSource />
              <span className="truncate" title={templateSource}>{templateSource}</span>
            </div>
            <div className="detail-line subtle">
              <Layers3 size={14} />
              <span>{detail.installed.manifestPath.split("/").at(-1)}</span>
            </div>
          </section>

          <section className="detail-section">
            <div className="section-title">Container</div>
            <div className="stat-grid">
              <Stat icon={<Cpu size={14} />} label="CPU" value={stats?.cpu ?? "—"} />
              <Stat icon={<MemoryStick size={14} />} label="Memory" value={stats?.memory ?? "—"} hint={stats?.memoryPercent} />
              <Stat icon={<Network size={14} />} label="Network" value={stats?.netIO ?? "—"} />
              <Stat icon={<HardDrive size={14} />} label="Block I/O" value={stats?.blockIO ?? "—"} />
              <Stat icon={<Sparkles size={14} />} label="PIDs" value={stats?.pids ?? "—"} />
              <Stat icon={<Circle size={10} fill="currentColor" />} label="Uptime" value={running ? uptime : "—"} />
            </div>
            {!running ? <p className="detail-copy muted small">Start the environment to collect container stats.</p> : null}
          </section>

          <section className="detail-section danger-zone">
            <div className="section-title">Danger zone</div>
            <p className="detail-copy small">Deleting the environment permanently removes its configuration, skills, and workspace.</p>
            <button className="btn btn-small btn-danger" onClick={() => onRequestDelete(envName)}>
              <Trash2 size={14} /> Delete environment
            </button>
          </section>
        </aside>

        <div className="live-pane">
          <LiveDesktop
            session={session}
            title={manifest.metadata.title}
            running={running}
            desktopEnabled={manifest.spec.desktop.enabled}
            starting={startingNow}
            collaborating={collaboration}
            collaborationBusy={collaborationBusy}
            onStartCollaboration={() => void collaborate()}
            onEndCollaboration={() => void collaborate()}
            shareActivity={session?.collaboration?.shareActivity !== false}
            shareBusy={shareBusy}
            onShareActivityChange={(value) => void toggleSharing(value)}
            onStart={() => void start()}
            onOpenWindow={manifest.spec.desktop.enabled ? () => session && onOpenViewer(session.id) : undefined}
            onToast={onToast}
            expanded={expanded}
            onToggleExpanded={() => setExpanded((value) => !value)}
          />
          <div className="live-footnote">
            <span>{manifest.spec.workspace.mode === "bind" ? "Persistent host disk (host-visible)" : "Persistent Docker volume (isolated)"}</span>
            <span className="meta-separator">·</span>
            <span>{formatBytes(healthFreeBytes)}</span>
            <span className="meta-separator">·</span>
            <span>{session?.container ?? "container not created"}</span>
          </div>
        </div>
      </div>

      <UploadEnvDialog
        open={envUploadOpen}
        name={envName}
        onClose={() => setEnvUploadOpen(false)}
        onUploaded={uploadedEnv}
      />
    </section>
  );
}

function Stat({ icon, label, value, hint }: { icon: ReactNode; label: string; value: string; hint?: string }) {
  return (
    <div className="stat">
      <span className="stat-icon">{icon}</span>
      <span className="stat-label">{label}</span>
      <span className="stat-value" title={value}>{value}</span>
      {hint ? <span className="stat-hint">{hint}</span> : null}
    </div>
  );
}

function GitSource() {
  return <span className="git-icon" aria-hidden="true"><GitBranch size={14} /></span>;
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
