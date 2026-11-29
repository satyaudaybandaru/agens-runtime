import { resolve } from "node:path";

import { runCommand, shellQuote, type CommandResult, type RunOptions } from "../util/command.js";
import { isWindows } from "../platform.js";

export interface DockerDetectResult {
  command: string;
  kind: "docker" | "podman";
}

export interface DockerInfo {
  available: boolean;
  serverVersion: string | null;
  clientVersion: string | null;
  error: string | null;
}

export interface ContainerInspect {
  Id?: string;
  Name?: string;
  State?: { Running?: boolean; Status?: string; StartedAt?: string; ExitCode?: number; Error?: string };
  Config?: { Image?: string; Labels?: Record<string, string>; Env?: string[]; User?: string };
  HostConfig?: { CapAdd?: string[] | null; PortBindings?: Record<string, unknown>; Binds?: string[] | null; NetworkMode?: string };
  NetworkSettings?: { Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> };
  Mounts?: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string; RW?: boolean }>;
}

export interface RunContainerOptions {
  name: string;
  image: string;
  envName: string;
  workspaceVolume?: string;
  workspaceHostDir?: string;
  workspacePath: string;
  /** Additional bind mounts, applied after the workspace mount. */
  mounts?: Array<{ source: string; target: string; readonly?: boolean }>;
  /** CUA runtime directory. Omitted for environments that do not use a desktop. */
  runtimeDir?: string;
  runtimeMount?: string;
  viewerPort?: number;
  viewerContainerPort?: number;
  sshPort?: number;
  sshContainerPort?: number;
  env?: Record<string, string>;
  /** Hash of the resolved environment; a changed value recreates a stopped container. */
  envHash?: string;
  cpus?: number;
  memory?: string;
  pids?: number;
  shm?: string;
  workdir?: string;
  user?: string;
  entrypoint?: string[];
  command?: string[];
  privileged?: boolean;
  extraArgs?: string[];
  network?: "bridge" | "none";
}

function dockerPath(value: string): string {
  return isWindows ? value.replace(/\\/g, "/") : resolve(value);
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export class DockerRuntime {
  readonly command: string;
  readonly kind: "docker" | "podman";

  constructor(command: string, kind: "docker" | "podman" = command.includes("podman") ? "podman" : "docker") {
    this.command = command;
    this.kind = kind;
  }

  static async detect(preferred?: string): Promise<DockerRuntime> {
    const { detectContainerCli } = await import("../platform.js");
    const found = await detectContainerCli(preferred);
    if (!found) {
      throw new Error(
        "No container runtime found. Install Docker Desktop / Docker Engine, or Podman, and make sure `docker` is on PATH.",
      );
    }
    return new DockerRuntime(found.command, found.kind);
  }

  run(args: string[], options: RunOptions = {}): Promise<CommandResult> {
    return runCommand(this.command, args, options);
  }

  async info(): Promise<DockerInfo> {
    let clientVersion: string | null = null;
    let serverVersion: string | null = null;
    try {
      const client = await this.run(["version", "--format", "{{.Client.Version}}"], { timeoutMs: 15_000 });
      if (client.code === 0) clientVersion = client.stdout.trim() || null;
    } catch {
      // ignored
    }
    try {
      const server = await this.run(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 20_000 });
      if (server.code === 0) serverVersion = server.stdout.trim() || null;
      else return { available: false, serverVersion: null, clientVersion, error: server.stderr.trim() || "Docker daemon is not reachable" };
    } catch (error) {
      return { available: false, serverVersion: null, clientVersion, error: error instanceof Error ? error.message : String(error) };
    }
    return { available: Boolean(serverVersion), serverVersion, clientVersion, error: serverVersion ? null : "Docker daemon is not running" };
  }

  async imageExists(image: string): Promise<boolean> {
    const result = await this.run(["image", "inspect", image], { timeoutMs: 20_000 });
    return result.code === 0;
  }

  async imageExposedPorts(image: string): Promise<string[]> {
    const result = await this.run(["image", "inspect", "--format", "{{json .Config.ExposedPorts}}", image], {
      timeoutMs: 20_000,
    });
    if (result.code !== 0) return [];
    try {
      const parsed = JSON.parse(result.stdout.trim() || "null") as Record<string, unknown> | null;
      return parsed ? Object.keys(parsed) : [];
    } catch {
      return [];
    }
  }

  async pull(image: string, onLine?: (line: string) => void): Promise<void> {
    onLine?.(`Pulling image ${image}…`);
    // Large desktop images can exceed 15 minutes on a slow link. Docker keeps
    // completed layers, so a retry resumes rather than starting from zero.
    const result = await this.run(["pull", image], {
      timeoutMs: 30 * 60_000,
      maxOutputBytes: 2 * 1024 * 1024,
      onLine: (line) => {
        const clean = stripAnsi(line).replace(/\s+/g, " ").trim();
        if (clean) onLine?.(clean);
      },
    });
    if (result.code !== 0) throw new Error(`Could not pull ${image}: ${result.stderr.trim() || result.stdout.trim()}`);
  }

  /** Pull the image only when it is not already present. Returns true when it pulled. */
  async ensureImage(image: string, onLine?: (line: string) => void): Promise<boolean> {
    if (await this.imageExists(image)) {
      onLine?.(`Image ${image} is already available.`);
      return false;
    }
    await this.pull(image, onLine);
    return true;
  }

  async build(tag: string, directory: string, options: { labels?: Record<string, string>; onLine?: (line: string) => void } = {}): Promise<void> {
    const args = ["build", "-t", tag];
    for (const [key, value] of Object.entries(options.labels ?? {})) args.push("--label", `${key}=${value}`);
    args.push(directory);
    const result = await this.run(args, {
      timeoutMs: 30 * 60_000,
      maxOutputBytes: 4 * 1024 * 1024,
      onLine: (line) => {
        const clean = stripAnsi(line).replace(/\s+/g, " ").trim();
        if (clean) options.onLine?.(clean);
      },
    });
    if (result.code !== 0) throw new Error(`Could not build ${tag}: ${result.stderr.trim() || result.stdout.trim()}`);
  }

  async volumeExists(name: string): Promise<boolean> {
    const result = await this.run(["volume", "inspect", name], { timeoutMs: 15_000 });
    return result.code === 0;
  }

  async ensureVolume(name: string): Promise<void> {
    if (await this.volumeExists(name)) return;
    const result = await this.run(["volume", "create", name], { timeoutMs: 20_000 });
    if (result.code !== 0) throw new Error(`Could not create volume ${name}: ${result.stderr.trim()}`);
  }

  async removeVolume(name: string): Promise<void> {
    await this.run(["volume", "rm", "-f", name], { timeoutMs: 30_000 });
  }

  /**
   * A fresh named volume is owned by root. Before the environment container
   * starts as its unprivileged user, make the workspace writable by that user.
   * Only numeric owners can be applied without resolving names inside the image.
   */
  async ensureVolumeOwner(volume: string, workspacePath: string, owner: string | undefined, image: string): Promise<void> {
    const normalized = owner?.trim() ?? "";
    if (!/^[1-9][0-9]*(?::[0-9]+)?$/.test(normalized)) return;
    const uid = normalized.split(":", 1)[0] ?? normalized;
    const result = await this.run(
      [
        "run", "--rm", "--user", "0:0",
        "--volume", `${volume}:${workspacePath}`,
        "--entrypoint", "sh", image,
        "-lc", `if [ "$(stat -c %u ${shellQuote(workspacePath)} 2>/dev/null)" != "${uid}" ]; then chown -R ${normalized} ${shellQuote(workspacePath)}; fi`,
      ],
      { timeoutMs: 120_000, maxOutputBytes: 1024 * 1024 },
    );
    if (result.code !== 0) {
      throw new Error(`Could not set the workspace owner for volume ${volume}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`);
    }
  }

  async containerExists(name: string): Promise<boolean> {
    const result = await this.run(["container", "inspect", name], { timeoutMs: 15_000 });
    return result.code === 0;
  }

  async containerRunning(name: string): Promise<boolean> {
    const result = await this.run(["container", "inspect", "--format", "{{.State.Running}}", name], { timeoutMs: 15_000 });
    return result.code === 0 && result.stdout.trim() === "true";
  }

  async containerState(name: string): Promise<string | null> {
    const result = await this.run(["container", "inspect", "--format", "{{.State.Status}}", name], { timeoutMs: 15_000 });
    return result.code === 0 ? result.stdout.trim() || null : null;
  }

  async inspectContainer(name: string): Promise<ContainerInspect | null> {
    const result = await this.run(["container", "inspect", name], { timeoutMs: 20_000 });
    if (result.code !== 0) return null;
    try {
      const parsed = JSON.parse(result.stdout) as ContainerInspect[];
      return parsed[0] ?? null;
    } catch {
      return null;
    }
  }

  private containerArgs(options: RunContainerOptions, mode: "run" | "create"): string[] {
    const args = mode === "run" ? ["run", "-d", "--name", options.name] : ["create", "--name", options.name];
    const labels: Record<string, string> = {
      "com.agens.managed": "1",
      "com.agens.env": options.envName,
      ...(options.envHash ? { "com.agens.env-hash": options.envHash } : {}),
    };
    for (const [key, value] of Object.entries(labels)) args.push("--label", `${key}=${value}`);

    args.push("--workdir", options.workdir ?? options.workspacePath);
    if (options.user) args.push("--user", options.user);
    if (options.workspaceHostDir) {
      args.push("--volume", `${dockerPath(options.workspaceHostDir)}:${options.workspacePath}`);
    } else if (options.workspaceVolume) {
      args.push("--volume", `${options.workspaceVolume}:${options.workspacePath}`);
    }
    for (const mount of options.mounts ?? []) {
      const source = dockerPath(mount.source);
      if (!source || !mount.target) throw new Error("A bind mount needs a source and a target");
      args.push("--volume", `${source}:${mount.target}${mount.readonly ? ":ro" : ""}`);
    }
    if (options.runtimeDir && options.runtimeMount) {
      args.push("--volume", `${dockerPath(options.runtimeDir)}:${options.runtimeMount}:ro`);
    }
    if (options.viewerPort && options.viewerContainerPort) {
      args.push("--publish", `127.0.0.1:${options.viewerPort}:${options.viewerContainerPort}`);
    }
    if (options.sshPort && options.sshContainerPort) {
      args.push("--publish", `127.0.0.1:${options.sshPort}:${options.sshContainerPort}`);
    }

    args.push(
      "--memory", options.memory ?? "4g",
      "--memory-swap", options.memory ?? "4g",
      "--cpus", String(options.cpus ?? 2),
      "--pids-limit", String(options.pids ?? 512),
      "--shm-size", options.shm ?? "512m",
      "--cap-drop", "ALL",
      "--cap-add", "CHOWN",
      "--cap-add", "DAC_OVERRIDE",
      "--cap-add", "FOWNER",
      "--cap-add", "SETUID",
      "--cap-add", "SETGID",
      "--security-opt", "no-new-privileges",
      "--init",
      "--restart", "no",
    );
    if (options.sshPort) {
      args.push("--cap-add", "SYS_CHROOT", "--cap-add", "AUDIT_WRITE");
    }
    if (options.privileged) args.push("--privileged");
    if (options.network === "none") args.push("--network", "none");
    else args.push("--network", "bridge");

    for (const [key, value] of Object.entries(options.env ?? {})) args.push("--env", `${key}=${value}`);
    for (const extra of options.extraArgs ?? []) args.push(extra);

    if (options.entrypoint?.length) {
      args.push("--entrypoint", options.entrypoint[0]!);
      if (options.entrypoint.length > 1) args.push(...options.entrypoint.slice(1));
    }
    args.push(options.image);
    if (options.command?.length) args.push(...options.command);
    return args;
  }

  async runContainer(options: RunContainerOptions): Promise<void> {
    const result = await this.run(this.containerArgs(options, "run"), { timeoutMs: 5 * 60_000 });
    if (result.code !== 0) {
      throw new Error(`Could not start ${options.name}: ${result.stderr.trim() || result.stdout.trim()}`);
    }
  }

  /** Create a stopped container so a later start is immediate. */
  async createContainer(options: RunContainerOptions): Promise<void> {
    const result = await this.run(this.containerArgs(options, "create"), { timeoutMs: 5 * 60_000 });
    if (result.code !== 0) {
      throw new Error(`Could not create ${options.name}: ${result.stderr.trim() || result.stdout.trim()}`);
    }
  }

  async startContainer(name: string): Promise<void> {
    const result = await this.run(["start", name], { timeoutMs: 2 * 60_000 });
    if (result.code !== 0) throw new Error(`Could not start ${name}: ${result.stderr.trim()}`);
  }

  async stopContainer(name: string, timeoutSeconds = 20): Promise<void> {
    const result = await this.run(["stop", "-t", String(timeoutSeconds), name], { timeoutMs: (timeoutSeconds + 30) * 1000 });
    if (result.code !== 0 && !/no such container/i.test(result.stderr)) {
      throw new Error(`Could not stop ${name}: ${result.stderr.trim()}`);
    }
  }

  async removeContainer(name: string): Promise<void> {
    const result = await this.run(["rm", "-f", name], { timeoutMs: 2 * 60_000 });
    if (result.code !== 0 && !/no such container/i.test(result.stderr)) {
      throw new Error(`Could not remove ${name}: ${result.stderr.trim()}`);
    }
  }

  async stats(name: string): Promise<import("../types.js").ContainerStats | null> {
    const result = await this.run(["stats", "--no-stream", "--format", "{{json .}}", name], {
      timeoutMs: 20_000,
      maxOutputBytes: 512 * 1024,
    });
    if (result.code !== 0) return null;
    const line = result.stdout.trim().split(/\r?\n/).find(Boolean);
    if (!line) return null;
    try {
      const parsed = JSON.parse(line) as Record<string, string>;
      return {
        cpu: parsed.CPUPerc ?? "—",
        memory: parsed.MemUsage ?? "—",
        memoryPercent: parsed.MemPerc ?? "—",
        netIO: parsed.NetIO ?? "—",
        blockIO: parsed.BlockIO ?? "—",
        pids: parsed.PIDs ?? "—",
      };
    } catch {
      return null;
    }
  }

  async logs(name: string, tail = 200): Promise<string> {
    const result = await this.run(["logs", "--timestamps", "--tail", String(tail), name], {
      timeoutMs: 30_000,
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (result.code !== 0) throw new Error(`Could not read logs for ${name}: ${result.stderr.trim()}`);
    return `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`;
  }

  async exec(
    container: string,
    args: string[],
    options: { input?: string; timeoutMs?: number; workdir?: string; user?: string; env?: Record<string, string> } = {},
  ): Promise<CommandResult> {
    const execArgs = ["exec"];
    if (options.input !== undefined) execArgs.push("-i");
    if (options.user) execArgs.push("--user", options.user);
    if (options.workdir) execArgs.push("--workdir", options.workdir);
    for (const [key, value] of Object.entries(options.env ?? {})) execArgs.push("--env", `${key}=${value}`);
    execArgs.push(container, ...args);
    return this.run(execArgs, {
      input: options.input,
      timeoutMs: options.timeoutMs ?? 120_000,
      maxOutputBytes: 4 * 1024 * 1024,
    });
  }

  async execShell(
    container: string,
    command: string,
    options: { input?: string; timeoutMs?: number; workdir?: string; user?: string; env?: Record<string, string> } = {},
  ): Promise<CommandResult> {
    return this.exec(container, ["sh", "-lc", command], options);
  }

  async execDetached(container: string, command: string, options: { user?: string; env?: Record<string, string> } = {}): Promise<void> {
    const args = ["exec", "-d"];
    if (options.user) args.push("--user", options.user);
    for (const [key, value] of Object.entries(options.env ?? {})) args.push("--env", `${key}=${value}`);
    args.push(container, "sh", "-lc", command);
    const result = await this.run(args, { timeoutMs: 30_000 });
    if (result.code !== 0) throw new Error(`Could not start a background process in ${container}: ${result.stderr.trim()}`);
  }
}
