import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Incremental GPU archive planning.
 *
 * The remote workspace is archived as a directory, not a single tarball, so a
 * later termination only transfers files that are new or changed since the
 * previous archive. The manifest is a snapshot of the remote file list; files
 * that disappeared remotely stay in the local archive and manifest.
 *
 * A project-root `.agensignore` or `.ignore` file excludes paths from the
 * archive entirely. Patterns use shell globs: `*`, `**`, `?`, a trailing `/`
 * for a directory, and a leading `!` to re-include a path.
 */

export interface ArchiveFile {
  path: string;
  size: number;
  /** Remote mtime in milliseconds. */
  mtimeMs: number;
  /** Remote SHA-256, when the host provides it. */
  sha256?: string;
}

export interface ArchiveManifest {
  version: 1;
  root: string;
  generatedAt: number;
  files: Record<string, ArchiveFile>;
}

export interface ArchivePlan {
  added: string[];
  changed: string[];
  unchanged: number;
  bytes: number;
  entries: ArchiveFile[];
}

function safePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  return Boolean(normalized)
    && !normalized.startsWith("/")
    && !normalized.split("/").some((part) => part === ".." || part === "");
}

function normalize(path: string): string {
  return path.replace(/^\.\//, "").replaceAll("\\", "/");
}

export const ARCHIVE_IGNORE_FILES = [".agensignore", ".ignore"] as const;

export interface ArchiveIgnoreResult {
  files: ArchiveFile[];
  ignored: string[];
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
        if (pattern[index + 1] === "/") index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(source);
}

function patternMatches(path: string, raw: string): boolean {
  let pattern = raw.trim().replaceAll("\\", "/");
  if (!pattern) return false;
  const directory = pattern.endsWith("/");
  if (directory) pattern = pattern.replace(/\/+$/, "");
  const anchored = pattern.startsWith("/");
  if (anchored) pattern = pattern.replace(/^\/+/, "");
  if (!pattern) return false;

  const hasSlash = pattern.includes("/");
  const body = globToRegExp(pattern).source;
  const prefix = anchored || hasSlash ? "^" : "(?:^|.*/)";
  const suffix = directory ? "(?:/.*)?$" : "$";
  return new RegExp(`${prefix}${body}${suffix}`).test(path);
}

/** Read ignore patterns from `.agensignore` and `.ignore` at the local project root. */
export function readArchiveIgnore(root: string): string[] {
  const patterns: string[] = [];
  for (const name of ARCHIVE_IGNORE_FILES) {
    try {
      const text = readFileSync(join(root, name), "utf8");
      for (const line of text.split(/\r?\n/)) {
        const pattern = line.trim();
        if (!pattern || pattern.startsWith("#")) continue;
        patterns.push(pattern);
      }
    } catch {
      // The file is optional.
    }
  }
  return patterns;
}

export function archivePathIgnored(path: string, patterns: string[]): boolean {
  let ignored = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const candidate = negated ? pattern.slice(1) : pattern;
    if (!patternMatches(path, candidate)) continue;
    ignored = !negated;
  }
  return ignored;
}

export function filterArchiveFiles(remote: ArchiveFile[], patterns: string[]): ArchiveIgnoreResult {
  if (!patterns.length) return { files: remote, ignored: [] };
  const files: ArchiveFile[] = [];
  const ignored: string[] = [];
  for (const file of remote) {
    if (archivePathIgnored(file.path, patterns)) ignored.push(file.path);
    else files.push(file);
  }
  return { files, ignored };
}

/**
 * Parse `find -printf '%P\t%s\t%T@\n'` output. The mtime is seconds with a
 * fractional part; it is converted to milliseconds. Lines without three
 * tab-separated fields are ignored.
 */
export function parseRemoteArchiveListing(stdout: string): ArchiveFile[] {
  const files = new Map<string, ArchiveFile>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = line.split("\t");
    if (fields.length < 3) continue;
    const path = normalize(fields[0]!);
    const size = Number(fields[1]);
    const mtime = Number(fields[2]);
    if (!safePath(path) || path === ".agens" || path.startsWith(".agens/")) continue;
    if (!Number.isFinite(size) || size < 0 || !Number.isFinite(mtime)) continue;
    files.set(path, { path, size, mtimeMs: Math.round(mtime * 1000) });
  }
  return [...files.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** Parse `sha256sum` output into a path-to-hash map. */
export function parseRemoteArchiveHashes(stdout: string): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (!match?.[1] || !match[2]) continue;
    const path = normalize(match[2]);
    if (!safePath(path) || path === ".agens" || path.startsWith(".agens/")) continue;
    hashes.set(path, match[1].toLowerCase());
  }
  return hashes;
}

export interface LocalArchiveFile {
  size: number;
  sha256: string;
}

export function planArchive(
  remote: ArchiveFile[],
  previous: ArchiveManifest | null,
  options: { localFiles?: Map<string, LocalArchiveFile> } = {},
): ArchivePlan {
  const prior = previous?.files ?? {};
  const added: string[] = [];
  const changed: string[] = [];
  const entries: ArchiveFile[] = [];
  let bytes = 0;
  for (const file of remote) {
    const old = prior[file.path];
    if (!old) {
      // Never skip a new remote file on name/size alone. If the local project
      // already has the exact same content, the hashes match and there is
      // nothing new to copy. Without a remote hash we download it.
      const local = options.localFiles?.get(file.path);
      if (file.sha256 && local && local.size === file.size && local.sha256 === file.sha256) continue;
      added.push(file.path);
    } else if (file.sha256 && old.sha256) {
      if (file.sha256 === old.sha256) continue;
      changed.push(file.path);
    } else if (file.sha256) {
      // Legacy manifest without a hash: compare the remote hash with the local
      // copy. If local already has that exact content, there is nothing to copy.
      const local = options.localFiles?.get(file.path);
      if (local && local.size === file.size && local.sha256 === file.sha256) continue;
      changed.push(file.path);
    } else if (old.size !== file.size || old.mtimeMs !== file.mtimeMs) {
      // Legacy manifests did not store hashes; keep the old fallback for them.
      changed.push(file.path);
    } else {
      continue;
    }
    entries.push(file);
    bytes += file.size;
  }
  return {
    added,
    changed,
    unchanged: remote.length - added.length - changed.length,
    bytes,
    entries,
  };
}

export function mergeArchiveManifest(
  previous: ArchiveManifest | null,
  remote: ArchiveFile[],
  root: string,
  now = Date.now(),
): ArchiveManifest {
  const files: Record<string, ArchiveFile> = { ...(previous?.files ?? {}) };
  for (const file of remote) files[file.path] = file;
  return { version: 1, root, generatedAt: now, files };
}
