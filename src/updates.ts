import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

import { withExtractedArchive } from "./archive.js";
import type { Catalog } from "./catalog.js";
import { readJson, writeJson, type AgensPaths } from "./config.js";
import { findManifestFile, normalizeManifest, readManifest, readManifestFile } from "./manifest.js";
import { findAgensTemplates, parseRemoteSource, remoteCommitOf, withRemoteCheckout, workingCopyCommit } from "./remote.js";
import { findRegistryEntry, registryEntryDirectory } from "./registry.js";
import { packageRoot } from "./platform.js";
import type { SessionManager } from "./runtime/session.js";
import { ensureSkills } from "./skills.js";
import type {
  EnvironmentUpstream,
  EnvironmentUpdateView,
  InstalledEnvironment,
  Manifest,
  UpdateApplyResult,
  UpdateChanges,
  UpdateCheck,
  UpstreamKind,
} from "./types.js";
import { runCommand } from "./util/command.js";
import { sha256, slugify } from "./util/ids.js";

/** How long a cached network check stays fresh. */
export const DEFAULT_UPDATE_TTL_MS = 6 * 60 * 60 * 1000;

const IGNORED_DIRECTORY_NAMES = new Set([
  "node_modules",
  ".git",
  ".github",
  ".svn",
  ".hg",
  "dist",
  "dist-ui",
  "build",
  "workspace",
  "__pycache__",
  ".venv",
  ".cache",
  ".next",
  ".turbo",
  "coverage",
]);

/** Entries of an environment directory that are never part of the template. */
const PERSISTENT_TOP_LEVEL = new Set(["workspace", ".agents", "skills-lock.json"]);

/** Regenerated on install, so comparing it would only produce noise. */
const GENERATED_TOP_LEVEL = new Set(["workflows"]);

const MANIFEST_NAMES = new Set(["agens.yaml", "agens.yml", "agens.json", "manifest.yaml", "manifest.yml", "manifest.json"]);

/** Top-level entries a template install copies from its directory. */
const TEMPLATE_ENTRIES = new Set(["skills", "workflows", "assets", "Dockerfile", "entrypoint.sh", "README.md"]);

const MAX_HASH_BYTES = 32 * 1024 * 1024;

function isManifestFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return MANIFEST_NAMES.has(lower) || lower.endsWith(".agens");
}

export function shortCommit(commit: string | undefined): string {
  return commit ? commit.slice(0, 10) : "";
}

function hashFile(file: string): string {
  const stats = statSync(file);
  if (!stats.isFile()) return "not-file";
  if (stats.size > MAX_HASH_BYTES) return `size:${stats.size}`;
  try {
    return sha256(readFileSync(file));
  } catch {
    return "unreadable";
  }
}

export interface TreeHash {
  /** Hash over every tracked file, in path order. */
  tree: string;
  /** Slash-separated relative path -> content hash. */
  files: Record<string, string>;
}

/**
 * Hashes the template-owned files of a tree.
 * `installed` mode skips persistent entries and regenerated folders so an
 * environment directory can be compared with its upstream source, and `only`
 * limits the tree to the top-level entries an install actually copies.
 */
export function hashTree(root: string, mode: "upstream" | "installed" = "upstream", only?: Set<string>): TreeHash {
  const collected = new Map<string, string>();
  const walk = (directory: string, prefix: string): void => {
    if (collected.size > 5_000) return;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
      if (isManifestFileName(entry.name)) continue;
      if (!prefix && only && !only.has(entry.name)) continue;
      const full = join(directory, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!prefix && (PERSISTENT_TOP_LEVEL.has(entry.name) || (mode === "installed" && GENERATED_TOP_LEVEL.has(entry.name)))) continue;
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      collected.set(rel, hashFile(full));
    }
  };
  walk(root, "");
  const sorted = [...collected.entries()].sort(([left], [right]) => left.localeCompare(right));
  const files: Record<string, string> = {};
  for (const [path, hash] of sorted) files[path] = hash;
  return { tree: sha256(JSON.stringify(sorted)), files };
}

/** Top-level entries an install copies out of a template directory. */
export function templateScope(manifest: Manifest): Set<string> {
  const scope = new Set(TEMPLATE_ENTRIES);
  const local = (value: string | undefined): void => {
    if (!value || /^[a-z]+:\/\//i.test(value) || value.includes("/@") || !value.startsWith(".")) return;
    const first = value.replace(/^\.\//, "").split("/")[0];
    if (first) scope.add(first);
  };
  for (const workflow of manifest.spec.workflows) local(workflow.source);
  for (const skill of manifest.spec.skills) local(skill.source);
  if (manifest.spec.envFile) local(`./${manifest.spec.envFile}`);
  return scope;
}

/** Hashes the upstream tree exactly the way the installer would copy it. */
export function hashUpstreamTree(tree: UpstreamTree, manifest: Manifest): TreeHash {
  return hashTree(tree.directory, "upstream", tree.installAs === "template" ? templateScope(manifest) : undefined);
}

function snapshotFile(paths: AgensPaths, name: string): string {
  return join(paths.cache, "updates", `${slugify(name)}.files.json`);
}

/** The upstream file list that was last installed, kept outside the environment directory. */
export function readUpstreamSnapshot(paths: AgensPaths, name: string): Record<string, string> | null {
  const file = snapshotFile(paths, name);
  if (!existsSync(file)) return null;
  const parsed = readJson<Record<string, unknown>>(file, {});
  const files: Record<string, string> = {};
  for (const [path, hash] of Object.entries(parsed)) {
    if (typeof hash === "string") files[path] = hash;
  }
  return files;
}

export function writeUpstreamSnapshot(paths: AgensPaths, name: string, files: Record<string, string>): void {
  mkdirSync(join(paths.cache, "updates"), { recursive: true, mode: 0o700 });
  writeJson(snapshotFile(paths, name), files);
}

function looksLikeImage(source: string): boolean {
  if (source.startsWith("docker://")) return true;
  if (source.includes("://")) return false;
  if (existsSync(source)) return false;
  return /^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[a-zA-Z0-9._-]+)?(?:@sha256:[a-f0-9]{64})?$/.test(source)
    && (source.includes("/") || source.includes(":") || source.includes("@"));
}

const TEMPLATE_EXTENSIONS = [".agens", ".yaml", ".yml", ".json"];
const ARCHIVE_EXTENSIONS = [".tar.gz", ".tgz", ".tar"];

function hasExtension(value: string, extensions: string[]): boolean {
  const lower = value.toLowerCase();
  return extensions.some((extension) => lower.endsWith(extension));
}

function looksLikePath(value: string): boolean {
  return (
    value.startsWith("/")
    || value.startsWith("./")
    || value.startsWith("../")
    || value.startsWith("~")
    || /^[a-zA-Z]:[\\/]/.test(value)
    || /[\\/]/.test(value) && (hasExtension(value, TEMPLATE_EXTENSIONS) || hasExtension(value, ARCHIVE_EXTENSIONS))
  );
}

/** A relative template path may point at the caller's directory or at the packaged templates. */
function resolveTemplatePath(value: string): string {
  const here = resolve(value);
  if (existsSync(here)) return here;
  const packaged = join(packageRoot(), value.replace(/^\.\/+/, ""));
  return existsSync(packaged) ? packaged : here;
}

export interface DeriveOptions {
  template?: string;
  ref?: string;
  commit?: string;
  mode?: "template" | "directory";
}

/** Works out how to reach an environment's upstream from the source it was installed with. */
export function deriveUpstream(source: string, options: DeriveOptions = {}): EnvironmentUpstream {
  const value = source.trim();
  const upstream: EnvironmentUpstream = { kind: "none", locator: value };
  if (options.ref) upstream.ref = options.ref;
  if (options.template) upstream.template = options.template;
  if (options.commit) upstream.commit = options.commit;
  if (options.mode) upstream.mode = options.mode;

  if (value.startsWith("registry:")) return { ...upstream, kind: "registry", locator: value.slice("registry:".length) };

  // A remembered template or archive is a file path, even when it is relative.
  if (hasExtension(value, TEMPLATE_EXTENSIONS)) {
    return { ...upstream, kind: "file", locator: resolveTemplatePath(value), mode: "template" };
  }
  if (hasExtension(value, ARCHIVE_EXTENSIONS)) return { ...upstream, kind: "archive", locator: resolveTemplatePath(value) };

  if (existsSync(value)) {
    const info = statSync(value);
    if (info.isDirectory()) return { ...upstream, kind: "directory", locator: resolve(value) };
    if (info.isFile()) return { ...upstream, kind: "file", locator: resolve(value), mode: "template" };
  }

  const explicit = parseRemoteSource(value, false);
  if (explicit) {
    return {
      ...upstream,
      kind: "git",
      locator: explicit.cloneUrl,
      ...(explicit.ref ? { ref: explicit.ref } : {}),
      ...(explicit.subpath ? { subpath: explicit.subpath } : {}),
    };
  }

  const registered = findRegistryEntry(value);
  if (registered) return { ...upstream, kind: "registry", locator: registered.name };
  if (looksLikeImage(value)) return { ...upstream, kind: "image", locator: value.replace(/^docker:\/\//, "") };

  // `owner/repo` only means a repository when nothing else matched.
  const shorthand = parseRemoteSource(value, true);
  if (shorthand) return { ...upstream, kind: "git", locator: shorthand.cloneUrl };
  return { ...upstream, kind: "image", locator: value };
}

function isExplicitGitSource(source: string): boolean {
  return parseRemoteSource(source.trim(), false) !== null;
}

/** Backfills or repairs the upstream record of an installed environment. */
export function upstreamOf(installed: InstalledEnvironment): EnvironmentUpstream {
  const recorded = installed.upstream;
  if (!recorded) {
    const fromSource = deriveUpstream(installed.source);
    const mode: "template" | "directory" = fromSource.kind === "git" || fromSource.kind === "file" ? "template" : "directory";
    return { ...fromSource, mode };
  }
  // Earlier builds matched a path like `my-environments/x.agens` as an `owner/repo` shortcut.
  if (recorded.kind === "git" && !recorded.commit && !isExplicitGitSource(installed.source)) {
    return deriveUpstream(installed.source, { ...(recorded.template ? { template: recorded.template } : {}) });
  }
  return recorded;
}

interface UpstreamTree {
  /** Directory that holds the template and its skills, workflows, and build files. */
  directory: string;
  /** Single template file, when the environment was installed from one. */
  templateFile?: string;
  /** How the update must be reinstalled, mirroring the original install. */
  installAs: "template" | "directory";
  /** Commit for git sources. */
  commit?: string;
}

function registryDirectory(locator: string): string {
  const entry = findRegistryEntry(locator);
  if (!entry) return "";
  const directory = registryEntryDirectory(entry);
  return directory && existsSync(directory) && findManifestFile(directory) ? directory : "";
}

/** Picks the template to update and returns the tree an install would copy. */
function materialize(root: string, upstream: EnvironmentUpstream, commit: string | undefined, nameHint?: string): UpstreamTree {
  const base = upstream.subpath ? resolve(root, upstream.subpath) : root;
  if (upstream.template) {
    const templateFile = resolve(root, upstream.template);
    if (!existsSync(templateFile)) throw new Error(`The template "${upstream.template}" is no longer in ${upstream.locator}`);
    return {
      directory: resolve(templateFile, ".."),
      templateFile,
      installAs: "template",
      ...(commit ? { commit } : {}),
    };
  }
  if (upstream.mode === "directory" || findManifestFile(base)) {
    return { directory: base, installAs: "directory", ...(commit ? { commit } : {}) };
  }
  const templates = findAgensTemplates(base);
  if (!templates.length) {
    throw new Error(`No .agens template was found in ${upstream.locator}. Reinstall the environment to enable updates.`);
  }
  let chosen: string | undefined;
  if (templates.length === 1) chosen = templates[0]!.file;
  else if (nameHint) {
    const wanted = [nameHint, slugify(nameHint)];
    const matches = templates.filter((entry) => wanted.includes(entry.name) || wanted.includes(slugify(entry.name)));
    if (matches.length === 1) chosen = matches[0]!.file;
  }
  if (!chosen) {
    throw new Error(`Multiple .agens templates are in ${upstream.locator}. Reinstall with --template <name> so agens knows which one to update.`);
  }
  return { directory: resolve(chosen, ".."), templateFile: chosen, installAs: "template", ...(commit ? { commit } : {}) };
}

/** Opens the upstream tree, cloning a git source or extracting an archive into a temporary directory. */
export async function withUpstreamTree<T>(
  upstream: EnvironmentUpstream,
  fn: (tree: UpstreamTree) => Promise<T>,
  options: { nameHint?: string } = {},
): Promise<T> {
  if (upstream.kind === "git") {
    return withRemoteCheckout(upstream.locator, { ref: upstream.ref }, (repository, commit) =>
      fn(materialize(repository, upstream, commit, options.nameHint)));
  }
  if (upstream.kind === "directory") {
    if (!existsSync(upstream.locator)) throw new Error(`The source directory is gone: ${upstream.locator}`);
    return fn(materialize(upstream.locator, upstream, undefined, options.nameHint));
  }
  if (upstream.kind === "file") {
    if (!existsSync(upstream.locator)) throw new Error(`The template file is gone: ${upstream.locator}`);
    return fn({
      directory: resolve(upstream.locator, ".."),
      templateFile: upstream.locator,
      installAs: "template",
      ...(upstream.commit ? { commit: upstream.commit } : {}),
    });
  }
  if (upstream.kind === "registry") {
    const directory = registryDirectory(upstream.locator);
    if (!directory) throw new Error(`Registry entry "${upstream.locator}" has no local template directory`);
    return fn(materialize(directory, upstream, undefined, options.nameHint));
  }
  if (upstream.kind === "archive") {
    if (!existsSync(upstream.locator)) throw new Error(`The installed archive is no longer available: ${upstream.locator}`);
    return withExtractedArchive(upstream.locator, async (directory) => fn(materialize(directory, upstream, undefined, options.nameHint)));
  }
  if (upstream.kind === "image") throw new Error("A Docker image source has no template files to read");
  throw new Error("This environment has no usable source. Reinstall it from a directory, archive, or repository to enable updates.");
}

function manifestOf(tree: UpstreamTree): Manifest {
  return tree.templateFile ? readManifestFile(tree.templateFile) : readManifest(tree.directory);
}

/**
 * Normalizes a manifest the way an install into the environment directory would store it, so an
 * environment installed under a different name still compares equal to its own template.
 */
function shapeForComparison(manifest: Manifest, installed: InstalledEnvironment): Manifest {
  const copy = JSON.parse(JSON.stringify({ ...manifest, sourceDir: installed.directory })) as Manifest;
  copy.metadata = { ...copy.metadata, name: installed.name };
  delete copy.hash;
  const shape = normalizeManifest(copy as unknown as Record<string, unknown>, { directory: installed.directory });
  // Secret values are user-managed. The template ships empty placeholders, so
  // comparing the installed value with the placeholder would report a change
  // on every check and recreate the container forever. Redact secrets before
  // the section and hash comparison; the install merge still preserves them.
  const secretNames = new Set<string>();
  for (const [name, spec] of Object.entries(shape.spec.envNonDisclosure ?? {})) {
    secretNames.add(name);
    spec.value = "";
  }
  for (const name of secretNames) {
    if (name in shape.spec.env) shape.spec.env[name] = "";
  }
  delete shape.hash;
  shape.hash = sha256(JSON.stringify(shape));
  return shape;
}

const SECTIONS: Record<string, (manifest: Manifest) => unknown> = {
  metadata: (manifest) => manifest.metadata,
  image: (manifest) => manifest.spec.image,
  platform: (manifest) => manifest.spec.platform,
  desktop: (manifest) => manifest.spec.desktop,
  workspace: (manifest) => manifest.spec.workspace,
  resources: (manifest) => manifest.spec.resources,
  runtime: (manifest) => manifest.spec.runtime,
  mcp: (manifest) => manifest.spec.mcp,
  skills: (manifest) => manifest.spec.skills,
  workflows: (manifest) => manifest.spec.workflows,
  permissions: (manifest) => manifest.spec.permissions,
  env: (manifest) => manifest.spec.env,
  health: (manifest) => manifest.spec.health,
  container: (manifest) => manifest.spec.container,
};

const CONTAINER_SECTIONS = new Set([
  "image",
  "platform",
  "desktop",
  "workspace",
  "resources",
  "runtime",
  "container",
  "permissions",
  "env",
  "health",
]);

function stable(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${key}:${stable(record[key])}`).join(",")}}`;
}

function namedEntries(values: unknown): Map<string, string> {
  const output = new Map<string, string>();
  if (!Array.isArray(values)) return output;
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const name = typeof record.name === "string" && record.name ? record.name : typeof record.path === "string" ? record.path : "";
    if (!name) continue;
    output.set(name, stable(record));
  }
  return output;
}

function onlyIn(left: Map<string, string>, right: Map<string, string>): string[] {
  return [...left.keys()].filter((key) => !right.has(key)).sort((a, b) => a.localeCompare(b));
}

function changedValues(left: Map<string, string>, right: Map<string, string>): string[] {
  return [...left.keys()]
    .filter((key) => right.has(key) && left.get(key) !== right.get(key))
    .sort((a, b) => a.localeCompare(b));
}

function sortUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function prefixHash(files: Record<string, string>, prefix: string): string {
  const entries = Object.entries(files)
    .filter(([path]) => path === prefix || path.startsWith(`${prefix}/`))
    .sort(([left], [right]) => left.localeCompare(right));
  return sha256(JSON.stringify(entries));
}

function isBuildFile(path: string): boolean {
  const name = path.split("/").pop() ?? "";
  return /^dockerfile(\..*)?$/i.test(name) || /^entrypoint[^/]*\.(sh|bash|zsh)$/i.test(name);
}

function emptyChanges(): UpdateChanges {
  return {
    template: false,
    sections: [],
    filesAdded: [],
    filesChanged: [],
    filesRemoved: [],
    skillsAdded: [],
    skillsChanged: [],
    skillsRemoved: [],
    workflowsAdded: [],
    workflowsChanged: [],
    workflowsRemoved: [],
    mcpAdded: [],
    mcpRemoved: [],
    mcpChanged: [],
    container: false,
    image: false,
    dockerfile: false,
  };
}

export interface CompareInput {
  oldManifest: Manifest;
  newManifest: Manifest;
  /** Upstream files recorded when the environment was last installed or updated. */
  baseline: Record<string, string> | null;
  /** Files in the upstream source right now. */
  upstreamFiles: Record<string, string>;
  /** Files of the installed environment, used when there is no baseline yet. */
  envFiles: Record<string, string>;
}

export interface CompareResult {
  changes: UpdateChanges;
  any: boolean;
}

/** Compares an upstream source with what is installed and groups the differences by area. */
export function compareEnvironment(input: CompareInput): CompareResult {
  const { oldManifest, newManifest, baseline, upstreamFiles, envFiles } = input;
  const sections: string[] = [];
  for (const [key, read] of Object.entries(SECTIONS)) {
    if (stable(read(oldManifest)) !== stable(read(newManifest))) sections.push(key);
  }
  const template = oldManifest.hash !== newManifest.hash || sections.length > 0;

  const oldSkills = namedEntries(oldManifest.spec.skills);
  const newSkills = namedEntries(newManifest.spec.skills);
  const oldWorkflows = namedEntries(oldManifest.spec.workflows);
  const newWorkflows = namedEntries(newManifest.spec.workflows);
  const oldMcp = namedEntries(oldManifest.spec.mcp);
  const newMcp = namedEntries(newManifest.spec.mcp);

  const changes: UpdateChanges = emptyChanges();
  changes.template = template;
  changes.sections = sections;

  const skillFor = (path: string) => newManifest.spec.skills.find(
    (skill) => skill.path === path || path.startsWith(`${skill.path}/`),
  );

  if (baseline) {
    for (const [path, hash] of Object.entries(upstreamFiles)) {
      if (!(path in baseline)) changes.filesAdded.push(path);
      else if (baseline[path] !== hash) changes.filesChanged.push(path);
    }
    for (const path of Object.keys(baseline)) {
      if (path in upstreamFiles) continue;
      // A skill with its own source is installed by download or an installer, so it is
      // not a template file and must not be reported or deleted as one.
      if (skillFor(path)?.source) continue;
      changes.filesRemoved.push(path);
    }
  }
  changes.filesAdded = sortUnique(changes.filesAdded);
  changes.filesChanged = sortUnique(changes.filesChanged);
  changes.filesRemoved = sortUnique(changes.filesRemoved);

  const skillFilesDiffer = (path: string): boolean => {
    if (!baseline || !(path in upstreamFiles)) return false;
    return prefixHash(baseline, path) !== prefixHash(upstreamFiles, path);
  };
  const touchedSkills = sortUnique([
    ...changedValues(oldSkills, newSkills),
    ...[...newSkills.keys()].filter(skillFilesDiffer),
    ...changes.filesChanged.filter((path) => Boolean(skillFor(path))),
  ]);
  changes.skillsAdded = onlyIn(newSkills, oldSkills);
  changes.skillsChanged = touchedSkills;
  changes.skillsRemoved = onlyIn(oldSkills, newSkills);

  const workflowSource = (name: string): string => {
    const entry = newManifest.spec.workflows.find((workflow) => workflow.name === name);
    return typeof entry?.source === "string" ? entry.source.replace(/^\.\//, "") : "";
  };
  changes.workflowsAdded = onlyIn(newWorkflows, oldWorkflows);
  changes.workflowsChanged = sortUnique([
    ...changedValues(oldWorkflows, newWorkflows),
    ...(baseline
      ? [...newWorkflows.keys()].filter((name) => {
          const source = workflowSource(name);
          return source ? prefixHash(baseline, source) !== prefixHash(upstreamFiles, source) : false;
        })
      : []),
  ]);
  changes.workflowsRemoved = onlyIn(oldWorkflows, newWorkflows);

  changes.mcpAdded = onlyIn(newMcp, oldMcp);
  changes.mcpChanged = changedValues(oldMcp, newMcp);
  changes.mcpRemoved = onlyIn(oldMcp, newMcp);

  const buildFilesChanged = sortUnique([
    ...Object.keys(upstreamFiles).filter(isBuildFile),
    ...Object.keys(baseline ?? envFiles).filter(isBuildFile),
  ]).some((path) => upstreamFiles[path] !== (baseline ?? envFiles)[path]);

  changes.image = stable(oldManifest.spec.image) !== stable(newManifest.spec.image);
  changes.dockerfile = buildFilesChanged;
  changes.container = changes.image || buildFilesChanged || sections.some((section) => CONTAINER_SECTIONS.has(section));

  const any = template
    || changes.filesAdded.length > 0
    || changes.filesChanged.length > 0
    || changes.filesRemoved.length > 0
    || changes.skillsAdded.length > 0
    || changes.skillsChanged.length > 0
    || changes.skillsRemoved.length > 0
    || changes.workflowsAdded.length > 0
    || changes.workflowsChanged.length > 0
    || changes.workflowsRemoved.length > 0
    || changes.mcpAdded.length > 0
    || changes.mcpRemoved.length > 0
    || changes.mcpChanged.length > 0;

  return { changes, any };
}

/** Short human-readable lines describing what an update contains. */
export function describeChanges(changes: UpdateChanges | undefined): string[] {
  if (!changes) return [];
  const lines: string[] = [];
  if (changes.template) lines.push(`Template changed (${changes.sections.join(", ") || "metadata"})`);
  const push = (label: string, values: string[]): void => {
    if (!values.length) return;
    lines.push(`${label}: ${values.slice(0, 6).join(", ")}${values.length > 6 ? ` (+${values.length - 6} more)` : ""}`);
  };
  push("Skills added", changes.skillsAdded);
  push("Skills changed", changes.skillsChanged);
  push("Skills removed", changes.skillsRemoved);
  push("Workflows added", changes.workflowsAdded);
  push("Workflows changed", changes.workflowsChanged);
  push("Workflows removed", changes.workflowsRemoved);
  push("MCP servers added", changes.mcpAdded);
  push("MCP servers changed", changes.mcpChanged);
  push("MCP servers unlinked from this environment", changes.mcpRemoved);
  if (changes.image) lines.push("Container image reference changed");
  else if (changes.dockerfile) lines.push("Dockerfile or entrypoint changed");
  else if (changes.container) lines.push("Container settings changed (the container is recreated)");
  push("Files added", changes.filesAdded);
  push("Files changed", changes.filesChanged);
  push("Files removed", changes.filesRemoved);
  return lines;
}

/** Card view built from the cached check of an installed environment. */
export function updateView(installed: InstalledEnvironment): EnvironmentUpdateView | undefined {
  const check = installed.update;
  if (!check) return undefined;
  return {
    available: check.available,
    kind: check.kind,
    source: check.source,
    checkedAt: check.checkedAt,
    currentVersion: check.currentVersion,
    ...(check.remoteVersion ? { remoteVersion: check.remoteVersion } : {}),
    ...(check.remoteCommit ? { remoteCommit: check.remoteCommit } : {}),
    summary: check.available ? (check.summary?.length ? check.summary : describeChanges(check.changes)).slice(0, 8) : [],
    ...(check.note ? { note: check.note } : {}),
    ...(check.error ? { error: check.error } : {}),
  };
}

export interface CheckOptions {
  /** Ignore the cache and contact the source. */
  force?: boolean;
  /** Read the source and describe every change. */
  deep?: boolean;
  ttlMs?: number;
  /** Skip the extra lookup of a local source repository's remote head. */
  repoNote?: boolean;
  /** Never download a source: report that an update exists and leave the details to a full check. */
  quick?: boolean;
  log?: (line: string) => void;
}

function saveCheck(
  catalog: Catalog,
  installed: InstalledEnvironment,
  upstream: EnvironmentUpstream,
  check: UpdateCheck,
  extra: { tree?: string; commit?: string } = {},
): UpdateCheck {
  const merged: EnvironmentUpstream = {
    ...upstream,
    checkedAt: check.checkedAt,
    available: check.available,
    ...(extra.tree ? { tree: extra.tree } : {}),
    ...(extra.commit ? { commit: extra.commit } : {}),
    ...(check.remoteCommit ? { remoteCommit: check.remoteCommit } : {}),
    ...(check.remoteVersion ? { remoteVersion: check.remoteVersion } : {}),
  };
  delete merged.error;
  if (check.error) merged.error = check.error;
  const withSummary: UpdateCheck = check.available
    ? { ...check, summary: describeChanges(check.changes) }
    : { ...check, changes: undefined, summary: [] };
  catalog.saveInstalled({ ...installed, upstream: merged, update: withSummary, updatedAt: check.checkedAt });
  catalog.journal.record({
    env: check.env,
    kind: "update.check",
    actor: "agens",
    summary: check.available
      ? `Update available for ${check.env}${check.remoteVersion && check.remoteVersion !== check.currentVersion ? ` (v${check.remoteVersion})` : ""} from ${check.kind} ${check.source}`
      : check.error
        ? `Update check for ${check.env} failed: ${check.error}`
        : `${check.env} is up to date with ${check.kind} ${check.source}`,
    detail: {
      available: check.available,
      currentVersion: check.currentVersion,
      remoteVersion: check.remoteVersion,
      currentCommit: check.currentCommit,
      remoteCommit: check.remoteCommit,
      summary: check.summary,
      note: check.note,
      error: check.error,
    },
  });
  return withSummary;
}

/** Checks one environment for an update and caches the result on its catalog entry. */
export async function checkUpdate(catalog: Catalog, name: string, options: CheckOptions = {}): Promise<UpdateCheck> {
  const installed = catalog.get(name);
  if (!installed) throw new Error(`Environment "${name}" is not installed`);
  const upstream = upstreamOf(installed);
  const now = Date.now();
  const base: UpdateCheck = {
    env: name,
    kind: upstream.kind,
    source: upstream.locator || installed.source,
    checkedAt: now,
    checkable: false,
    available: false,
    deep: false,
    currentVersion: installed.version,
  };

  // Only network-backed sources use the cache; local sources are re-read on every check.
  const cached = installed.update;
  const networked = upstream.kind === "git" || upstream.kind === "image";
  if (networked && !options.force && !options.deep && cached && now - cached.checkedAt < (options.ttlMs ?? DEFAULT_UPDATE_TTL_MS)) {
    return cached;
  }

  if (upstream.kind === "none") {
    return saveCheck(catalog, installed, upstream, {
      ...base,
      error: "The install source is not remembered. Reinstall the environment to enable updates.",
    });
  }
  if (upstream.kind === "image") {
    return saveCheck(catalog, installed, upstream, await checkImageUpdate(base));
  }

  let oldManifest: Manifest;
  try {
    oldManifest = catalog.manifest(name);
  } catch (error) {
    return saveCheck(catalog, installed, upstream, { ...base, error: messageOf(error) });
  }

  // A git source starts with a free `ls-remote`; only a differing commit costs a clone.
  if (upstream.kind === "git") {
    const remote = await remoteCommitOf(upstream.locator, upstream.ref);
    if (!remote) {
      return saveCheck(catalog, installed, upstream, {
        ...base,
        error: `Could not reach ${upstream.locator}. Check the network, then run \`agens update ${name} --check --force\`.`,
      });
    }
    const cheap = { ...base, currentCommit: upstream.commit, remoteCommit: remote };
    if (upstream.commit === remote && !options.deep) {
      return saveCheck(catalog, installed, upstream, { ...cheap, checkable: true, available: false });
    }
    if (options.quick) {
      // Starting an environment must not wait for a clone: report and move on.
      return saveCheck(catalog, installed, upstream, {
        ...cheap,
        checkable: true,
        available: Boolean(upstream.commit && remote !== upstream.commit),
        ...(upstream.commit ? {} : { note: "The source commit is not recorded yet; run `agens update --check` to record it." }),
      });
    }
    try {
      return await withUpstreamTree(
        upstream,
        async (tree) => {
          const detail = await describeTree(cheap, catalog, installed, upstream, oldManifest, tree);
          return saveCheck(catalog, installed, upstream, detail.check, { tree: detail.tree, commit: tree.commit ?? remote });
        },
        { nameHint: installed.name },
      );
    } catch (error) {
      return saveCheck(catalog, installed, upstream, {
        ...cheap,
        checkable: true,
        available: true,
        error: messageOf(error),
      });
    }
  }

  try {
    return await withUpstreamTree(upstream, async (tree) => {
      const detail = await describeTree(base, catalog, installed, upstream, oldManifest, tree);
      if (options.repoNote !== false && !detail.check.available && (upstream.kind === "directory" || upstream.kind === "file")) {
        const note = await repositoryBehindNote(tree.directory);
        if (note) detail.check.note = note;
      }
      return saveCheck(catalog, installed, upstream, detail.check, { tree: detail.tree, ...(tree.commit ? { commit: tree.commit } : {}) });
    }, { nameHint: installed.name });
  } catch (error) {
    return saveCheck(catalog, installed, upstream, { ...base, error: messageOf(error) });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface TreeDetail {
  check: UpdateCheck;
  tree: string;
}

/** Reads an upstream tree and turns it into an UpdateCheck, with per-file detail. */
async function describeTree(
  base: UpdateCheck,
  catalog: Catalog,
  installed: InstalledEnvironment,
  upstream: EnvironmentUpstream,
  oldManifest: Manifest,
  tree: UpstreamTree,
): Promise<TreeDetail> {
  const newManifest = manifestOf(tree);
  const oldShape = shapeForComparison(oldManifest, installed);
  const newShape = shapeForComparison(newManifest, installed);
  const upstreamHash = hashUpstreamTree(tree, newManifest);
  const commit = tree.commit ?? (await workingCopyCommit(tree.directory))?.commit;
  const withCommit: UpdateCheck = {
    ...base,
    remoteVersion: newManifest.metadata.version,
    ...(commit ? { remoteCommit: commit } : {}),
    ...(commit && upstream.commit ? { currentCommit: upstream.commit } : {}),
  };
  const manifestChanged = oldShape.hash !== newShape.hash;
  const treeChanged = Boolean(upstream.tree) && upstream.tree !== upstreamHash.tree;
  const commitChanged = Boolean(upstream.commit && commit && upstream.commit !== commit);
  // Environments installed before update tracking existed have no recorded source list,
  // so they are compared against the files that are installed right now.
  const snapshot = readUpstreamSnapshot(catalog.paths, installed.name);
  const envFiles = hashTree(installed.directory, "installed").files;
  const compare = compareEnvironment({
    oldManifest: oldShape,
    newManifest: newShape,
    baseline: snapshot ?? envFiles,
    upstreamFiles: upstreamHash.files,
    envFiles,
  });
  const available = compare.any || manifestChanged || treeChanged || commitChanged;
  // Once the installed files match the source, remember the source list for exact future diffs.
  if (!snapshot && !available) writeUpstreamSnapshot(catalog.paths, installed.name, upstreamHash.files);
  return {
    check: {
      ...withCommit,
      checkable: true,
      available,
      deep: true,
      changes: compare.changes,
      ...(snapshot ? {} : { note: "Compared against the installed files. The first update records the exact source list." }),
    },
    tree: upstreamHash.tree,
  };
}

async function repositoryBehindNote(directory: string): Promise<string | undefined> {
  const info = await workingCopyCommit(directory);
  if (!info?.commit || !info.url) return undefined;
  const remote = await remoteCommitOf(info.url, info.remote);
  if (!remote || remote === info.commit) return undefined;
  return `The local copy of ${info.url} is at ${shortCommit(info.commit)} but ${info.remote ?? "its default branch"} is at ${shortCommit(remote)}.`;
}

async function checkImageUpdate(base: UpdateCheck): Promise<UpdateCheck> {
  const cli = process.env.AGENS_DOCKER?.trim() || "docker";
  try {
    const local = await runCommand(cli, ["image", "inspect", "--format", "{{index .RepoDigests 0}}", base.source], { timeoutMs: 30_000 });
    const localDigest = local.code === 0 ? local.stdout.trim().split("@").pop() : undefined;
    const remote = await runCommand(cli, ["manifest", "inspect", base.source], { timeoutMs: 60_000, maxOutputBytes: 4 * 1024 * 1024 });
    const remoteDigest = remote.code === 0 ? digestOfManifestResponse(JSON.parse(remote.stdout) as unknown) : undefined;
    if (!remoteDigest) {
      return { ...base, checkable: true, available: false, note: "Image digest unknown; `agens update` re-pulls the image." };
    }
    return {
      ...base,
      checkable: true,
      available: Boolean(localDigest && localDigest !== remoteDigest),
      ...(localDigest ? { currentCommit: localDigest.slice(0, 19) } : {}),
      remoteCommit: remoteDigest.slice(0, 19),
    };
  } catch {
    return { ...base, checkable: true, available: false, note: "Image digest unknown; `agens update` re-pulls the image." };
  }
}

function digestOfManifestResponse(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const digest = digestOfManifestResponse(entry);
      if (digest) return digest;
    }
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const descriptor = record.Descriptor && typeof record.Descriptor === "object"
    ? (record.Descriptor as Record<string, unknown>).digest
    : undefined;
  if (typeof descriptor === "string") return descriptor;
  if (typeof record.digest === "string") return record.digest;
  if (Array.isArray(record.manifests)) return digestOfManifestResponse(record.manifests);
  return undefined;
}

export interface CheckAllOptions extends CheckOptions {
  concurrency?: number;
}

/** Checks every installed environment. Used by the CLI report and the app startup sweep. */
export async function checkAllUpdates(catalog: Catalog, options: CheckAllOptions = {}): Promise<UpdateCheck[]> {
  const names = catalog.list().map((entry) => entry.name);
  const limit = Math.max(1, Math.min(options.concurrency ?? 4, names.length || 1));
  const output: UpdateCheck[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= names.length) return;
      const name = names[index]!;
      try {
        output.push(await checkUpdate(catalog, name, options));
      } catch (error) {
        output.push({
          env: name,
          kind: "none",
          source: "",
          checkedAt: Date.now(),
          checkable: false,
          available: false,
          deep: false,
          currentVersion: "",
          error: messageOf(error),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return output.sort((left, right) => left.env.localeCompare(right.env));
}

/** Background sweep for when agens starts up: it never blocks the caller. */
export function startUpdateSweep(catalog: Catalog, options: { log?: (line: string) => void; delayMs?: number } = {}): { cancel: () => void } {
  const log = options.log ?? (() => undefined);
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const checks = await checkAllUpdates(catalog);
        const available = checks.filter((check) => check.available);
        if (available.length) {
          log(`Update available for ${available.length} environment(s): ${available.map((check) => check.env).join(", ")}.`);
          log("Run `agens update --check` for details, or `agens update` to apply them.");
        }
      } catch (error) {
        log(`Update check failed: ${messageOf(error)}`);
      }
    })();
  }, options.delayMs ?? 1_500);
  timer.unref?.();
  return {
    cancel: () => clearTimeout(timer),
  };
}

export interface ApplyOptions {
  force?: boolean;
  /** Pull the image even when it already exists locally. */
  pull?: boolean;
  /** Restart the environment when it was running. Default true. */
  restart?: boolean;
  /** Recreate the container even when the template says it is unchanged. */
  recreate?: boolean;
  log?: (line: string) => void;
}

/** Fetches the upstream source and applies it to an installed environment. */
export async function applyUpdate(
  catalog: Catalog,
  manager: SessionManager,
  name: string,
  options: ApplyOptions = {},
): Promise<UpdateApplyResult> {
  const log = options.log ?? (() => undefined);
  const installed = catalog.get(name);
  if (!installed) throw new Error(`Environment "${name}" is not installed`);
  const upstream = upstreamOf(installed);
  const oldManifest = catalog.manifest(name);
  const session = manager.getSession(name);
  const wasRunning = Boolean(session && !["stopped", "stopping", "error"].includes(session.state));
  const result: UpdateApplyResult = {
    env: name,
    updated: false,
    fromVersion: installed.version,
    toVersion: installed.version,
    ...(upstream.commit ? { fromCommit: upstream.commit } : {}),
    summary: [],
    containerRecreated: false,
    imagePulled: false,
    imageBuilt: false,
    wasRunning,
    restarted: false,
    mcpLinked: [],
    mcpUnlinked: [],
    log: [],
  };
  const note = (line: string): void => {
    result.log.push(line);
    log(line);
  };

  if (upstream.kind === "image") return applyImageUpdate(catalog, manager, installed, upstream, result, note, options);

  return withUpstreamTree(
    upstream,
    async (tree) => {
      const newManifest = manifestOf(tree);
      const oldShape = shapeForComparison(oldManifest, installed);
      const newShape = shapeForComparison(newManifest, installed);
      result.toVersion = newManifest.metadata.version;
      if (tree.commit) result.toCommit = tree.commit;
      const upstreamHash = hashUpstreamTree(tree, newManifest);
      const baseline = readUpstreamSnapshot(manager.paths, name);
      const envFiles = hashTree(installed.directory, "installed").files;
      const compare = compareEnvironment({
        oldManifest: oldShape,
        newManifest: newShape,
        // Legacy environments have no recorded source list yet, so describe the change
        // against what is installed and delete files only after a real snapshot exists.
        baseline: baseline ?? envFiles,
        upstreamFiles: upstreamHash.files,
        envFiles,
      });
      result.changes = compare.changes;
      result.summary = describeChanges(compare.changes);

      const treeChanged = Boolean(upstream.tree) && upstream.tree !== upstreamHash.tree;
      const manifestChanged = oldShape.hash !== newShape.hash;
      const commitChanged = Boolean(upstream.commit && tree.commit && upstream.commit !== tree.commit);
      const nothingChanged = !compare.any && !treeChanged && !manifestChanged && !commitChanged;
      if (nothingChanged && !options.force && options.recreate !== true) {
        note(`${name} is already up to date (${newManifest.metadata.version}).`);
        writeUpstreamSnapshot(manager.paths, name, upstreamHash.files);
        saveApplied(catalog, installed, upstream, {
          version: newManifest.metadata.version,
          tree: upstreamHash.tree,
          commit: tree.commit,
          changes: compare.changes,
          available: false,
        });
        return result;
      }

      if (wasRunning && session) {
        note(`Stopping ${session.id}…`);
        await manager.stop(session.id, { notifyAgent: true });
      }

      // Reinstalling over an existing directory keeps the workspace, downloaded skills,
      // and global MCP credentials untouched.
      const sourceOptions = { name: installed.name, source: installed.source };
      const reinstalled = tree.installAs === "template" && tree.templateFile
        ? await catalog.installFromTemplateFile(tree.templateFile, sourceOptions)
        : await catalog.installFromDirectory(tree.directory, sourceOptions);

      // Delete files the upstream removed, but only those known to come from the template.
      if (baseline) {
        for (const path of compare.changes.filesRemoved) {
          if (isManifestFileName(basename(path))) continue;
          const target = resolve(reinstalled.directory, path);
          const inside = relative(reinstalled.directory, target);
          if (!inside || inside.startsWith("..") || isAbsoluteLike(inside)) continue;
          if (!existsSync(target)) continue;
          rmSync(target, { recursive: true, force: true });
          note(`Removed ${path}`);
        }
      } else {
        note("No previous source snapshot: files removed upstream are handled by the next update.");
      }

      const skillSync = await ensureSkills(newManifest, reinstalled.directory, { force: true, log: note });

      const linked = newManifest.spec.mcp.map((server) => server.name);
      const before = installed.mcp ?? oldManifest.spec.mcp.map((server) => server.name);
      result.mcpLinked = linked.filter((server) => !before.includes(server));
      result.mcpUnlinked = before.filter((server) => !linked.includes(server));
      if (result.mcpLinked.length) note(`Linked new MCP servers: ${result.mcpLinked.join(", ")}`);
      if (result.mcpUnlinked.length) note(`Unlinked from ${name} only, the global MCP config is kept: ${result.mcpUnlinked.join(", ")}`);

      const wantsContainer = compare.changes.container || options.recreate === true || newManifest.spec.image !== oldManifest.spec.image;
      if (wantsContainer) {
        const container = manager.containerNameFor(name);
        if (await manager.docker.containerExists(container)) {
          note(`Removing ${container} so it is rebuilt from the updated template. Persistent storage is kept.`);
          await manager.docker.removeContainer(container);
          result.containerRecreated = true;
        }
        if (compare.changes.image || options.pull === true) {
          if (options.pull !== false && (options.pull === true || !(await manager.docker.imageExists(newManifest.spec.image)))) {
            await manager.docker.pull(newManifest.spec.image, note);
            result.imagePulled = true;
          }
        }
        const imagePinnedByDigest = /@sha256:[0-9a-f]{64}$/i.test(newManifest.spec.image);
        if (compare.changes.dockerfile && existsSync(join(reinstalled.directory, "Dockerfile"))) {
          if (imagePinnedByDigest) {
            note("Skipping Dockerfile build: spec.image is digest-pinned. Publish a new image and update the digest instead.");
          } else {
            await manager.docker.build(newManifest.spec.image, reinstalled.directory, {
              labels: {
                "com.agens.env": name,
                "com.agens.image": "1",
              },
              onLine: (line) => note(`Build · ${line}`),
            });
            catalog.rememberImage(name, newManifest.spec.image);
            note(`Built ${newManifest.spec.image} from the updated Dockerfile.`);
            result.imageBuilt = true;
          }
        }
      }

      saveApplied(catalog, installed, upstream, {
        version: newManifest.metadata.version,
        tree: upstreamHash.tree,
        commit: tree.commit,
        changes: compare.changes,
        available: false,
        installed: reinstalled,
      });
      manager.journal.record({
        env: name,
        kind: "env.update",
        actor: "user",
        summary: `Updated ${name} ${result.fromVersion} -> ${result.toVersion}${tree.commit ? ` (${shortCommit(tree.commit)})` : ""}${result.containerRecreated ? ", container recreated" : ""}${result.restarted ? ", restarted" : ""}`,
        detail: { changes: compare.changes, summary: result.summary, log: result.log, mcpLinked: result.mcpLinked, mcpUnlinked: result.mcpUnlinked },
      });
      writeUpstreamSnapshot(manager.paths, name, upstreamHash.files);
      result.updated = true;
      note(`Updated ${name} to ${newManifest.metadata.version}${tree.commit ? ` (${shortCommit(tree.commit)})` : ""}.`);

      if (skillSync.errors.length) {
        throw new Error(
          `${name} was updated, but required skills failed:\n${skillSync.errors.map((error) => `- ${error.skill}: ${error.error}`).join("\n")}`,
        );
      }

      if (wasRunning && session && options.restart !== false) {
        note(`Starting ${name} with the updated template…`);
        await manager.start(name, { viewer: true, pull: options.pull === true, onLog: note });
        manager.setAgentNotice(
          name,
          `This environment was updated to ${newManifest.metadata.version}${tree.commit ? ` (${shortCommit(tree.commit)})` : ""}. Skills and workflows now match the source; the container was recreated.`,
        );
        result.restarted = true;
      }
      return result;
    },
    { nameHint: installed.name },
  );
}

function isAbsoluteLike(path: string): boolean {
  return path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

interface AppliedInfo {
  version: string;
  tree: string;
  commit?: string;
  changes: UpdateChanges;
  available: boolean;
  installed?: InstalledEnvironment;
}

function saveApplied(
  catalog: Catalog,
  previous: InstalledEnvironment,
  upstream: EnvironmentUpstream,
  info: AppliedInfo,
): void {
  const now = Date.now();
  const base = info.installed ?? previous;
  const next: InstalledEnvironment = {
    ...base,
    installedAt: previous.installedAt,
    updatedAt: now,
    upstream: {
      ...upstream,
      tree: info.tree,
      ...(info.commit ? { commit: info.commit } : {}),
      checkedAt: now,
      available: info.available,
      ...(info.commit ? { remoteCommit: info.commit } : {}),
      remoteVersion: info.version,
    },
    update: {
      env: previous.name,
      kind: upstream.kind,
      source: upstream.locator || previous.source,
      checkedAt: now,
      checkable: true,
      available: info.available,
      deep: true,
      currentVersion: info.version,
      remoteVersion: info.version,
      ...(info.commit ? { currentCommit: info.commit, remoteCommit: info.commit } : {}),
      // Only show a change list while something is still pending.
      ...(info.available ? { changes: info.changes, summary: describeChanges(info.changes) } : {}),
    },
  };
  delete next.upstream!.error;
  catalog.saveInstalled(next);
}

async function applyImageUpdate(
  catalog: Catalog,
  manager: SessionManager,
  installed: InstalledEnvironment,
  upstream: EnvironmentUpstream,
  result: UpdateApplyResult,
  note: (line: string) => void,
  options: ApplyOptions,
): Promise<UpdateApplyResult> {
  const manifest = catalog.manifest(installed.name);
  const session = manager.getSession(installed.name);
  const wasRunning = Boolean(session && !["stopped", "stopping", "error"].includes(session.state));
  const before = await manager.imageDigest(manifest.spec.image);
  if (options.pull !== false) {
    await manager.docker.pull(manifest.spec.image, note);
    result.imagePulled = true;
  }
  const after = await manager.imageDigest(manifest.spec.image);
  const changed = Boolean(before && after && before !== after);
  result.updated = changed || options.recreate === true;
  result.summary = changed ? ["Container image was refreshed"] : ["Image already current"];
  if (changed || options.recreate === true) {
    if (wasRunning && session) await manager.stop(session.id, { notifyAgent: true });
    const container = manager.containerNameFor(installed.name);
    if (await manager.docker.containerExists(container)) {
      await manager.docker.removeContainer(container);
      note(`Removed ${container} so the new image is used. Persistent storage is kept.`);
      result.containerRecreated = true;
    }
    if (wasRunning && session && options.restart !== false) {
      await manager.start(installed.name, { viewer: true, pull: false, onLog: note });
      result.restarted = true;
    }
  }
  catalog.saveInstalled({
    ...installed,
    updatedAt: Date.now(),
    upstream: { ...upstream, checkedAt: Date.now(), available: false },
  });
  return result;
}

export type { UpstreamKind };
