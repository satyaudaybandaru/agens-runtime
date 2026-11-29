#!/usr/bin/env node
/**
 * check-template — validates an environment template against the published
 * `.agens` format described in docs/reference/README.md.
 *
 * Deliberately standalone: it only reads files. It imports nothing from agens,
 * needs no container engine, no credentials, and no network, so it runs on a
 * laptop or in CI before anything is installed.
 *
 *   node scripts/check-template.mjs                     # docs + shipped templates
 *   node scripts/check-template.mjs path/to/my-env      # a folder or a file
 *   node scripts/check-template.mjs my.agens --json
 *   node scripts/check-template.mjs pkgs --strict       # warnings fail too
 *
 * Exit codes: 0 clean, 1 errors (or warnings with --strict), 2 bad arguments.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

// ---------------------------------------------------------------------------
// Format constants
// ---------------------------------------------------------------------------

const MANIFEST_NAMES = [
  "environment.agens",
  "agens.agens",
  "template.agens",
  "agens.yaml",
  "agens.yml",
  "agens.json",
  "manifest.yaml",
  "manifest.yml",
  "manifest.json",
];

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+].+)?$/;
const SIZE = /^\d+(?:\.\d+)?(?:[kmgt]i?b?)?$/i;
const RESOLUTION = /^\d+x\d+(?:x\d+)?$/i;
const HEX64 = /^[0-9a-f]{64}$/;
const HOST_REF = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const SECRET_NAME = /(token|secret|password|passwd|api[-_]?key|credential|access[-_]?key|auth)$/i;
const SECRET_VALUE = /^(gh[pousr]_|xox[baprs]-|sk-[A-Za-z0-9]|AKIA|-----BEGIN|eyJ)/;

const VIEWERS = ["novnc", "vnc", "web", "none"];
const MODES = ["bind", "volume", "ephemeral", "container"];
const NETWORKS = ["full", "none", "proxy"];
const FILESYSTEMS = ["workspace", "full"];
const AUTH_TYPES = ["none", "env", "headers", "oauth"];
const INSTALLERS = ["auto", "file", "npx"];

/** Keys the format defines. Unknown keys are ignored by readers, so they are usually typos. */
const KNOWN = {
  root: [
    "apiVersion", "kind", "metadata", "spec", "environment",
    "name", "version", "title", "description", "useFor", "use-for", "publisher", "license", "icon", "tags",
    "image", "platform", "desktop", "workspace", "persistent", "resources", "runtime", "mcp", "mcps",
    "skills", "workflows", "scripts", "permissions", "env", "environmentVariables", "envFile", "references", "cloud-gpu", "cloudGpu", "health", "healthcheck", "container",
  ],
  metadata: ["name", "version", "title", "description", "useFor", "use-for", "publisher", "license", "icon", "tags"],
  spec: [
    "image", "platform", "desktop", "workspace", "persistent", "resources", "runtime", "mcp", "mcps",
    "skills", "workflows", "scripts", "permissions", "env", "environmentVariables", "envFile", "references", "cloud-gpu", "cloudGpu", "health", "healthcheck", "container",
  ],
  desktop: ["enabled", "display", "viewer", "port", "resolution", "url", "password"],
  workspace: ["path", "mode", "hostPath", "host-path", "volume"],
  resources: ["cpus", "memory", "pids", "shm"],
  runtime: ["cua", "mount", "driver", "socket"],
  health: ["command", "timeoutMs", "timeout"],
  container: ["user", "workdir", "entrypoint", "command", "privileged", "extraArgs", "extra-args"],
  permissions: ["network", "filesystem", "clipboard", "devices"],
  mcp: ["name", "use", "title", "description", "type", "command", "cmd", "args", "env", "cwd", "url", "endpoint", "headers", "auth", "authentication"],
  auth: [
    "type", "keys", "requires", "required", "scopes", "scope",
    "authorizationUrl", "authorization_url", "authorizeUrl", "tokenUrl", "token_url",
    "clientId", "client_id", "clientSecret", "client_secret", "registrationUrl", "registration_url", "registerUrl",
  ],
  skill: ["name", "path", "file", "title", "description", "source", "url", "link", "install", "sha256", "optional", "installer", "type", "skill"],
  workflow: ["name", "title", "description", "source", "url", "link", "folder", "file", "path", "main", "entry", "mainFile", "main-file", "optional"],
  script: ["name", "location", "path", "file", "description"],
  cloudGpu: ["enabled", "monolithic", "image", "budget", "provider", "resources", "packages", "setup", "env"],
  cloudGpuBudget: ["max_hourly_price", "maxHourlyPrice", "max_runtime_minutes", "maxRuntimeMinutes", "max_cost_usd", "maxCostUsd", "idle_timeout_minutes", "idleTimeoutMinutes", "keep_alive", "keepAlive"],
  cloudGpuProvider: ["name", "runtype", "disk_gb", "diskGb", "cancel_unavail", "cancelUnavail", "default_image", "defaultImage", "label_prefix", "labelPrefix", "endpoint"],
  cloudGpuResources: ["gpu_name", "gpuName", "num_gpus", "numGpus", "min_vram_gb", "minVramGb", "min_cuda", "minCuda", "min_reliability", "minReliability", "verified", "min_inet_down_mbps", "minInetDownMbps", "min_disk_gb", "minDiskGb"],
  cloudGpuPackages: ["python_version", "pythonVersion", "manager", "system_site_packages", "systemSitePackages", "system", "python"],
  cloudGpuPython: ["shared", "local", "remote"],
  cloudGpuPythonTarget: ["index", "packages", "requirements", "python"],
  cloudGpuSetup: ["name", "run", "command", "workdir", "timeout_minutes", "timeoutMinutes"],
  cloudGpuEnv: ["value", "from_env", "fromEnv", "secret", "description"],
};

/**
 * The same map, for tests and tooling: the format reference in docs/reference/
 * is checked against it, so a documented field cannot drift from an accepted one.
 */
export const KNOWN_TEMPLATE_FIELDS = KNOWN;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value) => typeof value === "string";
const isStringArray = (value) => Array.isArray(value) && value.every(isString);
const filled = (value) => isString(value) && value.trim() !== "";
const list = (value) => (Array.isArray(value) ? value : [value]);

const EXTENSION = /\.(md|markdown|ya?ml|yaml|json|txt|agens)$/i;
const SCHEME = /^(https?:|git@|ssh:|npm:|github:|file:|docker:\/\/)/i;

/**
 * Classifies a skill or workflow source.
 *
 * `local` must ship inside the package, so its existence is verifiable here.
 * `remote` is resolved at install time (URL, Git location, or owner/repo package)
 * and cannot be verified offline.
 */
function sourceKind(value, directory) {
  const text = String(value).trim();
  if (!text) return "local";
  if (SCHEME.test(text)) return "remote";
  if (text.startsWith("./") || text.startsWith("../") || isAbsolute(text)) return "local";
  let inside = null;
  try {
    inside = existsSync(resolve(directory, text));
  } catch {
    inside = false;
  }
  if (inside) return "local";
  if (EXTENSION.test(text)) return "local";
  // no extension and not present in the package: treat as owner/repo or a repo path
  return /^[\w.-]+(\/[\w.-]+)+(:[\w.-]+)?$/.test(text) ? "remote" : "local";
}

/** A skill path without a .md suffix means <path>/SKILL.md. */
function skillTarget(raw) {
  const clean = String(raw).trim().replace(/^\.\//, "");
  if (!clean) return "";
  return clean.toLowerCase().endsWith(".md") ? clean : `${clean.replace(/\/+$/, "")}/SKILL.md`;
}

function staysInside(root, target) {
  const inside = relative(root, target);
  return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
}

function hasContent(path) {
  try {
    return statSync(path).isFile() && readFileSync(path, "utf8").trim().length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Reporter
// ---------------------------------------------------------------------------

class Report {
  constructor() {
    this.entries = [];
  }

  add(level, file, where, message, hint) {
    this.entries.push({ level, file, where, message, ...(hint ? { hint } : {}) });
  }

  error(file, where, message, hint) {
    this.add("error", file, where, message, hint);
  }

  warn(file, where, message, hint) {
    this.add("warning", file, where, message, hint);
  }

  info(file, where, message) {
    this.add("note", file, where, message);
  }

  count(level) {
    return this.entries.filter((entry) => entry.level === level).length;
  }

  print({ json }) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ entries: this.entries, errors: this.count("error"), warnings: this.count("warning") }, null, 2)}\n`);
      return;
    }
    const files = [...new Set(this.entries.map((entry) => entry.file))];
    for (const file of files) {
      process.stdout.write(`\n${file}\n`);
      for (const entry of this.entries.filter((item) => item.file === file)) {
        const label = entry.level === "error" ? "error  " : entry.level === "warning" ? "warning" : "note   ";
        process.stdout.write(`  ${label}  ${entry.where}  ${entry.message}\n`);
        if (entry.hint) process.stdout.write(`          → ${entry.hint}\n`);
      }
    }
    const errors = this.count("error");
    const warnings = this.count("warning");
    const notes = this.count("note");
    if (!files.length) process.stdout.write("Nothing to report.\n");
    process.stdout.write(`\n${errors} error(s), ${warnings} warning(s), ${notes} note(s)\n`);
    process.stdout.write(errors ? "Not publishable: fix the errors above.\n" : warnings ? "Publishable. Warnings are worth a look.\n" : "Clean.\n");
  }
}

// ---------------------------------------------------------------------------
// Section validators
// ---------------------------------------------------------------------------

function unknownKeys(report, file, where, value, allowed) {
  if (!isRecord(value)) return;
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      report.warn(file, `${where}.${key}`, "unknown key: every reader ignores it", `did you mean one of ${allowed.slice(0, 8).join(", ")}?`);
    }
  }
}

function checkMetadata(report, file, metadata, nested) {
  // In the flat form the same object holds spec keys too; those are checked at the root.
  if (nested) unknownKeys(report, file, "metadata", metadata, KNOWN.metadata);
  if (!filled(metadata.name)) {
    report.warn(file, "metadata.name", "missing: installs fall back to the folder name", "the name keys the install, the container, and the workspace, so set it explicitly");
  } else if (!SLUG.test(metadata.name)) {
    report.error(file, "metadata.name", `"${metadata.name}" is not a slug`, "lowercase letters, digits, dot, dash, underscore; starts alphanumeric; 64 characters max");
  }
  if (!filled(metadata.version)) {
    report.warn(file, "metadata.version", "missing: update checks cannot tell two builds apart", "start at 1.0.0 and bump it whenever the template changes");
  } else if (!SEMVER.test(metadata.version)) {
    report.warn(file, "metadata.version", `"${metadata.version}" is not semver`, "versions are compared as strings otherwise");
  }
  if (!filled(metadata.description)) report.warn(file, "metadata.description", "missing: this is what people search on");
  if (!filled(metadata.useFor) && !filled(metadata["use-for"])) {
    report.warn(file, "metadata.useFor", "missing: agents use it to decide whether this environment fits");
  }
  if (metadata.tags !== undefined) {
    if (!isStringArray(metadata.tags)) report.error(file, "metadata.tags", "must be a list of strings");
    else if (!metadata.tags.length) report.warn(file, "metadata.tags", "empty: nothing to filter or search on");
  }
  for (const key of ["title", "publisher", "license", "icon"]) {
    if (metadata[key] !== undefined && !isString(metadata[key])) report.error(file, `metadata.${key}`, "must be a string");
  }
  if (!nested && !filled(metadata.name)) {
    report.info(file, "document", "flat form without a name: the folder name becomes the environment name");
  }
}

function checkImage(report, file, spec) {
  if (!filled(spec.image)) {
    report.error(file, "spec.image", "required: an environment without an image cannot run");
    return;
  }
  const [reference, digest] = spec.image.split("@sha256:");
  if (digest !== undefined && !HEX64.test(digest)) {
    report.error(file, "spec.image", "the @sha256: digest must be 64 hex characters");
  }
  if (/^https?:\/\//i.test(spec.image)) {
    report.error(file, "spec.image", "an image is a registry reference, not a URL", "use ghcr.io/org/tool:1.2 instead of https://…");
  }
  if (digest === undefined && !reference.includes(":")) {
    report.warn(file, "spec.image", `"${spec.image}" has no tag and no digest: builds are not reproducible`, "pin 1.2.0 or @sha256:…");
  }
  if (spec.platform !== undefined && !isString(spec.platform)) report.error(file, "spec.platform", "must be a string such as linux/amd64");
}

function checkDesktop(report, file, desktop) {
  if (desktop === undefined) return true;
  if (desktop === false) return false;
  if (!isRecord(desktop)) {
    report.error(file, "spec.desktop", "must be false or an object");
    return false;
  }
  unknownKeys(report, file, "spec.desktop", desktop, KNOWN.desktop);
  const enabled = desktop.enabled !== false;
  if (desktop.enabled !== undefined && typeof desktop.enabled !== "boolean") report.error(file, "spec.desktop.enabled", "must be true or false");
  if (desktop.viewer !== undefined && !VIEWERS.includes(String(desktop.viewer))) {
    report.error(file, "spec.desktop.viewer", `"${desktop.viewer}" must be one of ${VIEWERS.join(", ")}`);
  }
  if (desktop.port !== undefined) {
    const port = Number(desktop.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) report.error(file, "spec.desktop.port", "must be an integer between 1 and 65535");
  }
  if (desktop.display !== undefined && !isString(desktop.display)) report.error(file, "spec.desktop.display", 'must be a string such as ":1"');
  if (desktop.resolution !== undefined && !RESOLUTION.test(String(desktop.resolution))) {
    report.error(file, "spec.desktop.resolution", `"${desktop.resolution}" must look like 1280x800 or 1280x800x24`);
  } else if (desktop.resolution !== undefined) {
    report.warn(
      file,
      "spec.desktop.resolution",
      "recorded but not applied: when agens starts Xvfb itself the screen is fixed at 1280x800x24",
      "set the size in the image's own desktop entrypoint, or drop this key",
    );
  }
  if (filled(desktop.url)) {
    for (const placeholder of desktop.url.match(/\{(\w+)\}/g) ?? []) {
      const key = placeholder.slice(1, -1);
      if (!["host", "port", "password"].includes(key)) {
        report.error(file, "spec.desktop.url", `unknown placeholder ${placeholder}`, "allowed: {host}, {port}, {password}");
      }
    }
    if (!/^https?:\/\//i.test(desktop.url)) report.warn(file, "spec.desktop.url", "should be an http(s) URL template");
  }
  if (filled(desktop.password)) {
    report.error(file, "spec.desktop.password", "a published template must not contain a password", "leave it empty; the user sets it in agens");
  }
  if (enabled && String(desktop.viewer ?? "novnc") === "none") {
    report.warn(file, "spec.desktop", "enabled with viewer none: the live desktop is unreachable");
  }
  if (!enabled && (desktop.viewer !== undefined || desktop.port !== undefined)) {
    report.warn(file, "spec.desktop", "viewer settings while enabled false have no effect");
  }
  return enabled;
}

function checkWorkspace(report, file, raw) {
  if (raw === undefined) return;
  let workspace = raw;
  if (isString(raw)) workspace = { path: raw };
  if (!isRecord(workspace)) {
    report.error(file, "spec.workspace", "must be a path string or an object");
    return;
  }
  unknownKeys(report, file, "spec.workspace", workspace, KNOWN.workspace);
  const path = workspace.path;
  if (path !== undefined && !filled(path)) report.error(file, "spec.workspace.path", "must be a non-empty path");
  else if (filled(path) && !isAbsolute(path)) report.error(file, "spec.workspace.path", `"${path}" must be absolute inside the container`);
  const mode = workspace.mode;
  if (mode !== undefined && !MODES.includes(String(mode))) {
    report.error(file, "spec.workspace.mode", `"${mode}" must be one of ${MODES.join(", ")}`);
  }
  const hostPath = workspace.hostPath ?? workspace["host-path"];
  if (hostPath !== undefined) {
    if (!isString(hostPath) || hostPath.trim() === "") report.error(file, "spec.workspace.hostPath", "must be a relative path string");
    else if (isAbsolute(hostPath) || hostPath.split(/[/\\]/).includes("..")) {
      report.error(file, "spec.workspace.hostPath", `"${hostPath}" must stay inside the environment directory`, "no absolute paths and no ..");
    } else if (mode !== undefined && String(mode) !== "bind") report.warn(file, "spec.workspace.hostPath", `ignored in mode ${mode}`);
  }
  if (workspace.volume !== undefined && !isString(workspace.volume)) report.error(file, "spec.workspace.volume", "must be a volume name string");
  if (String(mode ?? "bind") === "volume" && !filled(workspace.volume)) {
    report.info(file, "spec.workspace.volume", "no name given: the derived agens-<name>-workspace is used");
  }
}

function checkResources(report, file, resources) {
  if (resources === undefined) return;
  if (!isRecord(resources)) {
    report.error(file, "spec.resources", "must be an object");
    return;
  }
  unknownKeys(report, file, "spec.resources", resources, KNOWN.resources);
  if (resources.cpus !== undefined && !(typeof resources.cpus === "number" && resources.cpus > 0)) {
    report.error(file, "spec.resources.cpus", "must be a positive number");
  }
  for (const key of ["memory", "shm"]) {
    if (resources[key] !== undefined && !SIZE.test(String(resources[key]))) {
      report.error(file, `spec.resources.${key}`, `"${resources[key]}" must look like 512m, 2g, or 4096m`);
    }
  }
  if (resources.pids !== undefined && !(Number.isFinite(Number(resources.pids)) && Number(resources.pids) > 0)) {
    report.error(file, "spec.resources.pids", "must be a positive number");
  }
  if (resources.memory !== undefined && Number(String(resources.memory)) >= 32 && /g$/i.test(String(resources.memory))) {
    report.warn(file, "spec.resources.memory", "very large reservation: the environment may not start on a laptop");
  }
}

function checkRuntime(report, file, runtime, desktopEnabled) {
  if (runtime === undefined) return false;
  if (!isRecord(runtime)) {
    report.error(file, "spec.runtime", "must be an object");
    return false;
  }
  unknownKeys(report, file, "spec.runtime", runtime, KNOWN.runtime);
  if (runtime.cua !== undefined && typeof runtime.cua !== "boolean") report.error(file, "spec.runtime.cua", "must be true or false");
  for (const key of ["mount", "driver", "socket"]) {
    const value = runtime[key];
    if (value === undefined) continue;
    if (!isString(value)) report.error(file, `spec.runtime.${key}`, "must be a path string");
    else if (!isAbsolute(value)) report.error(file, `spec.runtime.${key}`, `"${value}" must be an absolute container path`);
  }
  const cua = runtime.cua === true;
  if (cua && !desktopEnabled) {
    report.error(file, "spec.runtime.cua", "true without a desktop: there is no X display for the driver", "set desktop.enabled true or turn cua off");
  }
  return cua;
}

const GPU_RUNTYPES = ["ssh_direct", "ssh", "jupyter_direct"];
const GPU_MANAGERS = ["uv", "pip"];

function gpuPackageList(value) {
  if (Array.isArray(value)) return value;
  if (isRecord(value)) return value.packages ?? value.requirements ?? value.python;
  return undefined;
}

function checkCloudGpu(report, file, raw) {
  if (raw === undefined || raw === null) return;
  const at = "spec.cloud-gpu";
  if (!isRecord(raw)) {
    report.error(file, at, "must be an object");
    return;
  }
  unknownKeys(report, file, at, raw, KNOWN.cloudGpu);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") report.error(file, `${at}.enabled`, "must be true or false");
  if (raw.monolithic !== undefined && typeof raw.monolithic !== "boolean") report.error(file, `${at}.monolithic`, "must be true or false");
  const monolithic = raw.monolithic !== false;

  if (raw.image !== undefined) {
    if (!filled(raw.image)) report.error(file, `${at}.image`, "must be an image reference or inherit");
    else if (raw.image !== "inherit" && /^https?:\/\//i.test(raw.image)) report.error(file, `${at}.image`, "an image is a registry reference, not a URL");
    else if (raw.image !== "inherit" && !raw.image.includes(":") && !raw.image.includes("@sha256:")) {
      report.warn(file, `${at}.image`, `"${raw.image}" has no tag and no digest: GPU provisioning is not reproducible`, "pin 1.2.0 or @sha256:…");
    }
  }

  const budget = raw.budget;
  if (budget !== undefined) {
    if (!isRecord(budget)) report.error(file, `${at}.budget`, "must be an object");
    else {
      unknownKeys(report, file, `${at}.budget`, budget, KNOWN.cloudGpuBudget);
      for (const [key, camel] of [["max_hourly_price", "maxHourlyPrice"], ["max_runtime_minutes", "maxRuntimeMinutes"], ["max_cost_usd", "maxCostUsd"]]) {
        const value = budget[key] ?? budget[camel];
        if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
          report.error(file, `${at}.budget.${key}`, "must be a non-negative number or null (no limit)");
        }
      }
      const idle = budget.idle_timeout_minutes ?? budget.idleTimeoutMinutes;
      if (idle !== undefined && (typeof idle !== "number" || !Number.isFinite(idle) || idle <= 0)) {
        report.error(file, `${at}.budget.idle_timeout_minutes`, "must be a positive number of minutes");
      }
      const keepAlive = budget.keep_alive ?? budget.keepAlive;
      if (keepAlive !== undefined && typeof keepAlive !== "boolean") report.error(file, `${at}.budget.keep_alive`, "must be true or false");
    }
  }

  const provider = raw.provider;
  if (provider !== undefined) {
    if (!isRecord(provider)) report.error(file, `${at}.provider`, "must be an object");
    else {
      unknownKeys(report, file, `${at}.provider`, provider, KNOWN.cloudGpuProvider);
      if (provider.name !== undefined && !filled(provider.name)) report.error(file, `${at}.provider.name`, "must be a provider name such as vastai");
      const runtype = provider.runtype;
      if (runtype !== undefined && !GPU_RUNTYPES.includes(runtype)) {
        report.error(file, `${at}.provider.runtype`, `"${runtype}" must be one of ${GPU_RUNTYPES.join(", ")}`);
      }
      const disk = provider.disk_gb ?? provider.diskGb;
      if (disk !== undefined && (typeof disk !== "number" || !Number.isFinite(disk) || disk <= 0)) {
        report.error(file, `${at}.provider.disk_gb`, "must be a positive number of GB");
      }
      const label = provider.label_prefix ?? provider.labelPrefix;
      if (label !== undefined && (!filled(label) || /[;=]/.test(label))) {
        report.error(file, `${at}.provider.label_prefix`, "must be a short label without ; or =");
      }
      const endpoint = provider.endpoint;
      if (endpoint !== undefined && (!filled(endpoint) || !/^https?:\/\//i.test(endpoint))) {
        report.error(file, `${at}.provider.endpoint`, "must be an http(s) URL");
      }
    }
  }

  const resources = raw.resources;
  if (resources !== undefined) {
    if (!isRecord(resources)) report.error(file, `${at}.resources`, "must be an object");
    else {
      unknownKeys(report, file, `${at}.resources`, resources, KNOWN.cloudGpuResources);
      const names = resources.gpu_name ?? resources.gpuName;
      if (names !== undefined && !(isString(names) || isStringArray(names))) {
        report.error(file, `${at}.resources.gpu_name`, "must be a string or a list of strings");
      }
      const count = resources.num_gpus ?? resources.numGpus;
      if (count !== undefined && (typeof count !== "number" || !Number.isInteger(count) || count < 1)) {
        report.error(file, `${at}.resources.num_gpus`, "must be a positive integer");
      }
      const reliability = resources.min_reliability ?? resources.minReliability;
      if (reliability !== undefined && (typeof reliability !== "number" || reliability < 0 || reliability > 1)) {
        report.error(file, `${at}.resources.min_reliability`, "must be between 0 and 1");
      }
    }
  }

  const packages = raw.packages;
  if (packages !== undefined) {
    if (!isRecord(packages)) report.error(file, `${at}.packages`, "must be an object");
    else {
      unknownKeys(report, file, `${at}.packages`, packages, KNOWN.cloudGpuPackages);
      const manager = packages.manager;
      if (manager !== undefined && !GPU_MANAGERS.includes(manager)) report.error(file, `${at}.packages.manager`, `"${manager}" must be one of ${GPU_MANAGERS.join(", ")}`);
      const systemSite = packages.system_site_packages ?? packages.systemSitePackages;
      if (systemSite !== undefined && typeof systemSite !== "boolean") report.error(file, `${at}.packages.system_site_packages`, "must be true or false");
      const system = packages.system;
      if (system !== undefined && !isStringArray(system)) report.error(file, `${at}.packages.system`, "must be a list of strings");
      const python = packages.python;
      if (python !== undefined) {
        if (!isRecord(python)) report.error(file, `${at}.packages.python`, "must be an object with shared/local/remote");
        else {
          unknownKeys(report, file, `${at}.packages.python`, python, KNOWN.cloudGpuPython);
          if (python.shared !== undefined && !isStringArray(python.shared)) report.error(file, `${at}.packages.python.shared`, "must be a list of strings");
          for (const target of ["local", "remote"]) {
            const value = python[target];
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              if (!isStringArray(value)) report.error(file, `${at}.packages.python.${target}`, "must be a list of strings");
              continue;
            }
            if (!isRecord(value)) {
              report.error(file, `${at}.packages.python.${target}`, "must be a list or an object with index and packages");
              continue;
            }
            unknownKeys(report, file, `${at}.packages.python.${target}`, value, KNOWN.cloudGpuPythonTarget);
            const list = gpuPackageList(value);
            if (list !== undefined && !isStringArray(list)) report.error(file, `${at}.packages.python.${target}.packages`, "must be a list of strings");
            if (value.index !== undefined && !filled(value.index)) report.error(file, `${at}.packages.python.${target}.index`, "must be a URL");
          }
        }
      }
    }
  }

  const setup = raw.setup;
  if (setup !== undefined) {
    if (!Array.isArray(setup)) report.error(file, `${at}.setup`, "must be a list of steps");
    else {
      setup.forEach((step, index) => {
        const where = `${at}.setup[${index}]`;
        if (!isRecord(step)) {
          report.error(file, where, "must be an object with name and run");
          return;
        }
        unknownKeys(report, file, where, step, KNOWN.cloudGpuSetup);
        if (!filled(step.name)) report.error(file, `${where}.name`, "required");
        if (!filled(step.run) && !filled(step.command)) report.error(file, `${where}.run`, "required: the command to run");
        const workdir = step.workdir;
        if (workdir !== undefined && (typeof workdir !== "string" || isAbsolute(workdir) || workdir.includes(".."))) {
          report.error(file, `${where}.workdir`, "must be a relative path inside the workspace");
        }
        const timeout = step.timeout_minutes ?? step.timeoutMinutes;
        if (timeout !== undefined && (typeof timeout !== "number" || timeout <= 0)) report.error(file, `${where}.timeout_minutes`, "must be a positive number");
      });
    }
  }

  const env = raw.env;
  if (env !== undefined) {
    if (!isRecord(env)) report.error(file, `${at}.env`, "must be an object");
    else {
      for (const [name, value] of Object.entries(env)) {
        const where = `${at}.env.${name}`;
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") continue;
        if (!isRecord(value)) {
          report.error(file, where, "must be a string or an object with value/from_env");
          continue;
        }
        unknownKeys(report, file, where, value, KNOWN.cloudGpuEnv);
        if (value.value === undefined && value.from_env === undefined && value.fromEnv === undefined) {
          report.error(file, where, "needs value or from_env");
        }
        if (value.secret !== undefined && typeof value.secret !== "boolean") report.error(file, `${where}.secret`, "must be true or false");
        if (value.secret === true && value.value !== undefined) {
          report.warn(file, where, "secret value is written in the template", "use from_env: NAME so the value stays on the agens host");
        }
      }
    }
  }

  const remoteList = gpuPackageList(isRecord(packages) && isRecord(packages.python) ? packages.python.remote : undefined);
  const sharedList = isRecord(packages) && isRecord(packages.python) ? packages.python.shared : undefined;
  const systemList = isRecord(packages) ? packages.system : undefined;
  const hasRemote = (Array.isArray(remoteList) && remoteList.length > 0)
    || (Array.isArray(sharedList) && sharedList.length > 0)
    || (Array.isArray(systemList) && systemList.length > 0)
    || (Array.isArray(setup) && setup.length > 0);
  if (!monolithic && !hasRemote) {
    report.error(file, at, "monolithic: false requires at least one remote package or setup step", "otherwise the provisioned GPU has nothing installed");
  }
  if (monolithic && !hasRemote) {
    report.warn(file, at, "monolithic: true with no packages or setup", "the local environment and the GPU will use the base image only");
  }
  if (raw.enabled !== false && raw.image === undefined && !(isRecord(provider) && (provider.default_image !== undefined || provider.defaultImage !== undefined))) {
    report.info(file, at, "no image or provider.default_image: the provider default CUDA image is used");
  }
  const effectiveImage = raw.image ?? (isRecord(provider) ? provider.default_image ?? provider.defaultImage : undefined);
  const providerName = isRecord(provider) ? provider.name ?? "vastai" : "vastai";
  if (raw.enabled !== false && providerName === "vastai" && effectiveImage !== undefined && effectiveImage !== "inherit"
    && !/^vastai\/(?:base-image|pytorch)(?::|@|$)/i.test(String(effectiveImage))) {
    report.warn(file, `${at}.image`, "Vast SSH launch modes expect a Vast base image", "plain images such as python:slim or pytorch/pytorch may not start sshd; use vastai/base-image or vastai/pytorch");
  }
}

function checkEnv(report, file, env) {
  if (env === undefined) return;
  if (!isRecord(env)) {
    report.error(file, "spec.env", "must be a name: value map");
    return;
  }
  for (const [key, value] of Object.entries(env)) {
    if (!isString(value)) {
      report.error(file, `spec.env.${key}`, "values must be strings", `write "${String(value)}" or use a number as a string`);
      continue;
    }
    const trimmed = value.trim();
    for (const placeholder of trimmed.match(/\$\{([^}]*)\}/g) ?? []) {
      if (!HOST_REF.test(placeholder)) {
        report.error(file, `spec.env.${key}`, `${placeholder} is not a valid host reference`, "use exactly ${NAME}");
      }
    }
    if (trimmed !== "" && !HOST_REF.test(trimmed) && (SECRET_NAME.test(key) || SECRET_VALUE.test(trimmed))) {
      report.error(file, `spec.env.${key}`, "a credential must not be committed in a template", "leave it empty, or reference a non-secret host default with ${NAME}");
    }
  }
}

function checkEnvFile(report, file, envFile, directory) {
  if (envFile === undefined) return;
  if (!isString(envFile) || !envFile.trim()) {
    report.error(file, "spec.envFile", "must be a non-empty path string");
    return;
  }
  const target = resolve(directory, envFile);
  if (isAbsolute(envFile) || envFile.split(/[\\/]/).includes("..") || !staysInside(directory, target)) {
    report.error(file, "spec.envFile", `"${envFile}" must stay inside the environment directory`);
    return;
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    report.error(file, "spec.envFile", `"${envFile}" does not exist`);
    return;
  }
  if (!hasContent(target)) report.warn(file, "spec.envFile", "the env file is empty");
}

function checkReferences(report, file, references) {
  if (references === undefined) return;
  const entries = Array.isArray(references)
    ? references.map((entry, index) => [`references[${index}]`, entry])
    : isRecord(references)
      ? Object.entries(references)
      : null;
  if (!entries) {
    report.error(file, "spec.references", "must be a list or a name: reference map");
    return;
  }
  for (const [where, entry] of entries) {
    if (isString(entry)) {
      if (!entry.trim()) report.error(file, `spec.${where}`, "reference URL must not be empty");
      continue;
    }
    if (!isRecord(entry)) {
      report.error(file, `spec.${where}`, "must be a URL string or {name, url, description}");
      continue;
    }
    unknownKeys(report, file, `spec.${where}`, entry, ["name", "title", "label", "url", "link", "href", "description", "note", "summary"]);
    for (const key of ["name", "title", "label", "url", "link", "href", "description", "note", "summary"]) {
      if (entry[key] !== undefined && !isString(entry[key])) report.error(file, `spec.${where}.${key}`, "must be a string");
    }
    if (!isString(entry.name) && !isString(entry.title) && !isString(entry.label) && !isString(entry.url) && !isString(entry.link) && !isString(entry.href) && !isString(entry.description) && !isString(entry.note) && !isString(entry.summary)) {
      report.warn(file, `spec.${where}`, "empty reference: add a name, URL, or description");
    }
  }
}

function checkHealth(report, file, health) {
  if (health === undefined) return;
  if (isString(health)) {
    if (!health.trim()) report.warn(file, "spec.health", "empty command: readiness falls back to the driver start");
    return;
  }
  if (Array.isArray(health)) {
    if (!isStringArray(health)) report.error(file, "spec.health", "a list command must contain only strings");
    return;
  }
  if (!isRecord(health)) {
    report.error(file, "spec.health", "must be a string, a list, or an object");
    return;
  }
  unknownKeys(report, file, "spec.health", health, KNOWN.health);
  const command = health.command;
  if (command !== undefined && !isString(command) && !isStringArray(command)) {
    report.error(file, "spec.health.command", "must be a string or a list of strings");
  }
  const timeout = health.timeoutMs ?? health.timeout;
  if (timeout !== undefined && !(typeof timeout === "number" && timeout > 0)) {
    report.error(file, "spec.health.timeoutMs", "must be a positive number of milliseconds");
  }
}

function checkContainer(report, file, container) {
  if (container === undefined) return;
  if (!isRecord(container)) {
    report.error(file, "spec.container", "must be an object");
    return;
  }
  unknownKeys(report, file, "spec.container", container, KNOWN.container);
  for (const key of ["user", "workdir"]) {
    if (container[key] !== undefined && !isString(container[key])) report.error(file, `spec.container.${key}`, "must be a string");
  }
  if (isString(container.workdir) && !isAbsolute(container.workdir)) {
    report.error(file, "spec.container.workdir", "must be an absolute container path");
  }
  for (const key of ["entrypoint", "command", "extraArgs", "extra-args"]) {
    if (container[key] !== undefined && !isStringArray(container[key])) {
      report.error(file, `spec.container.${key}`, "must be a list of strings");
    }
  }
  if (container.privileged !== undefined && typeof container.privileged !== "boolean") {
    report.error(file, "spec.container.privileged", "must be true or false");
  }
  if (container.privileged === true) {
    report.warn(file, "spec.container.privileged", "grants the container the host kernel surface", "prefer the capability or device you actually need, and say why in the README");
  }
  if (container.command === undefined && container.entrypoint === undefined) {
    report.info(
      file,
      "spec.container",
      "no command or entrypoint: the image must keep itself in the foreground",
    );
  }
  const flags = [...(container.extraArgs ?? []), ...(container["extra-args"] ?? [])].join(" ");
  const futile = [
    [/--cap-?add/i, "--cap-add cannot undo the --cap-drop ALL agens applies; a sandboxed browser launch still fails, one stage later"],
    [/--privileged/i, "--privileged is refused in spirit by agens's own posture; name the one thing you need instead"],
    [/seccomp[=\s]unconfined/i, "seccomp=unconfined is not available: agens runs with its own confinement"],
    [/docker\.sock/i, "mounting the Docker socket hands the host container engine to anything running in this environment"],
    [/--(?:pid|network|net|ipc)=host/i, "a host namespace breaks the isolation the template is promising"],
  ];
  for (const [pattern, why] of futile) {
    if (pattern.test(flags)) report.warn(file, "spec.container.extraArgs", `"${flags}" tries to regain privileges agens withholds`, why);
  }
}

function checkPermissions(report, file, permissions) {
  if (permissions === undefined) return;
  if (!isRecord(permissions)) {
    report.error(file, "spec.permissions", "must be an object");
    return;
  }
  unknownKeys(report, file, "spec.permissions", permissions, KNOWN.permissions);
  if (permissions.network !== undefined && !NETWORKS.includes(String(permissions.network))) {
    report.error(file, "spec.permissions.network", `"${permissions.network}" must be one of ${NETWORKS.join(", ")}`);
  }
  if (permissions.filesystem !== undefined && !FILESYSTEMS.includes(String(permissions.filesystem))) {
    report.error(file, "spec.permissions.filesystem", `"${permissions.filesystem}" must be workspace or full`);
  }
  if (permissions.clipboard !== undefined && typeof permissions.clipboard !== "boolean") {
    report.error(file, "spec.permissions.clipboard", "must be true or false");
  }
  if (permissions.devices !== undefined && !isStringArray(permissions.devices)) {
    report.error(file, "spec.permissions.devices", "must be a list of strings");
  }
  if (String(permissions.filesystem ?? "workspace") === "full") {
    report.warn(file, "spec.permissions.filesystem", "full: host paths shared to the engine become reachable inside");
  }
}

function credentialValues(report, file, where, block, kind) {
  if (!isRecord(block)) {
    report.error(file, `${where}.${kind}`, "must be a name: value map");
    return new Set();
  }
  const names = new Set(Object.keys(block));
  for (const [key, value] of Object.entries(block)) {
    if (!isString(value)) {
      report.error(file, `${where}.${kind}.${key}`, "values must be strings");
      continue;
    }
    if (value.trim() !== "" && (SECRET_NAME.test(key) || SECRET_VALUE.test(value.trim()))) {
      report.error(file, `${where}.${kind}.${key}`, "a published template must leave credentials empty", "the user configures them once in agens; a reinstall never overwrites them");
    }
  }
  return names;
}

function checkMcpEntry(report, file, where, entry, assumedName) {
  unknownKeys(report, file, where, entry, KNOWN.mcp);
  const name = filled(entry.name) ? entry.name : assumedName;
  if (!filled(name)) report.error(file, where, "needs a name", "add name:, or use the map form keyed by name");
  else if (!SLUG.test(name)) report.error(file, `${where}.name`, `"${name}" is not a slug`, `it becomes the tool namespace mcp.${slugOr(name)}.<tool>`);

  const command = entry.command ?? entry.cmd;
  const url = entry.url ?? entry.endpoint;
  const use = entry.use;
  const stdio = filled(command);
  const http = filled(url);
  if (!stdio && !http && !filled(use)) {
    report.error(file, where, "needs command (stdio), url (Streamable HTTP), or use (link an existing server)");
  }
  if (stdio && http) report.warn(file, where, "both command and url: the HTTP entry wins and command is ignored");
  if (filled(use) && (stdio || http)) report.warn(file, where, "use: plus a definition: the definition is registered and use: is redundant");
  if (filled(use)) report.info(file, where, `use: ${use} only works if the user already configured that server`);

  const transport = http ? "http" : "stdio";
  if (entry.args !== undefined && !isStringArray(entry.args)) report.error(file, `${where}.args`, "must be a list of strings");
  if (entry.cwd !== undefined) {
    if (!isString(entry.cwd)) report.error(file, `${where}.cwd`, "must be a path string");
    else if (entry.cwd.includes("..")) report.error(file, `${where}.cwd`, `"${entry.cwd}" cannot climb out of the environment directory`);
  }
  if (entry.title !== undefined && !isString(entry.title)) report.error(file, `${where}.title`, "must be a string");
  if (entry.description !== undefined && !isString(entry.description)) report.error(file, `${where}.description`, "must be a string");

  const envNames = entry.env === undefined ? new Set() : credentialValues(report, file, where, entry.env, "env");
  const headerNames = entry.headers === undefined ? new Set() : credentialValues(report, file, where, entry.headers, "headers");

  const auth = entry.auth ?? entry.authentication;
  if (auth !== undefined && !isRecord(auth)) {
    if (!AUTH_TYPES.includes(String(auth))) report.error(file, `${where}.auth`, `"${auth}" must be one of ${AUTH_TYPES.join(", ")}`);
    return name;
  }
  if (auth === undefined) {
    const empties = [...envNames, ...headerNames].filter((key) => SECRET_NAME.test(key));
    if (empties.length) {
      report.warn(file, `${where}.auth`, `credential keys (${empties.join(", ")}) without auth: nothing marks the server as needing configuration`);
    }
    return name;
  }

  unknownKeys(report, file, `${where}.auth`, auth, KNOWN.auth);
  const type = String(auth.type ?? "none");
  if (!AUTH_TYPES.includes(type)) report.error(file, `${where}.auth.type`, `"${type}" must be one of ${AUTH_TYPES.join(", ")}`);
  const keys = auth.keys ?? auth.requires ?? auth.required;
  if (keys !== undefined && !isStringArray(keys)) report.error(file, `${where}.auth.keys`, "must be a list of names");
  if (isStringArray(keys)) {
    const declared = type === "headers" || transport === "http" ? headerNames : envNames;
    for (const key of keys) {
      if (!declared.has(key)) {
        report.error(file, `${where}.auth.keys`, `"${key}" is not declared in ${transport === "http" ? "headers" : "env"}, so it can never be configured`);
      }
    }
    if (!keys.length && (type === "env" || type === "headers")) {
      report.warn(file, `${where}.auth.keys`, `${type} auth with no keys: the server never shows as needing configuration`);
    }
  }
  if (type === "oauth") {
    if (transport !== "http") report.error(file, `${where}.auth.type`, "oauth requires a url transport, not a stdio command");
    if (auth.scopes !== undefined && !isStringArray(auth.scopes) && !isString(auth.scopes)) {
      report.error(file, `${where}.auth.scopes`, "must be a string or a list of strings");
    }
    if (filled(auth.clientSecret)) report.error(file, `${where}.auth.clientSecret`, "a published template must not contain a client secret");
  } else if (type === "env" && transport === "http") {
    report.warn(file, `${where}.auth.type`, "env auth on an HTTP server; headers is what reaches the provider");
  } else if (type === "headers" && transport === "stdio") {
    report.warn(file, `${where}.auth.type`, "headers auth on a stdio server; env is what the process reads");
  }
  return name;
}

function slugOr(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "server";
}

function checkMcp(report, file, mcp) {
  if (mcp === undefined) return;
  const entries = [];
  if (Array.isArray(mcp)) {
    for (const item of mcp) {
      if (isString(item)) {
        const parts = item.trim().split(/\s+/);
        if (!parts[0]) report.error(file, "spec.mcp", "an empty entry is not a server");
        else entries.push({ name: slugOr(parts[0]), value: { command: parts[0], ...(parts.length > 1 ? { args: parts.slice(1) } : {}) }, shorthand: true });
        continue;
      }
      if (!isRecord(item)) {
        report.error(file, "spec.mcp", "each entry must be an object or a command string");
        continue;
      }
      entries.push({ name: filled(item.name) ? item.name : filled(item.use) ? item.use : "", value: item });
    }
  } else if (isRecord(mcp)) {
    for (const [key, value] of Object.entries(mcp)) {
      if (!isRecord(value)) {
        report.error(file, `spec.mcp.${key}`, "must be an object describing the server");
        continue;
      }
      entries.push({ name: key, value });
    }
  } else {
    report.error(file, "spec.mcp", "must be a list of servers or a map keyed by name");
    return;
  }

  const seen = new Set();
  entries.forEach((entry, index) => {
    const where = `spec.mcp[${index}]${entry.name ? ` (${entry.name})` : ""}`;
    const name = checkMcpEntry(report, file, where, entry.value, entry.name);
    if (entry.shorthand) report.warn(file, where, "string shorthand cannot carry credentials or auth", "use the object form for a publishable server");
    if (filled(name)) {
      if (seen.has(name)) report.error(file, `${where}.name`, `duplicate MCP server name "${name}"`);
      else seen.add(name);
    }
  });
}

function checkSkills(report, file, skills, directory) {
  if (skills === undefined) return;
  const seen = new Set();
  list(skills).forEach((item, index) => {
    const at = `spec.skills[${index}]`;
    let entry;
    if (isString(item)) {
      const value = item.trim();
      if (!value) {
        report.error(file, at, "empty skill entry");
        return;
      }
      entry = sourceKind(value, directory) === "remote" ? { source: value } : { path: value };
    } else if (isRecord(item)) {
      entry = item;
    } else {
      report.error(file, at, "must be a path string or an object");
      return;
    }
    unknownKeys(report, file, at, entry, KNOWN.skill);

    const source = entry.source ?? entry.url ?? entry.link ?? entry.install;
    const rawPath = entry.path ?? entry.file;
    if (!filled(rawPath) && !filled(source)) {
      report.error(file, at, "needs a path (a file in the package) or a source (a download or package)");
      return;
    }

    if (filled(source) && sourceKind(source, directory) === "local") {
      const local = resolve(directory, String(source).replace(/^\.\//, ""));
      if (!staysInside(directory, local)) report.error(file, `${at}.source`, `"${source}" resolves outside the package`);
      else if (!existsSync(local)) report.error(file, `${at}.source`, `"${source}" is not in the package`, "a local source must ship inside the template folder");
    }
    if (filled(source) && /^npm:|^[\w.-]+\/[\w.-]+$/.test(String(source).trim()) && entry.installer === "file") {
      report.error(file, `${at}.installer`, "file cannot install a package source", "use installer: npx or omit it for auto");
    }
    if (entry.sha256 !== undefined && !HEX64.test(String(entry.sha256))) {
      report.error(file, `${at}.sha256`, "must be 64 hex characters, or omitted");
    }
    if (entry.installer !== undefined && !INSTALLERS.includes(String(entry.installer))) {
      report.error(file, `${at}.installer`, `"${entry.installer}" must be auto, file, or npx`);
    }
    if (entry.optional !== undefined && typeof entry.optional !== "boolean") report.error(file, `${at}.optional`, "must be true or false");
    if (entry.optional === true && filled(source) && sourceKind(source, directory) === "remote") {
      report.info(file, `${at}.optional`, "true means a moved or mismatched upstream is reported once during install, then simply absent");
    }
    if (filled(source) && /\/SKILL\.md$/i.test(String(source).trim())) {
      report.info(file, `${at}.source`, "a raw SKILL.md URL fetches only that file", "when upstream ships references/ or scripts/, use the repository form with installer: npx and skill: <published name>, or vendor the folder yourself");
    }
    for (const key of ["name", "path", "file", "skill", "title", "description"]) {
      if (entry[key] !== undefined && !isString(entry[key])) report.error(file, `${at}.${key}`, "must be a string");
    }

    if (filled(rawPath)) {
      if (isAbsolute(rawPath) || String(rawPath).split(/[\\/]/).includes("..")) {
        report.error(file, `${at}.path`, `"${rawPath}" must be a relative path inside the environment directory`);
        return;
      }
      const target = skillTarget(rawPath);
      if (seen.has(target)) report.error(file, `${at}.path`, `duplicate skill target ${target}`);
      else seen.add(target);
      const local = resolve(directory, target);
      if (!staysInside(directory, local)) report.error(file, `${at}.path`, `${target} escapes the package directory`);
      else if (!filled(source)) {
        if (!existsSync(local)) {
          report.error(file, `${at}.path`, `${target} is not in the package and has no source`, `add the file, or point source: at it`);
        } else if (!hasContent(local)) report.error(file, `${at}.path`, `${target} is empty`);
        else if (statSync(local).size > 256 * 1024) {
          report.warn(file, `${at}.path`, `${target} is large; its header is sent to every agent that attaches`);
        }
      }
    } else if (filled(source)) {
      const derived = skillTarget(filled(entry.name) ? entry.name : filled(entry.skill) ? entry.skill : "skill");
      if (seen.has(derived)) report.warn(file, at, `derived target ${derived} collides with another entry`, "give the entry an explicit path:");
      else seen.add(derived);
      report.warn(file, at, "no path: the skill lands at a derived location", "set path: so skills can be referenced reliably");
    }
  });
}

function checkWorkflows(report, file, workflows, directory) {
  if (workflows === undefined) return;
  const seen = new Set();
  list(workflows).forEach((item, index) => {
    const at = `spec.workflows[${index}]`;
    let entry;
    if (isString(item)) entry = { source: item.trim() };
    else if (isRecord(item)) entry = item;
    else {
      report.error(file, at, "must be a source string or an object");
      return;
    }
    unknownKeys(report, file, at, entry, KNOWN.workflow);

    const source = entry.source ?? entry.url ?? entry.link ?? entry.folder ?? entry.file;
    const path = entry.path;
    if (!filled(source) && !filled(path)) {
      report.error(file, at, "needs a source: a package path, a Git location, or a file URL");
      return;
    }
    const main = entry.main ?? entry.entry ?? entry.mainFile ?? entry["main-file"];
    for (const key of ["name", "title", "description", "source", "path", "main"]) {
      if (entry[key] !== undefined && !isString(entry[key])) report.error(file, `${at}.${key}`, "must be a string");
    }
    if (entry.optional !== undefined && typeof entry.optional !== "boolean") report.error(file, `${at}.optional`, "must be true or false");

    const derived = filled(entry.name) ? entry.name : filled(source) ? basename(String(source).replace(/[/\\]+$/, "")).replace(/\.(md|markdown|ya?ml|json)$/i, "") : "workflow";
    const slug = slugOr(derived);
    if (seen.has(slug)) report.error(file, `${at}.name`, `duplicate workflow name "${slug}"`);
    else seen.add(slug);
    if (filled(entry.name) && !SLUG.test(entry.name)) {
      report.warn(file, `${at}.name`, `"${entry.name}" is not a slug: it is normalized to "${slug}"`);
    }

    if (!filled(source)) {
      if (filled(main)) report.warn(file, `${at}.main`, "no source for the main file to live in");
      return;
    }
    if (sourceKind(source, directory) === "remote") {
      if (!filled(main)) {
        report.warn(file, at, `remote source "${source}": a folder needs main: to be usable`, "agens cannot see inside a repository it has not cloned, so state the entry file");
      }
      return;
    }
    const local = resolve(directory, String(source).replace(/^\.\//, ""));
    if (!staysInside(directory, local)) {
      report.error(file, `${at}.source`, `"${source}" resolves outside the package directory`);
      return;
    }
    if (!existsSync(local)) {
      report.error(file, `${at}.source`, `"${source}" does not exist in the package`);
      return;
    }
    if (statSync(local).isDirectory()) {
      if (!filled(main)) {
        report.error(file, `${at}.main`, "a folder workflow needs main: to name its entry file", `e.g. main: MAIN.md for ${source}`);
        return;
      }
      const entry2 = join(local, main);
      if (!staysInside(local, entry2)) report.error(file, `${at}.main`, `"${main}" must stay inside the workflow folder`);
      else if (!existsSync(entry2)) report.error(file, `${at}.main`, `${main} is missing from ${source}`);
      else if (!hasContent(entry2)) report.error(file, `${at}.main`, `${main} is empty`);
      else checkStagedWorkflow(report, file, at, entry2, local);
    } else {
      if (filled(main)) report.warn(file, `${at}.main`, "ignored: the source is a single file, which becomes the main file");
      if (!hasContent(local)) report.error(file, `${at}.source`, `${source} is empty`);
      else if (statSync(local).size > 256 * 1024) {
        report.warn(file, `${at}.source`, "the main file of every workflow is sent to agents on attach; this one is large");
      } else checkStagedWorkflow(report, file, at, local, dirname(local));
    }
    if (filled(path) && (isAbsolute(path) || path.split(/[\\/]/).includes(".."))) {
      report.error(file, `${at}.path`, `"${path}" must be a relative path inside the environment directory`);
    }
  });
}

function checkScripts(report, file, scripts, directory) {
  if (scripts === undefined) return;
  const seen = new Set();
  list(scripts).forEach((item, index) => {
    const at = `spec.scripts[${index}]`;
    let entry;
    if (isString(item)) entry = { location: item.trim() };
    else if (isRecord(item)) entry = item;
    else {
      report.error(file, at, "must be a location string or an object");
      return;
    }
    unknownKeys(report, file, at, entry, KNOWN.script);
    const location = entry.location ?? entry.path ?? entry.file;
    if (!filled(location)) {
      report.error(file, at, "needs location: a file or folder relative to the template directory");
      return;
    }
    if (isAbsolute(location) || location.split(/[\\/]/).includes("..")) {
      report.error(file, `${at}.location`, `"${location}" must stay inside the template directory`);
      return;
    }
    if (entry.description !== undefined && !isString(entry.description)) {
      report.error(file, `${at}.description`, "must be a string");
    }
    const clean = String(location).replace(/^\.\//, "");
    const derived = filled(entry.name) ? entry.name : basename(clean).replace(/\.[a-z0-9]+$/i, "");
    const name = slugOr(derived || "script");
    if (seen.has(name)) report.error(file, `${at}.name`, `duplicate script name "${name}"`);
    else seen.add(name);
    if (filled(entry.name) && !SLUG.test(entry.name)) {
      report.warn(file, `${at}.name`, `"${entry.name}" is not a slug: it is normalized to "${name}"`);
    }
    const source = resolve(directory, clean);
    if (!staysInside(directory, source)) {
      report.error(file, `${at}.location`, `"${location}" resolves outside the package directory`);
      return;
    }
    if (!existsSync(source)) {
      report.error(file, `${at}.location`, `"${location}" does not exist in the package`);
      return;
    }
    if (statSync(source).isFile() && statSync(source).size === 0) {
      report.warn(file, `${at}.location`, "the script file is empty");
    }
  });
}

function checkStageQuestions(report, file, where, stageFile, declared, workflowRoot) {
  const directory = dirname(stageFile);
  const candidates = [];
  if (filled(declared)) {
    if (!isString(declared)) {
      report.error(file, where, "must be a string path");
      return;
    }
    if (isAbsolute(declared) || declared.split(/[\\/]/).includes("..")) {
      report.error(file, where, `"${declared}" must stay inside the workflow folder`);
      return;
    }
    candidates.push(resolve(directory, declared), resolve(directory, "..", declared), resolve(workflowRoot, declared));
  }
  const stageText = readFileSync(stageFile, "utf8");
  const links = [...stageText.matchAll(/\]\(([^)]+\.md)\)/gi)];
  const last = links.at(-1)?.[1];
  if (last && !/^https?:/i.test(last)) candidates.push(resolve(directory, last));
  candidates.push(resolve(directory, "QUESTIONS.md"));
  const target = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (!target) {
    report.error(file, where, "a stage needs a QUESTIONS.md file (last link in STAGE.md or QUESTIONS.md beside it)");
    return;
  }
  const text = readFileSync(target, "utf8");
  const ids = new Set();
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    const match = /^##\s+(Q?[\w-]+)\.\s+(.+)$/.exec(line);
    if (!match) continue;
    const id = match[1];
    if (ids.has(id)) report.error(file, where, `duplicate question id "${id}"`);
    else ids.add(id);
    count += 1;
  }
  if (!count) report.error(file, where, `${relative(directory, target)} has no "## Q1. ..." questions`);
}

function checkStagedWorkflow(report, file, at, mainFile, workflowRoot) {
  if (!hasContent(mainFile)) return;
  let text;
  try {
    text = readFileSync(mainFile, "utf8");
  } catch {
    return;
  }
  if (!text.startsWith("---")) return;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return;
  let meta;
  try {
    meta = parseYaml(text.slice(3, end));
  } catch (error) {
    report.error(file, at, `frontmatter is not valid YAML: ${error.message}`);
    return;
  }
  if (!isRecord(meta) || meta.stages === undefined) return;
  if (!Array.isArray(meta.stages) || !meta.stages.length) {
    report.error(file, `${at}.stages`, "a staged workflow needs at least one stage");
    return;
  }
  const ids = new Set();
  let finalCount = 0;
  let finalIndex = -1;
  meta.stages.forEach((stage, index) => {
    const where = `${at}.stages[${index}]`;
    if (!isRecord(stage)) {
      report.error(file, where, "must be a mapping with id, title, workflow, and deliverables");
      return;
    }
    const id = filled(stage.id) ? stage.id : typeof stage.id === "number" ? String(stage.id) : "";
    if (!id) report.error(file, `${where}.id`, "missing stage id");
    else if (ids.has(id)) report.error(file, `${where}.id`, `duplicate stage id "${id}"`);
    else ids.add(id);
    if (!filled(stage.title)) report.warn(file, `${where}.title`, "missing; the id is used instead");
    const workflow = filled(stage.workflow) ? stage.workflow : "";
    if (!workflow) report.error(file, `${where}.workflow`, "missing stage workflow path");
    else if (isAbsolute(workflow) || workflow.split(/[\\/]/).includes("..")) {
      report.error(file, `${where}.workflow`, `"${workflow}" must stay inside the workflow folder`);
    } else {
      const target = resolve(workflowRoot, workflow);
      if (!staysInside(workflowRoot, target) || !existsSync(target) || !statSync(target).isFile()) {
        report.error(file, `${where}.workflow`, `"${workflow}" does not exist in the workflow folder`);
      } else if (!hasContent(target)) {
        report.error(file, `${where}.workflow`, `"${workflow}" is empty`);
      } else {
        checkStageQuestions(report, file, `${where}.questions`, target, stage.questions, workflowRoot);
      }
    }
    const deliverables = stage.deliverables;
    if (!Array.isArray(deliverables) || !deliverables.length) {
      report.error(file, `${where}.deliverables`, "a stage needs at least one deliverable");
    } else {
      deliverables.forEach((entry, deliverableIndex) => {
        const path = isString(entry) ? entry : isRecord(entry) ? entry.path ?? entry.file : "";
        if (!filled(path)) {
          report.error(file, `${where}.deliverables[${deliverableIndex}]`, "must be a path string or {path, optional}");
          return;
        }
        if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
          report.error(file, `${where}.deliverables[${deliverableIndex}]`, `"${path}" must stay inside the stage deliverables folder`);
        }
      });
    }
    if (stage.final === true) {
      finalCount += 1;
      finalIndex = index;
    }
    if (stage.verify !== undefined) {
      if (!Array.isArray(stage.verify)) report.error(file, `${where}.verify`, "must be a list");
      else stage.verify.forEach((entry, verifyIndex) => {
        const atVerify = `${where}.verify[${verifyIndex}]`;
        if (typeof entry === "string") {
          if (isAbsolute(entry) || entry.split(/[\\/]/).includes("..")) report.error(file, atVerify, "verify file must stay inside the project");
          return;
        }
        if (!isRecord(entry)) {
          report.error(file, atVerify, "must be a string or {file|hash|command}");
          return;
        }
        if (entry.command !== undefined && !isStringArray(entry.command)) {
          report.error(file, `${atVerify}.command`, "must be a list of strings");
        }
        if (entry.file !== undefined && !filled(entry.file)) report.error(file, `${atVerify}.file`, "must be a non-empty path");
        if (entry.hash !== undefined && !filled(entry.hash)) report.error(file, `${atVerify}.hash`, "must be a non-empty path");
        if (entry.file === undefined && entry.hash === undefined && entry.command === undefined) {
          report.error(file, atVerify, "needs file, hash, or command");
        }
      });
    }
  });
  if (finalCount !== 1) report.error(file, `${at}.stages`, "exactly one stage must be marked final: true");
  else if (finalIndex !== meta.stages.length - 1) report.error(file, `${at}.stages`, "the final stage must be the last stage");
  if (meta.project !== undefined) {
    if (!isRecord(meta.project)) {
      report.error(file, `${at}.project`, "must be a mapping");
    } else {
      unknownKeys(report, file, `${at}.project`, meta.project, ["files", "budget", "restricted"]);
      if (meta.project.files !== undefined && !isStringArray(meta.project.files)) {
        report.error(file, `${at}.project.files`, "must be a list of relative paths");
      } else if (Array.isArray(meta.project.files)) {
        meta.project.files.forEach((entry, fileIndex) => {
          const where = `${at}.project.files[${fileIndex}]`;
          if (isAbsolute(entry) || entry.split(/[\\/]/).includes("..")) {
            report.error(file, where, `"${entry}" must stay inside the workflow folder`);
            return;
          }
          const target = resolve(workflowRoot, entry);
          if (!staysInside(workflowRoot, target) || !existsSync(target) || !statSync(target).isFile()) {
            report.error(file, where, `"${entry}" does not exist in the workflow folder`);
          }
        });
      }
      const budget = meta.project.budget;
      if (budget !== undefined) {
        if (!isRecord(budget)) {
          report.error(file, `${at}.project.budget`, "must be a mapping");
        } else {
          unknownKeys(report, file, `${at}.project.budget`, budget, ["wallMinutes", "wall_minutes", "diskFreeGb", "disk_free_gb"]);
          for (const [key, aliases] of [
            ["wallMinutes", ["wallMinutes", "wall_minutes"]],
            ["diskFreeGb", ["diskFreeGb", "disk_free_gb"]],
          ]) {
            const value = aliases.map((alias) => budget[alias]).find((candidate) => candidate !== undefined);
            if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
              report.error(file, `${at}.project.budget.${key}`, "must be a non-negative number");
            }
          }
        }
      }
      const restricted = meta.project.restricted;
      if (restricted !== undefined) {
        if (!Array.isArray(restricted)) {
          report.error(file, `${at}.project.restricted`, "must be a list of restricted resources");
        } else {
          const ids = new Set();
          restricted.forEach((entry, index) => {
            const where = `${at}.project.restricted[${index}]`;
            let id = "";
            if (typeof entry === "string") {
              id = entry.trim();
            } else if (isRecord(entry)) {
              id = filled(entry.id) ? String(entry.id) : "";
              if (!id) report.error(file, `${where}.id`, "missing restricted resource id");
              if (entry.description !== undefined && !isString(entry.description)) {
                report.error(file, `${where}.description`, "must be a string");
              }
              unknownKeys(report, file, where, entry, ["id", "description"]);
            } else {
              report.error(file, where, "must be a resource id string or {id, description}");
            }
            if (!id) return;
            if (!SLUG.test(id)) report.warn(file, `${where}.id`, `"${id}" is not a slug: it is normalized`);
            if (ids.has(id)) report.error(file, `${where}.id`, `duplicate restricted resource id "${id}"`);
            else ids.add(id);
          });
        }
      }
    }
  }
  if (meta.loops !== undefined) {
    if (!Array.isArray(meta.loops) || !meta.loops.length) {
      report.error(file, `${at}.loops`, "must be a non-empty list of loop definitions");
    } else {
      const stageIndex = new Map(meta.stages.map((stage, index) => [String(stage.id), index]));
      const loopIds = new Set();
      meta.loops.forEach((loop, index) => {
        const where = `${at}.loops[${index}]`;
        if (!isRecord(loop)) {
          report.error(file, where, "must be a mapping with id, start, end, and maxIterations");
          return;
        }
        const id = filled(loop.id) ? String(loop.id) : "";
        if (!id) report.error(file, `${where}.id`, "missing loop id");
        else if (!SLUG.test(id)) report.error(file, `${where}.id`, `"${id}" is not a slug`);
        else if (loopIds.has(id)) report.error(file, `${where}.id`, `duplicate loop id "${id}"`);
        else loopIds.add(id);
        for (const key of ["start", "end"]) {
          if (!filled(loop[key])) report.error(file, `${where}.${key}`, "missing stage id");
          else if (!stageIndex.has(String(loop[key]))) report.error(file, `${where}.${key}`, `unknown stage "${loop[key]}"`);
        }
        if (filled(loop.start) && filled(loop.end) && stageIndex.has(String(loop.start)) && stageIndex.has(String(loop.end))) {
          const startIndex = stageIndex.get(String(loop.start));
          const endIndex = stageIndex.get(String(loop.end));
          if (startIndex >= endIndex) report.error(file, `${where}.start`, "loop start must be before end");
          if (endIndex === finalIndex) report.error(file, `${where}.end`, "a loop cannot end at the final stage");
        }
        if (loop.maxIterations !== undefined) {
          if (typeof loop.maxIterations !== "number" || !Number.isInteger(loop.maxIterations) || loop.maxIterations < 1 || loop.maxIterations > 10) {
            report.error(file, `${where}.maxIterations`, "must be an integer from 1 to 10");
          }
        }
        if (loop.conditions !== undefined) {
          if (!Array.isArray(loop.conditions)) report.error(file, `${where}.conditions`, "must be a list");
          else loop.conditions.forEach((condition, conditionIndex) => {
            const atCondition = `${where}.conditions[${conditionIndex}]`;
            if (isString(condition)) return;
            if (!isRecord(condition)) {
              report.error(file, atCondition, "must be a string or {id, text, action}");
              return;
            }
            if (!filled(condition.text)) report.error(file, `${atCondition}.text`, "missing condition text");
            if (condition.id !== undefined && !SLUG.test(String(condition.id))) {
              report.error(file, `${atCondition}.id`, `"${condition.id}" is not a slug`);
            }
          });
        }
      });
    }
  }
}

function checkDocumentShape(report, file, root) {
  const nested = isRecord(root.metadata) && isRecord(root.spec);
  const flat = root.image !== undefined || root.resources !== undefined || root.desktop !== undefined || root.persistent !== undefined;
  unknownKeys(report, file, "root", root, KNOWN.root);
  if (nested && flat) {
    report.error(file, "document", "mixes nested spec: with flat root keys", "flat keys are ignored when spec: is present: move them under spec:");
  }
  if (!nested && !flat) {
    report.error(file, "document", "no spec: block and no flat fields: nothing to install");
  }
  if (!nested) report.info(file, "document", "flat form: nested metadata:/spec: is the documented shape for new templates");
  if (root.kind !== undefined && root.kind !== "Environment") {
    report.error(file, "kind", `"${root.kind}" must be Environment`);
  }
  if (root.apiVersion !== undefined && !isString(root.apiVersion)) report.error(file, "apiVersion", "must be a string");
  return nested;
}

/**
 * Commands an agent cannot run inside an environment. agens creates containers
 * with --cap-drop ALL and no-new-privileges, without a Docker socket, and
 * shell.exec runs as spec.container.user, which is not root. A fenced command in
 * skills/ or workflows/ is something the agent will copy, so that is a warning;
 * the same words in prose, or in README and assets, may only be describing how to
 * build a derivative image, so they stay notes.
 */
const AGENT_IMPOSSIBLE = [
  { pattern: /\bsudo\b/i, label: "sudo" },
  { pattern: /\bapt(?:-get)?\s+install\b/i, label: "apt-get install" },
  { pattern: /\b(?:yum|dnf|apk|zypper)\s+(?:install|add)\b/i, label: "a system package install" },
  { pattern: /\bsystemctl\s+(?:start|restart|enable|status)\b/i, label: "systemctl" },
  { pattern: /\bdocker\s+(?:run|build|exec|compose|ps)\b/i, label: "a docker command" },
  { pattern: /--cap-add\b/i, label: "a --cap-add flag" },
  { pattern: /\bchromiumSandbox\s*[:=]\s*true\b/i, label: "chromiumSandbox: true" },
];

/** Markdown files under a subfolder of the package, or the package root. */
function markdownOf(directory, subdirectory) {
  const found = [];
  const walk = (current, depth) => {
    if (depth > 3 || !existsSync(current)) return;
    for (const name of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, name.name);
      if (name.isDirectory()) walk(full, depth + 1);
      else if (/\.mdx?$/i.test(name.name)) found.push(full);
    }
  };
  walk(subdirectory ? join(directory, subdirectory) : directory, 0);
  return found;
}

function checkInstructions(report, file, directory) {
  const hits = [];
  const consider = (doc, agentFacing) => {
    if (!existsSync(doc)) return;
    let insideFence = false;
    readFileSync(doc, "utf8").split(/\r?\n/).forEach((line, index) => {
      if (/^\s*(```|~~~)/.test(line)) {
        insideFence = !insideFence;
        return;
      }
      for (const probe of AGENT_IMPOSSIBLE) {
        if (!probe.pattern.test(line)) continue;
        hits.push({
          where: `${relative(directory, doc)}:${index + 1}`,
          what: probe.label,
          level: agentFacing && insideFence ? "warning" : "note",
        });
      }
    });
  };
  for (const doc of markdownOf(directory, "skills")) consider(doc, true);
  for (const doc of markdownOf(directory, "workflows")) consider(doc, true);
  consider(join(directory, "README.md"), false);
  for (const doc of markdownOf(directory, "assets")) consider(doc, false);

  for (const hit of hits.slice(0, 8)) {
    if (hit.level === "warning") {
      report.warn(file, "instructions", `${hit.where} tells the agent to use ${hit.what}`, "the container user is not root, has no capabilities, and cannot reach a container engine; provide it in the image instead");
    } else {
      report.info(file, "instructions", `${hit.where} mentions ${hit.what}, which cannot run inside the environment`);
    }
  }
  if (hits.length > 8) report.info(file, "instructions", `${hits.length - 8} more such mentions not shown`);
}

/** A desktop needs an X server in the image; agens starts it but cannot install it. */
function checkDesktopEvidence(report, file, directory, desktopEnabled, spec) {
  if (!desktopEnabled) return;
  for (const name of ["Dockerfile", "dockerfile"]) {
    const path = join(directory, name);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    if (!/xvfb|xfree|xserver|wayland/i.test(text)) {
      report.warn(file, "spec.desktop", "the desktop is enabled but this Dockerfile never installs an X server", "agens starts Xvfb itself and stops with 'This image has no Xvfb' when the binary is missing");
    }
    if (!/x11vnc|websockify|novnc/i.test(text)) {
      report.info(file, "spec.desktop", "this Dockerfile installs no x11vnc/websockify, so the live viewer will have nothing to connect to");
    }
    return;
  }
  const image = isString(spec?.image) ? spec.image : "";
  report.info(file, "spec.desktop", `the desktop is enabled: ${image || "the image"} must already contain xvfb, and x11vnc plus websockify for the live viewer`);
}

function checkPackage(report, file, directory, desktopEnabled, spec) {
  checkInstructions(report, file, directory);
  checkDesktopEvidence(report, file, directory, desktopEnabled, spec);
  if (existsSync(join(directory, "workspace"))) {
    let count = 0;
    try {
      count = readdirSync(join(directory, "workspace")).length;
    } catch {
      count = 0;
    }
    report.warn(file, "package", "workspace/ is committed to the template", "agens creates it at install time and it holds user data");
    if (count) report.warn(file, "package", `workspace/ carries ${count} entries that every installer would receive`);
  }
  const siblings = readdirSync(directory).filter((name) => name.toLowerCase().endsWith(".agens"));
  if (siblings.length > 1) {
    report.warn(file, "package", `${siblings.length} .agens files in this folder`, "installs must pass --template, or move each template into its own folder");
  }
  if (!existsSync(join(directory, "Dockerfile")) && !existsSync(join(directory, "dockerfile"))) {
    report.info(file, "package", "no Dockerfile: spec.image must already be published somewhere");
  }
}

// ---------------------------------------------------------------------------
// One file at a time
// ---------------------------------------------------------------------------

function validateFile(report, file) {
  const directory = dirname(file);
  let parsed;
  try {
    const text = readFileSync(file, "utf8");
    parsed = extname(file).toLowerCase() === ".json" ? JSON.parse(text) : parseYaml(text);
  } catch (cause) {
    const line = cause?.lineNumber ? ` at line ${cause.lineNumber}` : "";
    report.error(file, "document", `does not parse${line}: ${String(cause.message ?? cause).split("\n")[0]}`);
    return;
  }
  if (!isRecord(parsed)) {
    report.error(file, "document", "a template must be a mapping of fields");
    return;
  }
  const nested = checkDocumentShape(report, file, parsed);
  const metadata = nested ? parsed.metadata : parsed;
  const spec = nested ? parsed.spec ?? parsed.environment : parsed;
  if (!isRecord(spec)) {
    report.error(file, "spec", "must be an object");
    return;
  }
  if (nested) unknownKeys(report, file, "spec", spec, KNOWN.spec);
  checkMetadata(report, file, isRecord(metadata) ? metadata : {}, nested);
  checkImage(report, file, spec);
  const desktopEnabled = checkDesktop(report, file, spec.desktop);
  checkWorkspace(report, file, spec.workspace ?? spec.persistent);
  checkResources(report, file, spec.resources);
  checkCloudGpu(report, file, spec["cloud-gpu"] ?? spec.cloudGpu);
  checkRuntime(report, file, spec.runtime, desktopEnabled);
  checkEnv(report, file, spec.env ?? spec.environmentVariables);
  checkEnvFile(report, file, spec.envFile, directory);
  checkReferences(report, file, spec.references);
  checkHealth(report, file, spec.health ?? spec.healthcheck);
  checkContainer(report, file, spec.container);
  checkPermissions(report, file, spec.permissions);
  checkMcp(report, file, spec.mcp ?? spec.mcps);
  checkSkills(report, file, spec.skills, directory);
  checkWorkflows(report, file, spec.workflows, directory);
  checkScripts(report, file, spec.scripts, directory);
  checkPackage(report, file, directory, desktopEnabled, spec);
}

// ---------------------------------------------------------------------------
// Input discovery
// ---------------------------------------------------------------------------

/** Every template file a folder offers: one preferred name, or all *.agens files. */
function manifestsIn(directory) {
  for (const name of MANIFEST_NAMES) {
    const candidate = join(directory, name);
    if (existsSync(candidate) && statSync(candidate).isFile()) return [candidate];
  }
  return readdirSync(directory)
    .filter((name) => name.toLowerCase().endsWith(".agens"))
    .map((name) => join(directory, name))
    .filter((candidate) => statSync(candidate).isFile());
}

function collect(target) {
  const absolute = resolve(target);
  if (!existsSync(absolute)) return { files: [], problem: `${target} does not exist` };
  const info = statSync(absolute);
  if (info.isFile()) {
    const name = basename(absolute).toLowerCase();
    if (!MANIFEST_NAMES.includes(name) && !name.endsWith(".agens") && !["yaml", "yml", "json"].includes(extname(name))) {
      return { files: [], problem: `${target} is not a template file` };
    }
    return { files: [absolute] };
  }
  const own = manifestsIn(absolute);
  if (own.length) return { files: own };
  const dirs = readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !["node_modules", ".git", "workspace"].includes(entry.name));
  const children = dirs.flatMap((entry) => manifestsIn(join(absolute, entry.name)));
  if (children.length) {
    const skipped = dirs.filter((entry) => !manifestsIn(join(absolute, entry.name)).length).map((entry) => entry.name);
    return { files: children, skipped };
  }
  return { files: [], problem: `${target} holds no template (expected environment.agens, agens.yaml, agens.json, manifest.yaml, or one *.agens)` };
}

/** Short path when it is under the current folder, full path otherwise. */
function displayPath(file) {
  const rel = relative(process.cwd(), file);
  return rel && !rel.startsWith("..") ? rel : file;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function main(argv) {
  const flags = argv.filter((value) => value.startsWith("-"));
  const targets = argv.filter((value) => !value.startsWith("-"));
  const json = flags.includes("--json");
  const strict = flags.includes("--strict");
  const unknownFlag = flags.find((flag) => !["--json", "--strict", "--quiet", "--help", "-h"].includes(flag));
  if (unknownFlag) {
    process.stderr.write(`Unknown option ${unknownFlag}\nUsage: check-template [path...] [--json] [--strict]\n`);
    return 2;
  }
  if (flags.includes("--help") || flags.includes("-h")) {
    process.stdout.write(
      "check-template — validate a .agens environment template against the published format\n\n" +
        "Usage:\n" +
        "  node scripts/check-template.mjs [path...] [--json] [--strict]\n\n" +
        "  path      a folder holding a template, a template file, or a folder of\n" +
        "            environment folders. Defaults to docs/reference, templates,\n" +
        "            and environments.\n" +
        "  --json    machine-readable report\n" +
        "  --strict  treat warnings as failures\n\n",
    );
    return 0;
  }

  const report = new Report();
  const requested = targets.length ? targets : ["docs/reference", "templates", "environments"];
  const files = [];
  for (const target of requested) {
    const collected = collect(target);
    if (collected.problem) {
      report.error(target, "path", collected.problem);
      continue;
    }
    files.push(...collected.files);
    for (const skipped of collected.skipped ?? []) {
      report.info(join(target, skipped), "package", "no template in this folder, skipped");
    }
  }
  for (const file of new Set(files)) validateFile(report, displayPath(file));

  if (!json) process.stdout.write(`Checked ${new Set(files).size} template(s): ${requested.join(", ")}\n`);
  report.print({ json });

  const errors = report.count("error");
  if (errors) return 1;
  if (strict && report.count("warning")) return 1;
  return 0;
}

// Run only when this file is the program being invoked, so a test can import the
// format constants without triggering a whole check.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
