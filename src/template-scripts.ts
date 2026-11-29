import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import type { AgentScript, ScriptRef } from "./types.js";

export function agentScripts(scripts: ScriptRef[], workspaceRoot: string): AgentScript[] {
  const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  return scripts.map((script) => ({
    name: script.name,
    location: script.location,
    path: posix.join(root || "/", script.location),
    ...(script.description ? { description: script.description } : {}),
  }));
}

export function scriptsBlock(scripts: AgentScript[]): string {
  if (!scripts.length) return "";
  return [
    "## Template scripts (always available)",
    "",
    "These template scripts are readable and executable, but not writable, in the environment; in staged projects they remain available in every stage. Use the exact paths shown; do not assume they are on PATH.",
    ...scripts.map((script) => `- ${script.name} — ${script.path}${script.description ? `: ${script.description}` : ""}`),
    "",
  ].join("\n");
}

/**
 * Copy declared template scripts into a host directory. Each start refreshes
 * the template copy, so a modified copy is not preserved across starts.
 */
export function copyScriptsToHost(sourceDir: string, targetRoot: string, scripts: ScriptRef[]): void {
  for (const script of scripts) {
    const source = resolve(sourceDir, script.location);
    const sourceInside = relative(sourceDir, source);
    if (!sourceInside || sourceInside.startsWith("..") || isAbsolute(sourceInside)) {
      throw new Error(`Script "${script.name}" must stay inside the template directory: ${script.location}`);
    }
    if (!existsSync(source)) {
      throw new Error(`Script "${script.name}" was not found at ${script.location}`);
    }
    const target = resolve(targetRoot, script.location);
    const targetInside = relative(targetRoot, target);
    if (!targetInside || targetInside.startsWith("..") || isAbsolute(targetInside)) {
      throw new Error(`Script "${script.name}" target must stay inside the workspace: ${script.location}`);
    }
    rmSync(target, { recursive: true, force: true });
    mkdirSync(dirname(target), { recursive: true, mode: 0o777 });
    cpSync(source, target, { recursive: true, force: true });
  }
}

function makeTreeWritable(path: string): void {
  if (!existsSync(path)) return;
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return;
  try {
    chmodSync(path, info.isDirectory() ? 0o755 : 0o644);
  } catch {
    // Best effort on platforms that do not model POSIX permissions.
  }
  if (!info.isDirectory()) return;
  for (const entry of readdirSync(path)) makeTreeWritable(join(path, entry));
}

function makeTreeReadOnly(path: string): void {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    for (const entry of readdirSync(path)) makeTreeReadOnly(join(path, entry));
    // Directories stay owner-writable on the host so agens can refresh and
    // remove the staging tree. Only the files are mounted read + execute.
    try {
      chmodSync(path, 0o755);
    } catch {
      // Best effort on platforms that do not model POSIX permissions.
    }
    return;
  }
  if (info.isFile()) {
    try {
      chmodSync(path, 0o555);
    } catch {
      // Best effort on platforms that do not model POSIX permissions.
    }
  }
}

/**
 * Copy user-defined scripts into a agens-owned staging directory and make them
 * read + execute. The staging files are mounted into the environment so the agent
 * can run them but cannot write to the originals.
 */
export function stageTemplateScripts(sourceDir: string, targetRoot: string, scripts: ScriptRef[]): void {
  makeTreeWritable(targetRoot);
  rmSync(targetRoot, { recursive: true, force: true });
  mkdirSync(targetRoot, { recursive: true, mode: 0o755 });
  for (const script of scripts) {
    const source = resolve(sourceDir, script.location);
    const sourceInside = relative(sourceDir, source);
    if (!sourceInside || sourceInside.startsWith("..") || isAbsolute(sourceInside)) {
      throw new Error(`Script "${script.name}" must stay inside the template directory: ${script.location}`);
    }
    if (!existsSync(source)) {
      throw new Error(`Script "${script.name}" was not found at ${script.location}`);
    }
    const target = resolve(targetRoot, script.location);
    const targetInside = relative(targetRoot, target);
    if (!targetInside || targetInside.startsWith("..") || isAbsolute(targetInside)) {
      throw new Error(`Script "${script.name}" target must stay inside the workspace: ${script.location}`);
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
    cpSync(source, target, { recursive: true, force: true });
  }
  makeTreeReadOnly(targetRoot);
}

/**
 * Read + execute file mounts for user-defined scripts. Directory entries are
 * expanded to their files, leaving the parent directories writable for normal
 * workspace use.
 */
export function scriptMounts(
  sourceRoot: string,
  workspaceRoot: string,
  scripts: Array<Pick<ScriptRef, "location">>,
): Array<{ source: string; target: string; readonly: true }> {
  const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const files = new Set<string>();
  const collect = (path: string): void => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      for (const entry of readdirSync(path)) collect(join(path, entry));
      return;
    }
    if (info.isFile()) files.add(path);
  };
  for (const script of scripts) {
    const source = resolve(sourceRoot, script.location);
    const sourceInside = relative(sourceRoot, source);
    if (!sourceInside || sourceInside.startsWith("..") || isAbsolute(sourceInside)) {
      throw new Error(`Script location must stay inside the scripts directory: ${script.location}`);
    }
    if (!existsSync(source)) throw new Error(`Script location does not exist: ${script.location}`);
    collect(source);
  }
  return [...files]
    .sort()
    .map((source) => {
      const relativePath = relative(sourceRoot, source).split("\\").join("/");
      const target = posix.join(root || "/", relativePath);
      return { source, target, readonly: true as const };
    });
}



export function scriptContainerTarget(script: ScriptRef, workspacePath: string): string {
  return posix.join(workspacePath.replace(/\/+$/, "") || "/", script.location);
}

export function scriptSourcePath(sourceDir: string, script: ScriptRef): string {
  return join(sourceDir, script.location);
}
