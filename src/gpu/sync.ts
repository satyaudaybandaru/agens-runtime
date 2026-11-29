import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

import { shellQuote } from "../util/command.js";
import type { SshManager } from "./ssh.js";
import type { GpuConnection } from "./types.js";

export interface SyncManifestEntry {
  path: string;
  size: number;
  sha256: string;
  mode: number;
}

export interface SyncManifest {
  version: 1;
  root: string;
  generatedAt: number;
  files: Record<string, SyncManifestEntry>;
}

export interface SyncOptions {
  localRoot: string;
  remoteRoot: string;
  connection: GpuConnection;
  ssh: SshManager;
  pinnedHostKey?: string;
  includeData?: boolean;
  maxBytes?: number;
  dryRun?: boolean;
}

export interface SyncResult {
  added: string[];
  changed: string[];
  deleted: string[];
  unchanged: number;
  bytes: number;
  manifest: SyncManifest;
}

const ALWAYS_EXCLUDED = new Set([".git", "node_modules", ".venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".agens", ".DS_Store"]);
const DATA_DIRS = new Set(["data", "models", "checkpoints", "runs"]);
const DATA_EXTENSIONS = /\.(pt|pth|ckpt|onnx|safetensors|bin|h5|pkl|npz|npy|zip|tar|gz|tgz)$/i;

function hashFile(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function safeRelative(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  return Boolean(normalized)
    && !normalized.startsWith("/")
    && !normalized.split("/").some((part) => part === ".." || part === "");
}

function excluded(path: string, directory: boolean, includeData: boolean): boolean {
  const parts = path.split("/").filter(Boolean);
  if (parts.some((part) => ALWAYS_EXCLUDED.has(part))) return true;
  if (includeData) return false;
  if (directory && parts.length === 1 && DATA_DIRS.has(parts[0]!)) return true;
  if (!directory && DATA_EXTENSIONS.test(path)) return true;
  return false;
}

export function collectWorkspace(root: string, includeData: boolean): SyncManifestEntry[] {
  const entries: SyncManifestEntry[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      const path = relative(root, full).split(sep).join("/");
      if (excluded(path, entry.isDirectory(), includeData)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = statSync(full);
      entries.push({ path, size: stat.size, sha256: hashFile(full), mode: stat.mode & 0o777 });
    }
  };
  visit(root);
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

export interface SyncPlan {
  added: string[];
  changed: string[];
  deleted: string[];
  unchanged: number;
  bytes: number;
  changedEntries: SyncManifestEntry[];
}

export function planSync(localEntries: SyncManifestEntry[], previousFiles: Record<string, SyncManifestEntry>): SyncPlan {
  const localByPath = new Map(localEntries.map((entry) => [entry.path, entry]));
  const added = localEntries.filter((entry) => !previousFiles[entry.path]).map((entry) => entry.path);
  const changed = localEntries
    .filter((entry) => previousFiles[entry.path] && previousFiles[entry.path]!.sha256 !== entry.sha256)
    .map((entry) => entry.path);
  const deleted = Object.keys(previousFiles).filter((path) => !localByPath.has(path) && safeRelative(path));
  const changedEntries = localEntries.filter((entry) => added.includes(entry.path) || changed.includes(entry.path));
  return {
    added,
    changed,
    deleted,
    unchanged: localEntries.length - added.length - changed.length,
    bytes: changedEntries.reduce((total, entry) => total + entry.size, 0),
    changedEntries,
  };
}

function manifestOf(root: string, entries: SyncManifestEntry[]): SyncManifest {
  return {
    version: 1,
    root,
    generatedAt: Date.now(),
    files: Object.fromEntries(entries.map((entry) => [entry.path, entry])),
  };
}

async function readRemoteManifest(options: SyncOptions): Promise<SyncManifest | null> {
  try {
    const text = await options.ssh.readFile(
      options.connection,
      `${options.remoteRoot}/.agens/manifest.json`,
      { pinnedHostKey: options.pinnedHostKey },
    );
    const parsed = JSON.parse(text) as Partial<SyncManifest>;
    if (!parsed || typeof parsed !== "object" || !parsed.files || typeof parsed.files !== "object") return null;
    return {
      version: 1,
      root: typeof parsed.root === "string" ? parsed.root : options.remoteRoot,
      generatedAt: typeof parsed.generatedAt === "number" ? parsed.generatedAt : 0,
      files: parsed.files as Record<string, SyncManifestEntry>,
    };
  } catch {
    return null;
  }
}

/**
 * Incremental workspace sync. Only new/changed files are uploaded. Deletions
 * are limited to paths that were in the previous manifest, so remote-generated
 * outputs are never removed.
 */
export async function syncWorkspace(options: SyncOptions): Promise<SyncResult> {
  const localEntries = collectWorkspace(options.localRoot, options.includeData === true);
  const previous = await readRemoteManifest(options);
  const plan = planSync(localEntries, previous?.files ?? {});
  const { added, changed, deleted, unchanged, bytes, changedEntries } = plan;
  const manifest = manifestOf(options.remoteRoot, localEntries);

  if (options.maxBytes !== undefined && bytes > options.maxBytes) {
    throw new Error(
      `Workspace sync would upload ${(bytes / 1024 / 1024).toFixed(1)} MB, above the explicit ${(options.maxBytes / 1024 / 1024).toFixed(0)} MB limit. ` +
      "Exclude data or raise the limit.",
    );
  }

  if (options.dryRun) {
    return { added, changed, deleted, unchanged, bytes, manifest };
  }

  if (changedEntries.length) {
    const staging = mkdtempSync(join(tmpdir(), "agens-gpu-sync-"));
    try {
      for (const entry of changedEntries) {
        const source = join(options.localRoot, entry.path);
        const target = join(staging, entry.path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        copyFileSync(source, target);
        chmodSync(target, entry.mode);
      }
      const archive = execFileSync("tar", ["-czf", "-", "-C", staging, "."], { maxBuffer: 1024 * 1024 * 1024 });
      const result = await options.ssh.execWithInput(
        options.connection,
        `mkdir -p ${shellQuote(`${options.remoteRoot}/.agens`)} && tar -xzf - -C ${shellQuote(options.remoteRoot)}`,
        archive,
        { pinnedHostKey: options.pinnedHostKey },
      );
      if (result.code !== 0) {
        throw new Error(`Remote sync failed: ${result.stderr.trim() || `exit ${result.code}`}`);
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  if (deleted.length) {
    const result = await options.ssh.exec(
      options.connection,
      `cd ${shellQuote(options.remoteRoot)} && rm -f -- ${deleted.map((path) => shellQuote(path)).join(" ")}`,
      { pinnedHostKey: options.pinnedHostKey },
    );
    if (result.code !== 0) {
      throw new Error(`Remote deletion failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    }
  }

  await options.ssh.exec(
    options.connection,
    `mkdir -p ${shellQuote(`${options.remoteRoot}/.agens`)}`,
    { pinnedHostKey: options.pinnedHostKey },
  );

  await options.ssh.writeFile(
    options.connection,
    `${options.remoteRoot}/.agens/manifest.json`,
    `${JSON.stringify(manifest, null, 2)}\n`,
    { pinnedHostKey: options.pinnedHostKey },
  );

  return {
    added,
    changed,
    deleted,
    unchanged,
    bytes,
    manifest,
  };
}
