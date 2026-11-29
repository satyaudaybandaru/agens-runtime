import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";

import { parse as parseYaml } from "yaml";

import { commandExists, runCommand } from "./util/command.js";

export interface RemoteSource {
  cloneUrl: string;
  ref?: string;
  subpath?: string;
}

export interface AgensTemplateFile {
  file: string;
  rel: string;
  name: string;
  title?: string;
}

export interface RemoteTemplateOptions {
  /** Exact template name, exact relative path, or basename without .agens. */
  template?: string;
  /** Branch, tag, or commit to clone. */
  ref?: string;
  allowShorthand?: boolean;
}

const GITHUB_URL = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/(tree|blob)\/([^/]+)(?:\/(.*))?)?\/?$/i;
const GITHUB_SSH = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i;
const SHORTHAND = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseRemoteSource(source: string, allowShorthand = false): RemoteSource | null {
  const value = source.trim();
  if (/^file:\/\//i.test(value)) return { cloneUrl: value };
  const ssh = GITHUB_SSH.exec(value);
  if (ssh) return { cloneUrl: `git@github.com:${ssh[1]}/${ssh[2]}.git` };

  const match = GITHUB_URL.exec(value);
  if (match) {
    const [, owner, repo, kind, ref, subpath] = match;
    const cleanRepo = repo!.replace(/\.git$/i, "");
    const cloneUrl = `https://github.com/${owner}/${cleanRepo}.git`;
    return {
      cloneUrl,
      ...(kind && ref ? { ref: safeDecode(ref) } : {}),
      ...(kind && subpath ? { subpath: safeDecode(subpath) } : {}),
    };
  }

  if (allowShorthand) {
    const short = SHORTHAND.exec(value);
    if (short) return { cloneUrl: `https://github.com/${short[1]}/${short[2]}.git` };
  }
  return null;
}

function rawTemplateIdentity(file: string): { name: string; title?: string } {
  try {
    const raw = readFileSync(file, "utf8");
    const parsed = file.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const metadata = record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
        ? record.metadata as Record<string, unknown>
        : {};
      const name = typeof record.name === "string"
        ? record.name
        : typeof metadata.name === "string"
          ? metadata.name
          : basename(file, ".agens");
      const title = typeof record.title === "string"
        ? record.title
        : typeof metadata.title === "string"
          ? metadata.title
          : undefined;
      return { name, title };
    }
  } catch {
    // A malformed template still appears in the candidate list; selection can report it later.
  }
  return { name: basename(file, ".agens") };
}

function walkAgensFiles(root: string, current = root, output: AgensTemplateFile[] = []): AgensTemplateFile[] {
  let entries;
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch {
    return output;
  }
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", ".git", "dist", "workspace", ".agents"].includes(entry.name)) continue;
      walkAgensFiles(root, full, output);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".agens")) continue;
    const identity = rawTemplateIdentity(full);
    output.push({
      file: full,
      rel: relative(root, full).split(sep).join("/"),
      name: identity.name,
      title: identity.title,
    });
  }
  return output;
}

export function findAgensTemplates(root: string): AgensTemplateFile[] {
  return walkAgensFiles(root).sort((a, b) => a.rel.localeCompare(b.rel));
}

function normalized(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\.agens$/i, "").toLowerCase();
}

export function selectAgensTemplate(
  root: string,
  options: { template?: string; subpath?: string } = {},
): AgensTemplateFile {
  const all = findAgensTemplates(root);
  if (!all.length) throw new Error(`No .agens templates found in ${root}`);

  if (options.subpath) {
    const requested = options.subpath.replace(/^\/+/, "");
    const absolute = resolve(root, requested);
    const inside = relative(root, absolute);
    if (inside.startsWith("..") || inside.startsWith(sep)) {
      throw new Error(`Template path escapes the repository: ${options.subpath}`);
    }
    try {
      if (statSync(absolute).isFile() && absolute.toLowerCase().endsWith(".agens")) {
        const match = all.find((entry) => entry.file === absolute);
        if (match) return match;
      }
      if (statSync(absolute).isDirectory()) {
        const prefix = `${absolute}${sep}`;
        const inDirectory = all.filter((entry) => entry.file.startsWith(prefix));
        if (options.template) {
          const selected = matchTemplate(inDirectory, options.template, root);
          if (selected) return selected;
        }
        if (inDirectory.length === 1) return inDirectory[0]!;
        if (inDirectory.length > 1) {
          throw new Error(
            `Multiple .agens templates exist in ${requested}. Pass --template with one of:\n${inDirectory
              .map((entry) => `  - ${entry.rel} (${entry.name})`)
              .join("\n")}`,
          );
        }
      }
    } catch {
      // Fall through to a repository-wide search.
    }
  }

  if (options.template) {
    const selected = matchTemplate(all, options.template, root);
    if (selected) return selected;
    throw new Error(
      `No exact .agens template matched "${options.template}". Available templates:\n${all
        .map((entry) => `  - ${entry.rel} (${entry.name})`)
        .join("\n")}`,
    );
  }

  if (all.length === 1) return all[0]!;
  throw new Error(
    `Found ${all.length} .agens templates. Pass --template with one of:\n${all
      .map((entry) => `  - ${entry.rel} (${entry.name})`)
      .join("\n")}`,
  );
}

function matchTemplate(entries: AgensTemplateFile[], query: string, root: string): AgensTemplateFile | undefined {
  const wanted = normalized(query);
  const matches = entries.filter((entry) => {
    const values = new Set([
      normalized(entry.rel),
      normalized(basename(entry.file)),
      normalized(entry.name),
      ...(entry.title ? [normalized(entry.title)] : []),
      normalized(relative(root, entry.file).split(sep).join("/")),
    ]);
    return values.has(wanted);
  });
  if (matches.length > 1) {
    throw new Error(
      `Template "${query}" matched more than one .agens file. Use a relative path:\n${matches
        .map((entry) => `  - ${entry.rel}`)
        .join("\n")}`,
    );
  }
  return matches[0];
}

export async function cloneRepository(source: RemoteSource, target: string): Promise<void> {
  if (!(await commandExists("git"))) throw new Error("git is required for --remote installs");
  const base = ["clone", "--depth", "1"];
  if (source.ref) base.push("--branch", source.ref);
  base.push(source.cloneUrl, target);
  const direct = await runCommand("git", base, { timeoutMs: 10 * 60_000, maxOutputBytes: 4 * 1024 * 1024 });
  if (direct.code === 0) return;

  // A commit SHA is not accepted by `git clone --branch`; clone the default branch and fetch it.
  if (source.ref) {
    rmSync(target, { recursive: true, force: true });
    const fallback = await runCommand("git", ["clone", "--depth", "1", source.cloneUrl, target], {
      timeoutMs: 10 * 60_000,
      maxOutputBytes: 4 * 1024 * 1024,
    });
    if (fallback.code !== 0) {
      throw new Error(`git clone failed: ${fallback.stderr.trim() || direct.stderr.trim()}`);
    }
    const fetch = await runCommand("git", ["-C", target, "fetch", "--depth", "1", "origin", source.ref], {
      timeoutMs: 5 * 60_000,
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (fetch.code !== 0) throw new Error(`git fetch ${source.ref} failed: ${fetch.stderr.trim()}`);
    const checkout = await runCommand("git", ["-C", target, "checkout", "--detach", "FETCH_HEAD"], {
      timeoutMs: 60_000,
      maxOutputBytes: 1 * 1024 * 1024,
    });
    if (checkout.code !== 0) throw new Error(`git checkout ${source.ref} failed: ${checkout.stderr.trim()}`);
    return;
  }
  throw new Error(`git clone failed: ${direct.stderr.trim() || direct.stdout.trim()}`);
}

/** Commit a cloned repository is checked out at. */
export async function repositoryCommit(repository: string): Promise<string | undefined> {
  const result = await runCommand("git", ["-C", repository, "rev-parse", "HEAD"], {
    timeoutMs: 20_000,
    maxOutputBytes: 256 * 1024,
  });
  return result.code === 0 ? result.stdout.trim() || undefined : undefined;
}

/**
 * Commit a branch or tag currently points at, without downloading anything.
 * Returns undefined when git is missing, the host is unreachable, or the ref is unknown.
 */
export async function remoteCommitOf(cloneUrl: string, ref?: string, timeoutMs = 25_000): Promise<string | undefined> {
  if (/^[0-9a-f]{7,40}$/.test(ref ?? "")) return ref;
  if (!(await commandExists("git"))) return undefined;
  const targets = ref ? [ref, `refs/heads/${ref}`, `refs/tags/${ref}`] : ["HEAD"];
  const result = await runCommand("git", ["ls-remote", cloneUrl, ...targets], {
    timeoutMs,
    maxOutputBytes: 1024 * 1024,
  });
  if (result.code !== 0) return undefined;
  for (const line of result.stdout.split(/\r?\n/)) {
    const [commit, name] = line.trim().split(/\s+/);
    if (!commit || !name) continue;
    if (name.endsWith("^{}")) continue;
    return commit;
  }
  return undefined;
}

/** True when the directory is inside a git working copy. */
export async function workingCopyCommit(directory: string): Promise<{ commit?: string; remote?: string; url?: string } | null> {
  if (!(await commandExists("git"))) return null;
  const inside = await runCommand("git", ["-C", directory, "rev-parse", "--is-inside-work-tree"], { timeoutMs: 15_000 });
  if (inside.code !== 0 || inside.stdout.trim() !== "true") return null;
  const commit = await runCommand("git", ["-C", directory, "rev-parse", "HEAD"], { timeoutMs: 15_000 });
  const url = await runCommand("git", ["-C", directory, "config", "--get", "remote.origin.url"], { timeoutMs: 15_000 });
  const branch = await runCommand("git", ["-C", directory, "rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: 15_000 });
  return {
    commit: commit.code === 0 ? commit.stdout.trim() || undefined : undefined,
    url: url.code === 0 ? url.stdout.trim() || undefined : undefined,
    ...(branch.code === 0 && branch.stdout.trim() && branch.stdout.trim() !== "HEAD"
      ? { remote: branch.stdout.trim() }
      : {}),
  };
}

/** Clone a repository source into a temporary directory and hand it to `fn`. */
export async function withRemoteCheckout<T>(
  source: string,
  options: { ref?: string; allowShorthand?: boolean } = {},
  fn: (repository: string, commit: string | undefined) => Promise<T>,
): Promise<T> {
  const parsed = parseRemoteSource(source, options.allowShorthand !== false);
  if (!parsed) throw new Error(`Not a Git repository source: ${source}`);
  const repository = mkdtempSync(join(tmpdir(), "agens-update-"));
  try {
    await cloneRepository({ ...parsed, ref: options.ref ?? parsed.ref }, repository);
    return await fn(repository, await repositoryCommit(repository));
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
}

export async function withRemoteTemplate<T>(
  source: string,
  options: RemoteTemplateOptions,
  fn: (selected: AgensTemplateFile & { repository: string; source: string; commit?: string }) => Promise<T>,
): Promise<T> {
  const parsed = parseRemoteSource(source, options.allowShorthand === true);
  if (!parsed) throw new Error(`Not a GitHub repository URL: ${source}`);
  const repository = mkdtempSync(join(tmpdir(), "agens-template-"));
  try {
    await cloneRepository({ ...parsed, ref: options.ref ?? parsed.ref }, repository);
    const selected = selectAgensTemplate(repository, { template: options.template, subpath: parsed.subpath });
    return await fn({ ...selected, repository, source, commit: await repositoryCommit(repository) });
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
}
