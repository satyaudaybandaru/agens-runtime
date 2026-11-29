import { posix } from "node:path";

import type { DockerRuntime } from "./docker.js";
import type { Manifest, ToolResult } from "../types.js";
import { shellQuote } from "../util/command.js";
import { withVisibleText } from "../util/tool-result.js";
import { randomId } from "../util/ids.js";
import {
  applyHunks,
  cleanPatchPath,
  closestLines,
  matchesGlob,
  modeFrom,
  modeText,
  parsePatch,
  simpleDiff,
} from "./files.js";

const MAX_EDIT_BYTES = 2 * 1024 * 1024;
const MAX_WALK = 20_000;
const MAX_GREP = 500;

export interface ContainerFileOptions {
  user?: string;
  /** Base directory for relative paths, for example the current project stage. */
  workdir?: string;
}

interface WalkEntry {
  path: string;
  type: "file" | "directory";
  size: number;
  mtimeMs: number;
}

interface WatchEntry {
  mtimeMs: number;
  size: number;
}

const watchers = new Map<string, Map<string, WatchEntry>>();

function textResult(text: string, structured?: unknown): ToolResult {
  const visible = structured === undefined ? undefined : withVisibleText(structured, text);
  return { content: [{ type: "text", text }], ...(visible === undefined ? {} : { structuredContent: visible }) };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function pathFor(manifest: Manifest, requested: string, base?: string): string {
  const workspace = manifest.spec.workspace.path;
  const raw = requested.trim();
  if (!raw) throw new Error("path is required");
  const candidate = raw.startsWith("/") ? posix.normalize(raw) : posix.normalize(posix.join(base ?? workspace, raw));
  if (manifest.spec.permissions.filesystem === "full") return candidate;
  if (candidate !== workspace && !candidate.startsWith(`${workspace}/`)) {
    throw new Error(`path escapes the environment workspace (${workspace}): ${requested}`);
  }
  return candidate;
}

async function readText(docker: DockerRuntime, container: string, path: string, options: ContainerFileOptions): Promise<string> {
  const result = await docker.execShell(container, `base64 ${shellQuote(path)}`, {
    timeoutMs: 30_000,
    user: options.user,
  });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `Could not read ${path}`);
  const data = Buffer.from(result.stdout.replace(/\s+/g, ""), "base64");
  if (data.length > MAX_EDIT_BYTES) throw new Error(`${path} is too large to edit through the container (${data.length} bytes; limit ${MAX_EDIT_BYTES})`);
  return data.toString("utf8");
}

async function writeText(
  docker: DockerRuntime,
  container: string,
  path: string,
  content: string,
  options: ContainerFileOptions,
): Promise<void> {
  const dir = posix.dirname(path);
  const result = await docker.execShell(
    container,
    `mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(path)}`,
    { input: content, timeoutMs: 30_000, user: options.user },
  );
  if (result.code !== 0) throw new Error(result.stderr.trim() || `Could not write ${path}`);
}

async function fileExists(docker: DockerRuntime, container: string, path: string, options: ContainerFileOptions): Promise<boolean> {
  const result = await docker.execShell(container, `test -e ${shellQuote(path)}`, { timeoutMs: 15_000, user: options.user });
  return result.code === 0;
}

async function sha256File(docker: DockerRuntime, container: string, path: string, options: ContainerFileOptions): Promise<string> {
  const result = await docker.execShell(container, `sha256sum ${shellQuote(path)} | cut -d' ' -f1`, {
    timeoutMs: 30_000,
    user: options.user,
  });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `Could not hash ${path}`);
  return result.stdout.trim();
}

async function walk(
  docker: DockerRuntime,
  container: string,
  root: string,
  options: ContainerFileOptions & { hidden?: boolean; limit?: number },
): Promise<{ entries: WalkEntry[]; truncated: boolean }> {
  const limit = options.limit ?? MAX_WALK;
  const result = await docker.execShell(
    container,
    `cd ${shellQuote(root)} && find . -mindepth 1 \\( -name node_modules -o -name .git \\) -prune -o -printf '%y\\t%P\\t%s\\t%T@\\n' 2>/dev/null`,
    { timeoutMs: 60_000, user: options.user },
  );
  if (result.code !== 0) throw new Error(result.stderr.trim() || `Could not walk ${root}`);
  const entries: WalkEntry[] = [];
  let truncated = false;
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const [kind, rel, size, mtime] = line.split("\t");
    if (!kind || !rel) continue;
    if (options.hidden !== true && rel.split("/").some((part) => part.startsWith("."))) continue;
    if (kind !== "f" && kind !== "d") continue;
    entries.push({
      path: rel,
      type: kind === "d" ? "directory" : "file",
      size: kind === "d" ? 0 : Number(size) || 0,
      mtimeMs: Math.round((Number(mtime) || 0) * 1000),
    });
    if (entries.length >= limit) {
      truncated = true;
      break;
    }
  }
  return { entries, truncated };
}

export async function editContainerFile(
  docker: DockerRuntime,
  container: string,
  manifest: Manifest,
  args: Record<string, unknown>,
  options: ContainerFileOptions,
): Promise<ToolResult> {
  let path: string;
  try {
    path = pathFor(manifest, String(args.path ?? ""));
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  let before: string;
  try {
    before = await readText(docker, container, path, options);
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const expected = typeof args.expectedSha256 === "string" ? args.expectedSha256.trim().toLowerCase() : "";
  if (expected) {
    const actual = await sha256File(docker, container, path, options);
    if (actual !== expected) return errorResult(`sha256 mismatch for ${path}: expected ${expected}, found ${actual}`);
  }
  const oldString = typeof args.oldString === "string" ? args.oldString : "";
  const newString = typeof args.newString === "string" ? args.newString : "";
  if (!oldString) return errorResult("oldString is required");
  if (oldString === newString) return errorResult("oldString and newString must differ");
  let count = 0;
  let position = 0;
  while ((position = before.indexOf(oldString, position)) !== -1) {
    count += 1;
    position += oldString.length;
  }
  if (count === 0) return errorResult(`oldString was not found in ${path}.${closestLines(before, oldString)}`);
  const replaceAll = args.replaceAll === true;
  if (count > 1 && !replaceAll) return errorResult(`oldString occurs ${count} times in ${path}; pass replaceAll: true or make it unique.`);
  const after = replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, newString);
  const diff = simpleDiff(path, before, after);
  const beforeSha = await sha256File(docker, container, path, options);
  const afterSha = (await import("node:crypto")).createHash("sha256").update(after).digest("hex");
  if (args.dryRun === true) {
    return textResult(`Dry run: ${count} replacement(s) in ${path}.`, {
      path,
      replacements: count,
      diff: diff.diff,
      additions: diff.additions,
      deletions: diff.deletions,
      beforeSha256: beforeSha,
      afterSha256: afterSha,
      dryRun: true,
    });
  }
  try {
    await writeText(docker, container, path, after, options);
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  return textResult(`Edited ${path}: ${count} replacement(s), +${diff.additions}/-${diff.deletions} lines.\n${diff.diff}`, {
    path,
    replacements: count,
    additions: diff.additions,
    deletions: diff.deletions,
    diff: diff.diff,
    beforeSha256: beforeSha,
    afterSha256: afterSha,
  });
}

export async function applyPatchContainer(
  docker: DockerRuntime,
  container: string,
  manifest: Manifest,
  args: Record<string, unknown>,
  options: ContainerFileOptions,
): Promise<ToolResult> {
  const patch = typeof args.patch === "string" ? args.patch : "";
  if (!patch.trim()) return errorResult("patch is required");
  if (Buffer.byteLength(patch) > 4 * 1024 * 1024) return errorResult("patch exceeds 4 MB");
  let files;
  try {
    files = parsePatch(patch);
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  if (!files.length) return errorResult("patch contains no file sections");
  const prepared: Array<{ path: string; before: string; after: string; type: "add" | "update" | "delete" }> = [];
  for (const file of files) {
    const oldPath = cleanPatchPath(file.oldPath);
    const newPath = cleanPatchPath(file.newPath);
    const targetPath = newPath || oldPath;
    if (!targetPath) return errorResult("patch has neither an old nor a new path");
    let path: string;
    try {
      path = pathFor(manifest, targetPath);
    } catch (cause) {
      return errorResult(cause instanceof Error ? cause.message : String(cause));
    }
    const exists = await fileExists(docker, container, path, options);
    const type = oldPath === "" ? "add" : newPath === "" ? "delete" : "update";
    if (type === "add" && exists) return errorResult(`patch adds ${targetPath}, but it already exists`);
    if (type !== "add" && !exists) return errorResult(`patch updates ${targetPath}, but it does not exist`);
    let before = "";
    if (exists) {
      try {
        before = await readText(docker, container, path, options);
      } catch (cause) {
        return errorResult(cause instanceof Error ? cause.message : String(cause));
      }
    }
    const after = type === "delete" ? "" : applyHunks(targetPath, before, file.hunks);
    prepared.push({ path, before, after, type });
  }
  const applied = prepared.map((item) => ({ type: item.type, path: item.path }));
  const diffs = prepared.map((item) => ({ path: item.path, ...simpleDiff(item.path, item.before, item.after) }));
  if (args.dryRun === true) {
    return textResult(
      `Dry run: ${prepared.length} file(s) would change.\n${diffs.map((item) => item.diff).join("\n")}`,
      { applied, files: diffs, dryRun: true },
    );
  }
  const written: typeof prepared = [];
  try {
    for (const item of prepared) {
      if (item.type === "delete") {
        const result = await docker.execShell(container, `rm -f ${shellQuote(item.path)}`, { timeoutMs: 30_000, user: options.user });
        if (result.code !== 0) throw new Error(result.stderr.trim() || `Could not remove ${item.path}`);
      } else {
        await writeText(docker, container, item.path, item.after, options);
      }
      written.push(item);
    }
  } catch (cause) {
    for (const item of written.reverse()) {
      try {
        if (item.type === "add") {
          await docker.execShell(container, `rm -f ${shellQuote(item.path)}`, { timeoutMs: 30_000, user: options.user });
        } else {
          await writeText(docker, container, item.path, item.before, options);
        }
      } catch {
        // Best effort rollback.
      }
    }
    return errorResult(`patch failed while writing ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  return textResult(
    `Applied patch to ${prepared.length} file(s).\n${diffs.map((item) => item.diff).join("\n")}`,
    { applied, files: diffs },
  );
}

export async function globContainer(
  docker: DockerRuntime,
  container: string,
  manifest: Manifest,
  args: Record<string, unknown>,
  options: ContainerFileOptions,
): Promise<ToolResult> {
  const pattern = String(args.pattern ?? "").trim();
  if (!pattern) return errorResult("pattern is required");
  let searched: string;
  try {
    searched = pathFor(manifest, typeof args.path === "string" && args.path.trim() ? args.path : ".", options.workdir);
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const limit = typeof args.limit === "number" ? Math.min(Math.max(Math.floor(args.limit), 1), 1000) : 200;
  try {
    const { entries, truncated } = await walk(docker, container, searched, {
      ...options,
      hidden: args.hidden === true,
      limit: MAX_WALK,
    });
    const matches = entries.filter((entry) => matchesGlob(pattern, entry.path)).slice(0, limit);
    const files = matches.map((entry) => ({
      path: entry.type === "directory" ? `${entry.path}/` : entry.path,
      type: entry.type,
      size: entry.size,
    }));
    return textResult(
      files.length
        ? files.map((file) => file.path).join("\n") + (truncated || matches.length >= limit ? "\n(results truncated)" : "")
        : "No files found",
      { files, truncated: truncated || matches.length >= limit },
    );
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
}

export async function grepContainer(
  docker: DockerRuntime,
  container: string,
  manifest: Manifest,
  args: Record<string, unknown>,
  options: ContainerFileOptions,
): Promise<ToolResult> {
  const pattern = String(args.pattern ?? "");
  if (!pattern) return errorResult("pattern is required");
  let searched: string;
  try {
    searched = pathFor(manifest, typeof args.path === "string" && args.path.trim() ? args.path : ".");
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const literal = args.literal === true;
  const caseSensitive = args.caseSensitive !== false;
  const include = typeof args.include === "string" && args.include.trim() ? args.include.trim() : "";
  const limit = typeof args.limit === "number" ? Math.min(Math.max(Math.floor(args.limit), 1), MAX_GREP) : 100;
  const flags = [literal ? "-F" : "-E", "-RIn", caseSensitive ? "" : "-i", `--max-count=${limit}`].filter(Boolean).join(" ");
  const includeArg = include ? `--include=${shellQuote(include)} ` : "";
  const result = await docker.execShell(
    container,
    `cd ${shellQuote(searched)} && grep ${flags} ${includeArg}--exclude-dir=node_modules --exclude-dir=.git -- ${shellQuote(pattern)} . 2>/dev/null | head -n ${limit}`,
    { timeoutMs: 60_000, user: options.user },
  );
  if (result.code !== 0 && result.stdout.trim() === "") return textResult("No matches found", { matches: [], truncated: false });
  const matches = result.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(0, limit)
    .map((line) => {
      const match = /^\.\/(.*?):(\d+):(.*)$/.exec(line);
      return match ? { path: match[1]!, line: Number(match[2]), text: match[3]!.slice(0, 500) } : null;
    })
    .filter((match): match is { path: string; line: number; text: string } => Boolean(match));
  return textResult(
    matches.length ? [`Found ${matches.length} match(es)`, ...matches.map((match) => `${match.path}:${match.line}: ${match.text}`)].join("\n") : "No matches found",
    { matches, truncated: matches.length >= limit },
  );
}

export async function hashContainer(
  docker: DockerRuntime,
  container: string,
  manifest: Manifest,
  args: Record<string, unknown>,
  options: ContainerFileOptions,
): Promise<ToolResult> {
  let path: string;
  try {
    path = pathFor(manifest, String(args.path ?? ""));
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const type = await docker.execShell(container, `if [ -f ${shellQuote(path)} ]; then echo file; elif [ -d ${shellQuote(path)} ]; then echo dir; else echo other; fi`, {
    timeoutMs: 15_000,
    user: options.user,
  });
  const kind = type.stdout.trim();
  if (kind === "file") {
    try {
      const digest = await sha256File(docker, container, path, options);
      const size = await docker.execShell(container, `stat -c %s ${shellQuote(path)}`, { timeoutMs: 15_000, user: options.user });
      return textResult(`sha256 ${digest}  ${path}`, { path, sha256: digest, bytes: Number(size.stdout.trim()) || 0 });
    } catch (cause) {
      return errorResult(cause instanceof Error ? cause.message : String(cause));
    }
  }
  if (kind !== "dir") return errorResult(`Cannot hash ${path}`);
  const command = [
    `cd ${shellQuote(path)}`,
    "find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1",
    "find . -type f -printf '%s\\n' | awk '{s+=$1;n++} END {print n+0, s+0}'",
  ].join(" && ");
  const result = await docker.execShell(container, command, { timeoutMs: 120_000, user: options.user });
  if (result.code !== 0) return errorResult(result.stderr.trim() || `Could not hash ${path}`);
  const [digest = "", counts = "0 0"] = result.stdout.trim().split("\n");
  const [files = "0", bytes = "0"] = counts.split(" ");
  return textResult(`sha256 ${digest}  ${path} (${files} files, ${bytes} bytes)`, {
    path,
    sha256: digest,
    files: Number(files) || 0,
    bytes: Number(bytes) || 0,
  });
}

export async function transferContainerPath(
  docker: DockerRuntime,
  container: string,
  manifest: Manifest,
  args: Record<string, unknown>,
  options: ContainerFileOptions,
  action: "move" | "copy",
): Promise<ToolResult> {
  let source: string;
  let target: string;
  try {
    source = pathFor(manifest, String(args.source ?? ""));
    target = pathFor(manifest, String(args.target ?? ""));
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  if (source === manifest.spec.workspace.path || target === manifest.spec.workspace.path) {
    return errorResult("refusing to move or copy the workspace root");
  }
  const sourceExists = await fileExists(docker, container, source, options);
  if (!sourceExists) return errorResult(`source does not exist: ${source}`);
  const targetExists = await fileExists(docker, container, target, options);
  if (targetExists && args.overwrite !== true) return errorResult(`target already exists: ${target}`);
  if (targetExists && action === "move") return errorResult(`target already exists: ${target}`);
  const recursive = args.recursive !== false;
  const sourceType = await docker.execShell(container, `if [ -d ${shellQuote(source)} ]; then echo dir; else echo file; fi`, { timeoutMs: 15_000, user: options.user });
  if (sourceType.stdout.trim() === "dir" && !recursive) return errorResult("source is a directory; pass recursive: true");
  const parent = posix.dirname(target);
  const command = [
    `mkdir -p ${shellQuote(parent)}`,
    targetExists ? `rm -rf ${shellQuote(target)}` : "",
    action === "move" ? `mv ${shellQuote(source)} ${shellQuote(target)}` : `cp -a ${shellQuote(source)} ${shellQuote(target)}`,
  ].filter(Boolean).join(" && ");
  const result = await docker.execShell(container, command, { timeoutMs: 120_000, user: options.user });
  if (result.code !== 0) return errorResult(result.stderr.trim() || `Could not ${action} ${source}`);
  return textResult(`${action === "move" ? "Moved" : "Copied"} ${source} to ${target}.`, { action, source, target });
}

export async function chmodContainer(
  docker: DockerRuntime,
  container: string,
  manifest: Manifest,
  args: Record<string, unknown>,
  options: ContainerFileOptions,
): Promise<ToolResult> {
  let path: string;
  try {
    path = pathFor(manifest, String(args.path ?? ""));
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const parsed = modeFrom(args.mode);
  if (parsed === undefined) return errorResult("mode must be a three or four digit octal value such as 755 or 0644");
  if ((parsed & 0o7000) !== 0) return errorResult("setuid, setgid, and sticky bits are not allowed");
  const result = await docker.execShell(container, `if [ -L ${shellQuote(path)} ]; then exit 2; fi; chmod ${modeText(parsed)} ${shellQuote(path)}`, {
    timeoutMs: 15_000,
    user: options.user,
  });
  if (result.code === 2) return errorResult(`Refusing to chmod a symbolic link: ${path}`);
  if (result.code !== 0) return errorResult(result.stderr.trim() || `Could not chmod ${path}`);
  return textResult(`Set mode ${modeText(parsed)} on ${path}.`, { path, mode: modeText(parsed) });
}

export async function watchContainer(
  docker: DockerRuntime,
  container: string,
  manifest: Manifest,
  args: Record<string, unknown>,
  options: ContainerFileOptions,
): Promise<ToolResult> {
  let searched: string;
  try {
    searched = pathFor(manifest, typeof args.path === "string" && args.path.trim() ? args.path : ".");
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const cursor = typeof args.cursor === "string" ? args.cursor.trim() : "";
  let entries: WalkEntry[];
  try {
    const walked = await walk(docker, container, searched, { ...options, hidden: true, limit: MAX_WALK });
    entries = walked.entries;
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const next = new Map<string, WatchEntry>();
  for (const entry of entries) {
    if (entry.type === "file") next.set(entry.path, { mtimeMs: entry.mtimeMs, size: entry.size });
  }
  if (!cursor) {
    const id = randomId("watch");
    watchers.set(id, next);
    while (watchers.size > 100) {
      const oldest = watchers.keys().next().value;
      if (oldest === undefined) break;
      watchers.delete(oldest);
    }
    return textResult(`Watching ${searched}. Call again with cursor ${id} to get changes.`, {
      cursor: id,
      changes: [],
      baseline: true,
      tracked: next.size,
    });
  }
  const previous = watchers.get(cursor);
  if (!previous) return errorResult(`Unknown watch cursor ${cursor}; call shell.watch without a cursor to start again`);
  const changes: Array<{ path: string; type: "added" | "modified" | "removed"; size?: number; mtimeMs?: number }> = [];
  for (const [path, entry] of next) {
    const before = previous.get(path);
    if (!before) changes.push({ path, type: "added", size: entry.size, mtimeMs: entry.mtimeMs });
    else if (before.mtimeMs !== entry.mtimeMs || before.size !== entry.size) {
      changes.push({ path, type: "modified", size: entry.size, mtimeMs: entry.mtimeMs });
    }
  }
  for (const path of previous.keys()) if (!next.has(path)) changes.push({ path, type: "removed" });
  watchers.set(cursor, next);
  const text = changes.length ? changes.map((change) => `${change.type} ${change.path}`).join("\n") : "No changes since the last poll.";
  return textResult(text, { cursor, changes, baseline: false, tracked: next.size });
}
