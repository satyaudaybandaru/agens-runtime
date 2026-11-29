import { Fragment, useEffect, useMemo, useState } from "react";
import { ArrowUpCircle, ChevronDown, ChevronRight, CircleStop, AlertTriangle, FolderOpen, Layers3, Loader2, Monitor, Play, Plus, RefreshCw, Search, Terminal, Trash2 } from "lucide-react";

import toolkitLogo from "../assets/toolkit-logo.webp";
import type { EnvironmentCard, ProjectView, SessionRecord } from "../types";
import { EnvironmentIcon } from "./EnvironmentIcon";
import { SelectMenu } from "./SelectMenu";
import { StatusPill, isRunning, statusOf } from "./StatusPill";

export function EnvironmentList({
  environments,
  byEnv,
  loading,
  error,
  initialStatus = "all",
  onOpen,
  onStart,
  onConnect,
  onSsh,
  onStop,
  startingEnvs,
  onDelete,
  onUpdate,
  updatingEnvs,
  onCheckUpdates,
  checkingUpdates,
  onOpenMcpSettings,
  onOpenProject,
  onAdd,
  onRefresh,
}: {
  environments: EnvironmentCard[];
  byEnv: Map<string, SessionRecord>;
  loading: boolean;
  error: string | null;
  initialStatus?: "all" | "running" | "stopped";
  onOpen: (name: string) => void;
  onStart: (name: string) => Promise<void>;
  onConnect: (name: string) => void;
  onSsh: (name: string) => void;
  onStop: (name: string, agentName: string | null) => void;
  startingEnvs: Set<string>;
  onDelete: (name: string) => void;
  onUpdate: (name: string) => void;
  updatingEnvs: Set<string>;
  onCheckUpdates: () => void;
  checkingUpdates: boolean;
  onOpenMcpSettings: () => void;
  onOpenProject: (env: string, project: string) => void;
  onAdd: () => void;
  onRefresh: () => void;
}) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState(initialStatus);
  const [agent, setAgent] = useState("all");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  useEffect(() => setStatus(initialStatus), [initialStatus]);

  const agents = useMemo(() => {
    const names = new Set<string>();
    for (const session of byEnv.values()) {
      if (isRunning(session) && session.agentName) names.add(session.agentName);
    }
    return [...names].sort((left, right) => left.localeCompare(right));
  }, [byEnv]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return environments.filter((environment) => {
      const session = byEnv.get(environment.name);
      const running = isRunning(session);
      if (status === "running" && !running) return false;
      if (status === "stopped" && running) return false;
      if (agent !== "all" && (!running || session?.agentName !== agent)) return false;
      if (!needle) return true;
      return [environment.name, environment.title, environment.description, environment.useFor, ...environment.tags]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [environments, byEnv, query, status, agent]);

  const runningCount = [...byEnv.values()].filter(isRunning).length;
  const updates = environments.filter((environment) => environment.update?.available);

  const toggleProjects = (name: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const projectProgress = (project: ProjectView) => {
    const total = project.stages.reduce((count, stage) => count + stage.deliverables.length, 0);
    const present = project.stages.reduce(
      (count, stage) => count + stage.deliverables.filter((entry) => entry.present).length,
      0,
    );
    return `${present}/${total}`;
  };

  return (
    <section className="list-page">
      <header className="page-heading">
        <div>
          <h1>Execution Environments</h1>
          <p>Manage and run execution environments for your agents.</p>
        </div>
        <div className="heading-actions">
          <button
            className={`icon-btn${updates.length ? " has-update" : ""}`}
            onClick={onCheckUpdates}
            disabled={checkingUpdates}
            aria-label={updates.length ? `${updates.length} environment updates available` : "Check for updates"}
            title={updates.length ? `${updates.length} update(s) available` : "Check for updates"}
          >
            {checkingUpdates ? <Loader2 size={16} className="spin" /> : <ArrowUpCircle size={16} />}
            {updates.length ? <span className="icon-btn-count">{updates.length}</span> : null}
          </button>
          <button className="icon-btn" onClick={onRefresh} aria-label="Refresh environments" title="Refresh">
            <RefreshCw size={16} className={loading ? "spin" : undefined} />
          </button>
          <button className="btn btn-primary" onClick={onAdd}>
            <Plus size={16} />
            Add Environment
          </button>
        </div>
      </header>

      <div className="toolbar">
        <label className="search-field">
          <Search size={16} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search environments..."
            aria-label="Search environments"
          />
        </label>
        <SelectMenu
          value={status}
          onChange={(value) => setStatus(value as typeof status)}
          label="Status filter"
          options={[
            { value: "all", label: "All Status" },
            { value: "running", label: "Running" },
            { value: "stopped", label: "Stopped" },
          ]}
        />
        <SelectMenu
          value={agent}
          onChange={setAgent}
          label="Agent filter"
          options={[
            { value: "all", label: "All Agents" },
            ...agents.map((name) => ({ value: name, label: name })),
          ]}
        />
      </div>

      {error ? <div className="inline-error" role="alert">{error}</div> : null}

      <div className="table" role="table" aria-label="Execution environments">
        <div className="table-head" role="row">
          <span role="columnheader">Environment</span>
          <span role="columnheader">Description</span>
          <span role="columnheader">Agent (In Use)</span>
          <span role="columnheader">Status</span>
          <span role="columnheader">Actions</span>
        </div>

        {loading && environments.length === 0 ? (
          <div className="table-empty">
            <Loader2 className="spin" size={18} />
            Loading environments…
          </div>
        ) : rows.length === 0 ? (
          <div className="table-empty">
            {environments.length === 0 ? (
              <span className="empty-brand"><img src={toolkitLogo} alt="" draggable={false} /></span>
            ) : (
              <span className="empty-icon"><Monitor size={22} /></span>
            )}
            <strong>{environments.length === 0 ? "No environments yet" : "No matching environments"}</strong>
            <span>{environments.length === 0 ? "Install a .agens template or a GitHub repository to get started." : "Try a different search or filter."}</span>
            {environments.length === 0 ? <button className="btn btn-secondary" onClick={onAdd}><Plus size={14} /> Add Environment</button> : null}
          </div>
        ) : rows.map((environment) => {
          const session = byEnv.get(environment.name);
          const starting = startingEnvs.has(environment.name) || session?.state === "starting";
          const running = isRunning(session);
          const statusValue = starting ? "Starting" : statusOf(session);
          const collaborating = session?.collaboration?.active === true;
          const projects = environment.projects ?? [];
          const isExpanded = expanded.has(environment.name);
          return (
            <Fragment key={environment.name}>
            <div
              className={`table-row${running ? " is-running" : ""}`}
              role="row"
              tabIndex={0}
              onClick={() => onOpen(environment.name)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onOpen(environment.name);
                }
              }}
              aria-label={`Open ${environment.title}`}
            >
              <div className="env-cell" role="cell">
                <span className="env-icon"><EnvironmentIcon name={environment.name} /></span>
                <span className="env-identity">
                  <span className="env-name" title={environment.title}>{environment.name}</span>
                  <span className="env-version">
                    v{environment.version}
                    {projects.length ? (
                      <button
                        className="project-count"
                        title={`${projects.length} project${projects.length === 1 ? "" : "s"}`}
                        aria-label={`${isExpanded ? "Hide" : "Show"} projects for ${environment.name}`}
                        onClick={(event) => { event.stopPropagation(); toggleProjects(environment.name); }}
                      >
                        <Layers3 size={11} />
                        {projects.length}
                        <ChevronDown size={11} className={isExpanded ? "project-chevron is-open" : "project-chevron"} />
                      </button>
                    ) : null}
                  </span>
                </span>
              </div>
              <div className="description-cell" role="cell" title={environment.description}>
                {environment.description || environment.useFor}
              </div>
              <div className="agent-cell" role="cell">
                {running ? (
                  <span className="agent-value">
                    {session?.agentName ?? "—"}
                    {collaborating ? <span className="collab-badge">Collab</span> : null}
                  </span>
                ) : <span className="muted">—</span>}
              </div>
              <div className="status-cell" role="cell">
                <StatusPill status={statusValue} />
                {environment.mcpIssues?.length ? (
                  <button
                    className="mcp-warning-button"
                    title={`MCP setup needed: ${environment.mcpIssues.join(", ")}`}
                    aria-label={`MCP setup needed for ${environment.name}`}
                    onClick={(event) => { event.stopPropagation(); onOpenMcpSettings(); }}
                  >
                    <AlertTriangle size={13} />
                    <span>MCP</span>
                  </button>
                ) : null}
              </div>
              <div className="actions-cell" role="cell">
                {starting ? (
                  <button className="btn btn-small btn-secondary" disabled>
                    <Loader2 className="spin" size={14} />
                    Starting…
                  </button>
                ) : running ? (
                  <>
                    <button className="btn btn-small btn-secondary" onClick={(event) => { event.stopPropagation(); onConnect(environment.name); }}>
                      <Monitor size={14} /> Connect
                    </button>
                    <button
                      className="icon-btn ssh-icon"
                      aria-label={`Connect to ${environment.name} with SSH`}
                      title="Connect with SSH"
                      onClick={(event) => { event.stopPropagation(); onSsh(environment.name); }}
                    >
                      <Terminal size={16} />
                    </button>
                    <button
                      className="btn btn-small btn-secondary btn-stop"
                      onClick={(event) => { event.stopPropagation(); onStop(environment.name, session?.agentName ?? null); }}
                    >
                      <CircleStop size={14} /> Stop
                    </button>
                  </>
                ) : (
                  <button
                    className="btn btn-small btn-secondary"
                    onClick={(event) => { event.stopPropagation(); void onStart(environment.name); }}
                  >
                    <Play size={14} />
                    Start &amp; Connect
                  </button>
                )}
                {environment.update?.available ? (
                  <button
                    className="btn btn-small btn-secondary"
                    disabled={updatingEnvs.has(environment.name)}
                    onClick={(event) => { event.stopPropagation(); onUpdate(environment.name); }}
                  >
                    {updatingEnvs.has(environment.name) ? <Loader2 className="spin" size={14} /> : <ArrowUpCircle size={14} />} Update
                  </button>
                ) : null}
                <button
                  className="icon-btn danger"
                  aria-label={`Delete ${environment.name}`}
                  title={`Delete ${environment.name}`}
                  onClick={(event) => { event.stopPropagation(); onDelete(environment.name); }}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
            {isExpanded && projects.length ? (
              <div className="project-subrows" role="rowgroup">
                {projects.map((project) => {
                  const activeLoops = (project.loops ?? []).filter((loop) => loop.status === "active");
                  return (
                  <button
                    key={project.slug}
                    className="project-subrow"
                    onClick={() => onOpenProject(environment.name, project.slug)}
                    title={`Open ${project.title} deliverables`}
                  >
                    <span className="project-subrow-icon"><FolderOpen size={14} /></span>
                    <span className="project-subrow-name">
                      <span>{project.title}</span>
                      <small>
                        {project.slug} · {project.currentStage}
                        {project.loops?.length ? ` · ${project.loops.length} loop${project.loops.length === 1 ? "" : "s"}` : ""}
                        {project.loopGate ? ` · gate at ${project.loopGate.stage}` : ""}
                      </small>
                    </span>
                    <span
                      className="project-subrow-progress"
                      title={[
                        `${projectProgress(project)} deliverables`,
                        ...(project.runs?.total ? [`${project.runs.total} runs`] : []),
                        ...(project.loops ?? []).filter((loop) => loop.status === "active").map((loop) => `${loop.id} ${loop.iteration}/${loop.maxIterations}`),
                        ...(project.loopGate ? [`gate at ${project.loopGate.stage}`] : []),
                      ].join(" · ")}
                    >
                      {projectProgress(project)} deliverables
                      {project.runs?.total ? ` · ${project.runs.total} runs` : ""}
                      {(project.loops ?? []).filter((loop) => loop.status === "active").map((loop) => ` · ${loop.iteration}/${loop.maxIterations}`).join("")}
                      {project.loopGate ? " · gate" : ""}
                    </span>
                    <span className={`project-status ${project.status}`}>
                      {project.status === "completed" ? "Delivered" : "Active"}
                    </span>
                    <ChevronRight size={14} />
                  </button>
                  );
                })}
              </div>
            ) : null}
            </Fragment>
          );
        })}
      </div>

      <div className="list-footer">
        <span>{rows.length} of {environments.length} environments</span>
        <span>{runningCount} running</span>
      </div>
    </section>
  );
}


