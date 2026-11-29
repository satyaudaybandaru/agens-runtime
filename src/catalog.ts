import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { isArchive, withExtractedArchive } from "./archive.js";
import type { AgensPaths } from "./config.js";
import { Store } from "./store/store.js";
import { environmentCard, readManifest, readManifestFile, findManifestFile } from "./manifest.js";
import { loadEnvFile, mergeEnvConfig, mergeEnvFileText, parseEnvFile, serializeEnvFile, type EnvFileConfig } from "./env-file.js";
import { parseRemoteSource, selectAgensTemplate, withRemoteTemplate } from "./remote.js";
import { ensureSkills } from "./skills.js";
import { installWorkflows } from "./workflows.js";
import { McpRegistry } from "./mcp/registry.js";
import { findRegistryEntry, registryEntryDirectory, searchRegistry } from "./registry.js";
import { Journal } from "./journal.js";
import { deriveUpstream, hashTree, templateScope, updateView, writeUpstreamSnapshot } from "./updates.js";
import type { EnvFileSummary, EnvironmentCard, EnvironmentUpstream, EnvUpdateResult, InstalledEnvironment, Manifest, ScriptRef } from "./types.js";
import { sha256, slugify } from "./util/ids.js";

const IGNORED_COPY = new Set(["node_modules", ".git", ".DS_Store", "workspace"]);

function copyFilter(source: string): boolean {
  return !IGNORED_COPY.has(basename(source));
}

/**
 * Apply the installed env file over the manifest values. A non-empty env value
 * wins, while an empty placeholder keeps the manifest default. This is what
 * makes an uploaded env file authoritative without letting a template wipe a
 * configured credential with an empty string.
 */
function applyEnvValues(manifest: Manifest, config: EnvFileConfig): Manifest {
  const env = { ...manifest.spec.env };
  const disclosure = { ...(manifest.spec.envDisclosure ?? {}) };
  const nonDisclosure = { ...(manifest.spec.envNonDisclosure ?? {}) };
  for (const section of ["disclosure", "nonDisclosure"] as const) {
    for (const [name, raw] of Object.entries(config[section])) {
      const spec = { ...raw };
      if (spec.value === "" && env[name] !== undefined) spec.value = env[name]!;
      if (section === "disclosure") {
        delete nonDisclosure[name];
        disclosure[name] = spec;
      } else {
        delete disclosure[name];
        nonDisclosure[name] = spec;
      }
      env[name] = spec.value;
    }
  }
  return {
    ...manifest,
    spec: {
      ...manifest.spec,
      env,
      ...(Object.keys(disclosure).length ? { envDisclosure: disclosure } : {}),
      ...(Object.keys(nonDisclosure).length ? { envNonDisclosure: nonDisclosure } : {}),
    },
  };
}

/** Copy declared template script files/folders into the installed environment. */
function copyScriptSources(sourceDir: string, targetDir: string, scripts: ScriptRef[]): void {
  for (const script of scripts) {
    const source = resolve(sourceDir, script.location);
    const insideSource = relative(sourceDir, source);
    if (!insideSource || insideSource.startsWith("..") || isAbsolute(insideSource)) {
      throw new Error(`Script "${script.name}" must stay inside the template directory: ${script.location}`);
    }
    if (!existsSync(source)) throw new Error(`Script "${script.name}" was not found at ${script.location}`);
    const target = resolve(targetDir, script.location);
    const insideTarget = relative(targetDir, target);
    if (!insideTarget || insideTarget.startsWith("..") || isAbsolute(insideTarget)) {
      throw new Error(`Script "${script.name}" target must stay inside the environment: ${script.location}`);
    }
    rmSync(target, { recursive: true, force: true });
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    cpSync(source, target, { recursive: true, force: true });
  }
}

/** Remove only template/manifest files, never the persistent workspace or downloaded skills. */
function clearManifestFiles(target: string): void {
  if (!existsSync(target)) return;
  for (const name of ["agens.yaml", "agens.yml", "agens.json", "manifest.yaml", "manifest.yml", "manifest.json"]) {
    rmSync(join(target, name), { force: true });
  }
  for (const name of readdirSync(target)) {
    if (name.endsWith(".agens")) rmSync(join(target, name), { force: true });
  }
}

const PERSISTENT_ENTRIES = new Set(["workspace", "skills", ".agents", "skills-lock.json"]);

/** Where a remembered source lives on disk, so its file list can be snapshotted. */
function autoUpstreamRoot(upstream: EnvironmentUpstream): string {
  if (upstream.kind === "file") return resolve(upstream.locator, "..");
  if (upstream.kind === "directory") return upstream.locator;
  if (upstream.kind === "registry") {
    const entry = findRegistryEntry(upstream.locator);
    return entry ? registryEntryDirectory(entry) : "";
  }
  return "";
}

/** Remove an installed environment but keep its workspace, skills, and skill lock file. */
function removeEnvironmentFiles(target: string, keepStorage: boolean, workspacePaths: string[] = []): void {
  if (!existsSync(target)) return;
  if (!keepStorage) {
    rmSync(target, { recursive: true, force: true });
    return;
  }
  const keepTopLevel = new Set(PERSISTENT_ENTRIES);
  for (const workspacePath of workspacePaths) {
    const normalized = workspacePath.replaceAll("\\", "/").replace(/^\.\/+/, "");
    const topLevel = normalized.split("/")[0];
    if (!topLevel || topLevel === ".") return;
    if (topLevel !== "..") keepTopLevel.add(topLevel);
  }
  let kept = 0;
  for (const name of readdirSync(target)) {
    if (keepTopLevel.has(name)) {
      kept += 1;
      continue;
    }
    rmSync(join(target, name), { recursive: true, force: true });
  }
  // If there was no persistent data, do not leave an empty environment directory behind.
  if (kept === 0) rmSync(target, { recursive: true, force: true });
}

function looksLikeImage(source: string): boolean {
  if (source.startsWith("docker://")) return true;
  if (source.includes("://")) return false;
  if (existsSync(source)) return false;
  // Registry references contain a slash or a tag, and have no path separators that exist locally.
  return /^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[a-zA-Z0-9._-]+)?(?:@sha256:[a-f0-9]{64})?$/.test(source)
    && (source.includes("/") || source.includes(":") || source.includes("@"));
}

function imageDerivedName(image: string): string {
  const withoutDigest = image.split("@")[0]!;
  const last = withoutDigest.split("/").pop() ?? withoutDigest;
  const withoutTag = last.split(":")[0]!;
  return slugify(withoutTag);
}

export interface InstallOptions {
  name?: string;
  /** Treat the source as a GitHub repository and clone it. */
  remote?: boolean;
  /** Exact .agens template name or relative path inside a repository/directory. */
  template?: string;
  /** Branch, tag, or commit to clone. */
  ref?: string;
  /** Human-readable progress, for a job view. Never used for control flow. */
  onProgress?: (message: string) => void;
  /** Let the caller install skills in parallel with the image step. */
  skipSkillInstall?: boolean;
}

export class Catalog {
  readonly mcps: McpRegistry;
  readonly journal: Journal;
  private readonly store: Store;

  constructor(store = new Store()) {
    this.store = store;
    this.journal = new Journal(store.paths);
    this.mcps = new McpRegistry(store);
    this.mcps.attachJournal(this.journal);
  }

  get paths(): AgensPaths {
    return this.store.paths;
  }

  list(): InstalledEnvironment[] {
    const catalog = this.store.catalog();
    let changed = false;
    const valid: InstalledEnvironment[] = [];
    for (const entry of Object.values(catalog.environments)) {
      let present = false;
      try {
        present = existsSync(entry.directory) && Boolean(findManifestFile(entry.directory));
      } catch {
        present = false;
      }
      if (!present) {
        delete catalog.environments[entry.name];
        changed = true;
        continue;
      }
      valid.push(entry);
    }
    if (changed) this.store.saveCatalog(catalog);
    return valid.sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): InstalledEnvironment | undefined {
    const entry = this.store.catalog().environments[name];
    if (!entry || !existsSync(entry.directory)) return undefined;
    try {
      return findManifestFile(entry.directory) ? entry : undefined;
    } catch {
      return undefined;
    }
  }

  manifest(name: string): Manifest {
    const installed = this.get(name);
    if (!installed) throw new Error(`Environment "${name}" is not installed. Run \`agens install ${name}\` first.`);
    const manifest = readManifest(installed.directory);
    const envFile = manifest.spec.envFile ?? (existsSync(join(installed.directory, ".env")) ? ".env" : undefined);
    if (!envFile) return manifest;
    return applyEnvValues(manifest, loadEnvFile(installed.directory, envFile));
  }

  envSummary(name: string): EnvFileSummary {
    const manifest = this.manifest(name);
    const disclosure = Object.keys(manifest.spec.envDisclosure ?? {}).sort((left, right) => left.localeCompare(right));
    const nonDisclosure = new Set(Object.keys(manifest.spec.envNonDisclosure ?? {}));
    const disclosed = new Set(disclosure);
    for (const variable of Object.keys(manifest.spec.env)) {
      if (!disclosed.has(variable)) nonDisclosure.add(variable);
    }
    return {
      file: manifest.spec.envFile ?? ".env",
      disclosure,
      nonDisclosure: [...nonDisclosure].sort((left, right) => left.localeCompare(right)),
      total: Object.keys(manifest.spec.env).length,
    };
  }

  /**
   * Merge an uploaded .env into the installed environment file. The file is
   * loaded on every start, so the next start uses the new values. Existing
   * values are kept when the upload has an empty placeholder; `replace` makes
   * the upload authoritative.
   */
  updateEnv(name: string, content: string, options: { replace?: boolean } = {}): EnvUpdateResult {
    const installed = this.get(name);
    if (!installed) throw new Error(`Environment "${name}" is not installed`);
    if (!content.trim()) throw new Error("The uploaded env file is empty");
    const manifest = readManifest(installed.directory);
    const file = manifest.spec.envFile ?? ".env";
    const target = resolve(installed.directory, file);
    const inside = relative(installed.directory, target);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
      throw new Error(`envFile must stay inside the environment directory: ${file}`);
    }
    const existingText = existsSync(target) ? readFileSync(target, "utf8") : "";
    let existing: EnvFileConfig = { disclosure: {}, nonDisclosure: {} };
    if (existingText.trim()) {
      try {
        existing = parseEnvFile(existingText);
      } catch (cause) {
        if (!options.replace) {
          throw new Error(`The existing ${file} is invalid; use --replace or the Replace option to replace it: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
    }
    const incoming = parseEnvFile(content);
    const merged = mergeEnvConfig(existing, incoming, { replace: options.replace === true });
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, serializeEnvFile(merged.config), { mode: 0o600 });
    const total = Object.keys(merged.config.disclosure).length + Object.keys(merged.config.nonDisclosure).length;
    this.journal.record({
      env: name,
      kind: "env.update",
      actor: "user",
      summary: `Updated ${file} for ${name}`,
      detail: { ...merged.stats, total, replace: options.replace === true },
    });
    return { environment: name, file, ...merged.stats, total };
  }

  readSkill(name: string, path: string): string {
    const installed = this.get(name);
    if (!installed) throw new Error(`Environment "${name}" is not installed`);
    const full = resolve(installed.directory, path);
    const inside = relative(installed.directory, full);
    if (inside.startsWith("..") || isAbsolute(inside)) throw new Error("Skill path escapes the environment directory");
    if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`No skill file: ${path}`);
    return readFileSync(full, "utf8");
  }

  registryManifest(name: string): Manifest | null {
    const entry = findRegistryEntry(name);
    if (!entry) return null;
    const directory = registryEntryDirectory(entry);
    if (!directory || !existsSync(directory) || !findManifestFile(directory)) return null;
    try {
      return readManifest(directory);
    } catch {
      return null;
    }
  }

  card(name: string): EnvironmentCard {    const manifest = this.manifest(name);
    const installed = this.get(name);
    const linkedMcp = installed?.mcp ?? manifest.spec.mcp.map((server) => server.name);
    return {
      name: manifest.metadata.name,
      version: manifest.metadata.version,
      title: manifest.metadata.title,
      description: manifest.metadata.description,
      useFor: manifest.metadata.useFor,
      tags: manifest.metadata.tags,
      image: manifest.spec.image,
      desktop: manifest.spec.desktop.enabled,
      viewer: manifest.spec.desktop.viewer,
      tools: [
        ...linkedMcp.map((server) => `mcp.${server}.*`),
        ...(manifest.spec.runtime.cua ? ["cua.*"] : []),
        "shell.exec",
        "shell.read_file",
        "shell.write_file",
      ],
      skills: manifest.spec.skills.map((skill) => skill.path),
      workflows: installed?.workflows?.map((workflow) => workflow.main) ?? manifest.spec.workflows.map((workflow) => workflow.main ?? workflow.source ?? workflow.name),
      mcp: linkedMcp,
      mcpIssues: linkedMcp.filter((server) => !this.mcps.isConfigured(server)),
      ...(installed?.update ? { update: updateView(installed) } : {}),
      resources: manifest.spec.resources,
      installed: true,
    };
  }

  mcpViews(): import("./mcp/registry.js").McpServerView[] {
    return this.mcps.views(this.list().map((entry) => ({ name: entry.name, mcp: entry.mcp })));
  }

  saveInstalled(installed: InstalledEnvironment): void {
    if (installed.image) {
      installed.images = [...new Set([...(installed.images ?? []), installed.image])];
    }
    const catalog = this.store.catalog();
    catalog.environments[installed.name] = installed;
    this.store.saveCatalog(catalog);
  }

  /** Remember an image built for an environment, even before the manifest updates. */
  rememberImage(name: string, image: string): void {
    const installed = this.get(name);
    if (!installed) return;
    installed.images = [...new Set([...(installed.images ?? []), image])];
    this.saveInstalled(installed);
  }

  /** Update user-controlled settings that are not part of the template manifest. */
  updateSettings(name: string, patch: { allowRoot?: boolean }): InstalledEnvironment {
    const installed = this.get(name);
    if (!installed) throw new Error(`Environment "${name}" is not installed`);
    if (patch.allowRoot !== undefined && typeof patch.allowRoot !== "boolean") {
      throw new Error("allowRoot must be true or false");
    }
    const next: InstalledEnvironment = {
      ...installed,
      settings: {
        ...(installed.settings ?? {}),
        ...(patch.allowRoot !== undefined ? { allowRoot: patch.allowRoot } : {}),
      },
      updatedAt: Date.now(),
    };
    this.saveInstalled(next);
    this.journal.record({
      env: name,
      kind: "env.update",
      actor: "user",
      summary: `Root access ${next.settings?.allowRoot ? "enabled" : "disabled"} for ${name}`,
      detail: { allowRoot: next.settings?.allowRoot === true },
    });
    return next;
  }

  /**
   * Remembers where an environment came from so update checks can compare it later.
   * `treeRoot` is the upstream directory (a repository root or source directory); its
   * template-owned files are hashed and snapshotted as the baseline for future diffs.
   */
  rememberUpstream(installed: InstalledEnvironment, upstream: EnvironmentUpstream, treeRoot?: string): InstalledEnvironment {
    const root = treeRoot ?? autoUpstreamRoot(upstream);
    let info = upstream;
    if (root && existsSync(root)) {
      const templateFile = upstream.kind === "file"
        ? upstream.locator
        : upstream.template
          ? resolve(root, upstream.template)
          : null;
      const directory = templateFile && existsSync(templateFile) ? resolve(templateFile, "..") : root;
      let scope: Set<string> | undefined;
      if (templateFile && existsSync(templateFile)) {
        try {
          scope = templateScope(readManifestFile(templateFile));
        } catch {
          scope = undefined;
        }
      }
      const hash = hashTree(directory, "upstream", scope);
      info = { ...upstream, tree: hash.tree };
      writeUpstreamSnapshot(this.paths, installed.name, hash.files);
    }
    const next: InstalledEnvironment = { ...installed, upstream: info, updatedAt: Date.now() };
    this.saveInstalled(next);
    return next;
  }

  linkMcp(envName: string, mcpName: string): void {
    const installed = this.get(envName);
    if (!installed) throw new Error(`Environment "${envName}" is not installed`);
    if (!this.mcps.get(mcpName)) throw new Error(`MCP server "${mcpName}" is not configured`);
    installed.mcp = [...new Set([...(installed.mcp ?? []), mcpName])];
    this.saveInstalled(installed);
    this.journal.record({ env: envName, kind: "mcp.link", actor: "agens", summary: `Linked MCP server ${mcpName} to ${envName}` });
  }

  unlinkMcp(mcpName: string, envName?: string): string[] {
    const changed: string[] = [];
    const catalog = this.store.catalog();
    for (const installed of Object.values(catalog.environments)) {
      if (envName && installed.name !== envName) continue;
      if (!installed.mcp?.includes(mcpName)) continue;
      installed.mcp = installed.mcp.filter((name) => name !== mcpName);
      changed.push(installed.name);
      this.journal.record({ env: installed.name, kind: "mcp.unlink", actor: "agens", summary: `Unlinked MCP server ${mcpName} from ${installed.name}` });
    }
    if (changed.length) this.store.saveCatalog(catalog);
    return changed;
  }

  removeMcp(mcpName: string): string[] {
    const changed = this.unlinkMcp(mcpName);
    this.mcps.remove(mcpName);
    return changed;
  }

  async installFromDirectory(sourceDirectory: string, options: { name?: string; source?: string } = {}): Promise<InstalledEnvironment> {
    const directory = resolve(sourceDirectory);
    if (!existsSync(directory) || !statSync(directory).isDirectory()) {
      throw new Error(`Not a directory: ${sourceDirectory}`);
    }
    const manifest = readManifest(directory);
    const name = options.name ? slugify(options.name) : manifest.metadata.name;
    const target = join(this.store.paths.envs, name);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    clearManifestFiles(target);
    // A directory install copies the whole tree, including the template .env.
    // Preserve the installed values before the copy, then merge them back so a
    // credential is never wiped by an update from empty placeholders.
    const envFile = manifest.spec.envFile;
    const existingEnv = envFile && existsSync(join(target, envFile))
      ? readFileSync(join(target, envFile), "utf8")
      : "";
    cpSync(directory, target, { recursive: true, filter: copyFilter });
    copyScriptSources(directory, target, manifest.spec.scripts);
    if (envFile && existingEnv) {
      const sourceEnv = join(directory, envFile);
      if (existsSync(sourceEnv) && statSync(sourceEnv).isFile()) {
        writeFileSync(
          join(target, envFile),
          mergeEnvFileText(readFileSync(sourceEnv, "utf8"), existingEnv),
          { mode: 0o600 },
        );
      }
    }

    // An explicit --name gets a normalized JSON manifest so the copied directory has the right identity.
    if (name !== manifest.metadata.name) {
      clearManifestFiles(target);
      const renamed: Manifest = {
        ...manifest,
        metadata: { ...manifest.metadata, name },
        sourceDir: target,
      };
      writeFileSync(join(target, "agens.json"), `${JSON.stringify(renamed, null, 2)}\n`, { mode: 0o600 });
    }

    const installedManifest = readManifest(target);
    if (installedManifest.spec.workspace.mode === "bind") {
      mkdirSync(join(target, "workspace"), { recursive: true, mode: 0o700 });
    }
    const workflows = await installWorkflows(target, directory, installedManifest.spec.workflows);
    const manifestPath = findManifestFile(target);
    if (!manifestPath) throw new Error("Copied environment has no manifest");
    const installed: InstalledEnvironment = {
      name,
      directory: target,
      manifestPath,
      image: installedManifest.spec.image,
      version: installedManifest.metadata.version,
      source: options.source ?? directory,
      installedAt: Date.now(),
      hash: installedManifest.hash ?? sha256(JSON.stringify(installedManifest)),
      workflows,
      mcp: this.mcps.link(name, installedManifest.spec.mcp, options.source ?? directory),
    };
    this.journal.record({
      env: name,
      kind: "env.install",
      actor: "agens",
      summary: `Installed ${name} from ${installed.source} (${installed.version}, image ${installed.image})`,
      detail: installed,
    });
    const catalog = this.store.catalog();
    catalog.environments[name] = installed;
    this.store.saveCatalog(catalog);
    return installed;
  }

  async installFromTemplateFile(file: string, options: { name?: string; source?: string } = {}): Promise<InstalledEnvironment> {
    const absolute = resolve(file);
    const manifest = readManifestFile(absolute);
    const name = options.name ? slugify(options.name) : manifest.metadata.name;
    const target = join(this.store.paths.envs, name);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    clearManifestFiles(target);
    if (name !== manifest.metadata.name) {
      const renamed: Manifest = {
        ...manifest,
        metadata: { ...manifest.metadata, name },
        sourceDir: target,
      };
      writeFileSync(join(target, "environment.agens"), `${JSON.stringify(renamed, null, 2)}\n`, { mode: 0o600 });
    } else {
      copyFileSync(absolute, join(target, "environment.agens"));
    }
    for (const entry of ["skills", "workflows", "assets", "Dockerfile", "entrypoint.sh", "README.md"]) {
      const sourceEntry = join(dirname(absolute), entry);
      if (!existsSync(sourceEntry)) continue;
      const destination = join(target, entry);
      if (statSync(sourceEntry).isDirectory()) cpSync(sourceEntry, destination, { recursive: true, filter: copyFilter });
      else copyFileSync(sourceEntry, destination);
    }
    copyScriptSources(dirname(absolute), target, manifest.spec.scripts);
    if (manifest.spec.envFile) {
      const sourceEnv = resolve(dirname(absolute), manifest.spec.envFile);
      const inside = relative(dirname(absolute), sourceEnv);
      if (!inside.startsWith("..") && !isAbsolute(inside) && existsSync(sourceEnv) && statSync(sourceEnv).isFile()) {
        const destination = join(target, manifest.spec.envFile);
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
        const incoming = readFileSync(sourceEnv, "utf8");
        const existing = existsSync(destination) ? readFileSync(destination, "utf8") : "";
        writeFileSync(destination, mergeEnvFileText(incoming, existing), { mode: 0o600 });
      }
    }
    const installedManifest = readManifest(target);
    if (installedManifest.spec.workspace.mode === "bind") {
      mkdirSync(join(target, "workspace"), { recursive: true, mode: 0o700 });
    }
    const workflows = await installWorkflows(target, dirname(absolute), installedManifest.spec.workflows);
    const manifestPath = findManifestFile(target);
    if (!manifestPath) throw new Error("Installed template has no manifest");
    const installed: InstalledEnvironment = {
      name,
      directory: target,
      manifestPath,
      image: installedManifest.spec.image,
      version: installedManifest.metadata.version,
      source: options.source ?? absolute,
      installedAt: Date.now(),
      hash: installedManifest.hash ?? sha256(JSON.stringify(installedManifest)),
      workflows,
      mcp: this.mcps.link(name, installedManifest.spec.mcp, options.source ?? absolute),
    };
    const catalog = this.store.catalog();
    catalog.environments[name] = installed;
    this.store.saveCatalog(catalog);
    return installed;
  }

  installFromImage(image: string, options: { name?: string; source?: string } = {}): InstalledEnvironment {
    const cleanImage = image.replace(/^docker:\/\//, "");
    const name = slugify(options.name ?? imageDerivedName(cleanImage));
    const target = join(this.store.paths.envs, name);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    clearManifestFiles(target);
    const manifest: Manifest = {
      apiVersion: "agens.dev/v1",
      kind: "Environment",
      metadata: {
        name,
        version: "1.0.0",
        title: name.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
        description: `Docker environment from ${cleanImage}`,
        useFor: "A Linux desktop or shell environment packaged as a Docker image.",
        tags: ["docker"],
      },
      spec: {
        image: cleanImage,
        desktop: { enabled: true, display: ":1", viewer: "novnc", port: 6080 },
        workspace: { path: "/workspace", mode: "volume" },
        resources: { cpus: 2, memory: "4g", pids: 512, shm: "512m" },
        runtime: { cua: true, mount: "/opt/agens", driver: "/opt/agens/cua-driver", socket: "/tmp/agens-cua.sock" },
        mcp: [],
        skills: [],
        workflows: [],
        scripts: [],
        permissions: { network: "full", filesystem: "workspace", clipboard: true, devices: [] },
        env: {},
        health: { timeoutMs: 60_000 },
        container: { workdir: "/workspace", privileged: false, extraArgs: [] },
      },
    };
    mkdirSync(join(target, "workspace"), { recursive: true, mode: 0o700 });
    const manifestPath = join(target, "agens.json");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    const installed: InstalledEnvironment = {
      name,
      directory: target,
      manifestPath,
      image: cleanImage,
      version: "1.0.0",
      source: options.source ?? image,
      installedAt: Date.now(),
      hash: sha256(JSON.stringify(manifest)),
    };
    const catalog = this.store.catalog();
    catalog.environments[name] = installed;
    this.store.saveCatalog(catalog);
    return installed;
  }

  async installAsync(source: string, options: InstallOptions = {}): Promise<InstalledEnvironment> {
    const progress = options.onProgress ?? (() => undefined);
    const label = basename(source) || source;
    progress(`Resolving ${label}`);
    const remote = parseRemoteSource(source, options.remote === true);
    let installed: InstalledEnvironment;
    if (remote) {
      progress(`Cloning ${remote.cloneUrl}${remote.ref ? ` (${remote.ref})` : ""}`);
      installed = await withRemoteTemplate(
        source,
        { template: options.template, ref: options.ref, allowShorthand: options.remote === true },
        async (selected) => {
          const entry = await this.installFromTemplateFile(selected.file, { name: options.name, source });
          return this.rememberUpstream(
            entry,
            {
              kind: "git",
              locator: remote.cloneUrl,
              ...(remote.ref ?? options.ref ? { ref: remote.ref ?? options.ref } : {}),
              ...(remote.subpath ? { subpath: remote.subpath } : {}),
              template: selected.rel,
              ...(selected.commit ? { commit: selected.commit } : {}),
              mode: "template",
            },
            selected.repository,
          );
        },
      );
    } else if (options.remote) {
      throw new Error(`--remote expects a GitHub repository URL or owner/repo, not: ${source}`);
    } else if (existsSync(source) && statSync(source).isFile() && isArchive(source)) {
      progress(`Extracting ${label}`);
      const archive = resolve(source);
      installed = await withExtractedArchive(archive, async (directory) => {
        if (options.template) {
          const selected = selectAgensTemplate(directory, { template: options.template });
          const entry = await this.installFromTemplateFile(selected.file, { name: options.name, source: archive });
          return this.rememberUpstream(entry, { kind: "archive", locator: archive, template: selected.rel, mode: "template" }, directory);
        }
        if (!findManifestFile(directory)) throw new Error(`${source} does not contain a .agens, agens.yaml or agens.json`);
        const entry = await this.installFromDirectory(directory, { name: options.name, source: archive });
        return this.rememberUpstream(entry, { kind: "archive", locator: archive, mode: "directory" }, directory);
      });
    } else if (existsSync(source) && statSync(source).isDirectory() && options.template) {
      progress(`Copying ${options.template} from ${label}`);
      const directory = resolve(source);
      const selected = selectAgensTemplate(directory, { template: options.template });
      const entry = await this.installFromTemplateFile(selected.file, { name: options.name, source: directory });
      installed = this.rememberUpstream(entry, { kind: "directory", locator: directory, template: selected.rel, mode: "template" }, directory);
    } else {
      progress(existsSync(source) ? `Copying ${label}` : `Resolving image or registry entry ${source}`);
      installed = await this.install(existsSync(source) ? resolve(source) : source, {
        name: options.name,
        template: options.template,
      });
      installed = this.rememberUpstream(
        installed,
        deriveUpstream(installed.source, { ...(options.ref ? { ref: options.ref } : {}) }),
      );
    }
    if (options.skipSkillInstall) {
      progress("Package files are ready.");
      return installed;
    }
    progress("Finishing the package");
    return this.prepareInstalled(installed, progress);
  }

  private async prepareInstalled(installed: InstalledEnvironment, progress: (message: string) => void = () => undefined): Promise<InstalledEnvironment> {
    const manifest = readManifest(installed.directory);
    if (manifest.spec.skills.length) {
      progress(`Installing ${manifest.spec.skills.length} skill(s)`);
      const sync = await ensureSkills(manifest, installed.directory, {
        force: true,
        log: (line) => {
          process.stderr.write(`${line}\n`);
          progress(line);
        },
      });
      if (sync.errors.length) {
        throw new Error(
          `Environment ${installed.name} was installed, but required skills failed:\n${sync.errors
            .map((error) => `- ${error.skill}: ${error.error}`)
            .join("\n")}`,
        );
      }
    }
    return installed;
  }

  async install(source: string, options: { name?: string; template?: string } = {}): Promise<InstalledEnvironment> {
    if (existsSync(source)) {
      const info = statSync(source);
      if (info.isDirectory()) {
        if (options.template) {
          const selected = selectAgensTemplate(resolve(source), { template: options.template });
          return await this.installFromTemplateFile(selected.file, { name: options.name, source });
        }
        return await this.installFromDirectory(source, { ...options, source });
      }
      if (info.isFile()) {
        if (source.toLowerCase().endsWith(".agens")) return await this.installFromTemplateFile(source, { ...options, source });
        if (isArchive(source)) {
          throw new Error(`Archive ${source} must be installed with installAsync()`);
        }
        const directory = resolve(source, "..");
        if (!findManifestFile(directory)) {
          throw new Error(`${source} is a file, not an environment manifest. Install its directory instead.`);
        }
        return await this.installFromDirectory(directory, { ...options, source });
      }
    }

    const registered = findRegistryEntry(source);
    if (registered) {
      const directory = registryEntryDirectory(registered);
      if (directory && existsSync(directory)) {
        return await this.installFromDirectory(directory, { ...options, source: `registry:${registered.name}` });
      }
      return this.installFromImage(registered.image, { ...options, source: `registry:${registered.name}` });
    }

    if (looksLikeImage(source)) return this.installFromImage(source, { ...options, source });
    throw new Error(`Unknown environment "${source}". Pass a directory, an archive, a Docker image, or a registry name.`);
  }

  search(query?: string): EnvironmentCard[] {
    return searchRegistry(query).map((entry) => {
      const installed = Boolean(this.get(entry.name));
      const directory = registryEntryDirectory(entry);
      if (directory && existsSync(directory) && findManifestFile(directory)) {
        try {
          return { ...environmentCard(readManifest(directory), installed), installed };
        } catch {
          // Fall through to the registry card if the bundled manifest is unreadable.
        }
      }
      return {
        name: entry.name,
        version: entry.version ?? "1.0.0",
        title: entry.title,
        description: entry.description,
        useFor: entry.useFor ?? entry.description,
        tags: entry.tags ?? [],
        image: entry.image,
        desktop: true,
        viewer: "novnc",
        tools: ["cua.*", "shell.exec"],
        skills: [],
        resources: { cpus: 2, memory: "4g", pids: 512, shm: "512m" },
        installed,
      };
    });
  }

  forget(name: string, options: { removeDirectory?: boolean; keepStorage?: boolean } = {}): void {
    const catalog = this.store.catalog();
    const installed = catalog.environments[name];
    if (!installed) throw new Error(`Environment "${name}" is not installed`);
    this.journal.record({
      env: name,
      kind: "env.remove",
      actor: "agens",
      summary: `Removed ${name}${options.keepStorage === false ? " including persistent storage" : " (persistent storage kept)"}`,
      detail: { directory: installed.directory, source: installed.source, keepStorage: options.keepStorage !== false },
    });
    delete catalog.environments[name];
    this.store.saveCatalog(catalog);
    if (options.removeDirectory !== false) {
      let workspacePath = "workspace";
      try {
        const manifest = readManifest(installed.directory);
        workspacePath = manifest.spec.workspace.hostPath ?? "workspace";
      } catch {
        // A malformed or partially removed manifest still keeps the default workspace.
      }
      removeEnvironmentFiles(installed.directory, options.keepStorage !== false, [workspacePath]);
    }
  }
}
