import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { packDirectory } from "./archive.js";
import { Catalog } from "./catalog.js";
import { bootstrapFile, agensHome, agensPaths, ensureHome, legacyHome, moveHome, readBootstrap } from "./config.js";
import { readManifest, readManifestFile } from "./manifest.js";
import { runMcpServer } from "./mcp/server.js";
import { platformLabel, openUrl, packageRoot, vendorCuaDir } from "./platform.js";
import { findRegistryEntry, searchRegistry } from "./registry.js";
import { DockerRuntime } from "./runtime/docker.js";
import { SessionManager } from "./runtime/session.js";
import { deliverProject, loadProjectState, loopExit, loopFiles, loopOver, previousIterData, projectContext, projectStatusText, projectSummary, refreshProject, saveProjectState } from "./runtime/projects.js";
import { listRuns, loadRun, provenanceForDelivery } from "./runtime/runs.js";
import { Journal, type JournalActor, type JournalEvent, type JournalKind, type JournalQuery } from "./journal.js";
import { createApiServer } from "./server/http.js";
import { configuredUiEnv, configuredUiPort, disableUiManager, enableUiManager, uiManagerStatus, type UiManagerStatus } from "./runtime/ui-manager.js";
import { Store } from "./store/store.js";
import type { Manifest, SessionRecord, ToolResult, UpdateApplyResult, UpdateCheck } from "./types.js";
import { applyUpdate, checkUpdate, describeChanges, shortCommit, updateView } from "./updates.js";
import {
  checkAppUpdate,
  describeAppUpdate,
  readBuildInfo,
  runAppUpdate,
  type AppUpdateJob,
} from "./app-update.js";
import { slugify } from "./util/ids.js";
import { commandExists, shellQuote } from "./util/command.js";
import { CloudClient, CloudError, DEFAULT_CLOUD_URL } from "./cloud/client.js";
import { CloudRuntime } from "./cloud/runtime.js";
import { GpuRegistry } from "./gpu/registry.js";
import { clearCredentials } from "./cloud/credentials.js";

export const VERSION = "0.1.0-alpha.1";

interface Parsed {
  values: Record<string, unknown>;
  positionals: string[];
}

const GLOBAL_OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  json: { type: "boolean" },
  home: { type: "string" },
} as const;

const START_OPTIONS: Record<string, { type: "boolean" | "string"; short?: string; multiple?: boolean }> = {
  "no-viewer": { type: "boolean" },
  "no-pull": { type: "boolean" },
  open: { type: "boolean" },
  "no-update-check": { type: "boolean" },
  project: { type: "string" },
  "project-title": { type: "string" },
};

const LOG_OPTIONS: Record<string, { type: "boolean" | "string"; short?: string; multiple?: boolean }> = {
  tail: { type: "string" },
  head: { type: "string" },
  since: { type: "string" },
  grep: { type: "string" },
  kind: { type: "string", multiple: true },
  actor: { type: "string", multiple: true },
  follow: { type: "boolean" },
  full: { type: "boolean" },
  container: { type: "boolean" },
};

const UPDATE_OPTIONS: Record<string, { type: "boolean" | "string"; short?: string; multiple?: boolean }> = {
  check: { type: "boolean" },
  "dry-run": { type: "boolean" },
  deep: { type: "boolean" },
  force: { type: "boolean" },
  pull: { type: "boolean" },
  recreate: { type: "boolean" },
  "no-restart": { type: "boolean" },
  env: { type: "string", multiple: true },
};

const APP_UPDATE_OPTIONS: Record<string, { type: "boolean" | "string"; short?: string; multiple?: boolean }> = {
  check: { type: "boolean" },
  force: { type: "boolean" },
  fake: { type: "string" },
  repo: { type: "string" },
  ref: { type: "string" },
  dir: { type: "string" },
  "no-install": { type: "boolean" },
  mode: { type: "string" },
};

function parse(argv: string[], options: Record<string, { type: "boolean" | "string"; short?: string; multiple?: boolean }> = {}): Parsed {
  const result = parseArgs({
    args: argv,
    options: { ...GLOBAL_OPTIONS, ...options },
    allowPositionals: true,
    strict: false,
  });
  return { values: result.values as Record<string, unknown>, positionals: result.positionals };
}

function stringFlags(values: Record<string, unknown>, name: string): string[] {
  const value = values[name];
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function flag(values: Record<string, unknown>, name: string): boolean {
  return values[name] === true;
}

function stringFlag(values: Record<string, unknown>, name: string): string | undefined {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

function numberFlag(values: Record<string, unknown>, name: string): number | undefined {
  const value = values[name];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function fail(message: string): never {
  throw new Error(message);
}

function printHelp(): void {
  process.stdout.write(`agens — MCP-native execution environments

Usage:
  agens install <directory|template.agens|archive.tar.gz|image|registry-name|github-url> [--name <name>] [--remote] [--template <name>] [--ref <branch>] [--pull|--no-pull] [--no-prepare]
  agens list [--ids] [--json]
  agens search [query] [--json]
  agens inspect <environment> [--json]
  agens root <environment> [--enable|--disable] [--json]
  agens start <environment> [--project <name>] [--project-title <title>] [--no-viewer] [--no-pull] [--open] [--no-update-check] [--json]
  agens connect <environment> [--project <name>] [--no-viewer] [--no-pull] [--open] [--no-update-check] [--json]
  agens ssh <environment> [--json]   # interactive SSH terminal
  agens update-env <environment> <path-to-.env> [--replace] [--json]
  agens stop <environment|session> [--json]
  agens status [environment|session] [--json]
  agens project list [environment] [--json]
  agens project status <environment> <project> [--json]
  agens project deliver <environment> <project> [--to <dir>] [--json]
  agens project open <environment> <project> [--json]
  agens loop list|status <environment> <project> [--json]
  agens loop over|exit <environment> <project> <loopId> [--json]
  agens loop files <environment> <project> <loopId> [iteration] [--json]
  agens previous <environment> <project> <loopId> <iteration> <stage> [--list|--read path|--glob pattern|--grep pattern] [--json]
  agens stage key|release <environment> <project> <stage> [key] [--json]
  agens stage review|answers|verify <environment> <project> [stage] [--json]
  agens stage approve|interrupt|reject-answers <environment> <project> [stage] [--message text]
  agens stage talk <environment> <project> [stage] --message text
  agens stage tui <environment> <project> [stage]
  agens run list <environment> <project> [stage] [--json]
  agens run status <environment> <project> <run> [--json]
  agens open <environment> [--control]   # shows the desktop in a agens window
  agens take <environment>
  agens release <environment> [--lease <id>]
  agens exec <environment> -- <command...>
  agens logs <environment|global> [--tail <n>] [--head <n>] [--since 6h] [--grep text] [--kind tool.call] [--actor agent] [--follow] [--full] [--json]
  agens logs <environment> --container [--tail <n>]
  agens skills <environment> [--json]
  agens workflows <environment> [--json]
  agens skill <environment> <path>
  agens workflow <environment> <path>
  agens remove <environment> [--keep-image] [--image <ref> ...] [--delete-persistent-storage]
  agens update [environment...] [--check] [--deep] [--force] [--pull] [--recreate] [--no-restart] [--json]
  agens check-updates [environment...] [--deep] [--force] [--json]
  agens app-update [--check] [--force] [--fake available|current] [--dir <path>] [--repo <url>] [--ref <branch>] [--no-install] [--json]
                                     Update agens itself from the official repository
  agens mcp                         Run the agent-facing MCP server
  agens mcp list [--json]
  agens mcp configure <name> --env KEY=VALUE [--header KEY=VALUE] [--test]
  agens mcp sign-in <name> [--no-open]
  agens mcp enable|disable|test|remove <name>
  agens mcp link|unlink <environment> <name>
  agens serve [--host 127.0.0.1] [--port 7788] [--open] [--no-update-sweep]
  agens ui [--port <n>]              Open the desktop app (starts the local API only if needed)
  agens ui-manager on|off|status     Install, remove, or inspect the low-resource background UI engine
  agens home [directory] [--move|--no-move]   Show or change the data directory
  agens login [--url <api>]          Sign in to agens Cloud (browser device flow)
  agens logout                       Revoke the local session
  agens whoami [--json]              Show the account and credit balance
  agens credits [--json]             Show the credit balance
  agens usage [--json] [--from <date>] [--to <date>]
  agens ledger [--json]              Show the credit ledger
  agens cloud create <repo|path> [--class s|m|l] [--storage <id>] [--wait]
  agens cloud ls [--json]
  agens cloud start|stop <instance>
  agens cloud status <instance>
  agens cloud delete <instance> [--purge-storage]
  agens cloud tools <instance>
  agens cloud exec <instance> -- <command...>
  agens doctor [--json]
  agens init <directory> [--force]
  agens build <directory> [--tag <tag>]
  agens pack <directory> [--out <file.tar.gz>]
  agens gpu key status [--json]         Show whether a Vast.ai API key is configured
  agens gpu key set [--from-env NAME]   Store the key from an environment variable (default VAST_API_KEY)
  agens gpu key clear                   Remove the stored Vast.ai key
  agens gpu instances [--env NAME] [--json]
  agens gpu archives [--env NAME] [--json]
  agens agents config <claude|codex|opencode|generic>
  agens agents install <claude|codex|opencode> [--write] [--project <dir>]

Environment variables:
  AGENS_HOME          Data directory (overrides the recorded location;
                      default: ~/Documents/agens)
  AGENS_DOCKER        Container CLI to use (docker or podman)
  AGENS_REGISTRY_FILE Registry index path
  AGENS_DEBUG         Print Cua/MCP stderr diagnostics

The agent-facing MCP server is \`agens mcp\`. Add it once to Claude Code,
Codex, OpenCode, or any other MCP client.
`);
}

function printResult(result: ToolResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  for (const item of result.content) {
    if (item.type === "text") process.stdout.write(`${item.text}\n`);
    else if (item.type === "image") process.stdout.write(`[image ${item.mimeType}, ${Math.round(item.data.length * 0.75)} bytes]\n`);
    else process.stdout.write(`[resource ${item.resource.uri}]\n`);
  }
}

function formatSession(session: SessionRecord, manifest?: Manifest): string {
  const lines = [
    `Session:   ${session.id}`,
    `Environment: ${session.env}${manifest ? ` — ${manifest.metadata.title}` : ""}`,
    `State:     ${session.state}`,
    `Container: ${session.container}`,
    `Workspace: ${manifest?.spec.workspace.path ?? "(unknown)"}${manifest ? ` (${manifest.spec.workspace.mode})` : ""}`,
    ...(session.workspaceHost ? [`Disk:      ${session.workspaceHost}`] : []),
    ...(session.project ? [`Project:   ${session.project}${session.projectStage ? ` / ${session.projectStage}` : ""}`] : []),
    `Viewer:    ${session.viewerUrl ?? "unavailable (use `agens inspect` and screenshots)"}`,
    `Control:   ${session.control?.holder ?? "none"}`,
  ];
  return lines.join("\n");
}

function formatCard(card: ReturnType<Catalog["card"]>): string {
  return [
    `${card.name} — ${card.title}${card.installed ? " (installed)" : " (marketplace)"}`,
    `  id: ${card.name}`,
    `  ${card.useFor || card.description}`,
    `  image: ${card.image}`,
    `  desktop: ${card.desktop ? "yes" : "no"}${card.desktop ? ` (${card.viewer})` : ""}; resources: ${card.resources.cpus} CPU / ${card.resources.memory}`,
    `  tools: ${card.tools.join(", ")}`,
    card.skills.length ? `  skills: ${card.skills.join(", ")}` : "",
    card.update?.available
      ? `  update: available${card.update.remoteVersion && card.update.remoteVersion !== card.update.currentVersion ? ` v${card.update.currentVersion} -> v${card.update.remoteVersion}` : ""} (agens update ${card.name})`
      : "",
  ].filter(Boolean).join("\n");
}

function requirePositional(positionals: string[], index: number, message: string): string {
  const value = positionals[index]?.trim();
  if (!value) fail(message);
  return value;
}

function readSourceManifest(source: string): { directory: string; manifest: Manifest } {
  const absolute = resolve(source);
  if (existsSync(absolute) && statSync(absolute).isFile()) {
    return { directory: dirname(absolute), manifest: readManifestFile(absolute) };
  }
  return { directory: absolute, manifest: readManifest(absolute) };
}

async function withManager<T>(fn: (manager: SessionManager) => Promise<T>, options: { close?: boolean } = {}): Promise<T> {
  const manager = await SessionManager.create();
  try {
    return await fn(manager);
  } finally {
    if (options.close !== false) await manager.close().catch(() => undefined);
  }
}

async function cmdInstall(parsed: Parsed): Promise<void> {
  const source = requirePositional(parsed.positionals, 0, "Usage: agens install <directory|template.agens|archive.tar.gz|image|registry-name|github-url> [--remote] [--template <name>] [--ref <branch>] [--no-pull] [--no-prepare]");
  const name = stringFlag(parsed.values, "name");
  const remote = flag(parsed.values, "remote");
  const template = stringFlag(parsed.values, "template");
  const ref = stringFlag(parsed.values, "ref");
  const noPull = flag(parsed.values, "no-pull");
  const noPrepare = flag(parsed.values, "no-prepare");
  const forcePull = parsed.values.pull === true;
  const pull = noPull ? false : forcePull ? true : undefined;
  const installed = await withManager((manager) => manager.installEnvironment({
    source,
    name,
    remote,
    template,
    ref,
    pull,
    prepare: !noPrepare,
    onProgress: (line) => process.stdout.write(`${line}\n`),
  }));
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify(installed, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Installed ${installed.name}\n`);
  process.stdout.write(`  source: ${installed.source}\n`);
  process.stdout.write(`  image:  ${installed.image}\n`);
  process.stdout.write(`  path:   ${installed.directory}\n`);
  process.stdout.write(`\nStart it with: agens start ${installed.name}\n`);
}

async function cmdList(parsed: Parsed): Promise<void> {
  const catalog = new Catalog();
  const envs = catalog.list();
  const sessions = Object.values(new Store().sessions().sessions);
  if (flag(parsed.values, "ids")) {
    for (const entry of envs) process.stdout.write(`${entry.name}\n`);
    return;
  }
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify({
      environments: envs.map((entry) => ({ id: entry.name, ...entry })),
      sessions,
    }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Environments (${envs.length})\n`);
  if (!envs.length) process.stdout.write("  none — run `agens install <dir|image>`\n");
  for (const entry of envs) {
    const card = catalog.card(entry.name);
    process.stdout.write(`\n${formatCard(card)}\n`);
  }
  process.stdout.write(`\nSessions (${sessions.length})\n`);
  if (!sessions.length) process.stdout.write("  none — run `agens start <env>`\n");
  for (const session of sessions) {
    process.stdout.write(`  ${session.id}  ${session.env}  ${session.state}${session.viewerUrl ? `  ${session.viewerUrl}` : ""}\n`);
  }
}

async function cmdUpdateEnv(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens update-env <environment> <path-to-.env> [--replace] [--json]");
  const file = requirePositional(parsed.positionals, 1, "Usage: agens update-env <environment> <path-to-.env> [--replace] [--json]");
  const absolute = resolve(file);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) fail(`No env file at ${absolute}`);
  const catalog = new Catalog();
  try {
    const result = catalog.updateEnv(env, readFileSync(absolute, "utf8"), { replace: flag(parsed.values, "replace") });
    const running = Object.values(new Store().sessions().sessions).some(
      (session) => session.env === env && !["stopped", "error", "stopping"].includes(session.state),
    );
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify({ ...result, appliesOnNextStart: running }, null, 2)}\n`);
      return;
    }
    const changes = [
      result.added.length ? `${result.added.length} added` : "",
      result.updated.length ? `${result.updated.length} updated` : "",
      result.removed.length ? `${result.removed.length} removed` : "",
    ].filter(Boolean).join(", ");
    process.stdout.write(`Updated ${result.file} for ${env}: ${result.total} variable${result.total === 1 ? "" : "s"}${changes ? ` (${changes})` : ""}.\n`);
    process.stdout.write(running
      ? `Restart ${env} to apply the new values.\n`
      : `The new values will be applied on the next start.\n`);
  } catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
  }
}

async function cmdSsh(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens ssh <environment> [--json]");
  const json = flag(parsed.values, "json");
  if (!json && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    fail("agens ssh needs an interactive terminal. Use --json to print the SSH endpoint instead.");
  }
  const manager = await SessionManager.create();
  try {
    let session = manager.listSessions().find(
      (entry) => entry.env === env && !["stopped", "error", "stopping"].includes(entry.state),
    );
    if (!session) {
      const started = await manager.start(env, {
        viewer: false,
        onLog: (line) => {
          if (!json) process.stderr.write(`${line}\n`);
        },
      });
      session = started.session;
    }
    if (!session) fail(`Could not start ${env}.`);
    if (!session.sshPort) {
      fail(`This environment has no SSH endpoint yet. Stop and start ${env} once to create it.`);
    }
    if (json) {
      process.stdout.write(`${JSON.stringify({
        environment: env,
        sessionId: session.id,
        sshPort: session.sshPort,
        sshUser: session.sshUser ?? "lab",
      }, null, 2)}\n`);
      return;
    }

    let leaseId: string | undefined;
    if (!session.collaboration?.active) {
      leaseId = manager.startCollaboration(session.id).collaboration?.leaseId;
    }
    process.stderr.write(`Opening SSH to ${env} (the first connect may prepare sshd)…\n`);
    const terminal = await manager.terminals.open(
      session.id,
      process.stdout.columns || 120,
      process.stdout.rows || 32,
    ).catch((cause) => {
      if (leaseId) manager.endCollaboration(session.id, leaseId);
      throw cause;
    });
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    let detach: (() => void) | null = null;
    let closed = false;
    let resolveDone: (() => void) | null = null;
    const done = new Promise<void>((resolvePromise) => {
      resolveDone = resolvePromise;
    });
    const onData = (data: Buffer): void => {
      manager.terminals.input(terminal.id, data);
    };
    const onResize = (): void => {
      manager.terminals.resize(terminal.id, process.stdout.columns || 120, process.stdout.rows || 32);
    };
    const finish = (): void => {
      if (closed) return;
      closed = true;
      stdin.off("data", onData);
      process.stdout.off("resize", onResize);
      detach?.();
      manager.terminals.close(terminal.id);
      if (stdin.isTTY) stdin.setRawMode(wasRaw);
      stdin.pause();
      resolveDone?.();
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    process.stdout.on("resize", onResize);
    const attached = manager.terminals.attach(terminal.id, {
      onData: (chunk) => process.stdout.write(chunk),
      onClose: finish,
    });
    if (!attached) finish();
    else detach = attached;
    await done;
  } finally {
    await manager.close().catch(() => undefined);
  }
}

async function cmdRoot(parsed: Parsed): Promise<void> {
  const name = requirePositional(parsed.positionals, 0, "Usage: agens root <environment> [--enable|--disable] [--json]");
  const catalog = new Catalog();
  const installed = catalog.get(name);
  if (!installed) fail(`Environment "${name}" is not installed.`);
  const enable = flag(parsed.values, "enable");
  const disable = flag(parsed.values, "disable");
  if (enable && disable) fail("--enable and --disable are mutually exclusive.");
  if (!enable && !disable) {
    const allowRoot = installed.settings?.allowRoot === true;
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify({ environment: name, allowRoot }, null, 2)}\n`);
    } else {
      process.stdout.write(`Root access for ${name}: ${allowRoot ? "enabled" : "disabled"}\n`);
    }
    return;
  }
  const next = catalog.updateSettings(name, { allowRoot: enable });
  try {
    await withManager(async (manager) => {
      for (const session of manager.listSessions().filter((entry) => entry.env === name && entry.project && entry.state !== "stopped" && entry.state !== "error")) {
        await manager.refreshProjectContainer(session.id).catch(() => undefined);
      }
    });
  } catch {
    // No running sessions, or the container engine is unavailable; the next start applies the setting.
  }
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify({ environment: name, allowRoot: next.settings?.allowRoot === true }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Root access ${enable ? "enabled" : "disabled"} for ${name}.\n`);
}

async function cmdSearch(parsed: Parsed): Promise<void> {
  const catalog = new Catalog();
  const query = parsed.positionals[0];
  const results = catalog.search(query);
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify({ environments: results }, null, 2)}\n`);
    return;
  }
  if (!results.length) {
    process.stdout.write("No environments in the registry.\n");
    return;
  }
  for (const card of results) process.stdout.write(`\n${formatCard(card)}\n`);
}

async function cmdInspect(parsed: Parsed): Promise<void> {
  const name = requirePositional(parsed.positionals, 0, "Usage: agens inspect <environment|template.agens>");
  if (existsSync(name) && statSync(name).isFile()) {
    const manifest = readManifestFile(resolve(name));
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${manifest.metadata.title} (${manifest.metadata.name} ${manifest.metadata.version})\n`);
    process.stdout.write(`${manifest.metadata.description}\n\nImage: ${manifest.spec.image}\n`);
    process.stdout.write(`Workspace: ${manifest.spec.workspace.path} (${manifest.spec.workspace.mode})\n`);
    process.stdout.write(`Skills: ${manifest.spec.skills.map((skill) => skill.path).join(", ") || "none"}\n`);
    return;
  }
  const catalog = new Catalog();
  const installed = catalog.get(name);
  if (!installed) {
    const entry = findRegistryEntry(name);
    if (!entry) fail(`No environment "${name}" is installed or in the registry.`);
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${entry.name} — ${entry.title}\n${entry.description}\nimage: ${entry.image}\nInstall with: agens install ${entry.name}\n`);
    return;
  }
  const manifest = catalog.manifest(name);
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${manifest.metadata.title} (${manifest.metadata.name} ${manifest.metadata.version})\n`);
  process.stdout.write(`${manifest.metadata.description}\n\n`);
  process.stdout.write(`Use for: ${manifest.metadata.useFor}\n`);
  process.stdout.write(`Image: ${manifest.spec.image}\n`);
  process.stdout.write(`Desktop: ${manifest.spec.desktop.enabled ? `${manifest.spec.desktop.display} / ${manifest.spec.desktop.viewer} on ${manifest.spec.desktop.port}` : "off"}\n`);
  process.stdout.write(`Workspace: ${manifest.spec.workspace.path} (${manifest.spec.workspace.mode})\n`);
  process.stdout.write(`Root access: ${installed.settings?.allowRoot === true ? "enabled" : "disabled"}\n`);
  process.stdout.write(`Resources: ${manifest.spec.resources.cpus} CPU / ${manifest.spec.resources.memory} / ${manifest.spec.resources.pids} pids\n`);
  process.stdout.write(`Permissions: network=${manifest.spec.permissions.network}, filesystem=${manifest.spec.permissions.filesystem}, clipboard=${manifest.spec.permissions.clipboard}\n`);
  if (manifest.spec.skills.length) {
    process.stdout.write(`Skills:\n${manifest.spec.skills.map((skill) => `  ${skill.path}${skill.title ? ` — ${skill.title}` : ""}`).join("\n")}\n`);
  }
  if (manifest.spec.workflows.length) {
    process.stdout.write(`Workflows:\n${manifest.spec.workflows.map((workflow) => `  ${workflow.name}${workflow.main ? ` — ${workflow.main}` : ""}`).join("\n")}\n`);
  }
  if (manifest.spec.mcp.length) {
    process.stdout.write(`MCP servers:\n${manifest.spec.mcp.map((server) => `  ${server.name}: ${server.command ? `${server.command} ${(server.args ?? []).join(" ")}`.trim() : server.url ?? "(not configured)"}`).join("\n")}\n`);
  }
  printUpdateInfo(catalog, name);
}

function printUpdateInfo(catalog: Catalog, name: string): void {
  const view = updateViewOf(catalog, name);
  if (!view) {
    process.stdout.write(`\nUpdates: not checked yet. Run \`agens update ${name} --check\`.\n`);
    return;
  }
  const version = view.remoteVersion && view.remoteVersion !== view.currentVersion
    ? `v${view.currentVersion} -> v${view.remoteVersion}`
    : `v${view.currentVersion}`;
  process.stdout.write(`\nUpdates: ${view.available ? "available" : view.error ? "not checked" : "up to date"} (${version})\n`);
  process.stdout.write(`  source: ${view.kind} ${view.source}\n`);
  process.stdout.write(`  checked: ${new Date(view.checkedAt).toLocaleString()}\n`);
  for (const line of view.summary ?? []) process.stdout.write(`  ${line}\n`);
  if (view.note) process.stdout.write(`  note: ${view.note}\n`);
  if (view.error) process.stdout.write(`  error: ${view.error}\n`);
  process.stdout.write(view.available ? `  Apply with: agens update ${name}\n` : `  Check again: agens update ${name} --check --force\n`);
}

async function startEnvironment(parsed: Parsed, mode: "start" | "connect"): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, `Usage: agens ${mode} <environment>`);
  const noViewer = flag(parsed.values, "no-viewer");
  const noPull = flag(parsed.values, "no-pull");
  const open = flag(parsed.values, "open");
  await withManager(async (manager) => {
    warnMcpSetup(manager, env);
    await noticeUpdates(manager, env, parsed);
    const { session, manifest } = await manager.start(env, {
      viewer: !noViewer,
      pull: !noPull,
      project: stringFlag(parsed.values, "project"),
      projectTitle: stringFlag(parsed.values, "project-title"),
      onLog: (line) => {
        if (!flag(parsed.values, "json")) process.stderr.write(`${line}\n`);
      },
    });
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify({ session, manifest }, null, 2)}\n`);
    } else {
      process.stdout.write(`${mode === "connect" ? "Connected" : "Started"} ${manifest.metadata.title}.\n\n`);
      process.stdout.write(`${formatSession(session, manifest)}\n`);
      const skills = manifest.spec.skills;
      const workflows = manager.catalog.get(session.env)?.workflows ?? [];
      if (skills.length) {
        process.stdout.write(`\nSkills:\n${skills.map((skill) => `  ${skill.path}${skill.title ? ` — ${skill.title}` : ""}`).join("\n")}\n`);
      }
      if (workflows.length) {
        process.stdout.write(`\nWorkflows:\n${workflows.map((workflow) => `  ${workflow.main}${workflow.title ? ` — ${workflow.title}` : ""}`).join("\n")}\n`);
      }
      const linkedMcp = manager.catalog.get(session.env)?.mcp ?? [];
      if (linkedMcp.length) {
        const lines = linkedMcp.map((name) => {
          const view = manager.catalog.mcpViews().find((entry) => entry.name === name);
          return `  ${name}: ${view?.configured ? "ready" : `needs ${view?.needs.join(", ") ?? "configuration"}`}`;
        });
        process.stdout.write(`\nMCP servers:\n${lines.join("\n")}\n`);
      }
      process.stdout.write(`\nAgent MCP: agens mcp\n`);
      process.stdout.write(`MCP config: ${mcpConfigJson()}\n`);
      if (mode === "connect") {
        process.stdout.write(`\nThe environment is now available to the agent through the agens MCP server.\n`);
        process.stdout.write(`Use \`agens open ${session.env}\` to watch or take control.\n`);
      }
    }
    if (open) await showDesktop(session, session.env);
  });
}

async function cmdStop(parsed: Parsed): Promise<void> {
  const ref = requirePositional(parsed.positionals, 0, "Usage: agens stop <environment|session>");
  await withManager(async (manager) => {
    const session = await manager.stop(ref, { notifyAgent: true });
    if (flag(parsed.values, "json")) process.stdout.write(`${JSON.stringify(session, null, 2)}\n`);
    else process.stdout.write(`Stopped ${session.id} (${session.env}). Persistent workspace was kept.${session.agentName ? ` ${session.agentName} was notified.` : ""}\n`);
  });
}

async function cmdStatus(parsed: Parsed): Promise<void> {
  const ref = parsed.positionals[0];
  if (!ref) {
    const sessions = Object.values(new Store().sessions().sessions);
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify({ sessions }, null, 2)}\n`);
      return;
    }
    if (!sessions.length) {
      process.stdout.write("No sessions.\n");
      return;
    }
    for (const session of sessions) {
      process.stdout.write(`${session.id}  ${session.env}  ${session.state}${session.viewerUrl ? `  ${session.viewerUrl}` : ""}\n`);
    }
    return;
  }
  await withManager(async (manager) => {
    const session = await manager.status(ref);
    if (!session) fail(`No session for "${ref}"`);
    if (flag(parsed.values, "json")) process.stdout.write(`${JSON.stringify(session, null, 2)}\n`);
    else process.stdout.write(`${formatSession(session, manager.catalog.manifest(session.env))}\n`);
  });
}

async function cmdGpu(parsed: Parsed): Promise<void> {
  const paths = ensureHome(agensPaths());
  const sub = parsed.positionals[0] ?? "help";
  const providerDir = join(paths.home, "gpu", "providers");
  const vastFile = join(providerDir, "vast.json");

  if (sub === "key") {
    const action = parsed.positionals[1] ?? "status";
    if (action === "status") {
      const fileConfigured = existsSync(vastFile);
      const envConfigured = Boolean(process.env.VAST_API_KEY?.trim());
      if (flag(parsed.values, "json")) {
        process.stdout.write(`${JSON.stringify({ provider: "vastai", file: vastFile, fileConfigured, envConfigured }, null, 2)}\n`);
      } else {
        process.stdout.write(`Vast.ai API key: ${fileConfigured || envConfigured ? "configured" : "missing"}\n`);
        process.stdout.write(`File: ${vastFile}${fileConfigured ? " (present)" : ""}\n`);
        process.stdout.write(`Environment: ${envConfigured ? "VAST_API_KEY is set" : "VAST_API_KEY is not set"}\n`);
      }
      return;
    }
    if (action === "set") {
      const fromEnv = stringFlag(parsed.values, "from-env") ?? "VAST_API_KEY";
      const key = process.env[fromEnv]?.trim();
      if (!key) fail(`Set ${fromEnv} to the Vast.ai API key, then retry. The key is not accepted on the command line so it stays out of shell history.`);
      mkdirSync(providerDir, { recursive: true, mode: 0o700 });
      writeFileSync(vastFile, `${JSON.stringify({ apiKey: key }, null, 2)}\n`, { mode: 0o600 });
      chmodSync(vastFile, 0o600);
      process.stdout.write(`Wrote ${vastFile}\n`);
      return;
    }
    if (action === "clear") {
      rmSync(vastFile, { force: true });
      process.stdout.write(`Removed ${vastFile}\n`);
      return;
    }
    fail("Usage: agens gpu key status|set|clear");
  }

  if (sub === "instances") {
    const registry = new GpuRegistry(join(paths.home, "gpu", "registry.json"));
    const records = registry.list(stringFlag(parsed.values, "env"));
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify({ instances: records }, null, 2)}\n`);
      return;
    }
    if (!records.length) {
      process.stdout.write("No GPU instances recorded.\n");
      return;
    }
    for (const record of records) {
      process.stdout.write(`${record.id}  ${record.status.padEnd(12)}  ${record.env}${record.project ? `/${record.project}` : ""}  ${record.gpuName ?? "GPU"}  $${(record.hourlyUsd ?? 0).toFixed(3)}/hr  $${record.accruedUsd.toFixed(4)} accrued\n`);
      if (record.archivePath) process.stdout.write(`  archive: ${record.archivePath}\n`);
    }
    return;
  }

  if (sub === "archives") {
    const registry = new GpuRegistry(join(paths.home, "gpu", "registry.json"));
    const env = stringFlag(parsed.values, "env");
    const records = registry.list(env).filter((record) => record.archivePath);
    const output = records.map((record) => ({
      env: record.env,
      instance: record.id,
      status: record.status,
      path: record.archivePath,
      jobs: registry.listJobs(record.env, record.id).filter((job) => job.archivePath).map((job) => ({ id: job.id, status: job.status, path: job.archivePath })),
    }));
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify({ archives: output }, null, 2)}\n`);
      return;
    }
    if (!output.length) {
      process.stdout.write("No GPU archives recorded. Archives are written before gpu.terminate.\n");
      return;
    }
    for (const entry of output) {
      process.stdout.write(`${entry.env} ${entry.instance} (${entry.status})\n  ${entry.path}\n`);
      for (const job of entry.jobs) process.stdout.write(`  job ${job.id} (${job.status}): ${job.path}\n`);
    }
    return;
  }

  fail("Usage: agens gpu key status|set|clear | gpu instances [--env <name>] [--json] | gpu archives [--env <name>] [--json]");
}

async function cmdProject(parsed: Parsed): Promise<void> {
  const action = parsed.positionals[0] ?? "list";
  const env = parsed.positionals[1];
  const json = flag(parsed.values, "json");
  const paths = agensPaths();

  if (action === "list") {
    if (!env) {
      const root = join(paths.home, "projects");
      if (!existsSync(root)) {
        process.stdout.write("No staged projects.\n");
        return;
      }
      const rows: Array<Record<string, unknown>> = [];
      for (const envEntry of readdirSync(root, { withFileTypes: true })) {
        if (!envEntry.isDirectory() || envEntry.name.startsWith(".")) continue;
        const stateRoot = join(root, envEntry.name, ".state");
        if (!existsSync(stateRoot)) continue;
        for (const projectEntry of readdirSync(stateRoot, { withFileTypes: true })) {
          if (!projectEntry.isDirectory()) continue;
          const file = join(stateRoot, projectEntry.name, "project.json");
          if (!existsSync(file)) continue;
          try {
            const state = JSON.parse(readFileSync(file, "utf8"));
            const activeLoop = state.loops?.find((loop: { status: string; id: string; iteration: number; maxIterations: number }) => loop.status === "active");
            rows.push({
              env: envEntry.name,
              project: state.slug,
              status: state.status,
              stage: state.currentStage,
              ...(activeLoop ? { loop: `${activeLoop.id} ${activeLoop.iteration}/${activeLoop.maxIterations}` } : {}),
              ...(state.loopGate ? { loopGate: state.loopGate.stage } : {}),
            });
          } catch {
            // Ignore an unreadable state file; status will report it.
          }
        }
      }
      if (json) process.stdout.write(`${JSON.stringify({ projects: rows }, null, 2)}\n`);
      else if (!rows.length) process.stdout.write("No staged projects.\n");
      else process.stdout.write(`${rows.map((row) => `${row.env}  ${row.project}  ${row.status}  ${row.stage}${row.loop ? `  loop ${row.loop}` : ""}${row.loopGate ? `  gate ${row.loopGate}` : ""}`).join("\n")}\n`);
      return;
    }
    const stateRoot = join(paths.home, "projects", slugify(env), ".state");
    if (!existsSync(stateRoot)) {
      process.stdout.write(`No staged projects for ${env}.\n`);
      return;
    }
    const rows = readdirSync(stateRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(stateRoot, entry.name, "project.json"))
      .filter((file) => existsSync(file))
      .map((file) => {
        const state = JSON.parse(readFileSync(file, "utf8")) as {
          slug: string;
          status: string;
          currentStage: string;
          loops?: Array<{ id: string; status: string; iteration: number; maxIterations: number }>;
          loopGate?: { stage: string };
        };
        const activeLoop = state.loops?.find((loop) => loop.status === "active");
        return {
          slug: state.slug,
          status: state.status,
          currentStage: state.currentStage,
          ...(activeLoop ? { loop: `${activeLoop.id} ${activeLoop.iteration}/${activeLoop.maxIterations}` } : {}),
          ...(state.loopGate ? { loopGate: state.loopGate.stage } : {}),
        };
      });
    if (json) process.stdout.write(`${JSON.stringify({ env, projects: rows }, null, 2)}\n`);
    else if (!rows.length) process.stdout.write(`No staged projects for ${env}.\n`);
    else process.stdout.write(`${rows.map((row) => `${row.slug}  ${row.status}  ${row.currentStage}${row.loop ? `  loop ${row.loop}` : ""}${row.loopGate ? `  gate ${row.loopGate}` : ""}`).join("\n")}\n`);
    return;
  }

  if (action !== "status" && action !== "deliver" && action !== "open") fail(`Unknown project action "${action}". Use list, status, deliver, or open.`);
  if (!env) fail(`Usage: agens project ${action} <environment> [project]`);
  const project = stringFlag(parsed.values, "project") ?? parsed.positionals[2];
  if (!project) fail(`Usage: agens project ${action} <environment> <project>`);
  const loaded = loadProjectState(paths, env, project);
  if (!loaded) fail(`No staged project "${project}" in ${env}.`);
  const state = refreshProject(loaded);
  saveProjectState(paths, state);

  if (action === "open") {
    const currentDeliverables = join(state.root, "stages", state.currentStage, "deliverables");
    const target = state.deliveryPath && existsSync(state.deliveryPath)
      ? state.deliveryPath
      : existsSync(currentDeliverables)
        ? currentDeliverables
        : state.root;
    const opened = await openUrl(target);
    if (!opened) fail(`Could not open the file manager for ${target}`);
    if (json) process.stdout.write(`${JSON.stringify({ opened: true, path: target }, null, 2)}\n`);
    else process.stdout.write(`Opened ${target}\n`);
    return;
  }

  if (action === "deliver") {
    const destination = stringFlag(parsed.values, "to");
    const delivered = deliverProject(paths, state, destination);
    if (!delivered.ok) fail(delivered.error ?? "Delivery failed");
    try {
      writeFileSync(join(delivered.destination, "provenance.json"), `${JSON.stringify(provenanceForDelivery(paths, delivered.state), null, 2)}\n`, { mode: 0o600 });
    } catch {
      // The delivery itself succeeded; provenance is best effort.
    }
    if (json) process.stdout.write(`${JSON.stringify({ destination: delivered.destination, files: delivered.files, bytes: delivered.bytes, project: projectSummary(delivered.state) }, null, 2)}\n`);
    else process.stdout.write(`Delivered ${delivered.files} files (${delivered.bytes} bytes) to ${delivered.destination}.\n`);
    return;
  }

  if (json) process.stdout.write(`${JSON.stringify({ project: projectSummary(state), context: projectContext(state) }, null, 2)}\n`);
  else process.stdout.write(`${projectStatusText(state)}\n`);
}

async function cmdStage(parsed: Parsed): Promise<void> {
  const action = parsed.positionals[0];
  const allowed = ["key", "release", "review", "answers", "verify", "approve", "interrupt", "reject-answers", "talk", "tui"];
  if (!action || !allowed.includes(action)) {
    fail("Usage: agens stage key|release|review|answers|approve|interrupt|reject-answers|talk|tui <environment> <project> [stage]");
  }
  const env = requirePositional(parsed.positionals, 1, `Usage: agens stage ${action} <environment> <project> [stage]`);
  const project = requirePositional(parsed.positionals, 2, `Usage: agens stage ${action} <environment> <project> [stage]`);
  const stage = parsed.positionals[3];
  const key = parsed.positionals[4];
  if ((action === "key" || action === "release") && !stage) {
    fail(`Usage: agens stage ${action} <environment> <project> <stage>`);
  }
  if (action === "release" && !key) fail("Usage: agens stage release <environment> <project> <stage> <key>");
  await withManager(async (manager) => {
    const session = manager.listSessions().find((entry) => entry.env === env && entry.project === project);
    if (!session) fail(`No active session for ${env} / ${project}. Start it first.`);
    if (session.state === "stopped" || session.state === "error") {
      fail(`Session ${session.id} is ${session.state}. Start it with: agens start ${env} --project ${project}`);
    }
    if (action === "tui") {
      await stageTui(manager, session.id, stage);
      return;
    }
    if (action === "review" || action === "answers") {
      const status = await manager.projectStatus(session.id);
      const current = status.state.stages.find((entry) => entry.id === (stage || status.state.currentStage));
      if (flag(parsed.values, "json")) {
        process.stdout.write(`${JSON.stringify({ project: projectSummary(status.state), stage: current ?? null }, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${projectStatusText(status.state)}\n`);
      if (current?.review && current.review.state !== "none") {
        process.stdout.write(`\nStage review: ${current.review.state}\n`);
        for (const question of current.review.questions) {
          const answer = current.review.answers.find((entry) => entry.questionId === question.id);
          process.stdout.write(`\n${question.id}. ${question.text}\n`);
          if (question.description) process.stdout.write(`   ${question.description}\n`);
          process.stdout.write(`   ${answer?.text ?? "(not answered)"}\n`);
        }
      }
      return;
    }
    const mapped = action === "key" ? "key_request"
      : action === "release" ? "key_release"
        : action === "reject-answers" ? "reject_answers"
          : action;
    const result = await manager.projectAction(session.id, mapped, {
      ...(stage ? { stage } : {}),
      ...(key ? { key } : {}),
      ...(stringFlag(parsed.values, "message") ? { message: stringFlag(parsed.values, "message") } : {}),
    });
    printResult(result, flag(parsed.values, "json"));
  });
}

async function cmdLoop(parsed: Parsed): Promise<void> {
  const action = parsed.positionals[0] ?? "list";
  const env = requirePositional(parsed.positionals, 1, "Usage: agens loop list|status|over|exit|files <environment> <project> [loopId]");
  const project = requirePositional(parsed.positionals, 2, "Usage: agens loop list|status|over|exit|files <environment> <project> [loopId]");
  const state = loadProjectState(agensPaths(), env, project);
  if (!state) fail(`No staged project "${project}" in ${env}.`);
  const json = flag(parsed.values, "json");
  if (action === "list") {
    const loops = state.loops ?? [];
    if (json) {
      process.stdout.write(`${JSON.stringify({ loops, loopGate: state.loopGate ?? null }, null, 2)}\n`);
      return;
    }
    if (!loops.length) {
      process.stdout.write("No loops defined in this project.\n");
      return;
    }
    for (const loop of loops) {
      const visible = loop.iterations.length ? `${Math.max(1, loop.iterations.length - 1)}-${loop.iterations.length}` : "none";
      process.stdout.write(`${loop.id}  ${loop.start} -> ${loop.end}  iteration ${loop.iteration}/${loop.maxIterations}  ${loop.status}  ${loop.source}  archived ${loop.iterations.length} (visible ${visible})\n`);
    }
    if (state.loopGate) process.stdout.write(`\nLOOP GATE: ${state.loopGate.stage} (${state.loopGate.loopIds.join(", ")})\n`);
    return;
  }
  if (action === "status") {
    if (json) {
      process.stdout.write(`${JSON.stringify({ project: projectSummary(state), context: projectContext(state) }, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${projectStatusText(state)}\n`);
    return;
  }
  if (action === "files") {
    const loopId = requirePositional(parsed.positionals, 3, "Usage: agens loop files <environment> <project> <loopId> [iteration]");
    const raw = parsed.positionals[4];
    const iteration = raw === undefined ? undefined : Number(raw);
    if (iteration !== undefined && (!Number.isInteger(iteration) || iteration < 1)) fail("iteration must be a positive integer");
    const result = loopFiles(state, loopId, iteration);
    if (!result.ok) fail(result.error ?? `Could not read loop files for ${loopId}`);
    if (json) {
      process.stdout.write(`${JSON.stringify({ loop: result.loop, files: result.files }, null, 2)}\n`);
      return;
    }
    for (const [name, content] of Object.entries(result.files ?? {})) {
      process.stdout.write(`## ${name}\n\n${content}\n\n`);
    }
    return;
  }
  if (action !== "over" && action !== "exit") {
    fail(`Unknown loop action "${action}". Use list, status, over, exit, or files.`);
  }
  const loopId = requirePositional(parsed.positionals, 3, `Usage: agens loop ${action} <environment> <project> <loopId>`);
  await withManager(async (manager) => {
    const session = manager.listSessions().find((entry) => entry.env === env && entry.project === project && entry.state !== "stopped" && entry.state !== "error");
    if (session) {
      const result = await manager.projectAction(session.id, action === "over" ? "loop_over" : "loop_exit", { loopId });
      printResult(result, json);
      return;
    }
    const result = action === "over" ? loopOver(agensPaths(), state, loopId) : loopExit(agensPaths(), state, loopId);
    if (!result.ok) fail(result.error ?? `Could not ${action} loop ${loopId}`);
    if (json) process.stdout.write(`${JSON.stringify({ loop: result.loop, loopGate: result.loopGate, nextStage: result.nextStage, project: projectSummary(result.state) }, null, 2)}\n`);
    else process.stdout.write(`${result.message ?? `Loop ${action} completed.`}\n`);
  });
}

async function cmdPrevious(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens previous <environment> <project> <loopId> <iteration> <stage> [--list|--read path|--glob pattern|--grep pattern]");
  const project = requirePositional(parsed.positionals, 1, "Usage: agens previous <environment> <project> <loopId> <iteration> <stage> [--list|--read path|--glob pattern|--grep pattern]");
  const loopId = requirePositional(parsed.positionals, 2, "Usage: agens previous <environment> <project> <loopId> <iteration> <stage>");
  const iteration = Number(requirePositional(parsed.positionals, 3, "Usage: agens previous <environment> <project> <loopId> <iteration> <stage>"));
  const stage = requirePositional(parsed.positionals, 4, "Usage: agens previous <environment> <project> <loopId> <iteration> <stage>");
  if (!Number.isInteger(iteration) || iteration < 1) fail("iteration must be a positive integer");
  const state = loadProjectState(agensPaths(), env, project);
  if (!state) fail(`No staged project "${project}" in ${env}.`);
  const read = stringFlag(parsed.values, "read");
  const glob = stringFlag(parsed.values, "glob");
  const grep = stringFlag(parsed.values, "grep");
  const action = read ? "read" : glob ? "glob" : grep ? "grep" : "list";
  const result = previousIterData(state, loopId, iteration, stage, action, {
    ...(read ? { path: read } : {}),
    ...(glob ? { pattern: glob } : {}),
    ...(grep ? { pattern: grep } : {}),
    ...(stringFlag(parsed.values, "limit") ? { limit: Number(stringFlag(parsed.values, "limit")) } : {}),
  });
  if (!result.ok) fail(result.error ?? "Could not read previous iteration data");
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify({ loop: result.loop, iteration, stage, action, files: result.files }, null, 2)}\n`);
    return;
  }
  if (action === "read") {
    const content = Object.values(result.files ?? {})[0] ?? "";
    process.stdout.write(content);
    if (!content.endsWith("\n")) process.stdout.write("\n");
    return;
  }
  const payload = Object.values(result.files ?? {})[0] ?? "";
  process.stdout.write(payload ? `${payload}\n` : "(no data)\n");
}

async function cmdRun(parsed: Parsed): Promise<void> {
  const action = parsed.positionals[0] ?? "list";
  const env = requirePositional(parsed.positionals, 1, "Usage: agens run list|status <environment> <project> [run|stage]");
  const project = requirePositional(parsed.positionals, 2, "Usage: agens run list|status <environment> <project> [run|stage]");
  const state = loadProjectState(agensPaths(), env, project);
  if (!state) fail(`No staged project "${project}" in ${env}.`);
  const json = flag(parsed.values, "json");
  if (action === "list") {
    const runs = listRuns(agensPaths(), state, parsed.positionals[3]);
    if (json) process.stdout.write(`${JSON.stringify({ runs }, null, 2)}\n`);
    else if (!runs.length) process.stdout.write("No runs recorded.\n");
    else process.stdout.write(`${runs.map((run) => `${run.id}  ${run.status}  ${run.stage}  ${run.protocol}  ${run.measurements.length} measurement(s)`).join("\n")}\n`);
    return;
  }
  if (action === "status") {
    const id = requirePositional(parsed.positionals, 3, "Usage: agens run status <environment> <project> <run>");
    const run = loadRun(agensPaths(), state, id);
    if (json) process.stdout.write(`${JSON.stringify(run, null, 2)}\n`);
    else {
      process.stdout.write(`${run.id}  ${run.status}  ${run.stage}  ${run.protocol}\n`);
      for (const measurement of run.measurements) {
        process.stdout.write(`  ${measurement.name} = ${measurement.value}${measurement.unit ? ` ${measurement.unit}` : ""}${measurement.split ? ` (${measurement.split})` : ""}\n`);
      }
      if (run.error) process.stdout.write(`  error: ${run.error}\n`);
      if (run.notRunReason) process.stdout.write(`  not run: ${run.notRunReason}\n`);
    }
    return;
  }
  fail(`Unknown run action "${action}". Use list or status.`);
}

async function stageTui(manager: SessionManager, sessionId: string, requestedStage?: string): Promise<void> {
  if (!process.stdin.isTTY) fail("stage tui requires an interactive terminal.");
  let status = await manager.projectStatus(sessionId);
  let stageId = requestedStage ?? status.state.currentStage;
  let talkMode = false;
  let talkBuffer = "";
  let busy = false;
  let message = "";

  const current = () => status.state.stages.find((entry) => entry.id === stageId) ?? null;
  const render = (): void => {
    const stage = current();
    const review = stage?.review;
    const lines = [
      `agens V2.2 — stage review`,
      ``,
      `Project: ${status.state.title} (${status.state.slug})`,
      `Stage:   ${stageId} — ${stage?.title ?? ""}`,
      `State:   ${review?.state ?? "none"}`,
      `Agent:   ${status.state.status === "completed" ? "project complete" : "attached"}`,
      ``,
      `Deliverables: ${stage ? `${stage.deliverables.filter((entry) => entry.present).length}/${stage.deliverables.length} present` : "none"}`,
      ``,
    ];
    if (review) {
      for (const question of review.questions) {
        const answer = review.answers.find((entry) => entry.questionId === question.id);
        lines.push(`[${question.id}] ${question.text}`);
        if (question.description) lines.push(`      ${question.description}`);
        lines.push(`    > ${answer?.text ?? "(not answered)"}`);
        lines.push(``);
      }
      lines.push(`Review: ${review.state}${review.decision ? ` / ${review.decision}` : ""}`);
    } else {
      lines.push("No stage review yet. The agent must call stage.complete.");
    }
    if (talkMode) {
      lines.push(``, `Talk to agent: ${talkBuffer}█`, `Enter sends, Esc cancels.`);
    } else {
      lines.push(``, `[A]pprove  [I]nterrupt  [R]eject answers  [T]alk  [Q]uit`);
    }
    if (busy) lines.push(``, `Working…`);
    if (message) lines.push(``, message);
    process.stdout.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
  };

  const refresh = async (): Promise<void> => {
    status = await manager.projectStatus(sessionId);
    stageId = requestedStage ?? status.state.currentStage;
    render();
  };

  const run = async (action: string, payload: Record<string, unknown> = {}): Promise<void> => {
    if (busy) return;
    busy = true;
    message = "";
    render();
    try {
      const result = await manager.projectAction(sessionId, action, { stage: stageId, ...payload });
      message = result.content.find((item) => item.type === "text")?.text ?? "";
      await refresh();
    } catch (cause) {
      message = cause instanceof Error ? cause.message : String(cause);
    } finally {
      busy = false;
      render();
    }
  };

  const cleanup = () => {
    clearInterval(timer);
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write("\x1b[?25h");
  };

  process.stdout.write("\x1b[?25l");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  const onData = (chunk: string) => {
    for (const key of chunk) {
      if (talkMode) {
        if (key === "\u001b") {
          talkMode = false;
          talkBuffer = "";
          render();
          continue;
        }
        if (key === "\r" || key === "\n") {
          const text = talkBuffer.trim();
          talkMode = false;
          talkBuffer = "";
          if (text) void run("talk", { message: text });
          continue;
        }
        if (key === "\u007f") {
          talkBuffer = talkBuffer.slice(0, -1);
          render();
          continue;
        }
        if (key === "\u0003") {
          cleanup();
          process.exit(0);
        }
        talkBuffer += key;
        render();
        continue;
      }
      if (key === "\u0003" || key === "q" || key === "Q") {
        cleanup();
        process.exit(0);
      }
      if (key === "a" || key === "A") void run("approve");
      else if (key === "i" || key === "I") void run("interrupt");
      else if (key === "r" || key === "R") void run("reject_answers");
      else if (key === "t" || key === "T") {
        talkMode = true;
        talkBuffer = "";
        render();
      }
    }
  };
  process.stdin.on("data", onData);
  const timer = setInterval(() => {
    void refresh().catch(() => undefined);
  }, 1_500);
  render();
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => {
      cleanup();
      resolve();
    });
    process.stdin.once("end", () => {
      cleanup();
      resolve();
    });
  });
}

async function cmdTake(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens take <environment>");
  await withManager(async (manager) => {
    const { session, manifest } = await manager.start(env, { viewer: true });
    const controlled = manager.takeControl(session.id);
    process.stdout.write(`Took control of ${manifest.metadata.title}.\n`);
    process.stdout.write(`Lease: ${controlled.control?.leaseId}\n`);
    await showDesktop(controlled, manifest.metadata.name);
  });
}

async function cmdRelease(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens release <environment> [--lease <id>]");
  const lease = stringFlag(parsed.values, "lease");
  await withManager(async (manager) => {
    const session = manager.requireSession(env);
    const released = manager.releaseControl(session.id, lease);
    process.stdout.write(`Released ${released.env}. Control is back with the agent.\n`);
  });
}

async function cmdOpen(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens open <environment> [--control]");
  await withManager(async (manager) => {
    const { session, manifest } = await manager.start(env, { viewer: true });
    if (!session.viewerUrl) fail(`No viewer is configured for ${manifest.metadata.name}. Use \`agens inspect\` and screenshots instead.`);
    if (flag(parsed.values, "control")) {
      const controlled = manager.takeControl(session.id);
      process.stdout.write(`Took control with lease ${controlled.control?.leaseId}.\n`);
    } else {
      manager.touchUser(session.id);
    }
    await showDesktop(session, manifest.metadata.name);
  });
}

async function cmdExec(parsed: Parsed, rawArgs: string[]): Promise<void> {
  const separator = rawArgs.indexOf("--");
  if (separator < 0) fail("Usage: agens exec <environment> -- <command...>");
  const before = rawArgs.slice(0, separator);
  const command = rawArgs.slice(separator + 1);
  if (!command.length) fail("No command given after --");
  const env = before.find((value) => !value.startsWith("-"));
  if (!env) fail("Usage: agens exec <environment> -- <command...>");
  const workdir = (() => {
    const index = before.indexOf("--workdir");
    return index >= 0 ? before[index + 1] : undefined;
  })();
  const timeoutIndex = before.indexOf("--timeout");
  const timeoutMs = timeoutIndex >= 0 ? Number(before[timeoutIndex + 1]) : undefined;
  await withManager(async (manager) => {
    const { session } = await manager.start(env, { viewer: false });
    const result = await manager.call(session.id, "shell.exec", {
      command: command.map(shellQuote).join(" "),
      ...(workdir ? { workdir } : {}),
      ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    });
    printResult(result, flag(parsed.values, "json"));
    if (result.isError) process.exitCode = 1;
  });
}

function parseSince(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const relative = /^(\d+)([smhd])$/.exec(value.trim().toLowerCase());
  if (relative) {
    const amount = Number(relative[1]);
    const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2] as "s" | "m" | "h" | "d"]!;
    return Date.now() - amount * unit;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) fail(`--since expects a duration like 45m, 6h, 2d, or a date: ${value}`);
  return parsed;
}

function activityTime(at: number): string {
  const date = new Date(at);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatActivity(event: JournalEvent): string {
  return `${activityTime(event.at)}  ${event.actor.padEnd(5)}  ${event.kind.padEnd(16)}  ${event.summary}`;
}

async function cmdLogs(parsed: Parsed, containerLogs = false): Promise<void> {
  const target = requirePositional(parsed.positionals, 0, "Usage: agens logs <environment|global> [--tail <n>] [--head <n>] [--follow]");
  const tail = numberFlag(parsed.values, "tail");
  const head = numberFlag(parsed.values, "head");
  const json = flag(parsed.values, "json");
  const since = parseSince(stringFlag(parsed.values, "since"));
  const contains = stringFlag(parsed.values, "grep");
  const kinds = stringFlags(parsed.values, "kind") as JournalKind[];
  const actors = stringFlags(parsed.values, "actor") as JournalActor[];

  if (containerLogs) {
    const limit = tail ?? 200;
    await withManager(async (manager) => {
      const session = manager.requireSession(target);
      process.stdout.write(await manager.logs(session.id, limit));
    });
    return;
  }

  const journal = new Journal(ensureHome(agensPaths()));
  const query: JournalQuery = {
    ...(head !== undefined ? { head } : { tail: tail ?? 200 }),
    ...(since !== undefined ? { since } : {}),
    ...(contains ? { contains } : {}),
    ...(kinds.length ? { kinds } : {}),
    ...(actors.length ? { actors } : {}),
  };
  const events = journal.read({ ...query, env: target });
  if (json) {
    process.stdout.write(`${JSON.stringify({ env: target, events }, null, 2)}\n`);
  } else if (!events.length) {
    process.stdout.write(`No activity recorded for ${target} yet.\n`);
  } else {
    for (const event of events) {
      process.stdout.write(`${formatActivity(event)}\n`);
      if (flag(parsed.values, "full") && event.detail) process.stdout.write(`      ${event.detail.split("\n").join("\n      ")}\n`);
    }
    process.stdout.write(`\n${events.length} event(s) for ${target} · ${journal.meta(target).events} recorded total\n`);
    process.stdout.write(`Expand any line in the desktop app, or use --full to print details here.\n`);
  }

  if (!flag(parsed.values, "follow")) return;
  let seen = events.length ? events[events.length - 1]!.at : 0;
  let lastLine = "";
  process.stdout.write(json ? "\n" : "\nFollowing activity for " + target + " (press Ctrl+C to stop)…\n");
  const stop = journal.follow(target, (fresh) => {
    for (const event of fresh) {
      if (event.at <= seen) continue;
      seen = event.at;
      const line = json ? JSON.stringify(event) : formatActivity(event);
      if (line === lastLine) continue;
      lastLine = line;
      process.stdout.write(`${line}\n`);
    }
  }, { intervalMs: 700 });
  await new Promise<void>((resolve) => {
    const finish = () => {
      stop();
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

async function cmdSkills(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens skills <environment>");
  const catalog = new Catalog();
  const manifest = catalog.manifest(env);
  const skills = manifest.spec.skills;
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify({ env, skills }, null, 2)}\n`);
    return;
  }
  if (!skills.length) {
    process.stdout.write(`${manifest.metadata.title} has no skills.\n`);
    return;
  }
  for (const skill of skills) {
    process.stdout.write(`${skill.path}${skill.title ? ` — ${skill.title}` : ""}${skill.description ? `: ${skill.description}` : ""}\n`);
  }
}

async function cmdWorkflows(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens workflows <environment>");
  const catalog = new Catalog();
  const installed = catalog.get(env);
  if (!installed) fail(`Environment "${env}" is not installed`);
  const workflows = installed.workflows ?? [];
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify({ env, workflows }, null, 2)}\n`);
    return;
  }
  if (!workflows.length) {
    process.stdout.write(`${env} has no workflows.\n`);
    return;
  }
  for (const workflow of workflows) {
    process.stdout.write(`${workflow.main}${workflow.title ? ` — ${workflow.title}` : ""}${workflow.description ? `: ${workflow.description}` : ""}\n`);
  }
}

async function cmdWorkflow(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens workflow <environment> <path>");
  const path = requirePositional(parsed.positionals, 1, "Usage: agens workflow <environment> <path>");
  const catalog = new Catalog();
  process.stdout.write(`${catalog.readSkill(env, path)}\n`);
}

async function cmdSkill(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens skill <environment> <path>");
  const path = requirePositional(parsed.positionals, 1, "Usage: agens skill <environment> <path>");
  const catalog = new Catalog();
  const installed = catalog.get(env);
  if (!installed) fail(`Environment "${env}" is not installed`);
  const full = resolve(installed.directory, path);
  const inside = relative(installed.directory, full);
  if (inside.startsWith("..") || isAbsolute(inside)) fail("Skill path escapes the environment directory");
  if (!existsSync(full) || !statSync(full).isFile()) fail(`No skill file: ${path}`);
  process.stdout.write(readFileSync(full, "utf8"));
}

async function cmdRemove(parsed: Parsed): Promise<void> {
  const env = requirePositional(parsed.positionals, 0, "Usage: agens remove <environment> [--keep-image] [--image <ref> ...] [--delete-persistent-storage]");
  const deletePersistentStorage = flag(parsed.values, "delete-persistent-storage");
  const keepImage = flag(parsed.values, "keep-image");
  const images = stringFlags(parsed.values, "image");
  await withManager(async (manager) => {
    const result = await manager.remove(env, { deletePersistentStorage, keepImage, images });
    process.stdout.write(`Removed ${env}. Persistent storage ${result.storageDeleted ? "deleted." : "kept."}${keepImage ? " Images kept." : ""}\n`);
    if (result.imagesRemoved.length) {
      process.stdout.write(`Removed images: ${result.imagesRemoved.join(", ")}\n`);
    }
    if (result.imagesFailed.length) {
      process.stdout.write(`Images left in place:\n${result.imagesFailed.map((entry) => `  ${entry.image}: ${entry.error}`).join("\n")}\n`);
    }
  });
}

async function cmdHome(parsed: Parsed): Promise<void> {
  const current = agensHome();
  const target = parsed.positionals[0];
  if (!target) {
    const recorded = readBootstrap();
    process.stdout.write(`Data directory: ${current}\n`);
    if (process.env.AGENS_HOME?.trim()) process.stdout.write("Fixed by AGENS_HOME in this shell\n");
    if (recorded) process.stdout.write(`Recorded in:    ${bootstrapFile()}\n`);
    if (legacyHome() !== current && existsSync(legacyHome())) {
      process.stdout.write(`Legacy folder:  ${legacyHome()} (not in use)\n`);
    }
    process.stdout.write("Change it with: agens home <directory> [--move]\n");
    return;
  }
  const move = parsed.values["no-move"] ? false : true;
  const result = moveHome(target, { move });
  process.stdout.write(`Data directory: ${result.to}\n`);
  if (result.moved) process.stdout.write(`Moved from ${result.from}.\n`);
  else process.stdout.write(`Nothing to move from ${result.from}; the new location is recorded.\n`);
  process.stdout.write("Restart a running API or desktop app so it uses the new location.\n");
}

function micros(value: number): string {
  return `${(value / 1_000_000).toFixed(6)} credits`;
}

function requireCloudSource(parsed: Parsed): { type: string; url: string } {
  const source = parsed.positionals[1];
  if (!source) fail("Usage: agens cloud create <repo|path> [--class s|m|l] [--storage <id>] [--wait]");
  if (existsSync(source)) return { type: "local", url: resolve(source) };
  return { type: "github", url: source };
}

async function waitForInstance(client: CloudClient, id: string, timeoutMs = 10 * 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const instance = await client.getInstance(id);
    if (instance.state !== last) {
      process.stdout.write(`  ${instance.state}${instance.errorMessage ? `: ${instance.errorMessage}` : ""}\n`);
      last = instance.state;
    }
    if (["running", "frozen", "error", "deleted"].includes(instance.state)) return;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  fail(`Timed out waiting for ${id}. Check ` + "`agens cloud status " + id + "`.");
}

async function cmdLogin(parsed: Parsed): Promise<void> {
  const baseUrl = stringFlag(parsed.values, "url") ?? DEFAULT_CLOUD_URL;
  const client = CloudClient.anonymous(baseUrl);
  const start = await client.startDevice();
  process.stdout.write(`Open: ${start.verificationUri}\nCode: ${start.userCode}\n`);
  await openUrl(start.verificationUri).catch(() => false);
  process.stdout.write("Waiting for the browser approval...\n");
  const tokens = await client.waitForDevice(start);
  client.completeLogin(tokens);
  const me = await client.me();
  client.completeLogin(tokens, me.user);
  process.stdout.write(`Signed in as ${me.user.email ?? me.user.id}\n`);
  process.stdout.write(`Credits: ${micros(me.credits.balanceMicros)}\n`);
}

async function cmdLogout(): Promise<void> {
  const client = CloudClient.fromStore();
  await client.logout().catch(() => undefined);
  clearCredentials();
  process.stdout.write("Signed out.\n");
}

async function cmdWhoami(parsed: Parsed): Promise<void> {
  const client = CloudClient.fromStore();
  const me = await client.me();
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify(me, null, 2)}\n`);
    return;
  }
  process.stdout.write(`User:      ${me.user.email ?? me.user.id}\n`);
  process.stdout.write(`Balance:   ${micros(me.credits.balanceMicros)}\n`);
  process.stdout.write(`Available: ${micros(me.credits.availableMicros)} (reserved ${micros(me.credits.reservedMicros)})\n`);
}

async function cmdCredits(parsed: Parsed): Promise<void> {
  const client = CloudClient.fromStore();
  const credits = await client.credits();
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify(credits, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Balance:   ${micros(credits.balanceMicros)}\n`);
  process.stdout.write(`Reserved:  ${micros(credits.reservedMicros)}\n`);
  process.stdout.write(`Available: ${micros(credits.availableMicros)}\n`);
}

async function cmdUsage(parsed: Parsed): Promise<void> {
  const client = CloudClient.fromStore();
  const report = await client.usage({ from: stringFlag(parsed.values, "from"), to: stringFlag(parsed.values, "to") });
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Compute: ${micros(report.totals.computeMicros)}\n`);
  process.stdout.write(`Storage: ${micros(report.totals.storageMicros)}\n`);
  process.stdout.write(`Total:   ${micros(report.totals.creditsMicros)}\n\n`);
  for (const line of report.lines ?? []) {
    const quantity = line.kind === "compute" ? `${line.seconds ?? 0}s` : `${(line.gbHours ?? 0).toFixed(2)} GB-h`;
    process.stdout.write(`${line.kind.padEnd(8)} ${(line.env ?? line.instanceId ?? line.storageId ?? "").padEnd(24)} ${quantity.padEnd(12)} ${micros(line.amountMicros)}\n`);
  }
}

async function cmdLedger(parsed: Parsed): Promise<void> {
  const client = CloudClient.fromStore();
  const { entries } = await client.ledger();
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
    return;
  }
  for (const entry of entries ?? []) {
    process.stdout.write(`${entry.createdAt}  ${entry.kind.padEnd(10)} ${micros(entry.amountMicros).padStart(22)}  ${entry.description}\n`);
  }
}

async function cmdCloud(parsed: Parsed, rawArgs: string[]): Promise<void> {
  const client = CloudClient.fromStore();
  const action = parsed.positionals[0] ?? "ls";

  if (action === "create") {
    const source = requireCloudSource(parsed);
    const created = await client.createInstance({
      source,
      class: stringFlag(parsed.values, "class"),
      region: stringFlag(parsed.values, "region"),
      persistentStorageId: stringFlag(parsed.values, "storage"),
    }, `cli-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.stdout.write(`Instance: ${created.instance.id}\nState:    ${created.instance.state}\nStorage:  ${created.storage.id}\n`);
    if (flag(parsed.values, "wait")) {
      process.stdout.write("Waiting for the instance...\n");
      await waitForInstance(client, created.instance.id);
    }
    return;
  }

  if (action === "ls") {
    const { items } = await client.listInstances();
    if (flag(parsed.values, "json")) {
      process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
      return;
    }
    if (!items.length) {
      process.stdout.write("No cloud instances.\n");
      return;
    }
    for (const instance of items) {
      process.stdout.write(`${instance.id}  ${instance.state.padEnd(14)} ${(instance.env ?? "").padEnd(24)} ${instance.class} ${instance.region}\n`);
    }
    return;
  }

  const instanceId = parsed.positionals[1];
  if (!instanceId) fail(`Usage: agens cloud ${action} <instance>`);

  if (action === "status") {
    const instance = await client.getInstance(instanceId);
    process.stdout.write(`${JSON.stringify(instance, null, 2)}\n`);
    return;
  }
  if (action === "stop") {
    const result = await client.terminate(instanceId);
    process.stdout.write(`Stopping ${instanceId} (${result.instance.state}). The workspace is snapshotted before it stops.\n`);
    return;
  }
  if (action === "start" || action === "resume") {
    const result = await client.resume(instanceId);
    process.stdout.write(`Resuming ${instanceId} (${result.instance.state}).\n`);
    if (flag(parsed.values, "wait")) await waitForInstance(client, instanceId);
    return;
  }
  if (action === "delete") {
    const result = await client.deleteInstance(instanceId, flag(parsed.values, "purge-storage"));
    process.stdout.write(`Deleted ${instanceId} (${result.instance.state})${flag(parsed.values, "purge-storage") ? "; storage purged" : "; storage kept"}.\n`);
    return;
  }
  if (action === "tools") {
    const placement = await client.placementFor(instanceId);
    const { tools } = await client.runnerTools(placement, instanceId);
    for (const tool of tools) process.stdout.write(`${tool.name}\n`);
    return;
  }
  if (action === "exec") {
    const separator = rawArgs.indexOf("--");
    const command = separator >= 0 ? rawArgs.slice(separator + 1) : parsed.positionals.slice(2);
    if (!command.length) fail("Usage: agens cloud exec <instance> -- <command...>");
    const placement = await client.placementFor(instanceId);
    const result = await client.runnerCall(placement, instanceId, "shell.exec", {
      command: command.map(shellQuote).join(" "),
    });
    printResult(result, flag(parsed.values, "json"));
    return;
  }
  fail(`Unknown cloud action "${action}". Try: create, ls, start, stop, status, delete, tools, exec.`);
}

async function cmdDoctor(parsed: Parsed): Promise<void> {
  const paths = ensureHome(agensPaths());
  const catalog = new Catalog();
  let dockerInfo: Awaited<ReturnType<DockerRuntime["info"]>> | null = null;
  let dockerError: string | null = null;
  let dockerCommand: string | null = null;
  try {
    const docker = await DockerRuntime.detect();
    dockerCommand = `${docker.command} (${docker.kind})`;
    dockerInfo = await docker.info();
  } catch (error) {
    dockerError = error instanceof Error ? error.message : String(error);
  }
  const vendor = vendorCuaDir();
  const npx = await commandExists("npx");
  const report = {
    version: VERSION,
    platform: platformLabel(),
    node: process.version,
    home: paths.home,
    dockerCommand,
    docker: dockerInfo,
    dockerError,
    cua: {
      vendor: vendor,
      vendorPresent: existsSync(join(vendor, "cua-driver")),
      runtime: join(paths.runtime, "cua"),
      runtimePresent: existsSync(join(paths.runtime, "cua", "cua-driver")),
    },
    environments: catalog.list(),
    sessions: Object.values(new Store(paths).sessions().sessions).length,
    registry: searchRegistry().length,
    npx,
  };
  if (flag(parsed.values, "json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(`agens ${VERSION}\n`);
  process.stdout.write(`Platform: ${report.platform} · Node ${report.node}\n`);
  process.stdout.write(`Home: ${report.home}\n`);
  process.stdout.write(`Docker: ${dockerCommand ?? "not found"}\n`);
  if (dockerInfo) process.stdout.write(`  server: ${dockerInfo.serverVersion ?? "unknown"}${dockerInfo.available ? "" : ` (${dockerInfo.error})`}\n`);
  if (dockerError) process.stdout.write(`  error: ${dockerError}\n`);
  process.stdout.write(`Cua: ${report.cua.runtimePresent || report.cua.vendorPresent ? "ready" : "missing"} (${report.cua.runtimePresent ? report.cua.runtime : vendor})\n`);
  process.stdout.write(`Environments: ${report.environments.length}\n`);
  process.stdout.write(`Sessions: ${report.sessions}\n`);
  process.stdout.write(`Registry entries: ${report.registry}\n`);
  process.stdout.write(`npx: ${npx ? "ready" : "missing (linked skills need npx)"}\n`);
  process.stdout.write(`MCP: agens mcp\n`);
}

async function cmdInit(parsed: Parsed): Promise<void> {
  const directory = resolve(requirePositional(parsed.positionals, 0, "Usage: agens init <directory>"));
  if (existsSync(directory) && !flag(parsed.values, "force")) {
    fail(`${directory} already exists. Pass --force to overwrite its scaffold files.`);
  }
  mkdirSync(join(directory, "skills", "example"), { recursive: true });
  const name = directory.split(/[\\/]/).pop()!.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  const manifest = `# agens environment template. Install with: agens install .
name: ${name}
version: 1.0.0
title: My agens Environment
description: A Linux desktop with the tools this workflow needs.
useFor: Describe the tasks this environment is best for.
tags: [linux, desktop]

image: agens/my-environment:1.0.0

desktop:
  enabled: true
  display: ":1"
  viewer: novnc
  port: 6080

# Persistent disk lives under ~/.agens/envs/${name}/workspace by default.
persistent:
  path: /workspace
  mode: bind

resources:
  cpus: 2
  memory: 4g
  pids: 512
  shm: 512m

runtime:
  cua: true

mcp: []

# A skill can be a local file, a direct .md link, or a repository/npm source.
# agens installs and repairs these files before the container starts.
skills:
  - path: skills/example/SKILL.md
    title: Example
  # - name: web-design
  #   source: vercel-labs/agent-skills
  #   skill: web-design-guidelines
  #   path: skills/web-design/SKILL.md
  # - name: release-checklist
  #   source: https://raw.githubusercontent.com/acme/skills/main/release-checklist/SKILL.md
  #   path: skills/release-checklist/SKILL.md
  #   sha256: <optional-sha256>

workflows: []

permissions:
  network: full
  filesystem: workspace
  clipboard: true
`;
  writeFileSync(join(directory, "environment.agens"), manifest, { mode: 0o600 });
  writeFileSync(join(directory, "skills", "example", "SKILL.md"), `# Example Skill\n\nDescribe the environment, the tools it has, and the conventions an agent should follow.\n\n- Workspace: \`/workspace\`\n- Desktop: noVNC on port 6080\n- Shell: use \`shell.exec\` for commands\n\nReplace this file with your own skill, or point the template at a skill link.\n`, { mode: 0o600 });
  writeFileSync(join(directory, "README.md"), `# My agens Environment\n\nThis is a \`.agens\` template. Build the image with \`agens build .\`, install with \`agens install .\`, and start with \`agens start ${name}\`.\n\nThe persistent workspace is created under \`~/.agens/envs/${name}/workspace\`.\n`, { mode: 0o600 });
  writeFileSync(join(directory, "entrypoint.sh"), `#!/bin/sh
set -eu
export DISPLAY="\${DISPLAY:-:1}"
Xvfb "\$DISPLAY" -screen 0 1280x800x24 -nolisten tcp &
sleep 0.5
fluxbox >/tmp/fluxbox.log 2>&1 &
x11vnc -display "\$DISPLAY" -forever -shared -rfbport 5900 -localhost -nopw >/tmp/x11vnc.log 2>&1 &
websockify --web=/usr/share/novnc 6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &
exec sleep infinity
`, { mode: 0o755 });
  writeFileSync(join(directory, "Dockerfile"), `FROM debian:12
ENV DEBIAN_FRONTEND=noninteractive DISPLAY=:1
RUN apt-get update && apt-get install -y --no-install-recommends \\
      xvfb x11vnc fluxbox novnc websockify python3 python3-pip curl ca-certificates \\
    && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 1000 lab
RUN mkdir -p /workspace && chown lab:lab /workspace
COPY entrypoint.sh /usr/local/bin/agens-entrypoint
RUN chmod 0755 /usr/local/bin/agens-entrypoint
WORKDIR /workspace
EXPOSE 6080
ENTRYPOINT ["/usr/local/bin/agens-entrypoint"]
`, { mode: 0o600 });
  process.stdout.write(`Scaffolded ${directory}/environment.agens\n`);
  process.stdout.write(`Next: build the image, update image in environment.agens, then run \`agens install ${directory}\`.\n`);
}

async function cmdBuild(parsed: Parsed): Promise<void> {
  const source = requirePositional(parsed.positionals, 0, "Usage: agens build <directory|template.agens>");
  const { directory, manifest } = readSourceManifest(source);
  const tag = stringFlag(parsed.values, "tag") ?? `agens/${manifest.metadata.name}:${manifest.metadata.version}`;
  const docker = await DockerRuntime.detect();
  process.stdout.write(`Building ${tag} from ${directory}…\n`);
  await docker.build(tag, directory, {
    labels: {
      "com.agens.env": manifest.metadata.name,
      "com.agens.image": "1",
    },
    onLine: (line) => process.stdout.write(`${line}\n`),
  });
  new Catalog().rememberImage(manifest.metadata.name, tag);
  process.stdout.write(`Built ${tag}\n`);
  process.stdout.write(`Make sure image in environment.agens is ${tag} before installing.\n`);
}

async function cmdPack(parsed: Parsed): Promise<void> {
  const source = requirePositional(parsed.positionals, 0, "Usage: agens pack <directory|template.agens> [--out <file.tar.gz>]");
  const { directory, manifest } = readSourceManifest(source);
  const output = stringFlag(parsed.values, "out") ?? `${manifest.metadata.name}-${manifest.metadata.version}.tar.gz`;
  let archive: string;
  if (existsSync(source) && statSync(source).isFile()) {
    const temporary = mkdtempSync(join(tmpdir(), "agens-pack-"));
    try {
      copyFileSync(source, join(temporary, "environment.agens"));
      for (const entry of ["skills", "workflows", "assets", "Dockerfile", "entrypoint.sh", "README.md"]) {
        const candidate = join(directory, entry);
        if (!existsSync(candidate)) continue;
        if (statSync(candidate).isDirectory()) cpSync(candidate, join(temporary, entry), { recursive: true });
        else copyFileSync(candidate, join(temporary, entry));
      }
      archive = await packDirectory(temporary, output);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  } else {
    archive = await packDirectory(directory, output);
  }
  process.stdout.write(`Packed ${manifest.metadata.name} ${manifest.metadata.version} to ${archive}\n`);
  process.stdout.write(`Share it with: agens install ${archive}\n`);
}

/** Loopback ports the desktop app and `agens serve` try, in order. */
function apiPortCandidates(): number[] {
  const listed = (process.env.AGENS_API_PORTS ?? "").split(",").map((value) => Number(value.trim())).filter((value) => Number.isFinite(value) && value > 0);
  if (listed.length) return [...new Set(listed)];
  const preferred = Number(process.env.AGENS_PORT);
  const base = Number.isFinite(preferred) && preferred > 0 ? preferred : 7788;
  return [...new Set([base, 7789, 7790, 7788])];
}

/** The first agens API that answers, or undefined when no agens interface is running. */
async function discoverApi(): Promise<{ base: string; app: boolean } | undefined> {
  for (const port of apiPortCandidates()) {
    const base = `http://127.0.0.1:${port}`;
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(900) });
      if (!response.ok) continue;
      const payload = await response.json().catch(() => null) as { ok?: boolean; app?: boolean } | null;
      if (payload?.ok === true) return { base, app: payload.app === true };
    } catch {
      // nothing listening on this port
    }
  }
  return undefined;
}

/**
 * Shows an environment's live desktop. If the agens desktop app is running it opens
 * its own viewer window; otherwise the container's own desktop page is shown in the
 * browser. No agens web page is ever opened here.
 */
async function showDesktop(session: SessionRecord, environment: string): Promise<void> {
  const api = await discoverApi();
  if (api?.app) {
    try {
      const response = await fetch(`${api.base}/api/viewer/open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: session.id }),
        signal: AbortSignal.timeout(3_000),
      });
      const payload = await response.json().catch(() => null) as { opened?: boolean } | null;
      if (payload?.opened) {
        process.stdout.write(`Desktop for ${environment} is open in a agens window.\n`);
        return;
      }
    } catch {
      // fall through to the browser
    }
  }
  if (!session.viewerUrl) {
    process.stdout.write(`${environment} has no desktop viewer. Use \`agens exec ${environment}\` or screenshots instead.\n`);
    return;
  }
  process.stdout.write(`No agens desktop app is running, so showing the live desktop in the browser:\n${session.viewerUrl}\n`);
  await openUrl(session.viewerUrl);
}


function mcpConfigJson(): string {
  return JSON.stringify({ mcpServers: { agens: { command: "agens", args: ["mcp"] } } });
}

function agentConfig(agent: string): string {
  if (agent === "claude") return JSON.stringify({ mcpServers: { agens: { command: "agens", args: ["mcp"] } } }, null, 2);
  if (agent === "codex") return `[mcp_servers.agens]\ncommand = "agens"\nargs = ["mcp"]\n`;
  if (agent === "opencode") return JSON.stringify({ mcp: { agens: { type: "local", command: ["agens", "mcp"], enabled: true } } }, null, 2);
  if (agent === "generic") return mcpConfigJson();
  fail("agent must be one of: claude, codex, opencode, generic");
}

async function cmdAgents(parsed: Parsed): Promise<void> {
  const action = parsed.positionals[0] ?? "config";
  const agent = parsed.positionals[1] ?? "generic";
  const config = agentConfig(agent);
  if (action === "config") {
    process.stdout.write(`${config}\n`);
    return;
  }
  if (action !== "install") fail("Usage: agens agents <config|install> <claude|codex|opencode|generic> [--write]");
  if (!flag(parsed.values, "write")) {
    process.stdout.write(`Would write this ${agent} configuration:\n\n${config}\n\nRe-run with --write to apply it.\n`);
    return;
  }
  if (agent === "claude") {
    const project = resolve(stringFlag(parsed.values, "project") ?? process.cwd());
    const file = join(project, ".mcp.json");
    let existing: Record<string, unknown> = {};
    if (existsSync(file)) existing = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const servers = existing.mcpServers && typeof existing.mcpServers === "object" ? existing.mcpServers as Record<string, unknown> : {};
    servers.agens = { command: "agens", args: ["mcp"] };
    writeFileSync(file, `${JSON.stringify({ ...existing, mcpServers: servers }, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`Wrote ${file}\n`);
    return;
  }
  if (agent === "codex") {
    const file = join(homedir(), ".codex", "config.toml");
    mkdirSync(join(homedir(), ".codex"), { recursive: true });
    const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (/\[mcp_servers\.agens\]/.test(existing)) {
      process.stdout.write(`${file} already has a agens MCP server.\n`);
      return;
    }
    writeFileSync(file, `${existing}${existing.endsWith("\n") || !existing ? "" : "\n"}\n[mcp_servers.agens]\ncommand = "agens"\nargs = ["mcp"]\n`, { mode: 0o600 });
    process.stdout.write(`Updated ${file}\n`);
    return;
  }
  if (agent === "opencode") {
    const project = resolve(stringFlag(parsed.values, "project") ?? process.cwd());
    const file = join(project, "opencode.json");
    let existing: Record<string, unknown> = {};
    if (existsSync(file)) existing = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const mcp = existing.mcp && typeof existing.mcp === "object" ? existing.mcp as Record<string, unknown> : {};
    mcp.agens = { type: "local", command: ["agens", "mcp"], enabled: true };
    writeFileSync(file, `${JSON.stringify({ ...existing, mcp }, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`Wrote ${file}\n`);
    return;
  }
  process.stdout.write(`${config}\n`);
}

async function cmdServe(parsed: Parsed): Promise<void> {
  const manager = await SessionManager.create();
  manager.startReaper();
  const api = createApiServer({
    manager,
    catalog: manager.catalog,
    host: stringFlag(parsed.values, "host") ?? "127.0.0.1",
    port: numberFlag(parsed.values, "port") ?? 7788,
    version: VERSION,
    ...(flag(parsed.values, "no-update-sweep") ? { updateSweep: false } : {}),
  });
  const address = await api.listen();
  const url = `http://${address.host}:${address.port}`;
  process.stdout.write(`agens API listening on ${url}\n`);
  process.stdout.write(`MCP gateway: agens mcp\n`);
  if (flag(parsed.values, "open")) await openUrl(url);
  const shutdown = async () => {
    manager.stopReaper();
    await api.close().catch(() => undefined);
    await manager.close().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

async function cmdUi(parsed: Parsed): Promise<void> {
  if (flag(parsed.values, "help")) {
    process.stdout.write("Usage: agens ui [--port <n>]\n\nOpens the agens desktop app. It uses the background engine when one is running,\nand otherwise starts a local API on the recorded port (default 7788).\n");
    return;
  }
  const port = numberFlag(parsed.values, "port") ?? configuredUiPort();
  const root = packageRoot();
  if (!existsSync(join(root, "dist-ui", "index.html"))) {
    fail("The desktop UI is not built. Run `npm run build:ui` in the agens checkout, or reinstall with --all.");
  }
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  let electronPath = "";
  try {
    electronPath = require("electron") as string;
  } catch {
    fail("Electron is not installed. Run `npm ci` in the agens checkout, or reinstall with --all.");
  }
  if (!electronPath || !existsSync(electronPath)) {
    fail("The Electron runtime is missing. Run `npm ci` in the agens checkout, or reinstall with --all.");
  }
  const { spawn } = await import("node:child_process");
  const child = spawn(electronPath, [join(root, "electron", "main.mjs")], {
    detached: true,
    stdio: "ignore",
    env: { ...configuredUiEnv(), ...process.env, AGENS_PORT: String(port) },
  });
  child.unref();
  process.stdout.write(`agens UI starting (engine http://127.0.0.1:${port})\n`);
}

function printUiManagerStatus(status: UiManagerStatus): void {
  const state = status.running
    ? "running"
    : status.installed
      ? "installed, not running"
      : "not installed";
  process.stdout.write(`agens UI manager: ${state}\n`);
  if (status.installed) {
    process.stdout.write(`  service:   ${status.manager}\n`);
    process.stdout.write(`  autostart: ${status.enabled ? "enabled" : "disabled"}\n`);
  }
  process.stdout.write(`  engine:    ${status.engineUrl}\n`);
  if (status.installed && status.serviceFile) process.stdout.write(`  file:      ${status.serviceFile}\n`);
  if (status.installed) process.stdout.write(`  logs:      ${status.logHint}\n`);
  process.stdout.write(`  desktop UI: never starts automatically; open it with: agens ui\n`);
  for (const note of status.notes) process.stdout.write(`  note:      ${note}\n`);
}

async function cmdUiManager(parsed: Parsed): Promise<void> {
  const action = parsed.positionals[0] ?? "status";
  const json = flag(parsed.values, "json");
  if (action === "help" || flag(parsed.values, "help")) {
    process.stdout.write("Usage: agens ui-manager on|off|status [--port <n>] [--json]\n\nThe background UI engine is a low-resource per-user service that serves the\nlocal API on 127.0.0.1. It starts at sign-in; the desktop UI does not.\n");
    return;
  }
  if (action === "on") {
    const port = numberFlag(parsed.values, "port") ?? configuredUiPort();
    const result = await enableUiManager({ port });
    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    printUiManagerStatus(result);
    process.stdout.write(`${result.changed ? "The background UI engine is on." : "The background UI engine was already on and has been restarted."}\n`);
    return;
  }
  if (action === "off") {
    const result = await disableUiManager();
    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    printUiManagerStatus(result);
    process.stdout.write("The background UI engine is off.\n");
    return;
  }
  if (action === "status") {
    const status = await uiManagerStatus(numberFlag(parsed.values, "port") ?? configuredUiPort());
    if (json) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return;
    }
    printUiManagerStatus(status);
    return;
  }
  fail(`Unknown ui-manager action: ${action}\nUsage: agens ui-manager on|off|status [--port <n>] [--json]`);
}

function mcpSetupCommands(manager: SessionManager, envName: string): string[] {
  const installed = manager.catalog.get(envName);
  if (!installed?.mcp?.length) return [];
  const lines: string[] = [];
  for (const name of installed.mcp) {
    const server = manager.catalog.mcps.get(name);
    if (!server) {
      lines.push(`  ${name}: missing MCP record. Reinstall the environment template.`);
      continue;
    }
    if (!server.enabled) {
      lines.push(`  ${name}: disabled. Run \`agens mcp enable ${name}\`.`);
      continue;
    }
    const needs = manager.catalog.mcps.needs(name);
    if (!needs.length) continue;
    if (server.auth.type === "oauth") {
      lines.push(`  ${name}: sign-in required`);
      lines.push(`    agens mcp sign-in ${name}`);
    } else {
      lines.push(`  ${name}: missing ${needs.join(", ")}`);
      const flagName = server.auth.type === "headers" ? "--header" : "--env";
      lines.push(`    agens mcp configure ${name} ${flagName} ${needs.map((key) => `${key}=<value>`).join(` ${flagName} `)}`);
    }
  }
  return lines;
}

function warnMcpSetup(manager: SessionManager, envName: string): void {
  const lines = mcpSetupCommands(manager, envName);
  if (!lines.length) return;
  process.stderr.write(`\nMCP setup needed for ${envName}:\n${lines.join("\n")}\n`);
  process.stderr.write(`The environment can start, but the agent will not see these MCPs until they are configured.\n`);
}

function updateViewOf(catalog: Catalog, name: string): ReturnType<typeof updateView> {
  const installed = catalog.get(name);
  return installed ? updateView(installed) : undefined;
}

/** Quick, non-blocking update notice before an environment starts. */
async function noticeUpdates(manager: SessionManager, envName: string, parsed: Parsed): Promise<void> {
  if (flag(parsed.values, "no-update-check")) return;
  try {
    await checkUpdate(manager.catalog, envName, { quick: true, repoNote: false });
  } catch {
    // An unreachable source must never block starting an environment.
  }
  const view = updateViewOf(manager.catalog, envName);
  if (!view?.available) return;
  const version = view.remoteVersion && view.remoteVersion !== view.currentVersion
    ? `v${view.currentVersion} -> v${view.remoteVersion}`
    : `v${view.currentVersion}`;
  process.stderr.write(`\nUpdate available for ${envName} (${version}) from ${view.source}.\n`);
  for (const line of (view.summary ?? []).slice(0, 4)) process.stderr.write(`  ${line}\n`);
  process.stderr.write(`  Apply with: agens update ${envName}\n`);
}

function printUpdateCheck(check: UpdateCheck): void {
  const state = !check.checkable ? "not checkable" : check.available ? "update available" : "up to date";
  const version = check.remoteVersion && check.remoteVersion !== check.currentVersion
    ? `v${check.currentVersion} -> v${check.remoteVersion}`
    : `v${check.currentVersion}`;
  const commit = check.currentCommit && check.remoteCommit && check.remoteCommit !== check.currentCommit
    ? `  ${shortCommit(check.currentCommit)} -> ${shortCommit(check.remoteCommit)}`
    : "";
  process.stdout.write(`${check.env.padEnd(22)} ${state.padEnd(17)} ${version.padEnd(22)} ${check.kind} ${check.source}${commit}\n`);
  if (!check.available) {
    if (check.note) process.stdout.write(`    ${check.note}\n`);
    if (check.error) process.stdout.write(`    error: ${check.error}\n`);
    return;
  }
  for (const line of describeChanges(check.changes).slice(0, check.deep ? 10 : 3)) process.stdout.write(`    ${line}\n`);
  if (!check.deep && !check.error) process.stdout.write(`    Run \`agens update --check --deep ${check.env}\` for the full list of changes.\n`);
  if (check.note) process.stdout.write(`    ${check.note}\n`);
  if (check.error) process.stdout.write(`    error: ${check.error}\n`);
}

function printUpdateResult(result: UpdateApplyResult): void {
  if (!result.updated) {
    process.stdout.write(`${result.env}: already up to date (${result.toVersion}).\n`);
    return;
  }
  const version = result.toVersion !== result.fromVersion
    ? `${result.fromVersion} -> ${result.toVersion}`
    : `${result.toVersion} (files only)`;
  process.stdout.write(`${result.env}: ${version}${result.toCommit ? ` (${shortCommit(result.toCommit)})` : ""}\n`);
  for (const line of result.summary) process.stdout.write(`    ${line}\n`);
  const notes = [
    result.containerRecreated ? "container recreated (persistent storage kept)" : "",
    result.imagePulled ? "image pulled" : "",
    result.imageBuilt ? "image rebuilt" : "",
    result.mcpLinked.length ? `MCP linked: ${result.mcpLinked.join(", ")}` : "",
    result.mcpUnlinked.length ? `MCP unlinked from this environment only: ${result.mcpUnlinked.join(", ")}` : "",
    result.restarted ? "restarted" : result.wasRunning ? "left stopped" : "",
  ].filter(Boolean);
  if (notes.length) process.stdout.write(`    ${notes.join(" · ")}\n`);
}

async function cmdUpdate(parsed: Parsed, checkOnly: boolean): Promise<void> {
  const json = flag(parsed.values, "json");
  const deep = flag(parsed.values, "deep");
  const force = flag(parsed.values, "force");
  const dryRun = checkOnly || flag(parsed.values, "check") || flag(parsed.values, "dry-run");
  const targets = [...new Set([...stringFlags(parsed.values, "env"), ...parsed.positionals].map((value) => value.trim()).filter(Boolean))];
  await withManager(async (manager) => {
    const catalog = manager.catalog;
    const installed = catalog.list().map((entry) => entry.name);
    const names = targets.length ? targets : installed;
    if (!names.length) {
      process.stdout.write("No environments installed. Nothing to check.\n");
      return;
    }
    const unknown = names.filter((name) => !catalog.get(name));
    if (unknown.length) fail(`Not installed: ${unknown.join(", ")}. Run \`agens list\` to see what is installed.`);

    if (dryRun) {
      const checks: UpdateCheck[] = [];
      for (const name of names) checks.push(await checkUpdate(catalog, name, { deep, force: true }));
      if (json) {
        process.stdout.write(`${JSON.stringify({ checks }, null, 2)}\n`);
        return;
      }
      process.stdout.write(`Updates — ${checks.length} environment(s) checked\n\n`);
      for (const check of checks) printUpdateCheck(check);
      const available = checks.filter((check) => check.available);
      const blocked = checks.filter((check) => !check.checkable && check.error);
      if (available.length) {
        process.stdout.write(`\nApply with: agens update ${available.map((check) => check.env).join(" ")}\n`);
      } else if (blocked.length) {
        process.stdout.write(`\n${blocked.length} environment(s) could not be checked: ${blocked.map((check) => check.env).join(", ")}.\n`);
      } else {
        process.stdout.write("\nEverything is up to date.\n");
      }
      return;
    }

    const results: UpdateApplyResult[] = [];
    for (const name of names) {
      const check = await checkUpdate(catalog, name, { deep: true, force });
      if (!check.checkable && !force) {
        process.stdout.write(`${name}: cannot be updated — ${check.error ?? "source unavailable"}\n`);
        continue;
      }
      if (!check.available && !force && !flag(parsed.values, "recreate")) {
        printUpdateCheck(check);
        continue;
      }
      const result = await applyUpdate(catalog, manager, name, {
        force,
        pull: flag(parsed.values, "pull"),
        restart: !flag(parsed.values, "no-restart"),
        recreate: flag(parsed.values, "recreate"),
        log: (line) => {
          if (!json) process.stderr.write(`${line}\n`);
        },
      });
      results.push(result);
      if (!json) printUpdateResult(result);
    }
    if (json) process.stdout.write(`${JSON.stringify({ results }, null, 2)}\n`);
  });
}

function printAppUpdateJob(job: AppUpdateJob): void {
  for (const line of job.lines) process.stdout.write(`  ${line.message}\n`);
  if (job.phase === "error") {
    process.stdout.write(`\nagens update failed: ${job.error ?? job.message}\n`);
    return;
  }
  process.stdout.write(`\n${job.message}\n`);
  if (job.toCommit) process.stdout.write(`  checkout: ${shortCommit(job.toCommit)}\n`);
  if (job.toVersion && job.toVersion !== job.fromVersion) process.stdout.write(`  version:  ${job.fromVersion} -> ${job.toVersion}\n`);
  if (job.requiresRestart) process.stdout.write("  Restart agens (for example `agens ui`) to use the updated build.\n");
}

async function cmdAppUpdate(parsed: Parsed): Promise<void> {
  const json = flag(parsed.values, "json");
  const checkOnly = flag(parsed.values, "check");
  const force = flag(parsed.values, "force");
  const fake = stringFlag(parsed.values, "fake");
  const repo = stringFlag(parsed.values, "repo");
  const ref = stringFlag(parsed.values, "ref");
  const directory = stringFlag(parsed.values, "dir");
  const noInstall = flag(parsed.values, "no-install");
  const modeFlag = stringFlag(parsed.values, "mode");
  if (modeFlag && modeFlag !== "all" && modeFlag !== "cli") fail("--mode must be all or cli");
  const paths = ensureHome(agensPaths());
  const current = readBuildInfo();
  const check = await checkAppUpdate(paths, {
    force: true,
    ...(fake ? { fake } : {}),
    ...(repo ? { repoUrl: repo } : {}),
    ...(ref ? { ref } : {}),
  });

  if (checkOnly) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ current, check }, null, 2)}\n`);
      return;
    }
    for (const line of describeAppUpdate(check, current)) process.stdout.write(`${line}\n`);
    if (check.error) process.exitCode = 1;
    return;
  }

  if (!check.available && !force) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ current, check, applied: false }, null, 2)}\n`);
      return;
    }
    for (const line of describeAppUpdate(check, current)) process.stdout.write(`${line}\n`);
    return;
  }
  if (!check.checkable && !force) {
    fail(check.error ?? "The update could not be checked. Use --force to try the update anyway.");
  }

  if (!json) {
    for (const line of describeAppUpdate(check, current)) process.stdout.write(`${line}\n`);
    process.stdout.write("\n");
  }
  const job = await runAppUpdate(paths, {
    ...(fake ? { fake } : {}),
    ...(repo ? { repoUrl: repo } : {}),
    ...(ref ? { ref } : {}),
    ...(directory ? { directory } : {}),
    ...(noInstall ? { noInstall } : {}),
    ...(modeFlag === "all" || modeFlag === "cli" ? { mode: modeFlag } : {}),
    log: (line) => {
      if (!json) process.stdout.write(`  ${line}\n`);
    },
  });
  if (json) process.stdout.write(`${JSON.stringify({ current, check, job }, null, 2)}\n`);
  else if (job.phase !== "error") printAppUpdateJob({ ...job, lines: [] });
  if (job.phase === "error") process.exitCode = 1;
}

function parseAssignments(values: string[], label: string): Record<string, string> {
  const output: Record<string, string> = {};
  for (const entry of values) {
    const index = entry.indexOf("=");
    if (index <= 0) fail(`${label} expects KEY=VALUE, got: ${entry}`);
    output[entry.slice(0, index)] = entry.slice(index + 1);
  }
  return output;
}

function printMcpHelp(): void {
  process.stdout.write(`agens mcp — agent MCP server and MCP configuration

Usage:
  agens mcp                     Run the agent-facing stdio MCP server
  agens mcp list [--json]       List configured MCP servers and auth status
  agens mcp configure <name> --env KEY=VALUE [--env ...] [--header KEY=VALUE ...] [--test]
  agens mcp sign-in <name> [--no-open]
  agens mcp enable <name>
  agens mcp disable <name>
  agens mcp test <name>
  agens mcp link <environment> <name>
  agens mcp unlink <environment> <name>
  agens mcp remove <name>       Remove the global MCP and unlink it everywhere
`);
}

async function cmdMcpAdmin(parsed: Parsed): Promise<void> {
  const action = parsed.positionals[0] ?? "help";
  if (action === "help") {
    printMcpHelp();
    return;
  }
  await withManager(async (manager) => {
    const catalog = manager.catalog;
    const name = parsed.positionals[1] ?? "";
    if (action === "list") {
      const servers = catalog.mcpViews();
      if (flag(parsed.values, "json")) {
        process.stdout.write(`${JSON.stringify({ mcps: servers }, null, 2)}\n`);
        return;
      }
      if (!servers.length) {
        process.stdout.write("No MCP servers configured.\n");
        return;
      }
      for (const server of servers) {
        const state = !server.enabled ? "disabled" : server.configured ? "ready" : `needs ${server.needs.join(", ")}`;
        const linked = server.linkedEnvs.length ? `linked: ${server.linkedEnvs.join(", ")}` : "not linked";
        process.stdout.write(`${server.name}  [${server.transport}]  ${state}  (${linked})\n`);
        if (server.description) process.stdout.write(`  ${server.description}\n`);
      }
      return;
    }
    if (action === "configure") {
      if (!name) fail("Usage: agens mcp configure <name> --env KEY=VALUE [--env ...] [--header KEY=VALUE ...]");
      const server = catalog.mcps.get(name);
      if (!server) fail(`MCP server "${name}" is not configured. Install a template that defines it first.`);
      if (server.auth.type === "oauth") fail(`MCP server "${name}" uses OAuth. Run \`agens mcp sign-in ${name}\`.`);
      const values = {
        ...parseAssignments(stringFlags(parsed.values, "env"), "--env"),
        ...parseAssignments(stringFlags(parsed.values, "header"), "--header"),
      };
      if (!Object.keys(values).length) fail("Pass at least one --env KEY=VALUE or --header KEY=VALUE.");
      const allowed = new Set([...(server.auth.keys ?? []), ...Object.keys(server.env), ...Object.keys(server.headers)]);
      const unknown = Object.keys(values).filter((key) => !allowed.has(key));
      if (unknown.length) fail(`Unknown credential key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Expected: ${[...allowed].join(", ") || "(none)"}.`);
      catalog.mcps.setCredentials(name, values);
      const remaining = catalog.mcps.needs(name);
      process.stdout.write(remaining.length
        ? `Updated ${name}. Still missing: ${remaining.join(", ")}.\n`
        : `Configured ${name}. It is ready to use.\n`);
      if (flag(parsed.values, "test")) {
        const result = await manager.testMcp(name);
        if (!result.ok) fail(result.error ?? "MCP test failed");
        process.stdout.write(`Test passed: ${result.tools?.length ?? 0} tools available.\n`);
      }
      return;
    }
    if (action === "sign-in") {
      if (!name) fail("Usage: agens mcp sign-in <name> [--no-open]");
      const started = await manager.mcpOAuth.start(name);
      if (started.authorizationUrl && !flag(parsed.values, "no-open")) await openUrl(started.authorizationUrl);
      if (started.authorizationUrl) process.stdout.write(`Open this URL to sign in:\n${started.authorizationUrl}\n\n`);
      if (started.phase !== "waiting") {
        if (started.phase === "succeeded") {
          process.stdout.write(`Signed in to ${name}.\n`);
          return;
        }
        fail(started.message ?? `Sign-in ${started.phase}`);
      }
      process.stdout.write("Waiting for the browser callback...\n");
      const deadline = Date.now() + 10 * 60_000;
      while (Date.now() < deadline) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_500));
        const status = manager.mcpOAuth.status(started.flowId);
        if (!status) fail("Sign-in flow disappeared.");
        if (status.phase === "waiting") continue;
        if (status.phase === "succeeded") {
          process.stdout.write(`Signed in to ${name}.\n`);
          return;
        }
        fail(status.message ?? `Sign-in ${status.phase}`);
      }
      fail("Sign-in timed out after 10 minutes.");
    }
    if (action === "enable" || action === "disable") {
      if (!name) fail(`Usage: agens mcp ${action} <name>`);
      catalog.mcps.setEnabled(name, action === "enable");
      process.stdout.write(`${action === "enable" ? "Enabled" : "Disabled"} ${name}.\n`);
      return;
    }
    if (action === "test") {
      if (!name) fail("Usage: agens mcp test <name>");
      const result = await manager.testMcp(name);
      if (flag(parsed.values, "json")) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.ok) process.stdout.write(`Connected. ${result.tools?.length ?? 0} tools: ${result.tools?.join(", ") ?? ""}\n`);
      else fail(result.error ?? "MCP test failed");
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (action === "link" || action === "unlink") {
      const env = parsed.positionals[1] ?? "";
      const mcpName = parsed.positionals[2] ?? "";
      if (!env || !mcpName) fail(`Usage: agens mcp ${action} <environment> <name>`);
      if (action === "link") {
        catalog.linkMcp(env, mcpName);
        process.stdout.write(`Linked ${mcpName} to ${env}.\n`);
      } else {
        const changed = catalog.unlinkMcp(mcpName, env);
        process.stdout.write(changed.length ? `Unlinked ${mcpName} from ${env}.\n` : `${env} was not linked to ${mcpName}.\n`);
      }
      return;
    }
    if (action === "remove") {
      if (!name) fail("Usage: agens mcp remove <name>");
      if (!catalog.mcps.get(name)) fail(`MCP server "${name}" is not configured.`);
      const linked = catalog.removeMcp(name);
      process.stdout.write(`Removed ${name}.${linked.length ? ` Unlinked from: ${linked.join(", ")}.` : ""}\n`);
      return;
    }
    fail(`Unknown MCP command: ${action}. Run \`agens mcp help\`.`);
  });
}

async function cmdMcp(): Promise<void> {
  const manager = await SessionManager.create();
  const cloud = await CloudRuntime.create().catch(() => undefined);
  runMcpServer({ manager, version: VERSION, ...(cloud ? { cloud } : {}) });
}

export async function main(argv: string[]): Promise<void> {
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (value === "--home" && argv[index + 1]) {
      process.env.AGENS_HOME = argv[index + 1]!;
      argv.splice(index, 2);
      break;
    }
    if (value.startsWith("--home=")) {
      process.env.AGENS_HOME = value.slice("--home=".length);
      argv.splice(index, 1);
      break;
    }
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const command = argv[0];
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  const rest = argv.slice(1);
  if (command === "install") return cmdInstall(parse(rest, { name: { type: "string" }, remote: { type: "boolean" }, template: { type: "string" }, ref: { type: "string" }, pull: { type: "boolean" }, "no-pull": { type: "boolean" }, "no-prepare": { type: "boolean" } }));
  if (command === "list") return cmdList(parse(rest, { ids: { type: "boolean" } }));
  if (command === "search") return cmdSearch(parse(rest));
  if (command === "inspect") return cmdInspect(parse(rest));
  if (command === "root" || command === "allow-root") return cmdRoot(parse(rest, { enable: { type: "boolean" }, disable: { type: "boolean" } }));
  if (command === "start") return startEnvironment(parse(rest, START_OPTIONS), "start");
  if (command === "connect") return startEnvironment(parse(rest, START_OPTIONS), "connect");
  if (command === "ssh") return cmdSsh(parse(rest));
  if (command === "update-env") return cmdUpdateEnv(parse(rest, { replace: { type: "boolean" } }));
  if (command === "stop") return cmdStop(parse(rest));
  if (command === "status") return cmdStatus(parse(rest));
  if (command === "gpu") return cmdGpu(parse(rest, { "from-env": { type: "string" }, env: { type: "string" }, json: { type: "boolean" } }));
  if (command === "project") return cmdProject(parse(rest, { project: { type: "string" }, to: { type: "string" } }));
  if (command === "stage") return cmdStage(parse(rest, { message: { type: "string" } }));
  if (command === "run") return cmdRun(parse(rest));
  if (command === "loop") return cmdLoop(parse(rest, { json: { type: "boolean" } }));
  if (command === "previous") return cmdPrevious(parse(rest, { list: { type: "boolean" }, read: { type: "string" }, glob: { type: "string" }, grep: { type: "string" }, limit: { type: "string" } }));
  if (command === "open") return cmdOpen(parse(rest, { control: { type: "boolean" } }));
  if (command === "take") return cmdTake(parse(rest));
  if (command === "release") return cmdRelease(parse(rest, { lease: { type: "string" } }));
  if (command === "exec") return cmdExec(parse(rest), rest);
  if (command === "logs") {
    const parsed = parse(rest, LOG_OPTIONS);
    return cmdLogs(parsed, flag(parsed.values, "container"));
  }
  if (command === "skills") return cmdSkills(parse(rest));
  if (command === "workflows") return cmdWorkflows(parse(rest));
  if (command === "workflow") return cmdWorkflow(parse(rest));
  if (command === "skill") return cmdSkill(parse(rest));
  if (command === "remove") return cmdRemove(parse(rest, { "keep-image": { type: "boolean" }, "delete-persistent-storage": { type: "boolean" }, "keep-volume": { type: "boolean" }, "keep-workspace": { type: "boolean" }, image: { type: "string", multiple: true } }));
  if (command === "update") return cmdUpdate(parse(rest, UPDATE_OPTIONS), false);
  if (command === "check-updates") return cmdUpdate(parse(rest, UPDATE_OPTIONS), true);
  if (command === "app-update" || command === "self-update") return cmdAppUpdate(parse(rest, APP_UPDATE_OPTIONS));
  if (command === "home") return cmdHome(parse(rest, { move: { type: "boolean" }, "no-move": { type: "boolean" } }));
  if (command === "login") return cmdLogin(parse(rest, { url: { type: "string" } }));
  if (command === "logout") return cmdLogout();
  if (command === "whoami") return cmdWhoami(parse(rest, { url: { type: "string" } }));
  if (command === "credits") return cmdCredits(parse(rest));
  if (command === "usage") return cmdUsage(parse(rest, { from: { type: "string" }, to: { type: "string" } }));
  if (command === "ledger") return cmdLedger(parse(rest));
  if (command === "cloud") return cmdCloud(parse(rest, {
    class: { type: "string" }, region: { type: "string" }, storage: { type: "string" },
    wait: { type: "boolean" }, "purge-storage": { type: "boolean" },
  }), rest);
  if (command === "doctor") return cmdDoctor(parse(rest));
  if (command === "init") return cmdInit(parse(rest, { force: { type: "boolean" } }));
  if (command === "build") return cmdBuild(parse(rest, { tag: { type: "string" } }));
  if (command === "pack") return cmdPack(parse(rest, { out: { type: "string" } }));
  if (command === "agents") return cmdAgents(parse(rest, { write: { type: "boolean" }, project: { type: "string" } }));
  if (command === "serve") return cmdServe(parse(rest, { host: { type: "string" }, port: { type: "string" }, open: { type: "boolean" }, "no-update-sweep": { type: "boolean" } }));
  if (command === "ui") return cmdUi(parse(rest, { port: { type: "string" } }));
  if (command === "ui-manager") return cmdUiManager(parse(rest, { port: { type: "string" } }));
  if (command === "mcp") {
    const action = rest[0];
    const admin = new Set(["list", "configure", "sign-in", "enable", "disable", "test", "link", "unlink", "remove"]);
    if (action === "help" || rest.includes("--help") || rest.includes("-h")) {
      printMcpHelp();
      return;
    }
    if (action && admin.has(action)) {
      return cmdMcpAdmin(parse(rest, {
        env: { type: "string", multiple: true },
        header: { type: "string", multiple: true },
        test: { type: "boolean" },
        "no-open": { type: "boolean" },
      }));
    }
    return cmdMcp();
  }
  if (command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  fail(`Unknown command: ${command}\n\nRun \`agens --help\` for usage.`);
}

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
