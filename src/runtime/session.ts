import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import { Catalog } from "../catalog.js";
import { defaultWorkspaceVolume, agensPaths, ensureHome, loadConfig, type AgensConfig, type AgensPaths } from "../config.js";
import { McpClient } from "../mcp/client.js";
import { HttpMcpClient } from "../mcp/http.js";
import { McpOAuthManager } from "../mcp/oauth.js";
import { GLOBAL_ENV, Journal, type JournalActor, type JournalKind } from "../journal.js";
import { cloudGpuSummary, readManifest } from "../manifest.js";
import { disclosedEnvVariables } from "../env-file.js";
import { agentScripts, scriptMounts, stageTemplateScripts } from "../template-scripts.js";
import { ensureSkills } from "../skills.js";
import { freeLoopbackPort } from "../platform.js";
import { Store } from "../store/store.js";
import type { AgentNotice, CloudGpuConfig, ContainerStats, InstalledEnvironment, Manifest, SessionRecord, ToolDefinition, ToolResult } from "../types.js";
import { containerSafeName, randomId, sha256, slugify } from "../util/ids.js";
import { shellQuote } from "../util/command.js";
import { truncate } from "../util/text.js";
import { cleanupDesktopBeforeStop, cuaMcpArgs, ensureCuaRuntime, startCuaDaemon } from "./cua.js";
import { DockerRuntime, type ContainerInspect } from "./docker.js";
import { InstallCache, type InstallStage } from "./install-cache.js";
import {
  canCompleteCurrent,
  completeStage,
  appendProjectNote,
  copyPreviousDeliverable,
  createLoop,
  deliverProject,
  findStagedWorkflow,
  loadProjectState,
  loopExit,
  loopFiles,
  loopOver,
  openRestrictedResource,
  readProjectNotes,
  projectContext,
  projectMountPlan,
  projectSlugFrom,
  projectStatusText,
  projectSummary,
  previousIterData,
  refreshProject,
  recordContext,
  releaseStageKey,
  removeProjectData,
  setNextNote,
  requestStageKey,
  scaffoldProject,
  saveProjectState,
  answerStageQuestions,
  approveStageReview,
  interruptStageReview,
  rejectStageAnswers,
  talkToStage,
  verifyFileChecks,
  type ProjectState,
  type StageQuestion,
  type VerifyCheck,
} from "./projects.js";
import { SHELL_TOOLS, callShellTool } from "./shell.js";
import { gpuClient } from "../gpu/gateway.js";
import { localPackagePlan } from "../gpu/packages.js";
import { GpuManager } from "../gpu/manager.js";
import { GpuRegistry } from "../gpu/registry.js";
import { SshManager } from "../gpu/ssh.js";
import { GPU_TOOLS, callGpuTool } from "../gpu/tools.js";
import { finishRun, failRun, listRuns, provenanceForDelivery, recordMeasurement, recordNotRun, runSummary, startRun } from "./runs.js";
import { TerminalManager } from "./terminal.js";

const SSH_CONTAINER_PORT = 2222;

const CUA_UPKEEP = new Set([  "get_config", "set_config",
  "get_recording_state", "start_recording", "stop_recording", "replay_trajectory",
  "check_for_update", "install_ffmpeg", "check_permissions", "health_report", "debug_window_info",
  "get_agent_cursor_state", "set_agent_cursor_enabled", "set_agent_cursor_motion", "set_agent_cursor_style", "set_agent_cursor_theme",
  "get_session", "list_sessions", "get_session_state", "escalate_session", "end_session",
  "get_guide", "run_steps", "run_script", "install_extension",
  "browser_prepare", "browser_dialog", "browser_set_input_files", "browser_download",
]);

const CUA_SCREENSHOT_ALIAS: ToolDefinition = {
  name: "cua.screenshot",
  description: "Capture the current desktop as an image. Equivalent to cua.get_desktop_state.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const PROJECT_TOOLS: ToolDefinition[] = [
  {
    name: "project.status",
    description:
      "Show the staged project, current stage, deliverable checklist, and held keys. Pass context: true to also receive the active project/stage workflow when the model context has been compacted or lost.",
    inputSchema: {
      type: "object",
      properties: { context: { type: "boolean", description: "Include the full active workflow context. Default false." } },
      additionalProperties: false,
    },
  },
  {
    name: "project.notes",
    description:
      "Read or update the project's PROCESS.md and NEXT.md. agens maintains stage/loop events; use append to record decisions, failures, evidence paths, blockers, and next actions. Read is available at any time.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["read", "append", "set_next"] },
        file: { type: "string", enum: ["process", "next"], description: "Target for append. Default process." },
        text: { type: "string", description: "Text to append, or the replacement NEXT content for set_next." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "project.verify",
    description:
      "Run the current stage's declarative validators (file, hash, command). Writes VERIFY.json into the stage deliverables. stage.complete requires it when the stage declares validators.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "project.open_resource",
    description:
      "Open a template-declared restricted resource once (for example a holdout, quota, or instrument). agens records who opened it and when; a second open is refused.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "stage.complete",
    description:
      "Ask agens to verify the current stage's declared deliverables. If they pass, agens returns the stage's fixed questions; it does not promote until they are answered and approved. Blocked while a previous-stage key is held.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "answer_stage_questions",
    description:
      "Submit answers to the current stage's fixed questions after stage.complete has verified the deliverables. This tool only works during stage evaluation; it does not work as a general answer/chat tool.",
    inputSchema: {
      type: "object",
      properties: {
        stage: { type: "string", description: "Current stage id." },
        answers: {
          type: "array",
          description: "One answer per question.",
          items: {
            type: "object",
            properties: {
              question_id: { type: "string" },
              answer: { type: "string" },
            },
            required: ["question_id", "answer"],
            additionalProperties: false,
          },
        },
      },
      required: ["stage", "answers"],
      additionalProperties: false,
    },
  },
  {
    name: "stage.key_request",
    description:
      "Request an auto-issued key for a completed previous stage so its file folders become writable. Does not reload the previous stage workflow.",
    inputSchema: {
      type: "object",
      properties: { stage: { type: "string", description: "Previous stage id." } },
      required: ["stage"],
      additionalProperties: false,
    },
  },
  {
    name: "stage.key_release",
    description:
      "Release a previous-stage key. agens re-locks the stage, verifies deliverables, and returns path:line warnings for changed files.",
    inputSchema: {
      type: "object",
      properties: {
        stage: { type: "string", description: "Previous stage id." },
        key: { type: "string", description: "The key returned by stage.key_request." },
      },
      required: ["stage", "key"],
      additionalProperties: false,
    },
  },
  {
    name: "project.copy_deliverable",
    description:
      "Copy one previous-stage deliverable into the current stage without a stage key. The source stays read-only. The destination defaults to artifacts/previous/<stage>/ and may be set under the current stage's deliverables/, artifacts/, or logs/.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Previous stage id." },
        path: { type: "string", description: "Path relative to that stage's deliverables/ folder." },
        to: {
          type: "string",
          description: "Optional destination relative to the current stage, e.g. deliverables/MODEL-CARD.md. Defaults to artifacts/previous/<stage>/<path>.",
        },
        overwrite: { type: "boolean", description: "Replace an existing destination. Default false." },
      },
      required: ["from", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "loop_over",
    description:
      "Continue the active loop from its end stage. Requires the three iteration files in the end stage artifacts/iter/. Archives the current iteration, increments the iteration, and returns to the loop start stage after every loop at the gate is resolved.",
    inputSchema: {
      type: "object",
      properties: {
        loopId: { type: "string", description: "Loop id shown in the loop gate." },
        reason: { type: "string" },
      },
      required: ["loopId"],
      additionalProperties: false,
    },
  },
  {
    name: "loop_exit",
    description:
      "Close a loop at the current gate and allow promotion when no loops remain. Does not require iteration files.",
    inputSchema: {
      type: "object",
      properties: {
        loopId: { type: "string", description: "Loop id shown in the loop gate." },
        reason: { type: "string" },
      },
      required: ["loopId"],
      additionalProperties: false,
    },
  },
  {
    name: "create_loop",
    description:
      "Create a loop at runtime. start and end are stage ids; start must be before end; the end cannot be the final stage. Conditions are optional.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        maxIterations: { type: "number", minimum: 1, maximum: 10 },
        conditions: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string" }, text: { type: "string" }, action: { type: "string" } },
            required: ["text"],
            additionalProperties: false,
          },
        },
      },
      required: ["start", "end"],
      additionalProperties: false,
    },
  },
  {
    name: "loop_files",
    description:
      "Read the three iteration review files (summary, good, bad) for the current or a visible archived iteration of a loop.",
    inputSchema: {
      type: "object",
      properties: {
        loopId: { type: "string" },
        iteration: { type: "number", minimum: 1 },
      },
      required: ["loopId"],
      additionalProperties: false,
    },
  },
  {
    name: "previous_iter_data",
    description:
      "List, read, glob, or grep archived data from a previous loop iteration. Only the latest two archived iterations are exposed; older iterations remain archived but are not readable through this tool.",
    inputSchema: {
      type: "object",
      properties: {
        loopId: { type: "string" },
        iteration: { type: "number", minimum: 1 },
        stage: { type: "string", description: "Stage id inside the loop, or prev_iter_files for the three review files." },
        action: { type: "string", enum: ["list", "read", "glob", "grep"] },
        path: { type: "string" },
        pattern: { type: "string" },
        limit: { type: "number", minimum: 1, maximum: 1000 },
      },
      required: ["loopId", "iteration", "stage"],
      additionalProperties: false,
    },
  },
  {
    name: "run.start",
    description:
      "Start a recorded run. Captures project, stage, protocol, command, timestamps, workflow hash, and available input/dependency hashes. Measurements must declare their protocol.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional stable run id." },
        name: { type: "string" },
        protocol: { type: "string", description: "Evaluator or measurement protocol identity." },
        protocol_version: { type: "string" },
        task: { type: "string" },
        unit: { type: "string" },
        command: { type: "string" },
        cwd: { type: "string" },
        image: { type: "string" },
        seed: { type: "string" },
        repeat: { type: "number" },
      },
      required: ["name", "protocol"],
      additionalProperties: false,
    },
  },
  {
    name: "run.record",
    description:
      "Append one measurement to a running run. The protocol is stored with the value; agens never silently merges or ranks different protocols.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        name: { type: "string" },
        value: { type: "number" },
        unit: { type: "string" },
        protocol: { type: "string" },
        protocol_version: { type: "string" },
        split: { type: "string" },
        task: { type: "string" },
        metadata: { type: "object" },
      },
      required: ["run_id", "name", "value"],
      additionalProperties: false,
    },
  },
  {
    name: "run.finish",
    description:
      "Finish a running run. Requires an exit code or an explicit noMeasurementReason when no measurements were recorded.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        exit_code: { type: "number" },
        no_measurement_reason: { type: "string" },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "run.fail",
    description: "Mark a running run as failed with the exact error.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" }, error: { type: "string" } },
      required: ["run_id", "error"],
      additionalProperties: false,
    },
  },
  {
    name: "run.not_run",
    description:
      "Record a planned run that was not executed, with the reason and the claim it would have supported.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        protocol: { type: "string" },
        protocol_version: { type: "string" },
        task: { type: "string" },
        unit: { type: "string" },
        reason: { type: "string" },
        claim: { type: "string" },
      },
      required: ["name", "protocol", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "run.list",
    description: "List recorded runs for this project, optionally filtered by stage. Shows status and protocol labels.",
    inputSchema: {
      type: "object",
      properties: { stage: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "project.deliver",
    description:
      "Copy every stage's deliverables and the final deliverables to the configured host folder, default ~/Desktop/<project>-delivery. Usually runs automatically when the final stage completes.",
    inputSchema: {
      type: "object",
      properties: { destination: { type: "string", description: "Optional absolute host destination." } },
      additionalProperties: false,
    },
  },
];

/** Files and bytes under a path, without following symlinks. */
function measurePath(target: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (current: string): void => {
    const info = lstatSync(current);
    if (info.isDirectory()) {
      for (const entry of readdirSync(current)) walk(join(current, entry));
      return;
    }
    files += 1;
    if (info.isFile()) bytes += info.size;
  };
  try {
    walk(target);
  } catch {
    // A vanished or unreadable entry still counts as an attempted copy.
  }
  return { files, bytes };
}

export interface StartOptions {
  pull?: boolean;
  viewer?: boolean;
  agentName?: string | null;
  onLog?: (line: string) => void;
  /** Staged project name. Required when the environment has a staged workflow. */
  project?: string;
  /** Human-readable project title. Defaults to the slug. */
  projectTitle?: string;
  /** UI/human start without a project; the agent must bind one on attach. */
  projectOptional?: boolean;
}

export interface StopOptions {
  /** Leave a notice for the attached agent before the container stops. */
  notifyAgent?: boolean;
  /** Why agens stopped it by itself, for the activity log. */
  reason?: "agent detached" | "idle timeout" | "shutdown";
}

export interface RemoveOptions {
  keepImage?: boolean;
  /** Extra image refs to remove explicitly, e.g. old local derivative tags. */
  images?: string[];
  /** Delete the workspace disk and any named volume. Default: false. */
  deletePersistentStorage?: boolean;
}

export type InputAction =
  | { kind: "click"; x: number; y: number; button?: "left" | "middle" | "right"; count?: number }
  | { kind: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount?: number }
  | { kind: "key"; key: string }
  | { kind: "text"; text: string };

export interface CallOptions {
  /** Human control is allowed only through HTTP; MCP agents are refused while a person holds the desktop. */
  asUser?: boolean;
}

interface BridgeBundle {
  cua?: McpClient;
  mcp: Map<string, McpClient | HttpMcpClient>;
  mcpErrors: Map<string, string>;
  tools: ToolDefinition[];
  toolsAt: number;
}

function projectMountsMatch(
  actual: Array<{ Source?: string; Destination?: string; RW?: boolean }> | undefined,
  expected: Array<{ source: string; target: string; readonly?: boolean }>,
): boolean {
  if (!actual || actual.length !== expected.length) return false;
  const byTarget = new Map(actual.map((mount) => [mount.Destination, mount]));
  return expected.every((mount) => {
    const found = byTarget.get(mount.target);
    return Boolean(
      found
      && found.Source === mount.source
      && Boolean(found.RW) === !mount.readonly,
    );
  });
}

export class SessionManager {
  readonly docker: DockerRuntime;
  readonly catalog: Catalog;
  readonly store: Store;
  readonly paths: AgensPaths;
  readonly config: AgensConfig;
  readonly terminals: TerminalManager;
  readonly mcpOAuth: McpOAuthManager;
  readonly journal: Journal;
  readonly installCache: InstallCache;
  private readonly bridges = new Map<string, BridgeBundle>();
  private readonly detachTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly userTouchWrites = new Map<string, number>();
  private reaper: ReturnType<typeof setInterval> | null = null;
  private readonly noticeEvents = new EventEmitter();
  private readonly gpuManagers = new Map<string, GpuManager>();
  private readonly projectSshPorts = new Map<string, number>();
  private gpuRegistryInstance: GpuRegistry | undefined;

  constructor(options: { docker?: DockerRuntime; catalog?: Catalog; store?: Store; paths?: AgensPaths; config?: AgensConfig } = {}) {
    this.paths = options.paths ?? ensureHome(agensPaths());
    this.store = options.store ?? new Store(this.paths);
    this.catalog = options.catalog ?? new Catalog(this.store);
    this.config = options.config ?? loadConfig(this.paths);
    if (!options.docker) throw new Error("SessionManager requires a container runtime");
    this.docker = options.docker;
    this.journal = new Journal(this.paths);
    this.installCache = new InstallCache(join(this.paths.cache, "installs"));
    this.terminals = new TerminalManager({
      docker: this.docker,
      getSession: (ref) => this.getSession(ref),
      noteCommand: (sessionId, command) => this.noteTerminalCommand(sessionId, command),
      sshTarget: (session) => this.sshTargetFor(session),
    });
    this.mcpOAuth = new McpOAuthManager(this.catalog.mcps);
  }

  static async create(options: { containerCli?: string; paths?: AgensPaths; config?: AgensConfig } = {}): Promise<SessionManager> {
    const paths = options.paths ?? ensureHome(agensPaths());
    const config = options.config ?? loadConfig(paths);
    const docker = await DockerRuntime.detect(options.containerCli ?? config.containerCli);
    return new SessionManager({ docker, paths, config });
  }

  private sshTargetFor(session: SessionRecord): { container: string; port: number | null; cwd: string } {
    if (session.projectContainer) {
      return {
        container: session.projectContainer,
        port: session.projectSshPort ?? this.projectSshPorts.get(session.projectContainer) ?? null,
        cwd: session.projectStage ? `/workspace/stages/${session.projectStage}` : "/workspace",
      };
    }
    return {
      container: session.container,
      port: session.sshPort ?? null,
      cwd: session.workspacePath ?? "/workspace",
    };
  }

  /**
   * One activity event. Observability must never break the operation it
   * describes, so a failed write is swallowed.
   */
  private jot(
    env: string,
    kind: JournalKind,
    actor: JournalActor,
    summary: string,
    detail?: unknown,
    extra: { session?: string; agent?: string } = {},
  ): void {
    try {
      this.journal.record({ env, kind, actor, summary, detail, ...extra });
    } catch {
      // A missing log line is never worth failing a start, stop, or tool call.
    }
  }

  /** Records an agent-facing event once the environment for a session is known. */
  recordAgent(ref: string, kind: JournalKind, summary: string, detail?: unknown, agent?: string): void {
    const session = this.getSession(ref);
    if (!session) return;
    this.jot(session.env, kind, "agent", summary, detail, { session: session.id, agent });
  }

  sessionIdFor(envName: string): string {
    return `sess-${slugify(envName)}`;
  }

  containerNameFor(envName: string): string {
    return `agens-${containerSafeName(envName)}`;
  }

  volumeNameFor(manifest: Manifest): string {
    return manifest.spec.workspace.volume ?? defaultWorkspaceVolume(manifest.metadata.name);
  }

  workspaceHostFor(manifest: Manifest): string {
    const installed = this.catalog.get(manifest.metadata.name);
    if (!installed) throw new Error(`Environment "${manifest.metadata.name}" is not installed`);
    const base = installed.directory;
    const target = manifest.spec.workspace.hostPath
      ? resolve(base, manifest.spec.workspace.hostPath)
      : join(base, "workspace");
    const inside = relative(base, target);
    if (inside.startsWith("..") || isAbsolute(inside)) {
      throw new Error(`workspace.hostPath must stay inside the environment folder: ${manifest.spec.workspace.hostPath}`);
    }
    return target;
  }

  getSession(ref: string): SessionRecord | undefined {
    const sessions = this.store.sessions().sessions;
    if (sessions[ref]) return sessions[ref];
    return Object.values(sessions).find((session) => session.env === ref);
  }

  requireSession(ref: string): SessionRecord {
    const session = this.getSession(ref);
    if (!session) {
      const available = this.listSessions()
        .slice(0, 10)
        .map((entry) => `${entry.id} (${entry.env})`)
        .join(", ");
      throw new Error(
        `No session found for "${ref}".${available ? ` Available sessions: ${available}.` : ""} Run \`agens start ${ref}\` first.`,
      );
    }
    return session;
  }

  /** A session that can take commands; a stopped environment is started again. */
  async getSessionForCopy(ref: string): Promise<SessionRecord | null> {
    const session = this.getSession(ref);
    if (!session) return null;
    if (session.state === "ready" || session.state === "agent" || session.state === "user" || session.state === "starting") return session;
    try {
      const started = await this.start(session.env, { viewer: false });
      return started.session;
    } catch {
      return null;
    }
  }

  /**
   * Copies a file or folder in either direction between the host and the
   * environment workspace. A real copy, never a link: editing one side does not
   * change the other. Runs through the container engine, so it works the same for
   * a bind mount and a named volume, and neither side's location is echoed back to
   * an agent.
   */
  async copy(
    ref: string,
    options: { direction: "import" | "export"; hostPath: string; containerPath: string; overwrite: boolean; workspace: string },
  ): Promise<{ files: number; bytes: number; overwritten: boolean; target: string }> {
    const session = this.requireSession(ref);
    if (session.project) {
      throw new Error(
        "envs_copy is disabled for staged projects. Use project.deliver for the final pack, or access the project host folder directly.",
      );
    }
    const workspace = options.workspace.replace(/\/+$/, "") || "/workspace";
    const raw = options.containerPath.trim();
    const joined = raw.startsWith("/") ? raw : posix.join(workspace, raw);
    const containerPath = posix.normalize(joined);
    if (containerPath !== workspace && !containerPath.startsWith(`${workspace}/`)) {
      throw new Error(`The workspace path must stay inside ${workspace}.`);
    }
    const existing = await this.docker.execShell(session.container, `test -e ${shellQuote(containerPath)}`, { timeoutMs: 15_000 });

    if (options.direction === "import") {
      if (!existsSync(options.hostPath)) throw new Error("Source does not exist.");
      if (existing.code === 0) {
        if (!options.overwrite) throw new Error("Target already exists in the workspace; pass overwrite: true to replace it.");
        await this.docker.execShell(session.container, `rm -rf ${shellQuote(containerPath)}`, { timeoutMs: 120_000 });
      }
      await this.docker.execShell(session.container, `mkdir -p ${shellQuote(posix.dirname(containerPath))}`, { timeoutMs: 30_000 });
      const result = await this.docker.run(["cp", options.hostPath, `${session.container}:${containerPath}`], { timeoutMs: 900_000 });
      if (result.code !== 0) throw new Error(result.stderr.trim() || "Copying into the environment failed.");
      const measured = measurePath(options.hostPath);
      this.jot(session.env, "file.copy", "agent", `Copied ${measured.files} file(s), ${measured.bytes} bytes from the host into the workspace`, {
        direction: "import",
        target: posix.basename(containerPath) || "/",
        files: measured.files,
        bytes: measured.bytes,
        overwritten: existing.code === 0,
      });
      return { ...measured, overwritten: existing.code === 0, target: posix.basename(containerPath) || "/" };
    }

    if (existing.code !== 0) throw new Error("Source does not exist in the workspace.");
    const overwritten = existsSync(options.hostPath);
    if (overwritten) {
      if (!options.overwrite) throw new Error("Target already exists; pass overwrite: true to replace it.");
      rmSync(options.hostPath, { recursive: true, force: true });
    }
    mkdirSync(dirname(options.hostPath), { recursive: true });
    const result = await this.docker.run(["cp", `${session.container}:${containerPath}`, options.hostPath], { timeoutMs: 900_000 });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Copying out of the environment failed.");
    const measured = measurePath(options.hostPath);
    this.jot(session.env, "file.copy", "agent", `Copied ${measured.files} file(s), ${measured.bytes} bytes from the workspace to the host`, {
      direction: "export",
      target: posix.basename(containerPath),
      files: measured.files,
      bytes: measured.bytes,
      overwritten,
    });
    return { ...measured, overwritten, target: posix.basename(containerPath) };
  }

  listSessions(): SessionRecord[] {
    return Object.values(this.store.sessions().sessions).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  saveSession(session: SessionRecord): void {
    const file = this.store.sessions();
    file.sessions[session.id] = session;
    this.store.saveSessions(file);
  }

  /** Install, pull/check the image, and create the stopped container atomically. */
  async installEnvironment(input: {
    source: string;
    name?: string;
    remote?: boolean;
    template?: string;
    ref?: string;
    pull?: boolean;
    prepare?: boolean;
    onProgress?: (line: string) => void;
  }): Promise<InstalledEnvironment> {
    const progress = input.onProgress ?? (() => undefined);
    const request = {
      source: input.source,
      ...(input.name ? { name: input.name } : {}),
      ...(input.remote ? { remote: true } : {}),
      ...(input.template ? { template: input.template } : {}),
      ...(input.ref ? { ref: input.ref } : {}),
    };
    const before = new Map(this.catalog.list().map((entry) => [entry.name, entry]));
    this.installCache.prune();
    const cached = this.installCache.load(request);
    let installed: InstalledEnvironment | undefined;
    let resumedStage: InstallStage | null = null;
    let stage: InstallStage = "metadata";
    try {
      if (
        cached &&
        cached.stage !== "metadata" &&
        cached.stage !== "ready" &&
        cached.installed &&
        !before.has(cached.installed.name) &&
        this.cachedInstallUsable(cached.installed)
      ) {
        installed = cached.installed;
        resumedStage = cached.stage;
        this.catalog.saveInstalled(installed);
        progress(`Resuming cached install of ${installed.name} at the ${cached.stage} stage…`);
      } else {
        this.installCache.clear(request);
        installed = await this.catalog.installAsync(input.source, {
          name: input.name,
          remote: input.remote,
          template: input.template,
          ref: input.ref,
          onProgress: progress,
          skipSkillInstall: true,
        });
      }
      if (resumedStage === "prepare") {
        progress("Image and skills are already prepared; resuming container setup…");
      } else {
        stage = "image";
        const installDirectory = installed.directory;
        const installedManifest = readManifest(installDirectory);
        const skillCount = installedManifest.spec.skills.length;
        // A Docker build reads the installed directory as its context. Finish
        // writing skills first so the build cannot capture a partial download.
        const buildableImage = !installedManifest.spec.image.includes("@sha256:")
          && existsSync(join(installDirectory, "Dockerfile"));
        const description = skillCount
          ? buildableImage
            ? `the template image and ${skillCount} skill(s)`
            : `the image and ${skillCount} skill(s) in parallel`
          : "the template image";
        progress(`Preparing ${description}…`);
        const skillTask = skillCount
          ? ensureSkills(installedManifest, installDirectory, {
              force: true,
              log: (line) => progress(`Skills · ${line}`),
            })
          : Promise.resolve(null);
        const ensureImage = () => this.ensureEnvironmentImage(installedManifest, installDirectory, {
          pull: input.pull,
          forcePull: input.pull === true,
          log: (line) => progress(`Image · ${line}`),
        });
        const imageTask = buildableImage ? skillTask.then(ensureImage) : ensureImage();
        const [imageResult, skillResult] = await Promise.allSettled([imageTask, skillTask]);
        if (imageResult.status === "rejected") throw imageResult.reason;
        if (skillResult.status === "rejected") throw skillResult.reason;
        if (skillResult.status === "fulfilled" && skillResult.value?.errors.length) {
          throw new Error(
            `Environment ${installed.name} was installed, but required skills failed:\n${skillResult.value.errors
              .map((error) => `- ${error.skill}: ${error.error}`)
              .join("\n")}`,
          );
        }
        stage = "prepare";
      }
      stage = "prepare";
      if (input.prepare !== false) await this.prepare(installed.name, { log: (line) => progress(`Container · ${line}`) });
      stage = "ready";
      const result = this.catalog.get(installed.name) ?? installed;
      this.installCache.clear(request);
      return result;
    } catch (cause) {
      const current = installed ?? this.newInstallEntry(before);
      const previous = current ? before.get(current.name) : undefined;
      await this.rollbackInstall(current?.name, previous, progress);
      if (!previous) {
        this.installCache.save(request, {
          stage,
          ...(current ? { installed: current } : {}),
          lastError: cause instanceof Error ? cause.message : String(cause),
        });
      }
      throw cause instanceof Error ? cause : new Error(String(cause));
    }
  }

  /** The catalog entry created by an install that failed during metadata/skills. */
  private newInstallEntry(before: Map<string, InstalledEnvironment>): InstalledEnvironment | undefined {
    const added = this.catalog.list().filter((entry) => !before.has(entry.name));
    return added.length === 1 ? added[0] : undefined;
  }

  private cachedInstallUsable(installed: InstalledEnvironment): boolean {
    if (
      !installed.name ||
      !installed.directory ||
      !installed.manifestPath ||
      !installed.image ||
      !existsSync(installed.directory) ||
      !existsSync(installed.manifestPath)
    ) {
      return false;
    }
    try {
      // The source may have changed between attempts. Only resume when the
      // copied manifest still points at the image recorded in the snapshot.
      const manifest = readManifest(installed.directory);
      return manifest.metadata.name === installed.name && manifest.spec.image === installed.image;
    } catch {
      return false;
    }
  }

  private async rollbackInstall(
    name: string | undefined,
    previous: InstalledEnvironment | undefined,
    progress: (line: string) => void,
  ): Promise<void> {
    if (!name) {
      progress("Install failed before an environment was created; no catalog entry was added.");
      return;
    }
    if (!previous) {
      const container = this.containerNameFor(name);
      if (await this.docker.containerExists(container).catch(() => false)) {
        await this.docker.removeContainer(container).catch(() => undefined);
      }
      try {
        // Keep the copied files and workspace so Retry can resume from the
        // failed stage. The cache record decides whether they are reusable.
        this.catalog.forget(name, { removeDirectory: false, keepStorage: true });
      } catch {
        // The catalog entry may not exist yet (failure before registration).
      }
      progress(`Install of ${name} failed; kept its files for a retry.`);
      return;
    }
    this.catalog.saveInstalled(previous);
    progress(`Restored the previous installation of ${name}.`);
  }

  /**
   * Ensure the installed environment's image is available.
   *
   * A template that ships a Dockerfile is a build recipe: build it with the
   * local Docker cache instead of pulling a separate registry image. Published
   * images are still pulled when no Dockerfile exists. `forcePull` is reserved
   * for an explicit `agens install --pull`.
   */
  private async ensureEnvironmentImage(
    manifest: Manifest,
    directory: string,
    options: { pull?: boolean; forcePull?: boolean; log?: (line: string) => void } = {},
  ): Promise<"present" | "built" | "pulled"> {
    const image = manifest.spec.image;
    const log = options.log ?? (() => undefined);
    if (await this.docker.imageExists(image)) {
      if (!options.forcePull) return "present";
      await this.docker.pull(image, log);
      this.jot(manifest.metadata.name, "image.pull", "agens", `Pulled image ${image} for ${manifest.metadata.name}`, { image });
      return "pulled";
    }

    const dockerfile = join(directory, "Dockerfile");
    const canBuild = !image.includes("@sha256:") && existsSync(dockerfile);
    if (canBuild && !options.forcePull) {
      log(`Building ${image} from the template Dockerfile…`);
      await this.docker.build(image, directory, {
        labels: {
          "com.agens.env": manifest.metadata.name,
          "com.agens.image": "1",
        },
        onLine: (line) => log(line),
      });
      this.jot(manifest.metadata.name, "image.build", "agens", `Built image ${image} for ${manifest.metadata.name}`, { image });
      return "built";
    }

    if (options.pull === false) {
      throw new Error(
        `Image ${image} is not present, the template has no buildable Dockerfile, and --no-pull was set`,
      );
    }
    await this.docker.pull(image, log);
    this.jot(manifest.metadata.name, "image.pull", "agens", `Pulled image ${image} for ${manifest.metadata.name}`, { image });
    return "pulled";
  }

  /** Create the stopped container at install time so the first start is quick. */
  async prepare(envName: string, options: { log?: (line: string) => void } = {}): Promise<{ container: string; created: boolean }> {
    const manifest = this.catalog.manifest(envName);
    const name = manifest.metadata.name;
    const container = this.containerNameFor(name);
    const log = options.log ?? (() => undefined);
    const installed = this.catalog.get(name);
    if (!installed) throw new Error(`Environment "${name}" is not installed`);
    await this.ensureEnvironmentImage(manifest, installed.directory, { log });
    const workspaceHost = manifest.spec.workspace.mode === "bind" ? this.workspaceHostFor(manifest) : undefined;
    if (workspaceHost) mkdirSync(workspaceHost, { recursive: true, mode: 0o700 });
    if (await this.docker.containerExists(container)) return { container, created: false };
    const volume = this.volumeNameFor(manifest);
    if (manifest.spec.workspace.mode === "volume") {
      await this.docker.ensureVolume(volume);
      await this.docker.ensureVolumeOwner(volume, manifest.spec.workspace.path, manifest.spec.container.user, manifest.spec.image);
    }
    const wantsViewer = manifest.spec.desktop.enabled && manifest.spec.desktop.viewer !== "none";
    const viewerPort = wantsViewer ? await freeLoopbackPort() : undefined;
    // SSH is a first-class agens endpoint. Do not depend on the image declaring
    // EXPOSE 2222; sshd is prepared (and installed when needed) on first connect.
    const sshPort = await freeLoopbackPort();
    const envHash = sha256(JSON.stringify(manifest.spec.env));
    const runtimeDir = manifest.spec.runtime.cua ? await ensureCuaRuntime(this.paths, this.docker) : undefined;
    log(`Creating ${container}…`);
    await this.docker.createContainer({
      name: container,
      image: manifest.spec.image,
      envName: name,
      workspaceVolume: manifest.spec.workspace.mode === "volume" ? volume : undefined,
      workspaceHostDir: workspaceHost,
      workspacePath: manifest.spec.workspace.path,
      runtimeDir,
      runtimeMount: runtimeDir ? manifest.spec.runtime.mount : undefined,
      viewerPort,
      viewerContainerPort: manifest.spec.desktop.port,
      sshPort,
      sshContainerPort: SSH_CONTAINER_PORT,
      envHash,
      env: {
        ...manifest.spec.env,
        DISPLAY: manifest.spec.desktop.display,
        AGENS_ENV: name,
        ...(manifest.spec.desktop.password
          ? { LAB_DESKTOP_PASSWORD: manifest.spec.desktop.password, VNC_PW: manifest.spec.desktop.password }
          : {}),
      },
      cpus: manifest.spec.resources.cpus,
      memory: manifest.spec.resources.memory,
      pids: manifest.spec.resources.pids,
      shm: manifest.spec.resources.shm,
      workdir: manifest.spec.container.workdir,
      user: manifest.spec.container.user,
      entrypoint: manifest.spec.container.entrypoint,
      command: manifest.spec.container.command,
      privileged: manifest.spec.container.privileged,
      extraArgs: manifest.spec.container.extraArgs,
      network: manifest.spec.permissions.network === "none" ? "none" : "bridge",
    });
    return { container, created: true };
  }

  async start(envName: string, options: StartOptions = {}): Promise<{ session: SessionRecord; manifest: Manifest }> {
    const manifest = this.catalog.manifest(envName);
    const name = manifest.metadata.name;
    const sessionId = this.sessionIdFor(name);
    const container = this.containerNameFor(name);
    const volume = this.volumeNameFor(manifest);
    const log = options.onLog ?? (() => undefined);
    const now = Date.now();
    const installed = this.catalog.get(name);
    if (!installed) throw new Error(`Environment "${name}" is not installed`);
    if (installed.image !== manifest.spec.image) {
      installed.image = manifest.spec.image;
      installed.images = [...new Set([...(installed.images ?? []), manifest.spec.image])];
      this.catalog.saveInstalled(installed);
    }
    if (installed.mcp === undefined && manifest.spec.mcp.length) {
      installed.mcp = this.catalog.mcps.link(name, manifest.spec.mcp, installed.source);
      this.catalog.saveInstalled(installed);
    }
    const scriptSourceDir = this.stageScripts(manifest, installed);
    const staged = findStagedWorkflow(installed.directory, installed.workflows ?? []);
    const environmentScriptMounts = !staged && scriptSourceDir
      ? scriptMounts(scriptSourceDir, manifest.spec.workspace.path, manifest.spec.scripts)
      : [];
    const requestedProject = options.project?.trim() ? projectSlugFrom(options.project) : null;
    const currentSession = this.getSession(sessionId);
    const boundProject = currentSession?.project ?? null;
    let projectState: ProjectState | null = null;
    if (staged) {
      const slug = requestedProject ?? boundProject;
      if (!slug) {
        if (!options.projectOptional) {
          throw new Error(
            `Environment "${name}" uses staged projects. Pass project: "<name>" when starting or attaching.`,
          );
        }
      } else {
        if (boundProject && requestedProject && boundProject !== requestedProject) {
          throw new Error(
            `This session is already bound to project "${boundProject}". Start a new session for "${requestedProject}".`,
          );
        }
        const other = this.listSessions().find(
          (entry) => entry.id !== sessionId && entry.env === name && entry.project === slug && entry.state !== "stopped",
        );
        if (other) {
          throw new Error(
            `Project "${slug}" is already active in session ${other.id}. Stop that session or choose another project name.`,
          );
        }
        projectState = loadProjectState(this.paths, name, slug);
        if (projectState) {
          if (!existsSync(projectState.root)) {
            throw new Error(
              `Project "${slug}" has agens state but its host folder is missing: ${projectState.root}. Remove the state or choose another project name.`,
            );
          }
          projectState = refreshProject(projectState);
          saveProjectState(this.paths, projectState);
        } else {
          projectState = scaffoldProject({
            paths: this.paths,
            env: name,
            slug,
            title: options.projectTitle,
            workflow: staged,
            envDisclosure: disclosedEnvVariables(manifest),
            references: manifest.spec.references,
            scripts: agentScripts(manifest.spec.scripts, manifest.spec.workspace.path),
            ...(manifest.spec.cloudGpu?.enabled
              ? {
                  gpu: {
                    available: true,
                    summary: cloudGpuSummary(manifest),
                    tools: ["gpu.provision", "gpu.offers", "gpu.status", "gpu.describe", "gpu.sync", "gpu.files", "gpu.job.start", "gpu.job.status", "gpu.job.logs", "gpu.job.cancel", "gpu.fetch", "gpu.terminate"],
                  },
                }
              : {}),
          });
        }
        const disclosed = disclosedEnvVariables(manifest);
        projectState.envDisclosure = disclosed.length ? disclosed : undefined;
        projectState.references = manifest.spec.references?.length ? manifest.spec.references : undefined;
        projectState.scripts = manifest.spec.scripts.length
          ? agentScripts(manifest.spec.scripts, manifest.spec.workspace.path)
          : undefined;
        projectState.gpu = manifest.spec.cloudGpu?.enabled
          ? {
              available: true,
              summary: cloudGpuSummary(manifest),
              tools: ["gpu.provision", "gpu.offers", "gpu.status", "gpu.describe", "gpu.sync", "gpu.files", "gpu.job.start", "gpu.job.status", "gpu.job.logs", "gpu.job.cancel", "gpu.fetch", "gpu.terminate"],
            }
          : undefined;
        saveProjectState(this.paths, projectState);
      }
    } else if (requestedProject) {
      throw new Error(
        `Environment "${name}" has no staged workflow, so it does not accept a project name. Remove project: "${requestedProject}".`,
      );
    }
    const workspaceHost = manifest.spec.workspace.mode === "bind" ? this.workspaceHostFor(manifest) : undefined;
    if (workspaceHost) mkdirSync(workspaceHost, { recursive: true, mode: 0o700 });
    // A start must not wait on optional vendor downloads. Required skills are
    // still enforced; optional skills are installed by the install/update path.
    const skillSync = await ensureSkills(manifest, installed.directory, { log, skipOptional: true });
    this.jot(name, "skill.list", "agens", `Prepared ${name} skills: ${[...skillSync.installed, ...skillSync.repaired, ...skillSync.skipped].join(", ") || "none"}`, {
      installed: skillSync.installed,
      repaired: skillSync.repaired,
      skipped: skillSync.skipped,
      errors: skillSync.errors,
    });
    if (skillSync.errors.length) {
      this.jot(name, "session.error", "agens", `Could not prepare skills for ${name}: ${skillSync.errors.map((error) => `${error.skill}: ${error.error}`).join("; ")}`, skillSync.errors, { session: sessionId });
      throw new Error(
        `Required skills could not be prepared for ${name}:\n${skillSync.errors
          .map((error) => `- ${error.skill}: ${error.error}`)
          .join("\n")}`,
      );
    }

    let session = this.getSession(sessionId);
    let inspect = await this.docker.inspectContainer(container);
    let existing = Boolean(inspect);
    const wasRunning = inspect?.State?.Running === true;
    const everStarted = Boolean(inspect?.State?.StartedAt && !inspect.State.StartedAt.startsWith("0001-01-01"));
    // Volume ownership only needs repair for a new volume or a container that has
    // never started. Re-running a throwaway container on every warm start is costly.
    let needsVolumeOwnerRepair = manifest.spec.workspace.mode === "volume" && (!existing || !everStarted);
    if (!existing) {
      await this.ensureEnvironmentImage(manifest, installed.directory, {
        pull: options.pull,
        log,
      });
    }
    if (existing && needsVolumeOwnerRepair && !wasRunning) {
      // A prepared container may have been created before the volume was
      // initialized, or by an older agens version. Repair ownership before the
      // unprivileged container starts.
      await this.docker.ensureVolume(volume);
      await this.docker.ensureVolumeOwner(volume, manifest.spec.workspace.path, manifest.spec.container.user, manifest.spec.image);
    }
    const wantsViewer = manifest.spec.desktop.enabled && manifest.spec.desktop.viewer !== "none" && options.viewer !== false;
    const cuaRuntimeDir = manifest.spec.runtime.cua ? await ensureCuaRuntime(this.paths, this.docker) : undefined;
    const envHash = sha256(JSON.stringify(manifest.spec.env));

    if (existing) {
      const currentImage = inspect?.Config?.Image;
      if (currentImage && currentImage !== manifest.spec.image && currentImage !== manifest.spec.image.split("@")[0]) {
        throw new Error(
          `Container ${container} uses ${currentImage}, but the environment now wants ${manifest.spec.image}. Run \`agens remove ${name}\` and start again. Persistent storage is kept by default.`,
        );
      }
      const expectedType = manifest.spec.workspace.mode === "bind" ? "bind" : manifest.spec.workspace.mode === "volume" ? "volume" : "";
      const expectedSource = manifest.spec.workspace.mode === "bind" ? workspaceHost : manifest.spec.workspace.mode === "volume" ? volume : undefined;
      const mount = inspect?.Mounts?.find((entry) => entry.Destination === manifest.spec.workspace.path);
      // Docker reports a named volume's host path in Mounts.Source and the
      // volume name in Mounts.Name. Compare the right field, otherwise every
      // start looks like a mount change and recreates the container.
      const sourceChanged = Boolean(expectedSource && (
        expectedType === "volume" ? mount?.Name !== expectedSource : mount?.Source !== expectedSource
      ));
      if (expectedType && mount && (mount.Type !== expectedType || sourceChanged)) {
        log(`Workspace mount changed for ${container}; recreating the container while keeping the workspace…`);
        this.jot(name, "session.recreate", "agens", `Recreated ${container}: the workspace mount changed (storage kept)`, { container, reason: "workspace mount" });
        await this.docker.removeContainer(container);
        existing = false;
        inspect = null;
        needsVolumeOwnerRepair = manifest.spec.workspace.mode === "volume";
      }
      const currentEnvHash = inspect?.Config?.Labels?.["com.agens.env-hash"];
      if (existing && currentEnvHash !== envHash) {
        if (inspect?.State?.Running === true) {
          log(`Environment variables changed; stop and start ${name} to apply them.`);
        } else {
          log(`Environment variables changed; recreating ${container} while keeping the workspace…`);
          this.jot(name, "session.recreate", "agens", `Recreated ${container} to apply environment variables (storage kept)`, { container, reason: "env changed" });
          await this.docker.removeContainer(container);
          existing = false;
          inspect = null;
          needsVolumeOwnerRepair = manifest.spec.workspace.mode === "volume";
        }
      }
      if (existing && !viewerPortFromInspect(inspect, SSH_CONTAINER_PORT)) {
        if (inspect?.State?.Running === true) {
          log(`This existing container has no SSH port; stop and start it again to enable the SSH terminal.`);
        } else {
          log(`Recreating ${container} to enable the SSH terminal while keeping the workspace…`);
          this.jot(name, "session.recreate", "agens", `Recreated ${container} to enable the SSH terminal (storage kept)`, { container, reason: "ssh port" });
          await this.docker.removeContainer(container);
          existing = false;
          inspect = null;
          needsVolumeOwnerRepair = manifest.spec.workspace.mode === "volume";
        }
      }
      const capabilities = new Set((inspect?.HostConfig?.CapAdd ?? []).map((capability) => capability.replace(/^CAP_/, "")));
      if (existing && (!capabilities.has("SYS_CHROOT") || !capabilities.has("AUDIT_WRITE"))) {
        if (inspect?.State?.Running === true) {
          log(`This existing container cannot run SSH yet; stop and start it again to enable the SSH terminal.`);
        } else {
          log(`Recreating ${container} with the SSH capabilities while keeping the workspace…`);
          this.jot(name, "session.recreate", "agens", `Recreated ${container} with the SSH capabilities (storage kept)`, { container, reason: "ssh capabilities" });
          await this.docker.removeContainer(container);
          existing = false;
          inspect = null;
          needsVolumeOwnerRepair = manifest.spec.workspace.mode === "volume";
        }
      }
      if (existing && environmentScriptMounts.length) {
        const readOnlyTargets = new Set(
          (inspect?.Mounts ?? [])
            .filter((mount) => mount.RW === false)
            .map((mount) => mount.Destination)
            .filter((destination): destination is string => Boolean(destination)),
        );
        const missingScripts = environmentScriptMounts.some((mount) => !readOnlyTargets.has(mount.target));
        if (missingScripts) {
          if (inspect?.State?.Running === true) {
            log(`Template scripts are not protected in this running container; stop and start ${name} to apply.`);
          } else {
            log(`Recreating ${container} to apply read + execute script mounts while keeping the workspace…`);
            this.jot(name, "session.recreate", "agens", `Recreated ${container} to apply read + execute template scripts (storage kept)`, { container, reason: "template scripts" });
            await this.docker.removeContainer(container);
            existing = false;
            inspect = null;
            needsVolumeOwnerRepair = manifest.spec.workspace.mode === "volume";
          }
        }
      }
      if (existing && inspect?.State?.Running !== true) {
        log(`Starting ${container}…`);
        await this.docker.startContainer(container);
      }
    }
    if (!existing) {
      if (manifest.spec.workspace.mode === "volume") {
        log(`Ensuring volume ${volume}…`);
        await this.docker.ensureVolume(volume);
        await this.docker.ensureVolumeOwner(volume, manifest.spec.workspace.path, manifest.spec.container.user, manifest.spec.image);
      }
      const viewerPort = wantsViewer ? await freeLoopbackPort() : undefined;
      const sshPort = await freeLoopbackPort();
      log(`Creating ${container}${viewerPort ? ` (viewer on 127.0.0.1:${viewerPort})` : ""}${sshPort ? ` (SSH on 127.0.0.1:${sshPort})` : ""}…`);
      await this.docker.runContainer({
        name: container,
        image: manifest.spec.image,
        envName: name,
        workspaceVolume: manifest.spec.workspace.mode === "volume" ? volume : undefined,
        workspaceHostDir: workspaceHost,
        workspacePath: manifest.spec.workspace.path,
        mounts: environmentScriptMounts,
        runtimeDir: cuaRuntimeDir,
        runtimeMount: cuaRuntimeDir ? manifest.spec.runtime.mount : undefined,
        viewerPort,
        viewerContainerPort: manifest.spec.desktop.port,
        sshPort,
        sshContainerPort: SSH_CONTAINER_PORT,
        envHash,
        env: {
          ...manifest.spec.env,
          DISPLAY: manifest.spec.desktop.display,
          AGENS_ENV: name,
          ...(manifest.spec.desktop.password
            ? { LAB_DESKTOP_PASSWORD: manifest.spec.desktop.password, VNC_PW: manifest.spec.desktop.password }
            : {}),
        },
        cpus: manifest.spec.resources.cpus,
        memory: manifest.spec.resources.memory,
        pids: manifest.spec.resources.pids,
        shm: manifest.spec.resources.shm,
        workdir: manifest.spec.container.workdir,
        user: manifest.spec.container.user,
        entrypoint: manifest.spec.container.entrypoint,
        command: manifest.spec.container.command,
        privileged: manifest.spec.container.privileged,
        extraArgs: manifest.spec.container.extraArgs,
        network: manifest.spec.permissions.network === "none" ? "none" : "bridge",
      });
    }

    if (needsVolumeOwnerRepair) {
      // Docker may initialize an empty named volume from the image after the
      // first container start. Repair ownership once the container is running;
      // this is the first point where the volume is guaranteed initialized.
      await this.docker.ensureVolumeOwner(volume, manifest.spec.workspace.path, manifest.spec.container.user, manifest.spec.image);
    }

    const finalInspect = await this.docker.inspectContainer(container);
    const viewerPort = viewerPortFromInspect(finalInspect, manifest.spec.desktop.port);
    const sshPort = viewerPortFromInspect(finalInspect, SSH_CONTAINER_PORT);
    if (wantsViewer && !viewerPort) {
      log(`This existing container has no viewer port; run \`docker rm -f ${container}\` and start again to enable the live desktop.`);
    }
    session = {
      id: sessionId,
      env: name,
      container,
      volume,
      workspaceHost: workspaceHost ?? null,
      workspacePath: manifest.spec.workspace.path,
      project: projectState?.slug ?? null,
      projectRoot: projectState?.root ?? null,
      projectContainer: null,
      projectSshPort: null,
      projectStage: projectState?.currentStage ?? null,
      viewerPort,
      viewerUrl: viewerPort && wantsViewer ? this.viewerUrl(manifest, viewerPort) : null,
      sshPort,
      sshUser: manifest.spec.env.LAB_USER ?? manifest.spec.env.USER ?? "lab",
      state: "starting",
      createdAt: session?.createdAt ?? now,
      updatedAt: now,
      lastAgentAt: now,
      lastUserAt: session?.lastUserAt ?? null,
      control: session?.control?.holder === "user" ? session.control : { holder: "agent", since: now },
      agentName: options.agentName ?? session?.agentName ?? null,
      agentMessages: session?.agentMessages ?? [],
      collaboration: session?.collaboration ?? null,
    };
    this.saveSession(session);

    // SSH is a first-class endpoint. Warm it in the background while the desktop
    // and health checks start so the first Connect click does not pay setup cost.
    if (!projectState) void this.terminals.warm(session, true);

    try {
      // The desktop daemon, the health probe, and file-only template prep are
      // independent. Run them together so a deadline is not the sum of all three.
      const cuaTask = manifest.spec.runtime.cua
        ? (async () => {
            log("Starting Cua driver…");
            await startCuaDaemon(this.docker, manifest, container);
          })()
        : Promise.resolve();
      const healthTask = (async () => {
        if (!manifest.spec.health.command?.length) return;
        log("Running health check…");
        let health: Awaited<ReturnType<DockerRuntime["exec"]>> | undefined;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          health = await this.docker.exec(container, manifest.spec.health.command, {
            timeoutMs: manifest.spec.health.timeoutMs,
            workdir: manifest.spec.workspace.path,
          });
          if (health.code === 0) break;
          if (attempt < 2) {
            log(`Health check failed; retrying (${attempt + 1}/2)…`);
            await new Promise((resolve) => setTimeout(resolve, 750));
          }
        }
        if (!health || health.code !== 0) {
          throw new Error(`Health check failed: ${health?.stderr.trim() || health?.stdout.trim() || `exit ${health?.code ?? 1}`}`);
        }
      })();
      const scriptsTask = this.prepareTemplateScripts(manifest, session, projectState);
      await Promise.all([cuaTask, healthTask, scriptsTask]);
      if (manifest.spec.cloudGpu?.enabled) {
        const plan = localPackagePlan(manifest.spec.cloudGpu);
        if (!plan.empty) {
          log(`Installing local GPU package set (${plan.packages.length} package(s))…`);
          try {
            const installed = await this.docker.execShell(container, plan.script, {
              timeoutMs: 20 * 60_000,
              workdir: manifest.spec.workspace.path,
              // The image may run as a non-root project user. The trusted template
              // install runs as root so system site-packages are writable; the
              // agent's own shell stays unprivileged.
              user: "root",
            });
            if (installed.code !== 0) {
              const message = `Local GPU package install failed: ${installed.stderr.trim() || installed.stdout.trim() || `exit ${installed.code}`}`;
              log(message);
              this.pushNotice(session.id, {
                level: "warning",
                kind: "gpu.local_packages",
                text: `${message}. Install uv or pip in the environment, or add the packages to the project's uv environment.`,
              });
            }
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            log(`Local GPU package install skipped: ${message}`);
            this.pushNotice(session.id, {
              level: "warning",
              kind: "gpu.local_packages",
              text: `Local GPU package install could not run: ${message}. The remote GPU is unaffected; install local packages with uv or pip if the CPU smoke test needs them.`,
            });
          }
        }
      }
      if (projectState) {
        log(`Starting project container for ${projectState.slug}…`);
        session.projectContainer = await this.ensureProjectContainer(manifest, projectState, session);
        session.projectRoot = projectState.root;
        session.projectStage = projectState.currentStage;
        void this.terminals.warm(session, true);
      }
      session.state = session.control?.holder === "user" ? "user" : "ready";
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(name, "session.start", session.agentName ? "agent" : "agens", `Started ${name} in ${container}${session.viewerPort ? ` with the viewer on ${session.viewerPort}` : ""}${session.sshPort ? ` and SSH on ${session.sshPort}` : ""}`, {
        image: manifest.spec.image,
        container,
        volume,
        workspaceHost: session.workspaceHost ?? null,
        viewerUrl: session.viewerUrl ?? null,
        skills: skillSync.installed.length || skillSync.repaired.length ? { installed: skillSync.installed, repaired: skillSync.repaired } : "already present",
      }, { session: sessionId, agent: session.agentName ?? undefined });
      return { session, manifest };
    } catch (error) {
      session.state = "error";
      session.error = error instanceof Error ? error.message : String(error);
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(name, "session.error", "agens", `Starting ${name} failed: ${session.error}`, { error: session.error, image: manifest.spec.image }, { session: sessionId });
      throw error;
    }
  }

  async projectForSession(session: SessionRecord): Promise<ProjectState | null> {
    if (!session.project) return null;
    const state = loadProjectState(this.paths, session.env, session.project);
    if (!state) throw new Error(`Project state is missing for ${session.project}`);
    return refreshProject(state);
  }

  async projectStatus(ref: string): Promise<{ state: ProjectState; summary: Record<string, unknown>; context: string }> {
    const session = this.requireSession(ref);
    const state = await this.projectForSession(session);
    if (!state) throw new Error("This session is not bound to a staged project");
    saveProjectState(this.paths, state);
    const context = projectContext(state);
    recordContext(this.paths, state, "status", context);
    return {
      state,
      summary: { ...projectSummary(state), runs: runSummary(this.paths, state) },
      context,
    };
  }

  async projectAction(ref: string, action: string, args: Record<string, unknown>): Promise<ToolResult> {
    const session = this.requireSession(ref);
    const manifest = this.catalog.manifest(session.env);
    const state = await this.projectForSession(session);
    if (!state) return error("This session is not bound to a staged project. Start with a project name.");
    if (action === "status") {
      saveProjectState(this.paths, state);
      const includeContext = args.context === true;
      const runs = runSummary(this.paths, state);
      const runLines = runs.total
        ? `\nRuns: ${runs.total} total, ${runs.running} running, ${runs.completed} completed, ${runs.failed} failed, ${runs.notRun} not run.\nProtocols: ${runs.protocols.join(", ") || "none"}`
        : "\nRuns: none recorded.";
      return {
        content: [{ type: "text", text: `${projectStatusText(state)}${runLines}` }],
        structuredContent: {
          project: projectSummary(state),
          runs,
          ...(includeContext ? (() => { const context = projectContext(state); recordContext(this.paths, state, "status:context", context); return { context }; })() : {}),
        },
      };
    }
    if (action === "notes") {
      const requested = String(args.action ?? "read").toLowerCase();
      if (requested === "read") {
        const notes = readProjectNotes(state);
        return {
          content: [{ type: "text", text: `## PROCESS.md\n\n${notes.process}\n\n## NEXT.md\n\n${notes.next}` }],
          structuredContent: { directory: notes.directory, process: notes.process, next: notes.next },
        };
      }
      if (requested === "append") {
        const text = String(args.text ?? "").trim();
        if (!text) return error("project.notes append requires text");
        const file = args.file === "next" ? "next" : "process";
        const notes = appendProjectNote(state, text, file);
        return {
          content: [{ type: "text", text: `Appended to ${file === "next" ? "NEXT.md" : "PROCESS.md"}.\n\n${file === "next" ? notes.next : notes.process}` }],
          structuredContent: { directory: notes.directory, process: notes.process, next: notes.next },
        };
      }
      if (requested === "set_next") {
        const text = String(args.text ?? "").trim();
        if (!text) return error("project.notes set_next requires text");
        const notes = setNextNote(state, text);
        return {
          content: [{ type: "text", text: `Updated NEXT.md.\n\n${notes.next}` }],
          structuredContent: { directory: notes.directory, process: notes.process, next: notes.next },
        };
      }
      return error('project.notes action must be "read", "append", or "set_next"');
    }
    if (action === "verify") {
      const stage = state.stages.find((entry) => entry.id === state.currentStage);
      if (!stage) return error("No current stage");
      const checks: VerifyCheck[] = [...verifyFileChecks(state, stage.id)];
      const runChecks = stage.verify.filter((spec) => spec.type === "command" && spec.command?.length);
      const container = session.projectContainer ?? session.container;
      const user = manifest.spec.container.user ?? manifest.spec.env.LAB_USER ?? "1000:1000";
      for (const spec of runChecks) {
        const command = spec.command!.map((part) => shellQuote(part)).join(" ");
        const result = await this.docker.execShell(container, command, {
          workdir: `/workspace/stages/${stage.id}`,
          user,
          timeoutMs: 120_000,
        });
        checks.push({
          type: "command",
          target: spec.command!.join(" "),
          ok: result.code === 0,
          detail: result.code === 0 ? undefined : (result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`).slice(0, 500),
        });
      }
      if (state.budget?.diskFreeGb !== undefined) {
        const df = await this.docker.execShell(container, "df -Pk /workspace 2>/dev/null | tail -1", {
          workdir: `/workspace/stages/${stage.id}`,
          user,
          timeoutMs: 30_000,
        }).catch(() => null);
        const fields = df?.stdout.trim().split(/\s+/) ?? [];
        const availableKb = Number(fields[3] ?? 0);
        const freeGb = availableKb / 1024 / 1024;
        checks.push({
          type: "resource",
          target: `diskFreeGb >= ${state.budget.diskFreeGb}`,
          ok: Number.isFinite(freeGb) && freeGb >= state.budget.diskFreeGb,
          detail: `${freeGb.toFixed(2)} GiB free`,
        });
      }
      const report = { stage: stage.id, ok: checks.every((entry) => entry.ok), checkedAt: Date.now(), checks };
      const target = join(state.root, "stages", stage.id, "deliverables", "VERIFY.json");
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o644 });
      return {
        content: [
          {
            type: "text",
            text: [
              `Validators for ${stage.id}: ${report.ok ? "passed" : "failed"}.`,
              ...checks.map((entry) => `${entry.ok ? "ok" : "FAIL"} ${entry.type} ${entry.target}${entry.detail ? ` — ${entry.detail}` : ""}`),
              `Wrote ${relative(state.root, target)}.`,
            ].join("\n"),
          },
        ],
        structuredContent: { verify: report, project: projectSummary(state) },
      };
    }
    if (action === "open_resource") {
      const opened = openRestrictedResource(this.paths, state, String(args.id ?? ""), "agent");
      if (!opened.ok) return error(opened.error ?? "Could not open the restricted resource");
      return {
        content: [{ type: "text", text: `Opened restricted resource ${opened.opened?.id} at ${new Date(opened.opened!.at).toISOString()}. It cannot be opened again.` }],
        structuredContent: { opened: opened.opened, project: projectSummary(opened.state) },
      };
    }
    if (action === "complete") {
      const allowed = canCompleteCurrent(state);
      if (!allowed.ok) return error(allowed.reason ?? "A stage key is held");
      const result = completeStage(this.paths, state, state.currentStage);
      if (result.needsAnswers) {
        return {
          content: [
            {
              type: "text",
              text: [
                `Deliverables for stage ${state.currentStage} passed.`,
                "Answer the stage questions with `answer_stage_questions`. agens will not promote until the answers are submitted and approved.",
                "",
                formatQuestions(result.questions ?? result.review?.questions ?? []),
              ].join("\n"),
            },
          ],
          structuredContent: {
            stage: state.currentStage,
            project: projectSummary(result.state),
            review: result.review,
            questions: result.questions ?? result.review?.questions ?? [],
            needsAnswers: true,
          },
        };
      }
      if (result.awaitingUser) {
        return {
          content: [
            {
              type: "text",
              text: `Stage ${state.currentStage} is awaiting reviewer approval. The worker agent cannot approve it. The reviewer can approve, interrupt, reject, or talk through the UI/CLI/TUI.`,
            },
          ],
          structuredContent: {
            stage: state.currentStage,
            project: projectSummary(result.state),
            review: result.review,
            awaitingUser: true,
          },
        };
      }
      if (!result.ok) {
        return error(
          result.error ??
            `Stage ${state.currentStage} is not complete. Missing or invalid deliverables:\n${result.missing
              .map((entry) => `- ${entry.path}${entry.error ? ` (${entry.error})` : ""}`)
              .join("\n")}`,
        );
      }
      let delivery: { destination: string; files: number; bytes: number } | null = null;
      if (result.final) {
        const delivered = deliverProject(this.paths, result.state);
        if (!delivered.ok) return error(`Final deliverables passed, but delivery failed: ${delivered.error}`);
        this.writeDeliveryProvenance(result.state, delivered.destination);
        delivery = { destination: delivered.destination, files: delivered.files, bytes: delivered.bytes };
        session.agentMessages = [
          ...(session.agentMessages ?? []),
          {
            id: randomId("msg"),
            at: Date.now(),
            text: `Project ${result.state.title} delivered to ${delivered.destination}.`,
            sessionId: session.id,
            env: session.env,
            agentName: "agens",
            source: "agens",
          },
        ];
      } else {
        session.projectContainer = await this.ensureProjectContainer(manifest, result.state, session);
      }
      session.projectStage = result.state.currentStage;
      session.projectRoot = result.state.root;
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(
        session.env,
        "project.stage",
        "agent",
        `Stage ${result.state.currentStage} ${result.final ? "finished the project" : "completed"}`,
        { project: result.state.slug, stage: result.state.currentStage, delivery },
        { session: session.id, agent: session.agentName ?? undefined },
      );
      return {
        content: [
          {
            type: "text",
            text: [
              result.final ? `Project ${result.state.title} is complete.` : `Stage ${result.state.currentStage} promoted.`,
              delivery ? `Delivered ${delivery.files} files to ${delivery.destination}.` : "",
              "",
              projectContext(result.state),
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
        structuredContent: {
          project: projectSummary(result.state),
          context: (() => { const context = projectContext(result.state); recordContext(this.paths, result.state, "stage:complete", context); return context; })(),
          ...(delivery ? { delivery } : {}),
        },
      };
    }
    if (action === "answer_questions") {
      const stageId = String(args.stage ?? state.currentStage).trim();
      const rawAnswers = Array.isArray(args.answers) ? args.answers : [];
      const answers = rawAnswers
        .map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
          const record = entry as Record<string, unknown>;
          const questionId = typeof record.question_id === "string" ? record.question_id : typeof record.questionId === "string" ? record.questionId : "";
          const text = typeof record.answer === "string" ? record.answer : "";
          return questionId ? { questionId, text } : null;
        })
        .filter((entry): entry is { questionId: string; text: string } => entry !== null);
      const answered = answerStageQuestions(this.paths, state, stageId, answers);
      if (!answered.ok) return error(answered.error ?? `Could not answer the stage questions for ${stageId}`);
      const review = answered.review;
      session.agentMessages = [
        ...(session.agentMessages ?? []),
        {
          id: randomId("msg"),
          at: Date.now(),
          text: `Stage ${stageId} answers are ready for review (${review?.answers.length ?? answers.length}/${review?.questions.length ?? answers.length}).`,
          sessionId: session.id,
          env: session.env,
          agentName: "agens",
          source: "agens",
        },
      ];
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(session.env, "project.review", "agent", `Submitted stage answers for ${stageId}`, { project: state.slug, stage: stageId, answers: review?.answers.length ?? answers.length }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [
          {
            type: "text",
            text: [
              `Answers submitted for stage ${stageId}. agens wrote ${answered.qaPath ? relative(state.root, answered.qaPath) : "STAGE-QA.md"}.`,
              "The stage is now awaiting reviewer approval. The worker agent cannot approve it.",
              "",
              projectStatusText(answered.state),
            ].join("\n"),
          },
        ],
        structuredContent: { stage: stageId, review, project: projectSummary(answered.state), qaPath: answered.qaPath },
      };
    }
    if (action === "loop_over") {
      const loopId = String(args.loopId ?? args.loop_id ?? "").trim();
      const result = loopOver(this.paths, state, loopId);
      if (!result.ok) return error(result.error ?? `Could not loop ${loopId}`);
      if (result.state.currentStage !== session.projectStage || !result.loopGate) {
        session.projectContainer = await this.ensureProjectContainer(manifest, result.state, session);
        session.projectStage = result.state.currentStage;
        session.projectRoot = result.state.root;
      }
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(session.env, "project.loop", "agent", `Looped ${loopId}`, { project: result.state.slug, loop: loopId, archive: result.archiveRoot }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [{ type: "text", text: [result.message, "", projectContext(result.state)].filter(Boolean).join("\n") }],
        structuredContent: { loop: result.loop, archiveRoot: result.archiveRoot, project: projectSummary(result.state), context: projectContext(result.state) },
      };
    }
    if (action === "loop_exit") {
      const loopId = String(args.loopId ?? args.loop_id ?? "").trim();
      const result = loopExit(this.paths, state, loopId);
      if (!result.ok) return error(result.error ?? `Could not exit loop ${loopId}`);
      if (result.nextStage || result.state.currentStage !== session.projectStage) {
        session.projectContainer = await this.ensureProjectContainer(manifest, result.state, session);
        session.projectStage = result.state.currentStage;
        session.projectRoot = result.state.root;
      }
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(session.env, "project.loop", "agent", `Exited loop ${loopId}`, { project: result.state.slug, loop: loopId, next: result.nextStage }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [{ type: "text", text: [result.message, result.nextStage ? `Promoted to ${result.nextStage}.` : result.loopGate ? `Other loops still gate ${result.loopGate.stage}.` : "", "", projectContext(result.state)].filter(Boolean).join("\n") }],
        structuredContent: { loop: result.loop, nextStage: result.nextStage, project: projectSummary(result.state), context: projectContext(result.state) },
      };
    }
    if (action === "create_loop") {
      const result = createLoop(this.paths, state, args);
      if (!result.ok) return error(result.error ?? "Could not create loop");
      return {
        content: [{ type: "text", text: result.message ?? `Created loop ${result.loop?.id}.` }],
        structuredContent: { loop: result.loop, loopGate: result.loopGate, project: projectSummary(result.state) },
      };
    }
    if (action === "loop_files") {
      const loopId = String(args.loopId ?? args.loop_id ?? "").trim();
      const iteration = typeof args.iteration === "number" ? args.iteration : undefined;
      const result = loopFiles(state, loopId, iteration);
      if (!result.ok) return error(result.error ?? `Could not read loop files for ${loopId}`);
      const text = Object.entries(result.files ?? {}).map(([name, content]) => `## ${name}\n\n${content}`).join("\n\n");
      return {
        content: [{ type: "text", text: text || "(no iteration files)" }],
        structuredContent: { loop: result.loop, files: result.files },
      };
    }
    if (action === "previous_iter_data") {
      const result = previousIterData(
        state,
        String(args.loopId ?? args.loop_id ?? "").trim(),
        Number(args.iteration ?? 0),
        String(args.stage ?? "").trim(),
        String(args.action ?? "list"),
        {
          ...(typeof args.path === "string" ? { path: args.path } : {}),
          ...(typeof args.pattern === "string" ? { pattern: args.pattern } : {}),
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        },
      );
      if (!result.ok) return error(result.error ?? "Could not read previous iteration data");
      const text = Object.entries(result.files ?? {}).map(([name, content]) => `## ${name}\n\n${content}`).join("\n\n");
      return {
        content: [{ type: "text", text: text || "(no data)" }],
        structuredContent: { loop: result.loop, files: result.files },
      };
    }
    if (action === "run_start") {
      const container = session.projectContainer ?? session.container;
      const resource = await this.docker.execShell(container, "nproc; df -Pk /workspace 2>/dev/null | tail -1", {
        workdir: `/workspace/stages/${state.currentStage}`,
        user: manifest.spec.container.user ?? "1000:1000",
        timeoutMs: 30_000,
      }).catch(() => null);
      const resourceLines = resource?.stdout.trim().split(/\r?\n/).filter(Boolean) ?? [];
      const diskFields = resourceLines.at(-1)?.trim().split(/\s+/) ?? [];
      const run = startRun(this.paths, state, {
        ...(typeof args.id === "string" ? { id: args.id } : {}),
        name: String(args.name ?? ""),
        protocol: String(args.protocol ?? ""),
        ...(typeof args.protocol_version === "string" ? { protocolVersion: args.protocol_version } : {}),
        ...(typeof args.task === "string" ? { task: args.task } : {}),
        ...(typeof args.unit === "string" ? { unit: args.unit } : {}),
        ...(typeof args.command === "string" ? { command: args.command } : {}),
        ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
        ...(typeof args.image === "string" ? { image: args.image } : {}),
        ...(typeof args.seed === "string" ? { seed: args.seed } : {}),
        ...(typeof args.repeat === "number" ? { repeat: args.repeat } : {}),
        resources: {
          ...(resourceLines[0] ? { cpu: resourceLines[0] } : {}),
          ...(diskFields[3] ? { diskFree: `${diskFields[3]} KB` } : {}),
        },
      });
      state.updatedAt = Date.now();
      saveProjectState(this.paths, state);
      this.jot(session.env, "project.run", "agent", `Started run ${run.id}`, { project: state.slug, run: run.id, protocol: run.protocol }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [{ type: "text", text: `Started run ${run.id} for stage ${run.stage} with protocol ${run.protocol}.` }],
        structuredContent: { run },
      };
    }
    if (action === "run_record") {
      const run = recordMeasurement(this.paths, state, String(args.run_id ?? ""), {
        name: String(args.name ?? ""),
        value: Number(args.value),
        ...(typeof args.unit === "string" ? { unit: args.unit } : {}),
        ...(typeof args.protocol === "string" ? { protocol: args.protocol } : {}),
        ...(typeof args.protocol_version === "string" ? { protocolVersion: args.protocol_version } : {}),
        ...(typeof args.split === "string" ? { split: args.split } : {}),
        ...(typeof args.task === "string" ? { task: args.task } : {}),
        ...(args.metadata && typeof args.metadata === "object" && !Array.isArray(args.metadata) ? { metadata: args.metadata as Record<string, unknown> } : {}),
      });
      return {
        content: [{ type: "text", text: `Recorded ${run.measurements.at(-1)?.name} = ${run.measurements.at(-1)?.value} for run ${run.id}.` }],
        structuredContent: { run },
      };
    }
    if (action === "run_finish") {
      const run = finishRun(this.paths, state, String(args.run_id ?? ""), {
        ...(typeof args.exit_code === "number" ? { exitCode: args.exit_code } : {}),
        ...(typeof args.no_measurement_reason === "string" ? { noMeasurementReason: args.no_measurement_reason } : {}),
      });
      this.jot(session.env, "project.run", "agent", `Finished run ${run.id}`, { project: state.slug, run: run.id, measurements: run.measurements.length }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [{ type: "text", text: `Finished run ${run.id} with ${run.measurements.length} measurement(s).` }],
        structuredContent: { run },
      };
    }
    if (action === "run_fail") {
      const run = failRun(this.paths, state, String(args.run_id ?? ""), String(args.error ?? ""));
      return {
        content: [{ type: "text", text: `Marked run ${run.id} failed: ${run.error}` }],
        structuredContent: { run },
      };
    }
    if (action === "run_not_run") {
      const run = recordNotRun(this.paths, state, {
        ...(typeof args.id === "string" ? { id: args.id } : {}),
        name: String(args.name ?? ""),
        protocol: String(args.protocol ?? ""),
        ...(typeof args.protocol_version === "string" ? { protocolVersion: args.protocol_version } : {}),
        ...(typeof args.task === "string" ? { task: args.task } : {}),
        ...(typeof args.unit === "string" ? { unit: args.unit } : {}),
        reason: String(args.reason ?? ""),
        ...(typeof args.claim === "string" ? { claim: args.claim } : {}),
      });
      return {
        content: [{ type: "text", text: `Recorded not-run: ${run.name} — ${run.notRunReason}` }],
        structuredContent: { run },
      };
    }
    if (action === "run_list") {
      const runs = listRuns(this.paths, state, typeof args.stage === "string" ? args.stage : undefined);
      const text = runs.length
        ? runs.map((run) => `${run.id}  ${run.status}  ${run.stage}  ${run.protocol}  ${run.measurements.length} measurement(s)`).join("\n")
        : "No runs recorded.";
      return {
        content: [{ type: "text", text }],
        structuredContent: { runs },
      };
    }
    if (action === "approve") {
      const stageId = String(args.stage ?? state.currentStage).trim();
      const approved = approveStageReview(this.paths, state, stageId, { mode: "human" });
      if (!approved.ok) return error(approved.error ?? `Could not approve ${stageId}`);
      let delivery: { destination: string; files: number; bytes: number } | null = null;
      if (approved.final) {
        const delivered = deliverProject(this.paths, approved.state);
        if (!delivered.ok) return error(`Stage approved, but final delivery failed: ${delivered.error}`);
        this.writeDeliveryProvenance(approved.state, delivered.destination);
        delivery = { destination: delivered.destination, files: delivered.files, bytes: delivered.bytes };
        session.agentMessages = [
          ...(session.agentMessages ?? []),
          {
            id: randomId("msg"),
            at: Date.now(),
            text: `Project ${approved.state.title} approved and delivered to ${delivered.destination}.`,
            sessionId: session.id,
            env: session.env,
            agentName: "agens",
            source: "agens",
          },
        ];
      } else if (approved.loopGate) {
        this.notifyAgent(session.id, {
          level: "warning",
          kind: "stage.loop_gate",
          text: `Stage ${stageId} was approved, but a loop gate blocks promotion. Read the loop banner, write the three iteration files, then call loop_over or loop_exit.`,
        });
      } else {
        session.projectContainer = await this.ensureProjectContainer(manifest, approved.state, session);
        this.notifyAgent(session.id, {
          kind: "stage.approved",
          text: `Stage ${stageId} was approved by the user. You are now in stage ${approved.state.currentStage}. Read the new stage workflow and questions before acting.`,
        });
      }
      session.projectStage = approved.state.currentStage;
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(session.env, "project.review", "user", `Approved stage ${stageId}`, { project: approved.state.slug, stage: stageId, next: approved.nextStage, loopGate: approved.loopGate, delivery }, { session: session.id });
      return {
        content: [
          {
            type: "text",
            text: [
              `Stage ${stageId} approved.`,
              approved.final ? `Project complete.` : approved.loopGate ? `LOOP GATE at ${approved.loopGate.stage}: ${approved.loopGate.loopIds.join(", ")}.` : `Promoted to ${approved.nextStage}.`,
              delivery ? `Delivered ${delivery.files} files to ${delivery.destination}.` : "",
              "",
              projectContext(approved.state),
            ].filter(Boolean).join("\n"),
          },
        ],
        structuredContent: { stage: stageId, review: approved.review, project: projectSummary(approved.state), nextStage: approved.nextStage, loopGate: approved.loopGate, delivery },
      };
    }
    if (action === "interrupt") {
      const stageId = String(args.stage ?? state.currentStage).trim();
      const message = typeof args.message === "string" ? args.message : undefined;
      const interrupted = interruptStageReview(this.paths, state, stageId, message);
      if (!interrupted.ok) return error(interrupted.error ?? `Could not interrupt ${stageId}`);
      this.notifyAgent(session.id, {
        level: "warning",
        kind: "stage.interrupted",
        text: interrupted.message ?? `User interrupted stage ${stageId}. Work is preserved; stay in this stage.`,
      });
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(session.env, "project.review", "user", `Interrupted stage ${stageId}`, { project: state.slug, stage: stageId, message }, { session: session.id });
      return {
        content: [{ type: "text", text: session.agentNotice ?? "" }],
        structuredContent: { stage: stageId, review: interrupted.review, project: projectSummary(interrupted.state), message: session.agentNotice },
      };
    }
    if (action === "reject_answers") {
      const stageId = String(args.stage ?? state.currentStage).trim();
      const message = typeof args.message === "string" ? args.message : undefined;
      const rejected = rejectStageAnswers(this.paths, state, stageId, message);
      if (!rejected.ok) return error(rejected.error ?? `Could not reject ${stageId}`);
      this.notifyAgent(session.id, {
        level: "warning",
        kind: "stage.answers_rejected",
        text: rejected.message ?? `User rejected your delivered questions for stage ${stageId}.`,
      });
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(session.env, "project.review", "user", `Rejected stage answers for ${stageId}`, { project: state.slug, stage: stageId, message }, { session: session.id });
      return {
        content: [{ type: "text", text: session.agentNotice ?? "" }],
        structuredContent: { stage: stageId, review: rejected.review, project: projectSummary(rejected.state), message: session.agentNotice },
      };
    }
    if (action === "talk") {
      const stageId = String(args.stage ?? state.currentStage).trim();
      const message = String(args.message ?? "").trim();
      const talked = talkToStage(this.paths, state, stageId, message);
      if (!talked.ok) return error(talked.error ?? `Could not talk to ${stageId}`);
      this.notifyAgent(session.id, { kind: "stage.talk", text: `User: ${message}` });
      session.updatedAt = Date.now();
      this.saveSession(session);
      return {
        content: [{ type: "text", text: session.agentNotice ?? "" }],
        structuredContent: { stage: stageId, review: talked.review, project: projectSummary(talked.state), message },
      };
    }
    if (action === "key_request") {
      const stageId = String(args.stage ?? "").trim();
      const issued = requestStageKey(this.paths, state, stageId);
      if (!issued.ok || !issued.key) return error(issued.error ?? `Could not issue a key for ${stageId}`);
      session.projectContainer = await this.ensureProjectContainer(manifest, issued.state, session);
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(session.env, "project.key", "agent", `Issued a stage key for ${stageId}`, { project: state.slug, stage: stageId }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [
          {
            type: "text",
            text: [
              `Stage key for ${stageId}: ${issued.key}`,
              "The stage files are writable, but its workflow is not reloaded. Release the key before completing the current stage.",
              "",
              projectStatusText(issued.state),
            ].join("\n"),
          },
        ],
        structuredContent: { key: issued.key, stage: stageId, project: projectSummary(issued.state) },
      };
    }
    if (action === "key_release") {
      const stageId = String(args.stage ?? "").trim();
      const key = String(args.key ?? "").trim();
      const released = releaseStageKey(this.paths, state, stageId, key);
      if (!released.ok) return error(released.error ?? `Could not release the key for ${stageId}`);
      session.projectContainer = await this.ensureProjectContainer(manifest, released.state, session);
      session.updatedAt = Date.now();
      this.saveSession(session);
      const warning = released.warnings.length
        ? `Deliverables changed at ${released.warnings.join(", ")}. Ensure the affected downstream stages are also changed accordingly.`
        : "";
      this.jot(session.env, "project.key", "agent", `Released the stage key for ${stageId}`, { project: state.slug, stage: stageId, warnings: released.warnings }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [
          {
            type: "text",
            text: [warning, warning ? "" : "Stage key released; the stage is read-only again.", "", projectStatusText(released.state)].filter(Boolean).join("\n"),
          },
        ],
        structuredContent: { warnings: released.warnings, project: projectSummary(released.state) },
      };
    }
    if (action === "copy_deliverable") {
      const from = String(args.from ?? "").trim();
      const relativePath = String(args.path ?? "").trim();
      const to = typeof args.to === "string" ? args.to : undefined;
      const copied = copyPreviousDeliverable(state, from, relativePath, to, args.overwrite === true);
      if (!copied.ok) return error(copied.error ?? `Could not copy ${relativePath} from ${from}`);
      saveProjectState(this.paths, state);
      this.jot(session.env, "project.copy", "agent", `Copied ${copied.source} to ${copied.destination}`, { project: state.slug, from, path: relativePath, to: copied.destination }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [
          {
            type: "text",
            text: `Copied ${copied.source} to ${copied.destination} (${copied.files} file(s), ${copied.bytes} bytes). The source remains read-only.`,
          },
        ],
        structuredContent: { source: copied.source, destination: copied.destination, files: copied.files, bytes: copied.bytes, project: projectSummary(copied.state) },
      };
    }
    if (action === "deliver") {
      const destination = typeof args.destination === "string" ? args.destination : undefined;
      const delivered = deliverProject(this.paths, state, destination);
      if (!delivered.ok) return error(delivered.error ?? "Delivery failed");
      this.writeDeliveryProvenance(delivered.state, delivered.destination);
      session.projectStage = delivered.state.currentStage;
      session.updatedAt = Date.now();
      this.saveSession(session);
      this.jot(session.env, "project.deliver", "agent", `Delivered ${state.slug} to ${delivered.destination}`, { project: state.slug, files: delivered.files, bytes: delivered.bytes }, { session: session.id, agent: session.agentName ?? undefined });
      return {
        content: [{ type: "text", text: `Delivered ${delivered.files} files (${delivered.bytes} bytes) to ${delivered.destination}.` }],
        structuredContent: { destination: delivered.destination, files: delivered.files, bytes: delivered.bytes, project: projectSummary(delivered.state) },
      };
    }
    return error(`Unknown project action: ${action}`);
  }

  private scriptStagingRoot(envName: string): string {
    return join(this.paths.home, "runtime", "scripts", slugify(envName));
  }

  private stageScripts(manifest: Manifest, installed: InstalledEnvironment): string | undefined {
    if (!manifest.spec.scripts.length) return undefined;
    const root = this.scriptStagingRoot(manifest.metadata.name);
    stageTemplateScripts(installed.directory, root, manifest.spec.scripts);
    return root;
  }

  private async prepareTemplateScripts(
    manifest: Manifest,
    session: SessionRecord,
    projectState: ProjectState | null,
  ): Promise<void> {
    if (!manifest.spec.scripts.length) return;
    if (!projectState) {
      const mounts = scriptMounts(this.scriptStagingRoot(session.env), manifest.spec.workspace.path, manifest.spec.scripts);
      const directories = [...new Set(mounts.map((mount) => posix.dirname(mount.target)))];
      if (directories.length) {
        const command = directories
          .map((directory) => `mkdir -p ${shellQuote(directory)} && chmod 777 ${shellQuote(directory)}`)
          .join(" && ");
        await this.docker.execShell(session.container, command, { user: "root", timeoutMs: 60_000 });
      }
    }
    const base = manifest.spec.workspace.path;
    this.jot(session.env, "session.scripts", "agens", `Prepared ${manifest.spec.scripts.length} read + execute template script(s)`, {
      scripts: manifest.spec.scripts.map((script) => ({ name: script.name, location: script.location, path: posix.join(base, script.location) })),
    }, { session: session.id, agent: session.agentName ?? undefined });
  }

  async ensureProjectContainer(manifest: Manifest, state: ProjectState, session?: SessionRecord): Promise<string> {
    const name = `agens-${containerSafeName(state.env)}-project-${containerSafeName(state.slug)}`;
    const plan = projectMountPlan(this.paths, state, {
      allowRoot: this.catalog.get(state.env)?.settings?.allowRoot === true,
      scriptSourceDir: this.scriptStagingRoot(state.env),
    });
    const stageRoot = join(state.root, "stages", state.currentStage);
    const home = join(stageRoot, "artifacts", ".home");
    const cache = join(state.root, "shared", "cache");
    const tmp = join(state.root, "shared", "tmp");
    for (const directory of [home, cache, tmp]) {
      mkdirSync(directory, { recursive: true, mode: 0o777 });
      try { chmodSync(directory, 0o777); } catch { /* best effort on non-POSIX hosts */ }
    }
    const existing = await this.docker.inspectContainer(name).catch(() => null);
    if (existing) {
      const currentImage = existing.Config?.Image;
      const imageMatches = currentImage === manifest.spec.image
        || currentImage === manifest.spec.image.split("@")[0];
      if (imageMatches && projectMountsMatch(existing.Mounts, plan.mounts)) {
        if (existing.State?.Running !== true) {
          await this.docker.startContainer(name);
        }
        const reused = await this.docker.inspectContainer(name);
        const published = viewerPortFromInspect(reused, SSH_CONTAINER_PORT);
        if (published) {
          this.projectSshPorts.set(name, published);
          if (session) {
            session.projectContainer = name;
            session.projectSshPort = published;
            session.sshPort = published;
          }
          return name;
        }
      }
      await this.docker.removeContainer(name);
    }
    const sshPort = await freeLoopbackPort();
    await this.docker.runContainer({
      name,
      image: manifest.spec.image,
      envName: state.env,
      workspacePath: "/workspace",
      mounts: plan.mounts,
      sshPort,
      sshContainerPort: SSH_CONTAINER_PORT,
      env: {
        ...manifest.spec.env,
        AGENS_ENV: state.env,
        AGENS_PROJECT: state.slug,
        AGENS_STAGE: state.currentStage,
        HOME: `/workspace/stages/${state.currentStage}/artifacts/.home`,
        XDG_CACHE_HOME: "/workspace/shared/cache",
        TMPDIR: "/workspace/shared/tmp",
      },
      cpus: manifest.spec.resources.cpus,
      memory: manifest.spec.resources.memory,
      pids: manifest.spec.resources.pids,
      shm: manifest.spec.resources.shm,
      workdir: plan.workdir,
      user: manifest.spec.container.user ?? "1000:1000",
      entrypoint: ["/bin/sh"],
      command: ["-c", "sleep infinity"],
      network: manifest.spec.permissions.network === "none" ? "none" : "bridge",
    });
    const inspect = await this.docker.inspectContainer(name);
    const published = viewerPortFromInspect(inspect, SSH_CONTAINER_PORT) ?? sshPort;
    this.projectSshPorts.set(name, published);
    if (session) {
      session.projectContainer = name;
      session.projectSshPort = published;
      session.sshPort = published;
    }
    return name;
  }

  /** Recreate the project container after a setting that changes its mounts. */
  async refreshProjectContainer(ref: string): Promise<string | null> {
    const session = this.requireSession(ref);
    const state = await this.projectForSession(session);
    if (!state) return null;
    session.projectContainer = await this.ensureProjectContainer(this.catalog.manifest(session.env), state, session);
    session.updatedAt = Date.now();
    this.saveSession(session);
    return session.projectContainer;
  }

  private writeDeliveryProvenance(state: ProjectState, destination: string): void {
    try {
      mkdirSync(destination, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(destination, "provenance.json"),
        `${JSON.stringify(provenanceForDelivery(this.paths, state), null, 2)}\n`,
        { mode: 0o600 },
      );
    } catch {
      // Delivery already succeeded; provenance is best-effort if the destination is read-only.
    }
  }

  viewerUrl(manifest: Manifest, port: number): string {
    const desktop = manifest.spec.desktop;
    if (desktop.url) {
      return desktop.url
        .replaceAll("{host}", "127.0.0.1")
        .replaceAll("{port}", String(port))
        .replaceAll("{password}", desktop.password ?? "");
    }
    if (desktop.viewer === "vnc") return `vnc://127.0.0.1:${port}`;
    if (desktop.viewer === "web") return `http://127.0.0.1:${port}/`;
    const base = `http://127.0.0.1:${port}/vnc.html?autoconnect=true&resize=scale`;
    return desktop.password ? `${base}&password=${encodeURIComponent(desktop.password)}` : base;
  }

  async status(ref: string): Promise<SessionRecord | null> {
    const session = this.getSession(ref);
    if (!session) return null;
    const running = await this.docker.containerRunning(session.container).catch(() => false);
    if (!running && session.state !== "stopped" && session.state !== "error") {
      session.state = "stopped";
      session.updatedAt = Date.now();
      this.saveSession(session);
    }
    if (running && session.state === "stopped") {
      session.state = "ready";
      session.updatedAt = Date.now();
      this.saveSession(session);
    }
    return session;
  }

  async stop(ref: string, options: StopOptions = {}): Promise<SessionRecord> {
    const session = this.requireSession(ref);
    const wasActive = session.state !== "stopped" && session.state !== "error";
    if (options.notifyAgent && wasActive && session.agentName) {
      this.notifyAgent(session.id, {
        level: "warning",
        kind: "environment.stopped",
        text: `A person stopped this environment while ${session.agentName} was attached. The persistent workspace was kept.`,
      });
    }
    this.terminals.closeSession(session.id);
    await this.closeBridges(session.id);
    session.state = "stopping";
    session.updatedAt = Date.now();
    this.saveSession(session);
    if (await this.docker.containerExists(session.container)) {
      const manifest = this.catalog.get(session.env) ? this.catalog.manifest(session.env) : null;
      if (manifest) await cleanupDesktopBeforeStop(this.docker, manifest, session.container);
      await this.docker.stopContainer(session.container);
    }
    if (session.projectContainer && (await this.docker.containerExists(session.projectContainer).catch(() => false))) {
      await this.docker.stopContainer(session.projectContainer).catch(() => undefined);
    }
    session.state = "stopped";
    session.control = null;
    session.viewerPort = null;
    session.viewerUrl = null;
    session.updatedAt = Date.now();
    this.saveSession(session);
    this.jot(
      session.env,
      "session.stop",
      options.reason ? "agens" : "user",
      options.reason
        ? `Stopped ${session.env} (${session.id}) after ${options.reason}. Persistent storage kept.`
        : `Stopped ${session.env} (${session.id}). Persistent storage kept.`,
      {
      container: session.container,
      volume: session.volume,
      agentName: session.agentName ?? null,
      agentNotified: Boolean(options.notifyAgent && session.agentName),
      reason: options.reason ?? "requested",
    }, { session: session.id, agent: session.agentName ?? undefined });
    return session;
  }

  async remove(envName: string, options: RemoveOptions = {}): Promise<{
    removed: boolean;
    storageDeleted: boolean;
    workspaceHost: string | null;
    imagesRemoved: string[];
    imagesFailed: Array<{ image: string; error: string }>;
  }> {
    const deleteStorage = options.deletePersistentStorage === true;
    const session = this.getSession(envName);
    let workspaceHost = session?.workspaceHost ?? null;
    if (session) {
      await this.stop(session.id, { notifyAgent: true }).catch(() => undefined);
      await this.docker.removeContainer(session.container).catch(() => undefined);
      if (session.projectContainer) {
        await this.docker.removeContainer(session.projectContainer).catch(() => undefined);
      }
      if (deleteStorage && session.project) {
        removeProjectData(this.paths, envName, session.project, true);
      }
      if (deleteStorage && session.volume) {
        await this.docker.removeVolume(session.volume).catch(() => undefined);
      }
      if (deleteStorage && session.workspaceHost) {
        rmSync(session.workspaceHost, { recursive: true, force: true });
        workspaceHost = session.workspaceHost;
      }
      const file = this.store.sessions();
      delete file.sessions[session.id];
      this.store.saveSessions(file);
    }
    const preparedContainer = this.containerNameFor(envName);
    if (!session && (await this.docker.containerExists(preparedContainer).catch(() => false))) {
      await this.docker.removeContainer(preparedContainer).catch(() => undefined);
    }
    const installed = this.catalog.get(envName);
    const imagesRemoved: string[] = [];
    const imagesFailed: Array<{ image: string; error: string }> = [];
    if (!options.keepImage) {
      const candidates = new Set<string>();
      if (installed?.image) candidates.add(installed.image);
      for (const image of installed?.images ?? []) candidates.add(image);
      for (const image of options.images ?? []) candidates.add(image);
      const labeled = await this.labeledImages(envName);
      for (const image of labeled) candidates.add(image);

      for (const image of candidates) {
        const explicit = options.images?.includes(image) === true;
        if (!explicit && !isOwnedImageRef(image, envName) && !labeled.has(image)) continue;
        if (this.imageUsedByOtherEnvironment(envName, image)) {
          imagesFailed.push({ image, error: "the image is still used by another installed environment" });
          continue;
        }
        const result = await this.docker.run(["rmi", image], { timeoutMs: 120_000 });
        if (result.code === 0) {
          imagesRemoved.push(image);
        } else {
          imagesFailed.push({
            image,
            error: result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`,
          });
        }
      }
    }
    if (installed) {
      this.catalog.forget(envName, { removeDirectory: true, keepStorage: !deleteStorage });
    }
    return { removed: true, storageDeleted: deleteStorage, workspaceHost, imagesRemoved, imagesFailed };
  }

  private async labeledImages(envName: string): Promise<Set<string>> {
    const result = await this.docker.run(
      ["images", "--filter", `label=com.agens.env=${envName}`, "--format", "{{.Repository}}:{{.Tag}}"],
      { timeoutMs: 30_000 },
    );
    const images = new Set<string>();
    if (result.code !== 0) return images;
    for (const line of result.stdout.split("\n")) {
      const reference = line.trim();
      if (!reference || reference.startsWith("<none>")) continue;
      images.add(reference);
    }
    return images;
  }

  private imageUsedByOtherEnvironment(envName: string, image: string): boolean {
    return this.catalog.list().some((entry) =>
      entry.name !== envName && (entry.image === image || (entry.images ?? []).includes(image)),
    );
  }

  async logs(ref: string, tail = 200): Promise<string> {
    const session = this.requireSession(ref);
    return this.docker.logs(session.container, tail);
  }

  /** Digest the locally pulled image currently resolves to, used by image-source update checks. */
  async imageDigest(image: string): Promise<string | undefined> {
    const result = await this.docker.run(["image", "inspect", "--format", "{{index .RepoDigests 0}}", image], {
      timeoutMs: 30_000,
    });
    if (result.code !== 0) return undefined;
    const value = result.stdout.trim();
    return value.includes("@") ? value.split("@").pop() : value || undefined;
  }

  private async closeBridges(sessionId: string): Promise<void> {
    const bundle = this.bridges.get(sessionId);
    if (!bundle) return;
    this.bridges.delete(sessionId);
    await Promise.all([
      bundle.cua?.close().catch(() => undefined),
      ...[...bundle.mcp.values()].map((client) => client.close().catch(() => undefined)),
    ]);
  }

  private async cuaBridge(session: SessionRecord, manifest: Manifest, refresh = false): Promise<McpClient | undefined> {
    if (!manifest.spec.runtime.cua) return undefined;
    let bundle = this.bridges.get(session.id);
    if (!bundle) {
      bundle = { mcp: new Map(), mcpErrors: new Map(), tools: [], toolsAt: 0 };
      this.bridges.set(session.id, bundle);
    }
    if (bundle.cua?.alive && !refresh) return bundle.cua;
    if (bundle.cua) {
      await bundle.cua.close().catch(() => undefined);
      bundle.cua = undefined;
    }
    const connect = async () => {
      const client = new McpClient({
        command: this.docker.command,
        args: cuaMcpArgs(manifest, session.container),
        label: `Cua (${session.env})`,
        timeoutMs: 180_000,
        onStderr: (line) => {
          if (process.env.AGENS_DEBUG) process.stderr.write(`[cua:${session.env}] ${line}\n`);
        },
      });
      await client.start();
      await client.listTools(refresh);
      return client;
    };
    let client: McpClient;
    try {
      client = await connect();
    } catch {
      await startCuaDaemon(this.docker, manifest, session.container);
      client = await connect();
    }
    bundle.cua = client;
    bundle.toolsAt = 0;
    return client;
  }

  private async ensureEnvMcp(
    session: SessionRecord,
    manifest: Manifest,
    refresh = false,
  ): Promise<{ tools: ToolDefinition[]; errors: Map<string, string> }> {
    let bundle = this.bridges.get(session.id);
    if (!bundle) {
      bundle = { mcp: new Map(), mcpErrors: new Map(), tools: [], toolsAt: 0 };
      this.bridges.set(session.id, bundle);
    }
    const installed = this.catalog.get(session.env);
    const linked = installed?.mcp ?? [];
    const tools: ToolDefinition[] = [];
    for (const name of linked) {
      const server = this.catalog.mcps.get(name);
      if (!server) {
        bundle.mcpErrors.set(name, "MCP server is linked but no longer exists in settings.");
        continue;
      }
      if (!server.enabled) {
        bundle.mcpErrors.delete(name);
        continue;
      }
      const needs = this.catalog.mcps.needs(name);
      if (needs.length) {
        bundle.mcpErrors.set(name, `Needs configuration: ${needs.join(", ")}`);
        const stale = bundle.mcp.get(name);
        if (stale) {
          await stale.close().catch(() => undefined);
          bundle.mcp.delete(name);
        }
        continue;
      }

      let client = bundle.mcp.get(name);
      if (!client || !client.alive || refresh) {
        if (client) await client.close().catch(() => undefined);
        try {
          if (server.transport === "http") {
            if (!server.url) throw new Error("MCP server has no URL");
            const headers = { ...server.headers };
            if (server.auth.type === "oauth") {
              const token = await this.mcpOAuth.accessToken(name);
              if (!token) throw new Error("This MCP server needs you to sign in.");
              headers.Authorization = `Bearer ${token}`;
            }
            client = new HttpMcpClient({
              url: server.url,
              headers,
              label: `MCP ${name} (${session.env})`,
            });
          } else {
            if (!server.command) throw new Error("MCP command is not configured");
            const cwd = server.cwd
              ? (isAbsolute(server.cwd) ? server.cwd : resolve(installed?.directory ?? this.paths.home, server.cwd))
              : (session.workspaceHost ?? installed?.directory ?? this.paths.home);
            client = new McpClient({
              command: server.command,
              args: server.args ?? [],
              env: { ...process.env, ...server.env, AGENS_ENV: session.env },
              cwd,
              label: `MCP ${name} (${session.env})`,
              timeoutMs: 180_000,
              onStderr: (line) => {
                if (process.env.AGENS_DEBUG) process.stderr.write(`[mcp:${name}] ${line}\n`);
              },
            });
          }
          await client.start();
          bundle.mcp.set(name, client);
          bundle.mcpErrors.delete(name);
        } catch (error) {
          bundle.mcpErrors.set(name, error instanceof Error ? error.message : String(error));
          continue;
        }
      }
      try {
        const listed = await client.listTools(refresh);
        for (const tool of listed) {
          tools.push({
            name: `mcp.${name}.${tool.name}`,
            description: `${server.description ? `${server.description}: ` : ""}${tool.description}`,
            inputSchema: tool.inputSchema,
          });
        }
      } catch (error) {
        bundle.mcpErrors.set(name, error instanceof Error ? error.message : String(error));
      }
    }
    return { tools, errors: bundle.mcpErrors };
  }

  async tools(ref: string, refresh = false, refreshMcp = false): Promise<{ tools: ToolDefinition[]; errors: Record<string, string> }> {
    const session = this.requireSession(ref);
    const manifest = this.catalog.manifest(session.env);
    session.lastAgentAt = Date.now();
    session.updatedAt = Date.now();
    this.saveSession(session);
    const output: ToolDefinition[] = [...SHELL_TOOLS];
    if (session.project) output.push(...PROJECT_TOOLS);
    if (manifest.spec.cloudGpu?.enabled) output.push(...GPU_TOOLS);
    const cua = await this.cuaBridge(session, manifest, refresh);
    if (cua) {
      const cuaTools = await cua.listTools(refresh);
      for (const tool of cuaTools) {
        if (CUA_UPKEEP.has(tool.name)) continue;
        output.push({
          name: `cua.${tool.name}`,
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
      }
      if (cuaTools.some((tool) => tool.name === "get_desktop_state")) output.push(CUA_SCREENSHOT_ALIAS);
    }

    const envMcp = await this.ensureEnvMcp(session, manifest, refresh || refreshMcp);
    output.push(...envMcp.tools);

    const current = this.bridges.get(session.id);
    if (current) {
      current.tools = output;
      current.toolsAt = Date.now();
    }
    const errors = Object.fromEntries(envMcp.errors);
    this.jot(session.env, Object.keys(errors).length ? "mcp.error" : "tool.list", "agent", `Listed ${output.length} tools${Object.keys(errors).length ? ` with ${Object.keys(errors).length} MCP error(s)` : ""}`, {
      refresh,
      refreshMcp,
      tools: output.map((definition) => definition.name),
      mcpErrors: errors,
    }, { session: session.id, agent: session.agentName ?? undefined });
    return { tools: output, errors };
  }

  async call(ref: string, tool: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<ToolResult> {
    const session = this.getSession(ref);
    const started = Date.now();
    let result = await this.performCall(ref, tool, args, options);
    if (session) {
      const notice = this.agentNotice(session.id, true);
      // agens_inbox reads explicitly; every other tool gets the pending block.
      const notices = tool === "agens_inbox" ? [] : this.deliverNotices(session.id);
      const pendingTexts = new Set(notices.map((entry) => entry.text));
      const lines = [
        ...(notice && !pendingTexts.has(notice) ? [`agens notice: ${notice}`] : []),
        ...notices.map((entry) => `agens ${entry.level}: ${entry.text}`),
      ];
      if (lines.length) {
        result = {
          ...result,
          content: [{ type: "text", text: lines.join("\n") }, ...result.content],
        };
      }
      const text = result.content.find((item) => item.type === "text")?.text ?? "";
      const actor: JournalActor = options.asUser ? "user" : "agent";
      const outcome = result.isError ? "failed" : "ok";
      this.jot(session.env, result.isError ? "tool.error" : "tool.call", actor, `${tool} ${outcome} in ${Math.max(1, Math.round((Date.now() - started) / 1000))}s${text ? ` — ${truncate(text.replace(/\s+/g, " "), 140)}` : ""}`, {
        tool,
        arguments: args,
        userDriven: options.asUser === true,
        ms: Date.now() - started,
        response: result.isError ? truncate(text, 4_000) : truncate(text, 1_500),
        structured: result.structuredContent && JSON.stringify(result.structuredContent).length < 6_000 ? result.structuredContent : undefined,
      }, { session: session.id, agent: options.asUser ? undefined : session.agentName ?? undefined });
    }
    return result;
  }

  private gpuManager(session: SessionRecord, manifest: Manifest, config: CloudGpuConfig): GpuManager {
    const existing = this.gpuManagers.get(session.id);
    if (existing) return existing;
    const manager = new GpuManager({
      env: session.env,
      ...(session.project ? { project: session.project } : {}),
      localRoot: session.project && session.projectRoot
        ? join(session.projectRoot, "project")
        : session.workspaceHost ?? manifest.spec.workspace.path,
      containerRoot: session.project ? "/workspace/project" : manifest.spec.workspace.path,
      remoteRoot: session.project ? "/workspace/project" : manifest.spec.workspace.path,
      home: this.paths.home,
      manifest,
      config,
      client: () => gpuClient(this.paths.home, config),
      registry: this.gpuRegistryInstance ??= new GpuRegistry(join(this.paths.home, "gpu", "registry.json")),
      ssh: new SshManager(join(this.paths.home, "gpu", "ssh")),
    });
    this.gpuManagers.set(session.id, manager);
    return manager;
  }

  private async gpuAction(session: SessionRecord, manifest: Manifest, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    const config = manifest.spec.cloudGpu;
    if (!config?.enabled) return error("This environment has no enabled cloud-gpu configuration.");
    let manager: GpuManager;
    try {
      manager = this.gpuManager(session, manifest, config);
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : String(cause));
    }

    // Any GPU call is activity; it resets the idle deadline when an instance is running.
    if (tool !== "gpu.provision" && tool !== "gpu.offers" && tool !== "gpu.describe") {
      await manager.touch().catch(() => undefined);
    }

    const result = await callGpuTool(manager, tool, args);
    if (!result.isError) {
      const structured = result.structuredContent as Record<string, unknown> | undefined;
      if (tool === "gpu.provision" && structured?.instance) {
        const instance = structured.instance as Record<string, unknown>;
        const shutdown = typeof instance.shutdownInSeconds === "number" ? ` Idle shutdown in ${instance.shutdownInSeconds}s.` : "";
        this.pushNotice(session.id, {
          level: "info",
          kind: "gpu.provisioned",
          text: `GPU ${String(instance.id)} is ${String(instance.status)}: ${String(instance.gpu)}. Billing $${Number(instance.hourlyUsd ?? 0).toFixed(2)}/hr.${shutdown}`,
          data: { instanceId: instance.id },
        });
      }
      if (tool === "gpu.terminate" && Array.isArray(structured?.terminated)) {
        const terminated = structured.terminated as Array<Record<string, unknown>>;
        if (terminated.length) {
          this.pushNotice(session.id, {
            level: "info",
            kind: "gpu.terminated",
            text: `Terminated ${terminated.length} GPU instance(s): ${terminated.map((entry) => String(entry.id)).join(", ")}.`,
          });
        }
      }
    }
    return result;
  }

  private stoppedResult(session: SessionRecord): ToolResult {
    return error(`The environment "${session.env}" is stopped. Call envs_start or envs_attach to start it, then retry this tool.`);
  }

  private async performCall(ref: string, tool: string, args: Record<string, unknown>, options: CallOptions): Promise<ToolResult> {
    const session = this.requireSession(ref);
    const manifest = this.catalog.manifest(session.env);
    const now = Date.now();
    if (!options.asUser && session.control?.holder === "user") {
      return {
        content: [{ type: "text", text: "A person has taken control of this environment, so this call was not performed. Wait until they hand it back, then take a fresh screenshot before acting." }],
        isError: true,
      };
    }
    if (options.asUser) session.lastUserAt = now;
    else session.lastAgentAt = now;
    session.updatedAt = now;
    const previouslyStopped = session.state === "stopped" || session.state === "error";

    if (tool.startsWith("shell.") || tool.startsWith("cua.") || tool.startsWith("mcp.") || tool.startsWith("project.") || tool.startsWith("stage.") || tool.startsWith("run.") || tool === "answer_stage_questions" || tool === "loop_over" || tool === "loop_exit" || tool === "create_loop" || tool === "loop_files" || tool === "previous_iter_data") {
      if (previouslyStopped) {
        this.saveSession(session);
        return this.stoppedResult(session);
      }
      const running = await this.docker.containerRunning(session.container).catch(() => false);
      if (!running) {
        session.state = "stopped";
        this.saveSession(session);
        return this.stoppedResult(session);
      }
    }

    if (session.state !== "user") session.state = "agent";
    this.saveSession(session);

    try {
      if (tool.startsWith("gpu.")) {
        return await this.gpuAction(session, manifest, tool, args);
      }
      if (tool.startsWith("project.") || tool.startsWith("stage.") || tool.startsWith("run.") || tool === "answer_stage_questions" || tool === "loop_over" || tool === "loop_exit" || tool === "create_loop" || tool === "loop_files" || tool === "previous_iter_data") {
        const action =
          tool === "project.status" ? "status"
            : tool === "project.notes" ? "notes"
              : tool === "project.verify" ? "verify"
              : tool === "project.open_resource" ? "open_resource"
                : tool === "project.deliver" ? "deliver"
              : tool === "project.copy_deliverable" ? "copy_deliverable"
                : tool === "stage.complete" ? "complete"
                  : tool === "answer_stage_questions" ? "answer_questions"
                    : tool === "stage.key_request" ? "key_request"
                    : tool === "stage.key_release" ? "key_release"
                      : tool === "loop_over" ? "loop_over"
                        : tool === "loop_exit" ? "loop_exit"
                          : tool === "create_loop" ? "create_loop"
                            : tool === "loop_files" ? "loop_files"
                              : tool === "previous_iter_data" ? "previous_iter_data"
                                : tool === "run.start" ? "run_start"
                        : tool === "run.record" ? "run_record"
                          : tool === "run.finish" ? "run_finish"
                            : tool === "run.fail" ? "run_fail"
                              : tool === "run.not_run" ? "run_not_run"
                                : tool === "run.list" ? "run_list"
                                  : "";
        if (!action) return error(`Unknown project tool: ${tool}`);
        return await this.projectAction(session.id, action, args);
      }
      if (tool === "cua.screenshot") {
        return await this.callCua(session, manifest, "get_desktop_state", {});
      }
      if (tool.startsWith("shell.")) {
        const allowRoot = this.catalog.get(session.env)?.settings?.allowRoot === true;
        const projectState = session.project ? await this.projectForSession(session) : null;
        const currentIndex = projectState ? projectState.stages.findIndex((stage) => stage.id === projectState.currentStage) : -1;
        const projectAccess = projectState && currentIndex >= 0
          ? {
              currentStage: projectState.currentStage,
              futureStages: projectState.stages.slice(currentIndex + 1).map((stage) => stage.id),
              keyedStages: projectState.stages.filter((stage) => stage.key).map((stage) => stage.id),
            }
          : undefined;
        return await callShellTool(this.docker, manifest, session.projectContainer ?? session.container, tool, args, {
          allowRoot,
          // For staged projects the container mounts are the access boundary.
          // Do not use the host project path for file tools, or the agent could
          // bypass a read-only/locked stage.
          workspaceHost: projectState ? null : session.workspaceHost ?? null,
          defaultWorkdir: projectState ? `/workspace/stages/${projectState.currentStage}` : undefined,
          projectAccess,
        });
      }
      if (tool.startsWith("cua.")) {
        return await this.callCua(session, manifest, tool.slice("cua.".length), args);
      }
      if (tool.startsWith("mcp.")) {
        const rest = tool.slice("mcp.".length);
        const envMcp = await this.ensureEnvMcp(session, manifest);
        const bundle = this.bridges.get(session.id);
        const server = [...(bundle?.mcp.keys() ?? [])]
          .sort((left, right) => right.length - left.length)
          .find((name) => rest.startsWith(`${name}.`));
        if (!server) return error(`Invalid MCP tool name: ${tool}`);
        const original = rest.slice(server.length + 1);
        const client = bundle?.mcp.get(server);
        if (!client) {
          return error(`MCP server "${server}" is not available. ${envMcp.errors.get(server) ?? ""}`.trim());
        }
        const result = await client.callTool(original, args);
        return normalizeMcpResult(result);
      }
      return error(`Unknown tool: ${tool}. Call envs_tools to see the active environment's tools.`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return error(message);
    }
  }

  private async callCua(session: SessionRecord, manifest: Manifest, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    const client = await this.cuaBridge(session, manifest);
    if (!client) return error("This environment has no Cua desktop driver.");
    const result = await client.callTool(tool, args);
    return normalizeMcpResult(result);
  }

  async screenshot(ref: string): Promise<{ mimeType: string; data: string } | null> {
    const session = this.requireSession(ref);
    const manifest = this.catalog.manifest(session.env);
    return this.screenshotSession(session, manifest);
  }

  /** Capture using an already-loaded session/manifest, for per-frame streaming. */
  async screenshotSession(session: SessionRecord, manifest: Manifest): Promise<{ mimeType: string; data: string } | null> {
    // Live frames are read-only. Writing sessions.json on every frame was both
    // disk-heavy and falsely marked the agent as active; the frame route records
    // user activity separately, throttled by touchUser().
    const client = await this.cuaBridge(session, manifest);
    if (!client) {
      this.jot(session.env, "tool.error", "agent", "Screenshot failed: this environment has no Cua desktop driver", undefined, { session: session.id, agent: session.agentName ?? undefined });
      return null;
    }
    const result = await client.callTool("get_desktop_state", {});
    const structured = result.structuredContent as Record<string, unknown> | undefined;
    const data = typeof structured?.screenshot_png_b64 === "string"
      ? structured.screenshot_png_b64
      : result.content.find((item) => item.type === "image")?.data;
    const mimeType = typeof structured?.screenshot_mime_type === "string" ? structured.screenshot_mime_type : "image/png";
    return typeof data === "string" ? { mimeType, data } : null;
  }

  takeControl(ref: string, leaseId = randomId("lease")): SessionRecord {
    const session = this.requireSession(ref);
    const now = Date.now();
    session.control = { holder: "user", leaseId, since: now };
    session.lastUserAt = now;
    session.state = "user";
    session.updatedAt = now;
    this.saveSession(session);
    this.jot(session.env, "control.take", "user", `A person took control of ${session.env}`, { leaseId, agent: session.agentName ?? null }, { session: session.id, agent: session.agentName ?? undefined });
    return session;
  }

  releaseControl(ref: string, leaseId?: string): SessionRecord {
    const session = this.requireSession(ref);
    if (leaseId && session.control?.leaseId && session.control.leaseId !== leaseId) {
      throw new Error("This control lease no longer holds the environment");
    }
    const now = Date.now();
    session.control = { holder: "agent", since: now };
    session.lastAgentAt = now;
    session.state = "agent";
    session.updatedAt = now;
    this.saveSession(session);
    this.jot(session.env, "control.release", "user", `A person handed ${session.env} back to the agent`, { agent: session.agentName ?? null }, { session: session.id, agent: session.agentName ?? undefined });
    return session;
  }

  touchUser(ref: string): void {
    const now = Date.now();
    const last = this.userTouchWrites.get(ref) ?? 0;
    if (now - last < 10_000) return;
    const session = this.getSession(ref);
    if (!session) return;
    this.userTouchWrites.set(ref, now);
    session.lastUserAt = now;
    session.updatedAt = now;
    this.saveSession(session);
  }

  noteAgent(ref: string, name: string | null | undefined): void {
    if (!name) return;
    const session = this.getSession(ref);
    if (!session) return;
    session.agentName = name;
    session.updatedAt = Date.now();
    this.saveSession(session);
  }

  startCollaboration(ref: string, leaseId = randomId("collab")): SessionRecord {
    const session = this.requireSession(ref);
    const now = Date.now();
    session.collaboration = {
      active: true,
      leaseId,
      since: now,
      lastActionAt: now,
      shareActivity: true,
      activity: [],
      notice: "A person started collaborating on this desktop. Coordinate with them before acting. Use send_quickandshort_message to tell them anything important while they work alongside you.",
    };
    session.lastUserAt = now;
    session.updatedAt = now;
    this.saveSession(session);
    this.pushNotice(session.id, {
      kind: "collaboration.started",
      text: "A person started collaborating on this desktop. Coordinate with them before acting. Use send_quickandshort_message to tell them anything important while they work alongside you.",
    });
    this.jot(session.env, "collab.start", "user", `A person started collaborating on ${session.env}`, { leaseId, agent: session.agentName ?? null }, { session: session.id, agent: session.agentName ?? undefined });
    return session;
  }

  endCollaboration(ref: string, leaseId?: string): SessionRecord {
    const session = this.requireSession(ref);
    if (leaseId && session.collaboration?.leaseId && session.collaboration.leaseId !== leaseId) {
      throw new Error("This collaboration lease no longer holds the desktop");
    }
    const now = Date.now();
    session.collaboration = {
      active: false,
      leaseId: session.collaboration?.leaseId,
      since: session.collaboration?.since ?? now,
      lastActionAt: session.collaboration?.lastActionAt ?? now,
      shareActivity: false,
      activity: session.collaboration?.activity,
      notice: "A person ended collaboration. You have the desktop to yourself again.",
    };
    session.lastUserAt = now;
    session.updatedAt = now;
    this.saveSession(session);
    this.pushNotice(session.id, {
      kind: "collaboration.ended",
      text: "A person ended collaboration. You have the desktop to yourself again.",
    });
    this.jot(session.env, "collab.end", "user", `A person ended collaboration on ${session.env}`, { agent: session.agentName ?? null }, { session: session.id, agent: session.agentName ?? undefined });
    return session;
  }

  collaborationNotice(ref: string, consume = false): string | null {
    const session = this.getSession(ref);
    const notice = session?.collaboration?.notice ?? null;
    if (notice && consume && session) {
      session.collaboration = { ...session.collaboration!, notice: undefined };
      session.updatedAt = Date.now();
      this.saveSession(session);
    }
    return notice;
  }

  /** Queue a durable notification for the attached agent. */
  pushNotice(ref: string, input: { level?: AgentNotice["level"]; kind: string; text: string; data?: unknown }): AgentNotice | null {
    const session = this.getSession(ref);
    if (!session) return null;
    const text = input.text.trim();
    if (!text) return null;
    const notice: AgentNotice = {
      id: randomId("notice"),
      at: Date.now(),
      level: input.level ?? "info",
      kind: input.kind,
      text,
      ...(input.data === undefined ? {} : { data: input.data }),
    };
    session.notices = [...(session.notices ?? []), notice].slice(-100);
    session.updatedAt = Date.now();
    this.saveSession(session);
    this.noticeEvents.emit("notice", session.id, notice);
    return notice;
  }

  listNotices(ref: string, options: { unreadOnly?: boolean } = {}): AgentNotice[] {
    const session = this.getSession(ref);
    const notices = session?.notices ?? [];
    return options.unreadOnly === false ? [...notices] : notices.filter((notice) => !notice.readAt);
  }

  ackNotices(ref: string, ids?: string[]): number {
    const session = this.getSession(ref);
    if (!session?.notices?.length) return 0;
    const now = Date.now();
    let count = 0;
    session.notices = session.notices.map((notice) => {
      if (notice.readAt) return notice;
      if (ids && !ids.includes(notice.id)) return notice;
      count += 1;
      return { ...notice, readAt: now };
    });
    if (count) {
      session.updatedAt = now;
      this.saveSession(session);
    }
    return count;
  }

  /** Read and acknowledge the notices that ride along with a tool result. */
  private deliverNotices(ref: string): AgentNotice[] {
    const notices = this.listNotices(ref, { unreadOnly: true });
    if (notices.length) this.ackNotices(ref, notices.map((notice) => notice.id));
    return notices;
  }

  onNotice(listener: (sessionId: string, notice: AgentNotice) => void): () => void {
    this.noticeEvents.on("notice", listener);
    return () => this.noticeEvents.off("notice", listener);
  }

  agentNotice(ref: string, consume = false): string | null {
    const session = this.getSession(ref);
    const notice = session?.agentNotice ?? null;
    if (notice && consume && session) {
      session.agentNotice = undefined;
      session.updatedAt = Date.now();
      this.saveSession(session);
    }
    return notice;
  }

  /** Set the legacy single notice and enqueue it in the durable inbox. */
  notifyAgent(ref: string, input: { level?: AgentNotice["level"]; kind: string; text: string; data?: unknown }): AgentNotice | null {
    const session = this.getSession(ref);
    if (!session) return null;
    const text = input.text.trim();
    if (!text) return null;
    session.agentNotice = text;
    session.updatedAt = Date.now();
    this.saveSession(session);
    return this.pushNotice(session.id, { ...input, text });
  }

  /** Leaves a note the attached agent reads on its next call. */
  setAgentNotice(ref: string, text: string): void {
    this.notifyAgent(ref, { kind: "agent.notice", level: "info", text });
  }

  private noteCollaborationAction(ref: string, text: string): void {
    const session = this.getSession(ref);
    if (!session?.collaboration?.active || session.collaboration.shareActivity === false) return;
    const now = Date.now();
    session.collaboration = {
      ...session.collaboration,
      lastActionAt: now,
      notice: text,
      activity: [...(session.collaboration.activity ?? []), { at: now, source: "desktop" as const, text }].slice(-40),
    };
    this.jot(session.env, "user.input", "user", text, { scope: "desktop" }, { session: session.id, agent: session.agentName ?? undefined });
    session.lastUserAt = now;
    session.updatedAt = now;
    this.saveSession(session);
    this.pushNotice(session.id, { kind: "collaboration.activity", text });
  }

  setActivitySharing(ref: string, share: boolean): SessionRecord {
    const session = this.requireSession(ref);
    if (!session.collaboration?.active) throw new Error("Collaboration is not active");
    const now = Date.now();
    session.collaboration = {
      ...session.collaboration,
      shareActivity: share,
      lastActionAt: now,
      notice: `A person ${share ? "resumed" : "paused"} sharing activity details with the agent.`,
    };
    session.updatedAt = now;
    this.saveSession(session);
    this.pushNotice(session.id, {
      kind: "collaboration.sharing",
      text: `A person ${share ? "resumed" : "paused"} sharing activity details with the agent.`,
    });
    this.jot(session.env, share ? "share.on" : "share.off", "user", `Activity sharing ${share ? "enabled" : "paused"} for ${session.env}`, { agent: session.agentName ?? null }, { session: session.id, agent: session.agentName ?? undefined });
    return session;
  }

  noteTerminalCommand(ref: string, command: string): void {
    const session = this.getSession(ref);
    if (!session?.collaboration?.active || session.collaboration.shareActivity === false) return;
    const value = command.trim().slice(0, 2000);
    if (!value) return;
    const now = Date.now();
    session.collaboration = {
      ...session.collaboration,
      lastActionAt: now,
      notice: `A person ran in the SSH terminal: ${value}`,
      activity: [...(session.collaboration.activity ?? []), { at: now, source: "terminal" as const, text: value }].slice(-40),
    };
    this.jot(session.env, "user.terminal", "user", `Ran in the SSH terminal: ${value}`, { command: value }, { session: session.id, agent: session.agentName ?? undefined });
    session.lastUserAt = now;
    session.updatedAt = now;
    this.saveSession(session);
    this.pushNotice(session.id, { kind: "collaboration.terminal", text: `A person ran in the SSH terminal: ${value}` });
  }

  sendAgentMessage(ref: string, text: string): import("../types.js").AgentMessage {
    const session = this.requireSession(ref);
    if (!session.collaboration?.active) {
      throw new Error("Collaboration is not active. send_quickandshort_message is only available while a person is collaborating.");
    }
    const value = text.replace(/\s+/g, " ").trim().slice(0, 4000);
    if (!value) throw new Error("A message is required.");
    const now = Date.now();
    const message: import("../types.js").AgentMessage = {
      id: randomId("msg"),
      at: now,
      text: value,
      sessionId: session.id,
      env: session.env,
      ...(session.agentName ? { agentName: session.agentName } : {}),
    };
    session.agentMessages = [...(session.agentMessages ?? []), message].slice(-100);
    this.jot(session.env, "agent.message", "agent", `Agent message: ${value}`, { text: value, messageId: message.id }, { session: session.id, agent: session.agentName ?? undefined });
    session.lastAgentAt = now;
    session.updatedAt = now;
    this.saveSession(session);
    return message;
  }

  async input(ref: string, action: InputAction): Promise<ToolResult> {
    const session = this.requireSession(ref);
    if (!session.collaboration?.active && session.control?.holder !== "user") {
      return {
        content: [{ type: "text", text: "Collaboration is not active. Start collaboration before using the desktop." }],
        isError: true,
      };
    }
    const coordinate = (value: unknown): number => {
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid pointer coordinate");
      return Math.max(0, Math.min(32767, Math.round(value)));
    };
    try {
      if (action.kind === "click") {
        const x = coordinate(action.x);
        const y = coordinate(action.y);
        const result = await this.call(session.id, "cua.click", {
          x,
          y,
          button: action.button ?? "left",
          count: Math.max(1, Math.min(3, action.count ?? 1)),
          scope: "desktop",
        }, { asUser: true });
        if (!result.isError) this.noteCollaborationAction(session.id, `A person clicked at (${x}, ${y}).`);
        return result;
      }
      if (action.kind === "scroll") {
        const x = coordinate(action.x);
        const y = coordinate(action.y);
        const result = await this.call(session.id, "cua.scroll", {
          x,
          y,
          direction: action.direction,
          amount: Math.max(1, Math.min(30, action.amount ?? 3)),
          scope: "desktop",
        }, { asUser: true });
        if (!result.isError) this.noteCollaborationAction(session.id, `A person scrolled at (${x}, ${y}).`);
        return result;
      }
      if (action.kind === "key") {
        const key = action.key.trim().slice(0, 100);
        if (!key) return { content: [{ type: "text", text: "A key name is required." }], isError: true };
        const result = await this.call(session.id, "cua.press_key", { key, scope: "desktop" }, { asUser: true });
        if (!result.isError && /^(enter|return)$/i.test(key)) this.noteCollaborationAction(session.id, "A person pressed Enter.");
        return result;
      }
      if (action.kind === "text") {
        const text = action.text.slice(0, 4000);
        if (!text) return { content: [{ type: "text", text: "No text to type." }], isError: true };
        return await this.call(session.id, "cua.type_text", { text, scope: "desktop" }, { asUser: true });
      }
      return { content: [{ type: "text", text: "Unknown input action." }], isError: true };
    } catch (error) {
      return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  }

  async stats(ref: string): Promise<ContainerStats | null> {
    const session = this.requireSession(ref);
    if (!(await this.docker.containerRunning(session.container).catch(() => false))) return null;
    return this.docker.stats(session.container);
  }

  /**
   * Where a stdio MCP server should start. A template-relative `cwd` points into
   * the environment directory that links the server, so `agens mcp test` runs
   * the same command the agent's session will run.
   */
  private mcpWorkingDir(server: { cwd?: string; name: string }): string {
    if (server.cwd) {
      if (isAbsolute(server.cwd)) return server.cwd;
      const linked = this.catalog.list().find((entry) => entry.mcp?.includes(server.name));
      if (linked) return resolve(linked.directory, server.cwd);
      return resolve(this.paths.home, server.cwd);
    }
    const holder = this.catalog.list().find((entry) => entry.mcp?.includes(server.name));
    return holder?.directory ?? this.paths.home;
  }

  /** Records a host-side action that is not tied to one environment. */
  recordGlobal(kind: JournalKind, summary: string, detail?: unknown): void {
    try {
      this.journal.record({ env: GLOBAL_ENV, kind, actor: "agens", summary, detail });
    } catch {
      // ignore
    }
  }

  async testMcp(name: string): Promise<{ ok: boolean; tools?: string[]; error?: string }> {
    const server = this.catalog.mcps.get(name);
    if (!server) return { ok: false, error: "MCP server is not configured" };
    if (!server.enabled) return { ok: false, error: "MCP server is disabled" };
    const needs = this.catalog.mcps.needs(name);
    if (needs.length) {
      this.recordGlobal("mcp.test", `MCP test for ${name} needs configuration: ${needs.join(", ")}`, { server: name, needs });
      return { ok: false, error: `Needs configuration: ${needs.join(", ")}` };
    }
    let client: McpClient | HttpMcpClient | null = null;
    try {
      if (server.transport === "http") {
        if (!server.url) throw new Error("MCP server has no URL");
        const headers = { ...server.headers };
        if (server.auth.type === "oauth") {
          const token = await this.mcpOAuth.accessToken(name);
          if (!token) throw new Error("This MCP server needs you to sign in.");
          headers.Authorization = `Bearer ${token}`;
        }
        client = new HttpMcpClient({ url: server.url, headers, label: `MCP ${name}` });
      } else {
        if (!server.command) throw new Error("MCP command is not configured");
        client = new McpClient({
          command: server.command,
          args: server.args ?? [],
          env: { ...process.env, ...server.env },
          cwd: this.mcpWorkingDir(server),
          label: `MCP ${name}`,
          timeoutMs: 30_000,
        });
      }
      await client.start();
      const tools = await client.listTools(true);
      const names = tools.map((tool) => tool.name);
      this.recordGlobal("mcp.test", `MCP test for ${name} passed with ${names.length} tool(s)`, { server: name, tools: names });
      return { ok: true, tools: names };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.recordGlobal("mcp.test", `MCP test for ${name} failed: ${message}`, { server: name, error: message });
      return { ok: false, error: message };
    } finally {
      await client?.close().catch(() => undefined);
    }
  }

  detachAgent(sessionId: string): void {
    const session = this.getSession(sessionId);
    if (!session || session.control?.holder === "user") return;
    const existing = this.detachTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const graceMs = Math.max(1, this.config.detachGraceSeconds ?? 20) * 1_000;
    this.jot(session.env, "agent.detach", "agent", `${session.agentName ?? "The agent"} disconnected from ${session.env}`, {
      graceSeconds: Math.round(graceMs / 1000),
      note: `The environment stops by itself if nobody reconnects within the grace period.`,
    }, { session: session.id, agent: session.agentName ?? undefined });
    const timer = setTimeout(() => {
      this.detachTimers.delete(sessionId);
      const current = this.getSession(sessionId);
      if (!current || current.control?.holder === "user") return;
      if (Date.now() - (current.lastUserAt ?? 0) < graceMs) return;
      void this.stop(sessionId, { reason: "agent detached" }).catch(() => undefined);
    }, graceMs);
    timer.unref?.();
    this.detachTimers.set(sessionId, timer);
  }

  detachSessions(sessionIds: Iterable<string>): void {
    for (const sessionId of sessionIds) this.detachAgent(sessionId);
  }

  startReaper(): void {
    if (this.reaper) return;
    const intervalMs = 60_000;
    this.reaper = setInterval(() => {
      const idleMs = Math.max(1, this.config.idleTimeoutMinutes ?? 30) * 60_000;
      for (const session of this.listSessions()) {
        if (session.state === "stopped" || session.state === "stopping") continue;
        if (session.control?.holder === "user") continue;
        const last = Math.max(session.lastAgentAt ?? 0, session.lastUserAt ?? 0, session.updatedAt);
        if (Date.now() - last >= idleMs) {
          void this.stop(session.id).catch(() => undefined);
        }
      }
    }, intervalMs);
    this.reaper.unref?.();
  }

  stopReaper(): void {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = null;
  }

  async close(): Promise<void> {
    this.stopReaper();
    this.terminals.closeAll();
    for (const sessionId of [...this.bridges.keys()]) await this.closeBridges(sessionId);
    for (const timer of this.detachTimers.values()) clearTimeout(timer);
    this.detachTimers.clear();
  }

  async cleanupAll(): Promise<void> {
    for (const session of this.listSessions()) await this.stop(session.id).catch(() => undefined);
    await this.close();
  }
}

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function formatQuestions(questions: StageQuestion[]): string {
  if (!questions.length) return "No stage questions are configured. Add QUESTIONS.md to the stage.";
  return questions
    .map((question) => [`${question.id}. ${question.text}`, question.description ? `Description: ${question.description}` : ""].filter(Boolean).join("\n"))
    .join("\n\n");
}

function error(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function normalizeMcpResult(result: ToolResult): ToolResult {
  const content = Array.isArray(result.content) ? [...result.content] : [];
  let structured = result.structuredContent as Record<string, unknown> | undefined;
  const images: ToolResult["content"] = [];
  const texts: string[] = [];

  for (const item of content) {
    if (item.type === "text") texts.push(item.text);
    else images.push(item);
  }

  if (structured && typeof structured.screenshot_png_b64 === "string") {
    images.push({
      type: "image",
      data: structured.screenshot_png_b64,
      mimeType: typeof structured.screenshot_mime_type === "string" ? structured.screenshot_mime_type : "image/png",
    });
    const { screenshot_png_b64: _data, ...rest } = structured;
    structured = rest;
  }

  if (!texts.length && !images.length) texts.push(JSON.stringify(result));
  return {
    content: [...images, ...texts.map((text) => ({ type: "text" as const, text: truncate(text, 32_000) }))],
    ...(structured === undefined ? {} : { structuredContent: structured }),
    ...(result.isError ? { isError: true } : {}),
  };
}

function viewerPortFromInspect(inspect: ContainerInspect | null, containerPort: number): number | null {
  const key = `${containerPort}/tcp`;
  const networkBindings = inspect?.NetworkSettings?.Ports?.[key];
  const hostConfigBindings = (inspect?.HostConfig?.PortBindings as
    | Record<string, Array<{ HostPort?: string }> | undefined>
    | undefined)?.[key];
  const bindings = Array.isArray(networkBindings) && networkBindings.length
    ? networkBindings
    : hostConfigBindings;
  if (!Array.isArray(bindings)) return null;
  for (const binding of bindings) {
    const port = Number(binding?.HostPort);
    if (Number.isInteger(port) && port > 0) return port;
  }
  return null;
}

/** True when an image tag looks like it belongs to this environment. */
function isOwnedImageRef(image: string, envName: string): boolean {
  const ref = image.split("@")[0] ?? image;
  const lastSlash = ref.lastIndexOf("/");
  const lastColon = ref.lastIndexOf(":");
  const repository = lastColon > lastSlash ? ref.slice(0, lastColon) : ref;
  return repository === envName
    || repository.startsWith(`${envName}-`)
    || repository.startsWith(`${envName}_`)
    || repository.startsWith(`agens/${envName}`);
}
