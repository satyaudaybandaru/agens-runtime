import { posix } from "node:path";

import type { Manifest, ToolDefinition, ToolResult } from "../types.js";
import { shellQuote } from "../util/command.js";
import { truncate } from "../util/text.js";
import { withVisibleText } from "../util/tool-result.js";
import type { DockerRuntime } from "./docker.js";
import { NEXT_STAGE_MESSAGE } from "./projects.js";
import {
  applyPatchContainer,
  chmodContainer,
  editContainerFile,
  globContainer,
  grepContainer,
  hashContainer,
  transferContainerPath,
  watchContainer,
} from "./container-files.js";
import {
  killProcess,
  listProcesses,
  processLogs,
  startProcess,
} from "./processes.js";
import {
  applyPatchTool,
  chmodTool,
  copyPathTool,
  editFileTool,
  globTool,
  grepTool,
  hashTool,
  movePathTool,
  readFileTool,
  removePathTool,
  statTool,
  watchTool,
  worktreeCreateTool,
  worktreeListTool,
  worktreeRemoveTool,
  writeFileTool,
  type HostWorkspace,
} from "./files.js";

const MAX_COMMAND = 20_000;
const MAX_READ = 512 * 1024;
const MAX_WRITE = 8 * 1024 * 1024;

export interface ProjectAccess {
  currentStage: string;
  futureStages: string[];
  keyedStages: string[];
}

export interface ShellToolOptions {
  allowRoot: boolean;
  /** Host directory for workspace.mode=bind; null for volume/container workspaces. */
  workspaceHost: string | null;
  /** Default container working directory, for example the current project stage. */
  defaultWorkdir?: string;
  /** Stage allowlist used to turn mount failures into clear messages. */
  projectAccess?: ProjectAccess;
}

function pathFor(manifest: Manifest, requested: string): string {
  const workspace = manifest.spec.workspace.path;
  const raw = requested.trim();
  if (!raw) throw new Error("path is required");
  const candidate = raw.startsWith("/") ? posix.normalize(raw) : posix.normalize(posix.join(workspace, raw));
  if (manifest.spec.permissions.filesystem === "full") return candidate;
  if (candidate !== workspace && !candidate.startsWith(`${workspace}/`)) {
    throw new Error(`path escapes the environment workspace (${workspace}): ${requested}`);
  }
  return candidate;
}

function projectPathError(
  manifest: Manifest,
  access: ProjectAccess | undefined,
  requested: unknown,
  write: boolean,
): string | null {
  if (!access || typeof requested !== "string" || !requested.trim()) return null;
  let candidate: string;
  try {
    candidate = pathFor(manifest, requested);
  } catch {
    return null;
  }
  const workspace = manifest.spec.workspace.path;
  const stagePrefix = `${workspace}/stages/`;
  if (candidate === `${workspace}/stages` || candidate === `${workspace}/stages/`) return null;
  if (candidate.startsWith(stagePrefix)) {
    const rest = candidate.slice(stagePrefix.length);
    const [stageId, ...parts] = rest.split("/");
    if (!stageId) return null;
    if (access.futureStages.includes(stageId)) {
      if (!write && parts.join("/") === "ACCESS.md") return null;
      return NEXT_STAGE_MESSAGE;
    }
    if (stageId !== access.currentStage) {
      if (parts[0] === "STAGE.md" || parts[0] === "workflows") {
        return `Stage ${stageId} workflow is not active. Use project.status for the stage file list.`;
      }
      if (write && !access.keyedStages.includes(stageId)) {
        return `Stage ${stageId} is read-only. Request a stage key before editing it.`;
      }
    }
    return null;
  }
  const workflowPrefix = `${workspace}/workflows/`;
  if (candidate.startsWith(workflowPrefix)) {
    const rest = candidate.slice(workflowPrefix.length);
    if (rest.startsWith("stages/")) {
      const stageId = rest.slice("stages/".length).split("/")[0];
      if (stageId && stageId !== access.currentStage) return `Stage ${stageId} workflow is not active.`;
    }
    if (write) return "Stage workflows are read-only.";
  }
  return null;
}

function writeTool(name: string): boolean {
  return [
    "shell.write_file",
    "shell.edit_file",
    "shell.apply_patch",
    "shell.move",
    "shell.copy",
    "shell.remove",
    "shell.mkdir",
    "shell.chmod",
  ].includes(name);
}

function textResult(text: string, structured?: unknown): ToolResult {
  const visible = structured === undefined ? undefined : withVisibleText(structured, text);
  return { content: [{ type: "text", text }], ...(visible === undefined ? {} : { structuredContent: visible }) };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function resultText(result: { code: number; stdout: string; stderr: string; timedOut: boolean }): string {
  const sections = [`exit code: ${result.code}${result.timedOut ? " (timed out)" : ""}`];
  if (result.stdout.trim()) sections.push(`stdout:\n${truncate(result.stdout.trimEnd(), 24_000)}`);
  if (result.stderr.trim()) sections.push(`stderr:\n${truncate(result.stderr.trimEnd(), 12_000)}`);
  return sections.join("\n\n");
}

const ROOT_HINT = "Root access is disabled for this environment. Ask the user to enable root in the agens UI (environment detail).";
const SYSTEM_INSTALL = /(^|[;&|]\s*)(sudo\b|apt(?:-get)?\b|dnf\b|yum\b|apk\b|pacman\b|snap\b|pip3?\s+install\s+--break-system-packages\b)/m;

export const SHELL_TOOLS: ToolDefinition[] = [
  {
    name: "shell.exec",
    description: "Run a shell command inside the environment container. Returns exit code, stdout and stderr. Every call begins in the environment's default workspace or workdir; a cd from a previous call does not persist, so create directories and use absolute paths when needed. Foreground commands default to 2 minutes and may run for up to 30 minutes; use shell.process_start for training, long evaluation, or anything longer. When passing a command from a Code Mode JS template literal, escape backticks and `${` or use a quoted string; prefer shell.write_file for long scripts. Root is unavailable unless the user enabled it for this environment; then pass root: true.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", minLength: 1, maxLength: MAX_COMMAND, description: "Shell command to run." },
        workdir: { type: "string", description: "Working directory, relative to the workspace unless filesystem permission is full." },
        root: { type: "boolean", description: "Run as root inside the container. Only allowed when the user enabled root access for this environment." },
        timeoutMs: { type: "number", minimum: 1_000, maximum: 1_800_000, description: "Command timeout in milliseconds (default 2 minutes, max 30 minutes). Use shell.process_start for longer work." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.process_start",
    description: "Start a command in the background inside the environment container. Returns a jobId and a log path. Use this for training, long evaluation, a service that must stay up, or anything that should outlive the call. Use shell.process_list and shell.process_logs instead of sleeping or holding a long shell.exec open.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", minLength: 1, maxLength: MAX_COMMAND },
        workdir: { type: "string", description: "Working directory, relative to the workspace unless filesystem permission is full." },
        root: { type: "boolean", description: "Run as root inside the container. Only allowed when the user enabled root access for this environment." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.process_list",
    description: "List background processes started with shell.process_start, including running/exited status and log paths.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", minimum: 1, maximum: 100 },
        root: { type: "boolean", description: "Inspect root-owned jobs. Only allowed when root access is enabled." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "shell.process_logs",
    description: "Read the tail of a background process log started with shell.process_start, plus its exit code when finished.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", minLength: 1 },
        tail: { type: "number", minimum: 1, maximum: 2000 },
        root: { type: "boolean", description: "Read a root-owned job. Only allowed when root access is enabled." },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.process_kill",
    description: "Stop a background process started with shell.process_start. Sends SIGTERM, or SIGKILL with force: true.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", minLength: 1 },
        force: { type: "boolean" },
        root: { type: "boolean", description: "Signal a root-owned process. Only allowed when root access is enabled." },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.resources",
    description: "Report CPU quota and throttling, memory, host load, disk space, and top processes inside the environment. Use before a long training or render, or when a job is much slower than its benchmark.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "shell.read_file",
    description: "Read a file or directory from the environment workspace. Text is returned with 1-based line numbers and supports offset/limit. Images are returned as image content. Paths are relative to the workspace unless filesystem permission is full.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        offset: { type: "number", minimum: 1, description: "First line to read (1-based)." },
        limit: { type: "number", minimum: 1, maximum: 2000, description: "Maximum lines to read (default and cap: 2000)." },
        maxBytes: { type: "number", minimum: 1, maximum: 8 * 1024 * 1024, description: "Maximum bytes to read (default 512 KB)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.write_file",
    description: "Atomically write a UTF-8 file inside the environment workspace. Creates parent directories. Use this for long Python, shell, JSON, or YAML scripts instead of embedding them in a Code Mode template literal. Supports append, overwrite controls, an expected sha256, and an optional mode. Use shell.edit_file for partial changes.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        content: { type: "string", maxLength: MAX_WRITE },
        mode: { type: "string", pattern: "^[0-7]{3,4}$" },
        overwrite: { type: "boolean", description: "Set false to refuse an existing file. Default true." },
        append: { type: "boolean", description: "Append instead of replacing." },
        expectedSha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$", description: "Refuse the write unless the current file has this sha256." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.edit_file",
    description: "Edit a file by replacing an exact string. oldString must match exactly once unless replaceAll is true. Returns a unified diff. Use expectedSha256 to avoid overwriting a concurrent change, and dryRun to preview.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        oldString: { type: "string", minLength: 1 },
        newString: { type: "string" },
        replaceAll: { type: "boolean", description: "Replace every occurrence. Default false." },
        expectedSha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
        dryRun: { type: "boolean", description: "Return the diff without writing." },
      },
      required: ["path", "oldString", "newString"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.apply_patch",
    description: "Apply a unified diff inside the environment workspace. Supports add, update, and delete sections for multiple files atomically. Context must match exactly; no fuzz is accepted. Use dryRun to preview.",
    inputSchema: {
      type: "object",
      properties: {
        patch: { type: "string", minLength: 1, maxLength: 4 * 1024 * 1024 },
        dryRun: { type: "boolean" },
      },
      required: ["patch"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.list_files",
    description: "List files and directories in the environment workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        depth: { type: "number", minimum: 1, maximum: 6 },
        hidden: { type: "boolean" },
        limit: { type: "number", minimum: 1, maximum: 1000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "shell.glob",
    description: "Find files by glob pattern inside the environment workspace. Examples: **/*.ts, src/**/*.tsx. Hidden files are excluded unless hidden is true.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1 },
        path: { type: "string", description: "Directory to search, relative to the workspace." },
        hidden: { type: "boolean" },
        limit: { type: "number", minimum: 1, maximum: 1000 },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.grep",
    description: "Search file contents inside the environment workspace with a regular expression or literal text. Returns paths, line numbers, and line previews. Use include to narrow by glob.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1 },
        path: { type: "string" },
        include: { type: "string", description: "Glob such as *.ts or *.{ts,tsx}." },
        literal: { type: "boolean" },
        caseSensitive: { type: "boolean" },
        limit: { type: "number", minimum: 1, maximum: 500 },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.stat",
    description: "Show structured metadata for a file or directory in the environment: type, size, mode, uid/gid, mtime, symlink target, and sha256.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        hash: { type: "boolean", description: "Set false to skip sha256. Default true." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.mkdir",
    description: "Create a directory in the environment workspace.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", minLength: 1 } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.move",
    description: "Move or rename a file or directory inside the environment workspace. Refuses to overwrite unless overwrite is true.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", minLength: 1 },
        target: { type: "string", minLength: 1 },
        overwrite: { type: "boolean" },
        recursive: { type: "boolean", description: "Required for directories. Default true." },
      },
      required: ["source", "target"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.copy",
    description: "Copy a file or directory inside the environment workspace. Refuses to overwrite unless overwrite is true.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", minLength: 1 },
        target: { type: "string", minLength: 1 },
        overwrite: { type: "boolean" },
        recursive: { type: "boolean", description: "Required for directories. Default true." },
      },
      required: ["source", "target"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.remove",
    description: "Remove a file or directory inside the environment workspace. Refuses to remove the workspace root. Use dryRun to preview.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        recursive: { type: "boolean", description: "Set true to remove a directory. Default true for compatibility." },
        dryRun: { type: "boolean" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.hash",
    description: "Compute the sha256 of a file, or an aggregate sha256 over all files in a directory.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", minLength: 1 } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.chmod",
    description: "Change the mode of a file or directory inside the environment workspace. Requires the user to have enabled root access for this environment. setuid, setgid, and sticky bits are refused.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        mode: { type: "string", pattern: "^[0-7]{3,4}$" },
      },
      required: ["path", "mode"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.watch",
    description: "Watch the environment workspace for changes. The first call returns a cursor; later calls with that cursor return added, modified, and removed files since the previous poll. Always available; no root access required.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to watch, relative to the current stage workdir (or the workspace root outside a staged project)." },
        cursor: { type: "string", description: "Cursor from a previous shell.watch call." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "shell.worktree_create",
    description: "Create a git worktree inside the environment workspace, under .agens/worktrees. Use it to isolate parallel work. The repository must already be a git repository with at least one commit.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 64, description: "Worktree name, letters/digits/dot/underscore/hyphen." },
        repository: { type: "string", description: "Repository path inside the workspace. Defaults to the workspace root." },
        branch: { type: "string", description: "Branch name. Defaults to agens/<name>." },
        from: { type: "string", description: "Commit, branch, or tag to start from. Defaults to HEAD." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "shell.worktree_list",
    description: "List the git worktrees of a repository inside the environment workspace.",
    inputSchema: {
      type: "object",
      properties: { repository: { type: "string", description: "Repository path inside the workspace. Defaults to the workspace root." } },
      additionalProperties: false,
    },
  },
  {
    name: "shell.worktree_remove",
    description: "Remove a git worktree created under .agens/worktrees. Uncommitted changes are refused unless force is true.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Worktree path inside .agens/worktrees." },
        repository: { type: "string", description: "Repository path inside the workspace. Defaults to the workspace root." },
        force: { type: "boolean" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

export const SHELL_TOOL_NAMES = new Set(SHELL_TOOLS.map((tool) => tool.name));

function hostFor(manifest: Manifest, options: ShellToolOptions): HostWorkspace | null {
  if (!options.workspaceHost) return null;
  return { root: options.workspaceHost, containerRoot: manifest.spec.workspace.path };
}

function rootRequested(args: Record<string, unknown>): boolean {
  if (args.root === true) return true;
  if (typeof args.user !== "string") return false;
  return ["root", "0", "0:0", "root:root"].includes(args.user.trim().toLowerCase());
}

export async function callShellTool(
  docker: DockerRuntime,
  manifest: Manifest,
  container: string,
  name: string,
  args: Record<string, unknown>,
  options: ShellToolOptions = { allowRoot: false, workspaceHost: null },
): Promise<ToolResult> {
  const workspace = manifest.spec.workspace.path;
  const command = typeof args.command === "string" ? args.command : "";
  const defaultWorkdir = options.defaultWorkdir ? pathFor(manifest, options.defaultWorkdir) : workspace;
  const workdir = typeof args.workdir === "string" ? pathFor(manifest, args.workdir) : defaultWorkdir;
  const wantsRoot = rootRequested(args);
  const legacyUser = typeof args.user === "string" ? args.user.trim() : "";
  if (legacyUser && !wantsRoot) {
    return errorResult("The user field is not supported. Run as the environment user, or pass root: true when root access is enabled.");
  }
  if (wantsRoot && !options.allowRoot) return errorResult(ROOT_HINT);
  if (!options.allowRoot && command && SYSTEM_INSTALL.test(command)) {
    return errorResult(
      "allowRoot is turned off. Ask the user to turn it on for the specific case you need it.",
    );
  }
  const defaultUser = manifest.spec.container.user ?? manifest.spec.env.LAB_USER ?? undefined;
  const user = wantsRoot ? "0:0" : defaultUser;
  const host = hostFor(manifest, options);

  if (options.projectAccess) {
    const access = options.projectAccess;
    const check = (value: unknown, write: boolean): string | null => projectPathError(manifest, access, value, write);
    if (name === "shell.apply_patch") {
      const patch = typeof args.patch === "string" ? args.patch : "";
      for (const stage of access.futureStages) {
        if (patch.includes(`stages/${stage}/`)) return errorResult(NEXT_STAGE_MESSAGE);
      }
      for (const value of [args.path, args.source, args.target]) {
        const blocked = check(value, true);
        if (blocked) return errorResult(blocked);
      }
    } else if (name === "shell.copy" || name === "shell.move") {
      for (const value of [args.source, args.target]) {
        const blocked = check(value, false);
        if (blocked) return errorResult(blocked);
      }
      const targetBlocked = check(args.target, true);
      if (targetBlocked) return errorResult(targetBlocked);
    } else if (name !== "shell.exec" && name !== "shell.process_start" && name !== "shell.process_list" && name !== "shell.process_logs" && name !== "shell.process_kill") {
      for (const value of [args.path, args.source, args.target, args.repository]) {
        const blocked = check(value, writeTool(name));
        if (blocked) return errorResult(blocked);
      }
    }
  }

  if (name === "shell.exec") {
    if (!command.trim()) return errorResult("command is required");
    if (command.length > MAX_COMMAND) return errorResult(`command exceeds ${MAX_COMMAND} characters`);
    const timeoutMs = typeof args.timeoutMs === "number" ? Math.min(Math.max(args.timeoutMs, 1_000), 1_800_000) : 120_000;
    // Killing only the host-side `docker exec` client leaves the command
    // running in the container. Wrap it in coreutils timeout so the process
    // group is actually stopped when the tool times out.
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const guarded = `if command -v timeout >/dev/null 2>&1; then timeout -k 5 ${seconds} sh -lc ${shellQuote(command)}; else sh -lc ${shellQuote(command)}; fi`;
    const raw = await docker.execShell(container, guarded, { workdir, timeoutMs: timeoutMs + 15_000, user });
    const result = raw.code === 124 ? { ...raw, timedOut: true } : raw;
    return { content: [{ type: "text", text: resultText(result) }], structuredContent: { ...result, root: wantsRoot }, isError: result.code !== 0 };
  }

  if (name === "shell.worktree_create") return worktreeCreateTool(docker, manifest, container, args);
  if (name === "shell.worktree_list") return worktreeListTool(docker, manifest, container, args);
  if (name === "shell.worktree_remove") return worktreeRemoveTool(docker, manifest, container, args);

  const stagedStage = options.defaultWorkdir?.startsWith(`${workspace}/stages/`)
    ? options.defaultWorkdir.split("/")[3]
    : null;
  const processOptions = {
    user,
    workdir,
    ...(stagedStage ? { jobRoot: `${workspace}/stages/${stagedStage}/logs/.agens-processes` } : {}),
  };
  if (name === "shell.process_start") {
    return startProcess(docker, manifest, container, args, processOptions);
  }
  if (name === "shell.process_list") {
    return listProcesses(docker, manifest, container, args, processOptions);
  }
  if (name === "shell.process_logs") {
    return processLogs(docker, manifest, container, args, processOptions);
  }
  if (name === "shell.process_kill") {
    return killProcess(docker, manifest, container, args, processOptions);
  }
  if (name === "shell.resources") {
    const report = [
      "set +e",
      "echo '== cpu.max =='",
      "cat /sys/fs/cgroup/cpu.max 2>/dev/null || { echo -n 'quota '; cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us 2>/dev/null; echo -n 'period '; cat /sys/fs/cgroup/cpu/cpu.cfs_period_us 2>/dev/null; }",
      "echo '== cpu.stat =='",
      "cat /sys/fs/cgroup/cpu.stat 2>/dev/null || cat /sys/fs/cgroup/cpu/cpu.stat 2>/dev/null",
      "echo '== memory =='",
      "cat /sys/fs/cgroup/memory.current 2>/dev/null; cat /sys/fs/cgroup/memory.max 2>/dev/null; cat /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null; cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null",
      "echo '== host =='",
      "nproc; cat /proc/loadavg; head -3 /proc/meminfo",
      "echo '== disk =='",
      "df -h /workspace 2>/dev/null || df -h /",
      "echo '== top =='",
      "ps -eo pcpu,pmem,args --sort=-pcpu 2>/dev/null | head -8",
    ].join("\n");
    const result = await docker.execShell(container, report, { timeoutMs: 30_000, user });
    return textResult(result.stdout.trim() || result.stderr.trim() || "(no resource data)", { ok: result.code === 0 });
  }

  if (name === "shell.read_file") {
    if (host) return readFileTool(host, args);
    const path = pathFor(manifest, String(args.path ?? ""));
    const maxBytes = typeof args.maxBytes === "number" ? Math.min(Math.max(args.maxBytes, 1), MAX_READ) : MAX_READ;
    const result = await docker.execShell(container, `head -c ${maxBytes} ${shellQuote(path)} | base64`, { timeoutMs: 30_000, user });
    if (result.code !== 0) return errorResult(resultText(result));
    const data = Buffer.from(result.stdout.replace(/\s+/g, ""), "base64");
    const text = data.toString("utf8");
    const binary = text.includes("\u0000");
    return textResult(
      binary ? `Binary file (${data.length} bytes). Use shell.exec with a tool that understands it.` : text || "(empty file)",
      { path, bytes: data.length, binary },
    );
  }

  if (name === "shell.write_file") {
    if (host) return writeFileTool(host, args);
    const path = pathFor(manifest, String(args.path ?? ""));
    const content = typeof args.content === "string" ? args.content : "";
    if (Buffer.byteLength(content) > MAX_WRITE) return errorResult(`content exceeds ${MAX_WRITE} bytes`);
    const mode = typeof args.mode === "string" && /^[0-7]{3,4}$/.test(args.mode) ? args.mode : null;
    const dir = posix.dirname(path);
    const commandText = `mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(path)}${mode ? ` && chmod ${mode} ${shellQuote(path)}` : ""}`;
    const result = await docker.execShell(container, commandText, { input: content, timeoutMs: 30_000, user });
    if (result.code !== 0) return errorResult(resultText(result));
    return textResult(`Wrote ${Buffer.byteLength(content)} bytes to ${path}`, { path, bytes: Buffer.byteLength(content) });
  }

  if (name === "shell.edit_file") {
    if (host) return editFileTool(host, args);
    return editContainerFile(docker, container, manifest, args, { user });
  }
  if (name === "shell.apply_patch") {
    if (host) return applyPatchTool(host, args);
    return applyPatchContainer(docker, container, manifest, args, { user });
  }
  if (name === "shell.glob") {
    if (host) return globTool(host, args);
    return globContainer(docker, container, manifest, args, { user });
  }
  if (name === "shell.grep") {
    if (host) return grepTool(host, args);
    return grepContainer(docker, container, manifest, args, { user });
  }
  if (name === "shell.hash") {
    if (host) return hashTool(host, args);
    return hashContainer(docker, container, manifest, args, { user });
  }
  if (name === "shell.move") {
    if (host) return movePathTool(host, args);
    return transferContainerPath(docker, container, manifest, args, { user }, "move");
  }
  if (name === "shell.copy") {
    if (host) return copyPathTool(host, args);
    return transferContainerPath(docker, container, manifest, args, { user }, "copy");
  }
  if (name === "shell.chmod") {
    if (!options.allowRoot) return errorResult(ROOT_HINT);
    if (host) return chmodTool(host, args);
    return chmodContainer(docker, container, manifest, args, { user });
  }
  if (name === "shell.watch") {
    if (host) return watchTool(host, args);
    return watchContainer(docker, container, manifest, args, { user, workdir });
  }

  if (name === "shell.list_files") {
    if (host) {
      const requested = String(args.path ?? ".");
      return globTool(host, {
        pattern: "**/*",
        path: requested,
        hidden: args.hidden === true,
        limit: typeof args.limit === "number" ? args.limit : 500,
      });
    }
    const path = pathFor(manifest, String(args.path ?? workspace));
    const depth = typeof args.depth === "number" ? Math.min(Math.max(Math.floor(args.depth), 1), 6) : 2;
    const result = await docker.execShell(
      container,
      `cd ${shellQuote(path)} && (find . -maxdepth ${depth} -not -path '*/node_modules/*' -not -path '*/.git/*' -printf '%y %p\\n' 2>/dev/null || find . -maxdepth ${depth} -not -path '*/node_modules/*' -not -path '*/.git/*' -print) | head -300`,
      { timeoutMs: 30_000, user },
    );
    if (result.code !== 0) return errorResult(resultText(result));
    return textResult(result.stdout.trim() || "(empty)", { path, depth });
  }

  if (name === "shell.stat") {
    if (host) return statTool(host, args);
    const path = pathFor(manifest, String(args.path ?? ""));
    const result = await docker.execShell(container, `ls -ld ${shellQuote(path)} && stat -c '%s bytes %a %U:%G' ${shellQuote(path)} 2>/dev/null || true`, { timeoutMs: 15_000, user });
    return result.code === 0 ? textResult(result.stdout.trim(), { path }) : errorResult(resultText(result));
  }

  if (name === "shell.mkdir") {
    const path = pathFor(manifest, String(args.path ?? ""));
    const result = await docker.execShell(container, `mkdir -p ${shellQuote(path)}`, { timeoutMs: 15_000, user });
    return result.code === 0 ? textResult(`Created ${path}`, { path }) : errorResult(resultText(result));
  }

  if (name === "shell.remove") {
    if (host) return removePathTool(host, args);
    const path = pathFor(manifest, String(args.path ?? ""));
    if (path === manifest.spec.workspace.path) return errorResult("Refusing to remove the workspace root");
    const result = await docker.execShell(container, `rm -rf ${shellQuote(path)}`, { timeoutMs: 30_000, user });
    return result.code === 0 ? textResult(`Removed ${path}`, { path }) : errorResult(resultText(result));
  }

  return errorResult(`Unknown shell tool: ${name}`);
}
