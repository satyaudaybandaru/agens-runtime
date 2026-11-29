import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, posix, relative } from "node:path";

import type { DockerRuntime } from "./docker.js";
import type { Manifest, ToolResult } from "../types.js";
import { randomId } from "../util/ids.js";
import { shellQuote } from "../util/command.js";
import { withVisibleText } from "../util/tool-result.js";

const MAX_READ = 512 * 1024;
const MAX_READ_LIMIT = 8 * 1024 * 1024;
const MAX_WRITE = 8 * 1024 * 1024;
const MAX_PATCH = 4 * 1024 * 1024;
const MAX_TEXT_LINES = 2000;
const MAX_HASH_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_WALK = 20_000;
const IGNORED = new Set(["node_modules", ".git"]);
const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export interface HostWorkspace {
  /** Host directory that is bind-mounted at containerRoot. */
  root: string;
  /** Container path of the workspace, for example /workspace. */
  containerRoot: string;
}

export interface FileToolOptions {
  allowRoot: boolean;
}

interface WatchEntry {
  mtimeMs: number;
  size: number;
}

interface WatchState {
  root: string;
  path: string;
  entries: Map<string, WatchEntry>;
}

const watchers = new Map<string, WatchState>();

function textResult(text: string, structured?: unknown): ToolResult {
  const visible = structured === undefined ? undefined : withVisibleText(structured, text);
  return { content: [{ type: "text", text }], ...(visible === undefined ? {} : { structuredContent: visible }) };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return hash.digest("hex");
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

export function modeFrom(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^[0-7]{3,4}$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 8);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function modeText(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function containerPath(workspace: HostWorkspace, requested: string): string {
  const raw = requested.trim();
  if (!raw) throw new Error("path is required");
  const candidate = raw.startsWith("/")
    ? posix.normalize(raw)
    : posix.normalize(posix.join(workspace.containerRoot, raw));
  if (candidate !== workspace.containerRoot && !candidate.startsWith(`${workspace.containerRoot}/`)) {
    throw new Error(`path escapes the environment workspace (${workspace.containerRoot}): ${requested}`);
  }
  return candidate;
}

async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

/**
 * Maps a container path to the bind-mounted host path and resolves symlinks.
 * For a new file the nearest existing parent is checked, then missing
 * directories are created with lstat checks so a symlink cannot redirect the
 * write outside the workspace.
 */
async function resolveHost(
  workspace: HostWorkspace,
  requested: string,
  options: { createParents?: boolean; followFinalSymlink?: boolean } = {},
): Promise<{ containerPath: string; hostPath: string }> {
  const cp = containerPath(workspace, requested);
  const suffix = cp === workspace.containerRoot ? "" : cp.slice(workspace.containerRoot.length + 1);
  const target = suffix ? join(workspace.root, ...suffix.split("/")) : workspace.root;
  if (!isInside(workspace.root, target)) {
    throw new Error(`path escapes the environment workspace (${workspace.containerRoot}): ${requested}`);
  }

  const rootReal = await realpath(workspace.root);
  let hostPath: string;
  try {
    hostPath = await realpath(target);
  } catch (cause) {
    if (!options.createParents) {
      throw new Error(`no such file or directory: ${cp}`);
    }
    const missing: string[] = [];
    let parent = dirname(target);
    let parentReal: string | undefined;
    while (true) {
      try {
        parentReal = await realpath(parent);
        break;
      } catch {
        const parentName = basename(parent);
        const next = dirname(parent);
        if (next === parent) break;
        missing.unshift(parentName);
        parent = next;
      }
    }
    if (!parentReal || !isInside(rootReal, parentReal)) {
      throw new Error(`path escapes the environment workspace (${workspace.containerRoot}): ${requested}`);
    }
    parent = parentReal;
    for (const part of missing) {
      parent = join(parent, part);
      await mkdir(parent, { mode: 0o700 });
      const info = await lstat(parent);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new Error(`path is not a directory: ${part}`);
      }
    }
    hostPath = join(parent, basename(target));
    const existing = await lstat(hostPath).catch(() => null);
    if (existing?.isSymbolicLink()) {
      throw new Error(`refusing to write through a symbolic link: ${cp}`);
    }
  }

  if (!isInside(rootReal, hostPath)) {
    throw new Error(`path escapes the environment workspace (${workspace.containerRoot}): ${requested}`);
  }
  if (!options.followFinalSymlink) {
    const info = await lstat(hostPath).catch(() => null);
    if (info?.isSymbolicLink()) {
      const real = await realpath(hostPath);
      if (!isInside(rootReal, real)) {
        throw new Error(`path escapes the environment workspace (${workspace.containerRoot}): ${requested}`);
      }
      hostPath = real;
    }
  }
  return { containerPath: cp, hostPath };
}

function lineWindow(content: string, offsetValue: unknown, limitValue: unknown): {
  text: string;
  start: number;
  total: number;
  truncated: boolean;
  nextOffset?: number;
} {
  const lines = content.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const total = lines.length;
  const limit = clamp(limitValue, 1, MAX_TEXT_LINES, MAX_TEXT_LINES);
  let start = clamp(offsetValue, 1, Number.MAX_SAFE_INTEGER, 1);
  if (start > total && total > 0) start = Math.max(1, total - limit + 1);
  const selected = lines.slice(start - 1, start - 1 + limit);
  const truncated = start - 1 + selected.length < total;
  const numbered = selected.map((line, index) => `${start + index}: ${line}`).join("\n");
  return {
    text: `Read ${total === 0 ? "0 lines" : `lines ${start}-${start + Math.max(selected.length - 1, 0)} of ${total}`}\n${numbered}`,
    start,
    total,
    truncated,
    ...(truncated ? { nextOffset: start + selected.length } : {}),
  };
}

export function simpleDiff(path: string, before: string, after: string): { diff: string; additions: number; deletions: number } {
  if (before === after) return { diff: "", additions: 0, deletions: 0 };
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  if (oldLines.length > 3000 || newLines.length > 3000) {
    return {
      diff: `--- ${path}\n+++ ${path}\n@@ large file changed @@\n- ${oldLines.length} lines\n+ ${newLines.length} lines\n`,
      additions: newLines.length,
      deletions: oldLines.length,
    };
  }
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) suffix++;
  const context = 3;
  const from = Math.max(0, prefix - context);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + context);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + context);
  const body: string[] = [];
  for (let index = from; index < prefix; index++) body.push(` ${oldLines[index] ?? ""}`);
  for (let index = prefix; index < oldLines.length - suffix; index++) body.push(`-${oldLines[index] ?? ""}`);
  for (let index = prefix; index < newLines.length - suffix; index++) body.push(`+${newLines[index] ?? ""}`);
  for (let index = Math.max(prefix, oldLines.length - suffix); index < oldEnd; index++) body.push(` ${oldLines[index] ?? ""}`);
  return {
    diff: `--- a/${path}\n+++ b/${path}\n@@ -${from + 1},${oldEnd - from} +${from + 1},${newEnd - from} @@\n${body.join("\n")}\n`,
    additions: Math.max(0, newLines.length - prefix - suffix),
    deletions: Math.max(0, oldLines.length - prefix - suffix),
  };
}

async function writeAtomic(path: string, content: string, mode?: number): Promise<void> {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.agens-${randomUUID()}`);
  const handle = await open(temporary, "w", mode ?? 0o644);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (mode !== undefined) await chmod(temporary, mode);
  await rename(temporary, path);
}

async function readText(path: string): Promise<string> {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error(`${path} is not a file`);
  if (info.size > MAX_WRITE) throw new Error(`file is too large to edit (${info.size} bytes; limit ${MAX_WRITE})`);
  return readFile(path, "utf8");
}

export function closestLines(content: string, needle: string): string {
  const first = needle.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
  if (!first) return "";
  const lines = content.split("\n");
  const matches: string[] = [];
  for (let index = 0; index < lines.length && matches.length < 5; index++) {
    if (lines[index]?.includes(first)) matches.push(`${index + 1}: ${lines[index]}`);
  }
  return matches.length ? `\nClosest lines:\n${matches.join("\n")}` : "";
}

export async function readFileTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const { containerPath: path, hostPath } = await resolveHost(workspace, String(args.path ?? ""));
  const info = await lstat(hostPath);
  if (info.isDirectory()) {
    const entries = await readdir(hostPath, { withFileTypes: true });
    const limit = clamp(args.limit, 1, 1000, 500);
    const lines = entries
      .slice(0, limit)
      .sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || left.name.localeCompare(right.name))
      .map((entry) => `${entry.isDirectory() ? "[dir]" : "[file]"} ${entry.name}`);
    const truncated = entries.length > limit;
    return textResult(
      `${truncated ? `Directory ${path} (first ${limit} of ${entries.length} entries)` : `Directory ${path}`}\n${lines.join("\n") || "(empty)"}`,
      { path, type: "directory", entries: entries.length, truncated },
    );
  }
  if (!info.isFile()) return errorResult(`Not a regular file: ${path}`);

  const maxBytes = clamp(args.maxBytes, 1, MAX_READ_LIMIT, MAX_READ);
  const mime = IMAGE_MIME[extname(path).toLowerCase()];
  if (mime && info.size > MAX_IMAGE_BYTES) {
    return errorResult(`Image ${path} is too large to return (${info.size} bytes; limit ${MAX_IMAGE_BYTES})`);
  }
  const readLimit = mime ? info.size : maxBytes;
  const handle = await open(hostPath, "r");
  const buffer = Buffer.alloc(Math.min(info.size, readLimit));
  try {
    await handle.read(buffer, 0, buffer.length, 0);
  } finally {
    await handle.close();
  }
  const digest = info.size <= MAX_HASH_BYTES ? await hashFile(hostPath) : undefined;
  const binary = buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0);

  if (mime && !binary) {
    return {
      content: [
        { type: "text", text: `Read image ${path} (${info.size} bytes, ${sha256(buffer)}).` },
        { type: "image", data: buffer.toString("base64"), mimeType: mime },
      ],
      structuredContent: { path, type: "image", bytes: info.size, mimeType: mime, sha256: digest },
    };
  }
  if (binary) {
    return textResult(
      `Binary file ${path} (${info.size} bytes${digest ? `, sha256 ${digest}` : ""}). Use shell.exec with a tool that understands it.`,
      { path, type: "binary", bytes: info.size, sha256: digest, truncated: info.size > maxBytes },
    );
  }

  const content = buffer.toString("utf8");
  const window = lineWindow(content, args.offset, args.limit);
  const truncated = window.truncated || info.size > maxBytes;
  const text = `${window.text}${truncated ? `\n[Output truncated. Continue reading with offset: ${window.nextOffset ?? window.total + 1}]` : ""}`;
  return textResult(text, {
    path,
    type: "text",
    bytes: info.size,
    sha256: digest,
    truncated,
    ...(window.nextOffset !== undefined ? { nextOffset: window.nextOffset } : {}),
    totalLines: window.total,
    mimeType: "text/plain",
  });
}

export async function writeFileTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const content = typeof args.content === "string" ? args.content : "";
  if (Buffer.byteLength(content) > MAX_WRITE) return errorResult(`content exceeds ${MAX_WRITE} bytes`);
  const pathArg = String(args.path ?? "");
  const { containerPath: path, hostPath } = await resolveHost(workspace, pathArg, { createParents: true });
  const existing = await lstat(hostPath).catch(() => null);
  if (existing?.isSymbolicLink()) return errorResult(`Refusing to write through a symbolic link: ${path}`);
  const append = args.append === true;
  const overwrite = args.overwrite !== false;
  if (existing && !overwrite && !append) return errorResult(`File already exists: ${path} (pass overwrite: true)`);
  if (!existing && append) return errorResult(`Cannot append to a file that does not exist: ${path}`);

  const expected = typeof args.expectedSha256 === "string" ? args.expectedSha256.trim().toLowerCase() : "";
  if (expected) {
    if (!existing) return errorResult(`expectedSha256 was provided but ${path} does not exist`);
    const actual = await hashFile(hostPath);
    if (actual !== expected) {
      return errorResult(`sha256 mismatch for ${path}: expected ${expected}, found ${actual}`);
    }
  }

  const finalContent = append ? `${await readText(hostPath)}${content}` : content;
  const mode = modeFrom(args.mode) ?? (existing ? (existing.mode & 0o777) : 0o644);
  await writeAtomic(hostPath, finalContent, mode);
  const digest = sha256(Buffer.from(finalContent));
  return textResult(
    `${existing ? "Wrote" : "Created"} ${path} (${Buffer.byteLength(finalContent)} bytes, sha256 ${digest}).`,
    { path, bytes: Buffer.byteLength(finalContent), sha256: digest, existed: Boolean(existing), mode: modeText(mode) },
  );
}

export async function editFileTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const { containerPath: path, hostPath } = await resolveHost(workspace, String(args.path ?? ""));
  const before = await readText(hostPath);
  const expected = typeof args.expectedSha256 === "string" ? args.expectedSha256.trim().toLowerCase() : "";
  if (expected) {
    const actual = sha256(Buffer.from(before));
    if (actual !== expected) return errorResult(`sha256 mismatch for ${path}: expected ${expected}, found ${actual}`);
  }
  const oldString = typeof args.oldString === "string" ? args.oldString : "";
  const newString = typeof args.newString === "string" ? args.newString : "";
  if (!oldString) return errorResult("oldString is required");
  if (oldString === newString) return errorResult("oldString and newString must differ");

  let count = 0;
  let position = 0;
  while ((position = before.indexOf(oldString, position)) !== -1) {
    count++;
    position += oldString.length;
  }
  if (count === 0) {
    return errorResult(`oldString was not found in ${path}.${closestLines(before, oldString)}`);
  }
  const replaceAll = args.replaceAll === true;
  if (count > 1 && !replaceAll) {
    return errorResult(`oldString occurs ${count} times in ${path}; pass replaceAll: true or make it unique.`);
  }
  const after = replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, newString);
  const diff = simpleDiff(path, before, after);
  const beforeSha = sha256(Buffer.from(before));
  const afterSha = sha256(Buffer.from(after));
  if (args.dryRun === true) {
    return textResult(`Dry run: ${count} replacement(s) in ${path}.`, { path, replacements: count, diff: diff.diff, additions: diff.additions, deletions: diff.deletions, beforeSha256: beforeSha, afterSha256: afterSha, dryRun: true });
  }
  const mode = (await lstat(hostPath)).mode & 0o777;
  await writeAtomic(hostPath, after, mode);
  return textResult(
    `Edited ${path}: ${count} replacement(s), +${diff.additions}/-${diff.deletions} lines.\n${diff.diff}`,
    { path, replacements: count, additions: diff.additions, deletions: diff.deletions, diff: diff.diff, beforeSha256: beforeSha, afterSha256: afterSha },
  );
}

export interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: string[];
}

export interface PatchFile {
  oldPath: string;
  newPath: string;
  hunks: PatchHunk[];
}

export function parsePatch(text: string): PatchFile[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const files: PatchFile[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.startsWith("--- ")) {
      index++;
      continue;
    }
    const oldPath = line.slice(4).trim().split(/\s+/)[0] ?? "";
    index++;
    const newLine = lines[index] ?? "";
    if (!newLine.startsWith("+++ ")) throw new Error("Invalid patch: expected +++ after ---");
    const newPath = newLine.slice(4).trim().split(/\s+/)[0] ?? "";
    index++;
    const hunks: PatchHunk[] = [];
    while (index < lines.length) {
      const header = lines[index] ?? "";
      if (header.startsWith("--- ")) break;
      if (!header.startsWith("@@")) {
        index++;
        continue;
      }
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
      if (!match) throw new Error(`Invalid patch hunk header: ${header}`);
      const oldStart = Number(match[1] ?? 0);
      const oldCount = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3] ?? 0);
      const newCount = match[4] === undefined ? 1 : Number(match[4]);
      index++;
      const hunkLines: string[] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (current.startsWith("@@") || current.startsWith("--- ")) break;
        if (current.startsWith("\\ No newline")) {
          index++;
          continue;
        }
        if (current === "") break;
        if (current.startsWith(" ") || current.startsWith("+") || current.startsWith("-")) {
          hunkLines.push(current);
          index++;
          continue;
        }
        break;
      }
      hunks.push({ oldStart, oldCount, newStart, newCount, lines: hunkLines });
    }
    files.push({ oldPath, newPath, hunks });
  }
  return files;
}

export function cleanPatchPath(path: string): string {
  if (path === "/dev/null") return "";
  return path.replace(/^[ab]\//, "");
}

export function applyHunks(path: string, before: string, hunks: PatchHunk[]): string {
  let lines = before.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  let cursor = 0;
  for (const hunk of hunks) {
    const oldLines = hunk.lines.filter((line) => !line.startsWith("+")).map((line) => line.slice(1));
    const newLines = hunk.lines.filter((line) => !line.startsWith("-")).map((line) => line.slice(1));
    const expected = Math.max(0, hunk.oldStart - 1);
    let found = -1;
    for (let start = Math.max(cursor, expected); start <= lines.length - oldLines.length; start++) {
      if (oldLines.every((line, offset) => lines[start + offset] === line)) {
        found = start;
        break;
      }
    }
    if (found < 0) {
      throw new Error(`patch context did not match ${path} at line ${hunk.oldStart}`);
    }
    lines = [...lines.slice(0, found), ...newLines, ...lines.slice(found + oldLines.length)];
    cursor = found + newLines.length;
  }
  return lines.join("\n");
}

export async function applyPatchTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const patch = typeof args.patch === "string" ? args.patch : "";
  if (!patch.trim()) return errorResult("patch is required");
  if (Buffer.byteLength(patch) > MAX_PATCH) return errorResult(`patch exceeds ${MAX_PATCH} bytes`);
  let files: PatchFile[];
  try {
    files = parsePatch(patch);
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  if (!files.length) return errorResult("patch contains no file sections");

  const prepared: Array<{ path: string; hostPath: string; before: string; after: string; mode?: number; type: "add" | "update" | "delete" }> = [];
  for (const file of files) {
    const oldPath = cleanPatchPath(file.oldPath);
    const newPath = cleanPatchPath(file.newPath);
    const targetPath = newPath || oldPath;
    if (!targetPath) return errorResult("patch has neither an old nor a new path");
    const resolved = await resolveHost(workspace, targetPath, { createParents: newPath !== "" });
    const existing = await lstat(resolved.hostPath).catch(() => null);
    const type = oldPath === "" ? "add" : newPath === "" ? "delete" : "update";
    if (type === "add" && existing) return errorResult(`patch adds ${targetPath}, but it already exists`);
    if (type !== "add" && !existing) return errorResult(`patch updates ${targetPath}, but it does not exist`);
    const before = existing ? await readFile(resolved.hostPath, "utf8") : "";
    const after = type === "delete" ? "" : applyHunks(targetPath, before, file.hunks);
    prepared.push({ path: targetPath, hostPath: resolved.hostPath, before, after, mode: existing ? existing.mode & 0o777 : 0o644, type });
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
        await rm(item.hostPath, { force: false });
      } else {
        await writeAtomic(item.hostPath, item.after, item.mode);
      }
      written.push(item);
    }
  } catch (cause) {
    for (const item of written.reverse()) {
      try {
        if (item.type === "add") await rm(item.hostPath, { force: true });
        else await writeAtomic(item.hostPath, item.before, item.mode);
      } catch {
        // Best effort rollback; the original error is more useful.
      }
    }
    return errorResult(`patch failed while writing ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  return textResult(
    `Applied patch to ${prepared.length} file(s).\n${diffs.map((item) => item.diff).join("\n")}`,
    { applied, files: diffs },
  );
}

interface WalkEntry {
  abs: string;
  rel: string;
  type: "file" | "directory";
  size: number;
  mtimeMs: number;
}

async function walk(workspace: HostWorkspace, requested: string, options: { hidden?: boolean; limit?: number } = {}): Promise<{ root: string; entries: WalkEntry[]; truncated: boolean }> {
  const { hostPath } = await resolveHost(workspace, requested);
  const info = await lstat(hostPath);
  if (!info.isDirectory()) {
    if (!info.isFile()) throw new Error(`not a file or directory: ${requested}`);
    return {
      root: dirname(hostPath),
      entries: [{ abs: hostPath, rel: basename(hostPath), type: "file", size: info.size, mtimeMs: info.mtimeMs }],
      truncated: false,
    };
  }
  const hidden = options.hidden === true;
  const limit = clamp(options.limit, 1, MAX_WALK, MAX_WALK);
  const entries: WalkEntry[] = [];
  const stack: string[] = [hostPath];
  let truncated = false;
  while (stack.length) {
    const directory = stack.pop()!;
    const children = await readdir(directory, { withFileTypes: true });
    for (const child of children) {
      if (!hidden && child.name.startsWith(".")) continue;
      if (IGNORED.has(child.name)) continue;
      const abs = join(directory, child.name);
      if (child.isSymbolicLink()) continue;
      const rel = relative(hostPath, abs).split("\\").join("/");
      if (child.isDirectory()) {
        entries.push({ abs, rel, type: "directory", size: 0, mtimeMs: 0 });
        stack.push(abs);
      } else if (child.isFile()) {
        const childInfo = await lstat(abs);
        entries.push({ abs, rel, type: "file", size: childInfo.size, mtimeMs: childInfo.mtimeMs });
      }
      if (entries.length >= limit) {
        truncated = true;
        return { root: hostPath, entries, truncated };
      }
    }
  }
  return { root: hostPath, entries, truncated };
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let out = "^";
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index]!;
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        index++;
        if (normalized[index + 1] === "/") {
          index++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "{") {
      const end = normalized.indexOf("}", index);
      if (end < 0) {
        out += "\\{";
      } else {
        const variants = normalized.slice(index + 1, end).split(",").map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        out += `(?:${variants.join("|")})`;
        index = end;
      }
    } else if ("\\^$+?.()|[]{}".includes(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return new RegExp(`${out}$`);
}

export function matchesGlob(pattern: string, rel: string): boolean {
  const regex = globToRegExp(pattern);
  if (regex.test(rel)) return true;
  if (!pattern.includes("/") && regex.test(basename(rel))) return true;
  return false;
}

export async function globTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const pattern = String(args.pattern ?? "").trim();
  if (!pattern) return errorResult("pattern is required");
  const searched = typeof args.path === "string" && args.path.trim() ? args.path : ".";
  const hidden = args.hidden === true;
  const limit = clamp(args.limit, 1, 1000, 200);
  const { entries, truncated } = await walk(workspace, searched, { hidden, limit: MAX_WALK });
  const matches = entries.filter((entry) => matchesGlob(pattern, entry.rel)).slice(0, limit);
  const files = matches.map((entry) => ({ path: entry.type === "directory" ? `${entry.rel}/` : entry.rel, type: entry.type, size: entry.size }));
  return textResult(
    files.length ? files.map((file) => file.path).join("\n") + (truncated || matches.length >= limit ? "\n(results truncated)" : "") : "No files found",
    { files, truncated: truncated || matches.length >= limit },
  );
}

export async function grepTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const pattern = String(args.pattern ?? "");
  if (!pattern) return errorResult("pattern is required");
  const literal = args.literal === true;
  const caseSensitive = args.caseSensitive !== false;
  const include = typeof args.include === "string" && args.include.trim() ? args.include.trim() : "";
  const limit = clamp(args.limit, 1, 500, 100);
  let regex: RegExp | undefined;
  if (!literal) {
    try {
      regex = new RegExp(pattern, caseSensitive ? "" : "i");
    } catch (cause) {
      return errorResult(`Invalid regex: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  const needle = literal ? (caseSensitive ? pattern : pattern.toLowerCase()) : "";
  const searched = typeof args.path === "string" && args.path.trim() ? args.path : ".";
  const { entries } = await walk(workspace, searched, { hidden: false, limit: MAX_WALK });
  const matches: Array<{ path: string; line: number; text: string }> = [];
  for (const entry of entries) {
    if (entry.type !== "file" || entry.size > 2 * 1024 * 1024) continue;
    if (include && !matchesGlob(include, entry.rel)) continue;
    const buffer = await readFile(entry.abs);
    if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) continue;
    const lines = buffer.toString("utf8").split("\n");
    for (let index = 0; index < lines.length && matches.length < limit; index++) {
      const line = lines[index] ?? "";
      const hit = literal
        ? (caseSensitive ? line : line.toLowerCase()).includes(needle)
        : regex!.test(line);
      if (hit) matches.push({ path: entry.rel, line: index + 1, text: line.slice(0, 500) });
    }
    if (matches.length >= limit) break;
  }
  const body = matches.length
    ? [`Found ${matches.length} match(es)`, ...matches.map((match) => `${match.path}:${match.line}: ${match.text}`)].join("\n")
    : "No matches found";
  return textResult(body, { matches, truncated: matches.length >= limit });
}

export async function statTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const { containerPath: path, hostPath } = await resolveHost(workspace, String(args.path ?? ""));
  const info = await lstat(hostPath);
  const type = info.isDirectory() ? "directory" : info.isFile() ? "file" : info.isSymbolicLink() ? "symlink" : "other";
  const digest = info.isFile() && info.size <= MAX_HASH_BYTES && args.hash !== false ? await hashFile(hostPath) : undefined;
  const link = info.isSymbolicLink() ? await readlink(hostPath) : undefined;
  return textResult(
    [
      `${path}: ${type}`,
      `size: ${info.size} bytes`,
      `mode: ${modeText(info.mode)}`,
      `uid/gid: ${info.uid}:${info.gid}`,
      `mtime: ${new Date(info.mtimeMs).toISOString()}`,
      ...(digest ? [`sha256: ${digest}`] : []),
      ...(link ? [`target: ${link}`] : []),
    ].join("\n"),
    { path, type, size: info.size, mode: modeText(info.mode), uid: info.uid, gid: info.gid, mtimeMs: info.mtimeMs, sha256: digest, ...(link ? { target: link } : {}) },
  );
}

export async function movePathTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  return transferPath(workspace, args, "move");
}

export async function copyPathTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  return transferPath(workspace, args, "copy");
}

async function transferPath(workspace: HostWorkspace, args: Record<string, unknown>, action: "move" | "copy"): Promise<ToolResult> {
  const source = await resolveHost(workspace, String(args.source ?? ""));
  const target = await resolveHost(workspace, String(args.target ?? ""), { createParents: true });
  if (source.hostPath === workspace.root || target.hostPath === workspace.root) return errorResult("refusing to move or copy the workspace root");
  const sourceInfo = await lstat(source.hostPath);
  const targetInfo = await lstat(target.hostPath).catch(() => null);
  if (targetInfo && args.overwrite !== true) return errorResult(`target already exists: ${target.containerPath}`);
  if (targetInfo && action === "move") return errorResult(`target already exists: ${target.containerPath}`);
  const recursive = args.recursive !== false;
  if (sourceInfo.isDirectory() && !recursive) return errorResult("source is a directory; pass recursive: true");
  if (targetInfo) await rm(target.hostPath, { recursive: true, force: false });
  if (action === "move") {
    try {
      await rename(source.hostPath, target.hostPath);
    } catch (cause) {
      const code = (cause as { code?: string }).code;
      if (code !== "EXDEV") throw cause;
      await cp(source.hostPath, target.hostPath, { recursive, force: false, errorOnExist: true });
      await rm(source.hostPath, { recursive, force: false });
    }
  } else {
    await cp(source.hostPath, target.hostPath, { recursive, force: false, errorOnExist: true });
  }
  return textResult(`${action === "move" ? "Moved" : "Copied"} ${source.containerPath} to ${target.containerPath}.`, { action, source: source.containerPath, target: target.containerPath });
}

export async function removePathTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const { containerPath: path, hostPath } = await resolveHost(workspace, String(args.path ?? ""));
  if (hostPath === (await realpath(workspace.root))) return errorResult("Refusing to remove the workspace root");
  const info = await lstat(hostPath);
  const recursive = args.recursive !== false;
  if (info.isDirectory() && !recursive) return errorResult("path is a directory; pass recursive: true");
  if (args.dryRun === true) return textResult(`Dry run: would remove ${path}.`, { path, dryRun: true, recursive });
  await rm(hostPath, { recursive, force: false });
  return textResult(`Removed ${path}.`, { path, removed: true, recursive });
}

export async function hashTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const { containerPath: path, hostPath } = await resolveHost(workspace, String(args.path ?? ""));
  const info = await lstat(hostPath);
  if (info.isFile()) {
    const digest = await hashFile(hostPath);
    return textResult(`sha256 ${digest}  ${path}`, { path, sha256: digest, bytes: info.size });
  }
  if (!info.isDirectory()) return errorResult(`Cannot hash ${path}`);
  const { entries } = await walk(workspace, path, { hidden: true, limit: MAX_WALK });
  const files = entries.filter((entry) => entry.type === "file").sort((left, right) => left.rel.localeCompare(right.rel));
  const aggregate = createHash("sha256");
  let bytes = 0;
  for (const file of files) {
    const digest = await hashFile(file.abs);
    aggregate.update(`${file.rel}\0${digest}\n`);
    bytes += file.size;
  }
  const digest = aggregate.digest("hex");
  return textResult(`sha256 ${digest}  ${path} (${files.length} files, ${bytes} bytes)`, { path, sha256: digest, files: files.length, bytes });
}

export async function chmodTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const { containerPath: path, hostPath } = await resolveHost(workspace, String(args.path ?? ""));
  const parsed = modeFrom(args.mode);
  if (parsed === undefined) return errorResult("mode must be a three or four digit octal value such as 755 or 0644");
  if ((parsed & 0o7000) !== 0) return errorResult("setuid, setgid, and sticky bits are not allowed");
  const info = await lstat(hostPath);
  if (info.isSymbolicLink()) return errorResult(`Refusing to chmod a symbolic link: ${path}`);
  await chmod(hostPath, parsed);
  return textResult(`Set mode ${modeText(parsed)} on ${path}.`, { path, mode: modeText(parsed) });
}

export async function watchTool(workspace: HostWorkspace, args: Record<string, unknown>): Promise<ToolResult> {
  const requested = typeof args.path === "string" && args.path.trim() ? args.path : ".";
  const { hostPath } = await resolveHost(workspace, requested);
  const cursor = typeof args.cursor === "string" ? args.cursor.trim() : "";
  const { entries } = await walk(workspace, requested, { hidden: true, limit: MAX_WALK });
  const next = new Map<string, WatchEntry>();
  for (const entry of entries) {
    if (entry.type === "file") next.set(entry.rel, { mtimeMs: entry.mtimeMs, size: entry.size });
  }
  if (!cursor) {
    const id = randomId("watch");
    watchers.set(id, { root: hostPath, path: requested, entries: next });
    while (watchers.size > 100) {
      const oldest = watchers.keys().next().value;
      if (oldest === undefined) break;
      watchers.delete(oldest);
    }
    return textResult(`Watching ${requested}. Call again with cursor ${id} to get changes.`, { cursor: id, changes: [], baseline: true, tracked: next.size });
  }
  const previous = watchers.get(cursor);
  if (!previous) return errorResult(`Unknown watch cursor ${cursor}; call shell.watch without a cursor to start again`);
  const changes: Array<{ path: string; type: "added" | "modified" | "removed"; size?: number; mtimeMs?: number }> = [];
  for (const [path, entry] of next) {
    const before = previous.entries.get(path);
    if (!before) changes.push({ path, type: "added", size: entry.size, mtimeMs: entry.mtimeMs });
    else if (before.size !== entry.size || before.mtimeMs !== entry.mtimeMs) changes.push({ path, type: "modified", size: entry.size, mtimeMs: entry.mtimeMs });
  }
  for (const path of previous.entries.keys()) {
    if (!next.has(path)) changes.push({ path, type: "removed" });
  }
  watchers.set(cursor, { root: hostPath, path: requested, entries: next });
  changes.sort((left, right) => left.path.localeCompare(right.path));
  const text = changes.length
    ? [`${changes.length} change(s) since the last poll:` , ...changes.map((change) => `${change.type} ${change.path}`)].join("\n")
    : "No changes since the last poll.";
  return textResult(text, { cursor, changes, baseline: false, tracked: next.size });
}

export async function worktreeCreateTool(
  docker: DockerRuntime,
  manifest: Manifest,
  container: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const workspace = manifest.spec.workspace.path;
  const name = String(args.name ?? "").trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name === "." || name === "..") {
    return errorResult("name must be 1-64 characters of letters, digits, dot, underscore, or hyphen");
  }
  const repository = typeof args.repository === "string" && args.repository.trim() ? args.repository.trim() : workspace;
  const branch = typeof args.branch === "string" && args.branch.trim() ? args.branch.trim() : `agens/${name}`;
  if (!/^[A-Za-z0-9._/-]{1,120}$/.test(branch) || branch.includes("..") || branch.startsWith("-") || branch.startsWith("/")) {
    return errorResult("branch contains unsupported characters");
  }
  const from = typeof args.from === "string" && args.from.trim() ? args.from.trim() : "HEAD";
  if (!/^[A-Za-z0-9._/-]{1,120}$/.test(from) || from.includes("..") || from.startsWith("-")) {
    return errorResult("from contains unsupported characters");
  }
  const root = posix.join(workspace, ".agens", "worktrees");
  const target = posix.join(root, name);
  const command = [
    "set -e",
    `repo=$(git -C ${shellQuote(repository)} rev-parse --show-toplevel)`,
    `case "$repo" in ${shellQuote(workspace)}|${shellQuote(workspace)}/*) ;; *) echo "repository is outside the workspace" >&2; exit 2;; esac`,
    `mkdir -p ${shellQuote(root)}`,
    `if [ -e ${shellQuote(target)} ]; then echo "worktree path already exists" >&2; exit 3; fi`,
    `if git -C "$repo" show-ref --verify --quiet refs/heads/${shellQuote(branch)}; then`,
    `  git -C "$repo" worktree add ${shellQuote(target)} ${shellQuote(branch)}`,
    "else",
    `  git -C "$repo" worktree add -b ${shellQuote(branch)} ${shellQuote(target)} ${shellQuote(from)}`,
    "fi",
    `printf '\\n__AGENS_WORKTREE__\\n%s\\n%s\\n%s\\n' "$repo" ${shellQuote(target)} ${shellQuote(branch)}`,
  ].join("\n");
  const result = await docker.execShell(container, command, { timeoutMs: 120_000 });
  if (result.code !== 0) return errorResult(`Could not create worktree: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`);
  const marker = "__AGENS_WORKTREE__";
  const markerAt = result.stdout.lastIndexOf(marker);
  const lines = (markerAt >= 0 ? result.stdout.slice(markerAt + marker.length) : result.stdout).trim().split("\n");
  const [repo, created, createdBranch] = lines;
  if (!repo || !created || !createdBranch) {
    return errorResult(`Worktree was created, but its output could not be parsed: ${result.stdout.trim()}`);
  }
  return textResult(`Created worktree ${created} on branch ${createdBranch} (repository ${repo}).`, { repository: repo, path: created, branch: createdBranch });
}

export async function worktreeListTool(
  docker: DockerRuntime,
  manifest: Manifest,
  container: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const workspace = manifest.spec.workspace.path;
  const repository = typeof args.repository === "string" && args.repository.trim() ? args.repository.trim() : workspace;
  const result = await docker.execShell(container, `git -C ${shellQuote(repository)} worktree list --porcelain`, { timeoutMs: 30_000 });
  if (result.code !== 0) return errorResult(`Could not list worktrees: ${result.stderr.trim() || `exit ${result.code}`}`);
  const worktrees: Array<{ path: string; head?: string; branch?: string; bare?: boolean; detached?: boolean }> = [];
  let current: { path: string; head?: string; branch?: string; bare?: boolean; detached?: boolean } | null = null;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) worktrees.push(current);
      current = { path: line.slice("worktree ".length) };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice(5);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice(7).replace(/^refs\/heads\//, "");
    } else if (current && line === "bare") {
      current.bare = true;
    } else if (current && line === "detached") {
      current.detached = true;
    }
  }
  if (current) worktrees.push(current);
  return textResult(worktrees.map((item) => `${item.path}${item.branch ? `  [${item.branch}]` : ""}${item.detached ? "  (detached)" : ""}`).join("\n") || "No worktrees.", { worktrees });
}

export async function worktreeRemoveTool(
  docker: DockerRuntime,
  manifest: Manifest,
  container: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const workspace = manifest.spec.workspace.path;
  const repository = typeof args.repository === "string" && args.repository.trim() ? args.repository.trim() : workspace;
  const target = posix.normalize(String(args.path ?? "").trim());
  if (!target) return errorResult("path is required");
  const root = posix.join(workspace, ".agens", "worktrees");
  if (target !== root && !target.startsWith(`${root}/`)) {
    return errorResult(`worktree path must stay inside ${root}`);
  }
  const force = args.force === true ? " --force" : "";
  const result = await docker.execShell(container, `git -C ${shellQuote(repository)} worktree remove${force} ${shellQuote(target)}`, { timeoutMs: 120_000 });
  if (result.code !== 0) return errorResult(`Could not remove worktree: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`);
  return textResult(`Removed worktree ${target}.`, { path: target, removed: true });
}
