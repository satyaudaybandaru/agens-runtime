import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { parse as parseYaml } from "yaml";

import {
  type CloudGpuConfig,
  type CloudGpuEnvVar,
  type ContainerConfig,
  type DesktopConfig,
  type HealthConfig,
  type Manifest,
  type McpServerSpec,
  type PermissionsConfig,
  type ResourcesConfig,
  type ScriptRef,
  type SkillRef,
  type WorkspaceConfig,
  type EnvironmentCard,
  type EnvVariableSpec,
} from "./types.js";
import { loadEnvFile } from "./env-file.js";
import { normalizeReferences } from "./references.js";
import { isSlug, sha256, slugify } from "./util/ids.js";
import { asNumber, asString, asStringArray, isRecord } from "./util/text.js";

const MANIFEST_FILES = [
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

export function findManifestFile(directory: string): string | null {
  for (const name of MANIFEST_FILES) {
    const candidate = join(directory, name);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  try {
    const templates = readdirSync(directory)
      .filter((name) => name.endsWith(".agens"))
      .map((name) => join(directory, name))
      .filter((candidate) => statSync(candidate).isFile());
    if (templates.length === 1) return templates[0]!;
    if (templates.length > 1) {
      throw new Error(`More than one .agens template found in ${directory}: ${templates.map((file) => basename(file)).join(", ")}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("More than one")) throw error;
  }
  return null;
}

export function readManifestFile(file: string): Manifest {
  const raw = readFileSync(file, "utf8");
  const parsed = file.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw);
  return normalizeManifest(parsed, { directory: dirname(file), source: file });
}

export function readManifest(directory: string): Manifest {
  const file = findManifestFile(directory);
  if (!file) {
    throw new Error(`No .agens template, agens.yaml or agens.json found in ${directory}`);
  }
  return readManifestFile(file);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const output: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") output[key] = String(entry);
  }
  return output;
}

function mergeEnv(
  envFile: { disclosure: Record<string, EnvVariableSpec>; nonDisclosure: Record<string, EnvVariableSpec> },
  legacy: Record<string, string>,
): { env: Record<string, string>; disclosure: Record<string, EnvVariableSpec>; nonDisclosure: Record<string, EnvVariableSpec> } {
  const disclosure: Record<string, EnvVariableSpec> = { ...envFile.disclosure };
  const nonDisclosure: Record<string, EnvVariableSpec> = { ...envFile.nonDisclosure };
  const env: Record<string, string> = {};
  for (const [key, spec] of Object.entries(disclosure)) env[key] = spec.value;
  for (const [key, spec] of Object.entries(nonDisclosure)) env[key] = spec.value;
  for (const [key, value] of Object.entries(legacy)) {
    // Legacy spec.env stays visible as before unless the .env file assigns it
    // an explicit disclosure policy.
    if (disclosure[key]) disclosure[key] = { ...disclosure[key], value };
    else if (nonDisclosure[key]) nonDisclosure[key] = { ...nonDisclosure[key], value };
    env[key] = value;
  }
  return { env, disclosure, nonDisclosure };
}

function normalizeViewer(value: unknown, desktopEnabled: boolean): DesktopConfig {
  const desktop = isRecord(value) ? value : {};
  const enabled = typeof desktop.enabled === "boolean" ? desktop.enabled : desktopEnabled;
  const viewerRaw = asString(desktop.viewer)?.toLowerCase();
  const viewer: DesktopConfig["viewer"] =
    viewerRaw === "none" || viewerRaw === "novnc" || viewerRaw === "vnc" || viewerRaw === "web"
      ? viewerRaw
      : enabled
        ? "novnc"
        : "none";
  const defaultPort = viewer === "vnc" ? 5900 : 6080;
  return {
    enabled,
    display: asString(desktop.display) ?? ":1",
    resolution: asString(desktop.resolution),
    viewer,
    port: asNumber(desktop.port) ?? defaultPort,
    url: asString(desktop.url),
    password: asString(desktop.password),
  };
}

function normalizeWorkspace(value: unknown, directory: string): WorkspaceConfig {
  const workspace = typeof value === "string" ? { path: value } : isRecord(value) ? value : {};
  const modeRaw = asString(workspace.mode);
  const mode =
    modeRaw === "volume" || modeRaw === "container" || modeRaw === "ephemeral"
      ? modeRaw
      : "bind";
  return {
    path: asString(workspace.path) ?? "/workspace",
    volume: asString(workspace.volume),
    hostPath: asString(workspace.hostPath) ?? asString(workspace["host-path"]),
    mode,
  };
}

function normalizeResources(value: unknown): ResourcesConfig {
  const resources = isRecord(value) ? value : {};
  return {
    cpus: asNumber(resources.cpus) ?? 2,
    memory: asString(resources.memory) ?? "4g",
    pids: asNumber(resources.pids) ?? 512,
    shm: asString(resources.shm) ?? "512m",
  };
}

function normalizePermissions(value: unknown): PermissionsConfig {
  const permissions = isRecord(value) ? value : {};
  const networkRaw = asString(permissions.network);
  const filesystemRaw = asString(permissions.filesystem);
  return {
    network: networkRaw === "none" || networkRaw === "proxy" ? networkRaw : "full",
    filesystem: filesystemRaw === "full" ? "full" : "workspace",
    clipboard: permissions.clipboard !== false,
    devices: asStringArray(permissions.devices),
  };
}

function looksLikeSkillSource(value: string): boolean {
  return /^(https?:|npm:|github:)/i.test(value)
    || (/^[\w.-]+\/[\w.-]+$/.test(value) && !value.toLowerCase().endsWith(".md"));
}

function sourceName(source: string): string {
  const clean = source.replace(/[#?].*$/, "").replace(/\/+$/, "");
  const parts = clean.split("/").filter(Boolean);
  const last = parts.at(-1) ?? "skill";
  if (last.toLowerCase() === "skill.md") return slugify(parts.at(-2) ?? "skill");
  return slugify(last.replace(/\.md$/i, ""));
}

function normalizeSkillPath(raw: string): string {
  const clean = raw.trim().replace(/^\.\//, "");
  if (!clean) return "";
  return clean.toLowerCase().endsWith(".md") ? clean : `${clean.replace(/\/+$/, "")}/SKILL.md`;
}

function normalizeSkill(value: unknown, fallbackTitle?: string): SkillRef | null {
  if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    if (looksLikeSkillSource(text)) {
      const name = sourceName(text);
      return {
        path: `skills/${name}/SKILL.md`,
        title: fallbackTitle,
        source: text,
        installer: "auto",
      };
    }
    const path = normalizeSkillPath(text);
    return { path, title: fallbackTitle };
  }
  if (!isRecord(value)) return null;
  const source = asString(value.source)
    ?? asString(value.url)
    ?? asString(value.link)
    ?? asString(value.install);
  const rawPath = asString(value.path) ?? asString(value.file);
  const explicitName = asString(value.name);
  const skill = asString(value.skill);
  const fallback = source ? sourceName(source) : rawPath ? basename(rawPath) : undefined;
  const name = slugify(explicitName ?? skill ?? fallback ?? "skill");
  const path = normalizeSkillPath(rawPath ?? `skills/${name}`);
  if (!path) return null;
  const installerRaw = asString(value.installer) ?? asString(value.type);
  return {
    path,
    title: asString(value.title) ?? fallbackTitle,
    description: asString(value.description),
    source,
    sha256: asString(value.sha256),
    optional: value.optional === true,
    installer: installerRaw === "npx" || installerRaw === "file" ? installerRaw : "auto",
    skill,
  };
}

function normalizeSkillList(value: unknown): SkillRef[] {
  if (typeof value === "string" && value.trim()) {
    const skill = normalizeSkill(value);
    return skill ? [skill] : [];
  }
  if (!Array.isArray(value)) return [];
  return value.map((entry) => normalizeSkill(entry)).filter((entry): entry is SkillRef => entry !== null);
}

function scriptLocation(raw: string): string {
  const clean = raw.trim().replace(/^\.\/+/, "").replaceAll("\\", "/");
  if (!clean || clean.startsWith("/") || clean.split("/").some((part) => part === "." || part === ".." || part === "")) {
    throw new Error(`Script location must stay inside the template directory: ${raw}`);
  }
  return clean;
}

function scriptName(location: string): string {
  const parts = location.split("/").filter(Boolean);
  const file = parts.at(-1) ?? "script";
  const stem = file.replace(/\.[a-z0-9]+$/i, "");
  return slugify(stem || parts.at(-2) || "script");
}

function normalizeScript(value: unknown): ScriptRef | null {
  if (typeof value === "string" && value.trim()) {
    const location = scriptLocation(value);
    return { name: scriptName(location), location };
  }
  if (!isRecord(value)) return null;
  const rawLocation = asString(value.location) ?? asString(value.path) ?? asString(value.file);
  if (!rawLocation) return null;
  const location = scriptLocation(rawLocation);
  const name = slugify(asString(value.name) ?? scriptName(location));
  if (!name) return null;
  return {
    name,
    location,
    ...(asString(value.description) ? { description: asString(value.description) } : {}),
  };
}

function normalizeScriptList(value: unknown): ScriptRef[] {
  const entries = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const scripts = entries.map((entry) => normalizeScript(entry)).filter((entry): entry is ScriptRef => entry !== null);
  const seen = new Set<string>();
  for (const script of scripts) {
    if (seen.has(script.name)) throw new Error(`Duplicate template script name: ${script.name}`);
    seen.add(script.name);
  }
  return scripts;
}

function normalizeWorkflow(value: unknown): import("./types.js").WorkflowRef | null {
  if (typeof value === "string" && value.trim()) {
    const source = value.trim();
    const name = slugify(basename(source).replace(/\.(md|markdown|ya?ml|json)$/i, ""));
    return { name: name || "workflow", source };
  }
  if (!isRecord(value)) return null;
  const source = asString(value.source) ?? asString(value.url) ?? asString(value.link) ?? asString(value.folder) ?? asString(value.file);
  const path = asString(value.path);
  if (!source && !path) return null;
  const fallback = asString(value.name) ?? basename(source ?? path ?? "workflow").replace(/\.agens$/i, "");
  return {
    name: slugify(fallback) || "workflow",
    title: asString(value.title),
    description: asString(value.description),
    source: source ?? path,
    path,
    main: asString(value.main) ?? asString(value.entry) ?? asString(value.mainFile) ?? asString(value["main-file"]),
    optional: value.optional === true,
  };
}

function normalizeWorkflowList(value: unknown): import("./types.js").WorkflowRef[] {
  if (typeof value === "string") {
    const workflow = normalizeWorkflow(value);
    return workflow ? [workflow] : [];
  }
  if (!Array.isArray(value)) return [];
  return value.map((entry) => normalizeWorkflow(entry)).filter((entry): entry is import("./types.js").WorkflowRef => entry !== null);
}

function normalizeMcpAuth(value: unknown): import("./types.js").McpAuthSpec | undefined {
  if (typeof value === "string") {
    const type = value.trim().toLowerCase();
    if (type === "none" || type === "env" || type === "headers" || type === "oauth") {
      return { type, keys: [], scopes: [] };
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const rawType = asString(value.type)?.toLowerCase();
  const type = rawType === "none" || rawType === "env" || rawType === "headers" || rawType === "oauth"
    ? rawType
    : "none";
  return {
    type,
    keys: asStringArray(value.keys ?? value.requires ?? value.required),
    scopes: asStringArray(value.scopes ?? value.scope),
    authorizationUrl: asString(value.authorizationUrl ?? value.authorization_url ?? value.authorizeUrl),
    tokenUrl: asString(value.tokenUrl ?? value.token_url),
    clientId: asString(value.clientId ?? value.client_id),
    clientSecret: asString(value.clientSecret ?? value.client_secret),
    registrationUrl: asString(value.registrationUrl ?? value.registration_url ?? value.registerUrl),
  };
}

function normalizeMcpServer(name: string, entry: unknown): import("./types.js").McpServerSpec | null {
  if (!isRecord(entry)) return null;
  const command = asString(entry.command) ?? asString(entry.cmd);
  const url = asString(entry.url) ?? asString(entry.endpoint);
  const use = asString(entry.use);
  if (!command && !url && use) {
    return {
      name: slugify(use),
      title: asString(entry.title),
      description: asString(entry.description),
      auth: normalizeMcpAuth(entry.auth ?? entry.authentication),
    };
  }
  if (!command && !url) return null;
  const env = stringRecord(entry.env);
  const headers = stringRecord(entry.headers);
  const auth = normalizeMcpAuth(entry.auth ?? entry.authentication);
  const transport = url ? "http" : "stdio";
  const emptyEnv = Object.entries(env).filter(([, value]) => !value.trim()).map(([key]) => key);
  const emptyHeaders = Object.entries(headers).filter(([, value]) => !value.trim()).map(([key]) => key);
  const resolvedAuth = auth ?? {
    type: transport === "stdio" ? "env" : "headers",
    keys: transport === "stdio" ? emptyEnv : emptyHeaders,
  };
  return {
    name: slugify(asString(entry.name) ?? name),
    title: asString(entry.title),
    description: asString(entry.description),
    transport,
    command,
    args: asStringArray(entry.args),
    env,
    cwd: asString(entry.cwd),
    url,
    headers,
    auth: resolvedAuth,
  };
}

function normalizeMcp(value: unknown): import("./types.js").McpServerSpec[] {
  if (isRecord(value) && !Array.isArray(value)) {
    return Object.entries(value)
      .map(([name, entry]) => normalizeMcpServer(name, entry))
      .filter((entry): entry is import("./types.js").McpServerSpec => entry !== null);
  }
  if (!Array.isArray(value)) return [];
  const output: import("./types.js").McpServerSpec[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) {
      // Keep the old shorthand: a command line without a name.
      const parts = entry.trim().split(/\s+/);
      output.push({
        name: slugify(parts[0] ?? "mcp"),
        transport: "stdio",
        command: parts[0]!,
        args: parts.slice(1),
        env: {},
      });
      continue;
    }
    if (!isRecord(entry)) continue;
    const name = asString(entry.name) ?? asString(entry.use) ?? "mcp";
    const server = normalizeMcpServer(name, entry);
    if (server) output.push(server);
  }
  return output;
}

function normalizeContainer(value: unknown, workspacePath: string): ContainerConfig {
  const container = isRecord(value) ? value : {};
  return {
    user: asString(container.user),
    workdir: asString(container.workdir) ?? workspacePath,
    entrypoint: asStringArray(container.entrypoint),
    command: asStringArray(container.command),
    privileged: container.privileged === true,
    extraArgs: asStringArray(container.extraArgs),
  };
}

function normalizeHealth(value: unknown): HealthConfig {
  if (Array.isArray(value)) return { command: asStringArray(value), timeoutMs: 60_000 };
  if (!isRecord(value)) return { timeoutMs: 60_000 };
  const command = asString(value.command);
  return {
    command: command ? ["sh", "-lc", command] : asStringArray(value.command),
    timeoutMs: asNumber(value.timeoutMs) ?? 60_000,
  };
}

function optionalNumber(value: unknown): number | undefined {
  const parsed = asNumber(value);
  return parsed === undefined || !Number.isFinite(parsed) ? undefined : parsed;
}

function numberOrNull(value: unknown): number | null {
  const parsed = optionalNumber(value);
  return parsed === undefined ? null : parsed;
}

function positiveNumber(value: unknown, fallback: number): number {
  const parsed = optionalNumber(value);
  return parsed !== undefined && parsed > 0 ? parsed : fallback;
}

function normalizeCloudGpuPythonPackages(value: unknown): { index?: string; packages: string[] } {
  if (Array.isArray(value)) return { packages: asStringArray(value) };
  if (!isRecord(value)) return { packages: [] };
  return {
    ...(asString(value.index) ? { index: asString(value.index) } : {}),
    packages: asStringArray(value.packages ?? value.requirements ?? value.python),
  };
}

function normalizeCloudGpuEnv(value: unknown): Record<string, CloudGpuEnvVar> {
  if (!isRecord(value)) return {};
  const output: Record<string, CloudGpuEnvVar> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
      output[name] = { value: String(entry), secret: false };
      continue;
    }
    if (!isRecord(entry)) continue;
    const literal = asString(entry.value);
    const fromEnv = asString(entry.from_env) ?? asString(entry.fromEnv);
    if (literal === undefined && fromEnv === undefined) continue;
    output[name] = {
      ...(literal !== undefined ? { value: literal } : {}),
      ...(fromEnv !== undefined ? { fromEnv } : {}),
      secret: entry.secret === true,
      ...(asString(entry.description) ? { description: asString(entry.description) } : {}),
    };
  }
  return output;
}

function normalizeCloudGpu(value: unknown): CloudGpuConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error("spec.cloud-gpu must be an object");
  const budget = isRecord(value.budget) ? value.budget : {};
  const provider = isRecord(value.provider) ? value.provider : {};
  const resources = isRecord(value.resources) ? value.resources : {};
  const packages = isRecord(value.packages) ? value.packages : {};
  const python = isRecord(packages.python) ? packages.python : {};
  const runtypeRaw = asString(provider.runtype);
  const runtype =
    runtypeRaw === "ssh" || runtypeRaw === "jupyter_direct" || runtypeRaw === "ssh_direct"
      ? runtypeRaw
      : "ssh_direct";
  const managerRaw = asString(packages.manager);
  const setup = Array.isArray(value.setup)
    ? value.setup.flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const run = asString(entry.run) ?? asString(entry.command);
        if (!run) return [];
        return [{
          name: asString(entry.name) ?? "setup",
          run,
          ...(asString(entry.workdir) ? { workdir: asString(entry.workdir) } : {}),
          ...(optionalNumber(entry.timeout_minutes ?? entry.timeoutMinutes) !== undefined
            ? { timeoutMinutes: optionalNumber(entry.timeout_minutes ?? entry.timeoutMinutes) }
            : {}),
        }];
      })
    : [];

  return {
    enabled: value.enabled !== false,
    monolithic: value.monolithic !== false,
    ...(asString(value.image) ? { image: asString(value.image) } : {}),
    budget: {
      maxHourlyPrice: numberOrNull(budget.max_hourly_price ?? budget.maxHourlyPrice),
      maxRuntimeMinutes: numberOrNull(budget.max_runtime_minutes ?? budget.maxRuntimeMinutes),
      maxCostUsd: numberOrNull(budget.max_cost_usd ?? budget.maxCostUsd),
      idleTimeoutMinutes: positiveNumber(budget.idle_timeout_minutes ?? budget.idleTimeoutMinutes, 10),
      keepAlive: budget.keep_alive === true || budget.keepAlive === true,
    },
    provider: {
      name: asString(provider.name) ?? "vastai",
      runtype,
      diskGb: positiveNumber(provider.disk_gb ?? provider.diskGb, 64),
      cancelUnavail: provider.cancel_unavail !== false && provider.cancelUnavail !== false,
      ...((asString(provider.default_image) ?? asString(provider.defaultImage))
        ? { defaultImage: (asString(provider.default_image) ?? asString(provider.defaultImage))! }
        : {}),
      labelPrefix: asString(provider.label_prefix) ?? asString(provider.labelPrefix) ?? "agens",
      ...(asString(provider.endpoint) ? { endpoint: asString(provider.endpoint) } : {}),
    },
    resources: {
      gpuName: asStringArray(resources.gpu_name ?? resources.gpuName),
      numGpus: positiveNumber(resources.num_gpus ?? resources.numGpus, 1),
      ...(optionalNumber(resources.min_vram_gb ?? resources.minVramGb) !== undefined
        ? { minVramGb: optionalNumber(resources.min_vram_gb ?? resources.minVramGb) }
        : {}),
      ...(asString(resources.min_cuda ?? resources.minCuda) ? { minCuda: asString(resources.min_cuda ?? resources.minCuda) } : {}),
      ...(optionalNumber(resources.min_reliability ?? resources.minReliability) !== undefined
        ? { minReliability: optionalNumber(resources.min_reliability ?? resources.minReliability) }
        : {}),
      verified: resources.verified !== false,
      ...(optionalNumber(resources.min_inet_down_mbps ?? resources.minInetDownMbps) !== undefined
        ? { minInetDownMbps: optionalNumber(resources.min_inet_down_mbps ?? resources.minInetDownMbps) }
        : {}),
      ...(optionalNumber(resources.min_disk_gb ?? resources.minDiskGb) !== undefined
        ? { minDiskGb: optionalNumber(resources.min_disk_gb ?? resources.minDiskGb) }
        : {}),
    },
    packages: {
      ...(asString(packages.python_version) ?? asString(packages.pythonVersion)
        ? { pythonVersion: asString(packages.python_version) ?? asString(packages.pythonVersion) }
        : {}),
      manager: managerRaw === "pip" ? "pip" : "uv",
      systemSitePackages: packages.system_site_packages === true || packages.systemSitePackages === true,
      system: asStringArray(packages.system),
      python: {
        shared: asStringArray(python.shared),
        local: normalizeCloudGpuPythonPackages(python.local),
        remote: normalizeCloudGpuPythonPackages(python.remote),
      },
    },
    setup,
    env: normalizeCloudGpuEnv(value.env),
  };
}

export function normalizeManifest(raw: unknown, options: { directory: string; source?: string }): Manifest {
  if (!isRecord(raw)) throw new Error("Environment template must be an object");
  const root = raw;
  const metadataRaw: Record<string, unknown> = isRecord(root.metadata)
    ? root.metadata
    : {
        name: root.name,
        version: root.version,
        title: root.title,
        description: root.description,
        useFor: root.useFor ?? root["use-for"],
        publisher: root.publisher,
        license: root.license,
        icon: root.icon,
        tags: root.tags,
      };
  const specRaw: Record<string, unknown> = isRecord(root.spec)
    ? root.spec
    : isRecord(root.environment)
      ? root.environment
      : {
          image: root.image,
          platform: root.platform,
          desktop: root.desktop,
          workspace: root.persistent ?? root.workspace,
          resources: root.resources,
          runtime: root.runtime,
          mcp: root.mcp ?? root.mcps,
          skills: root.skills,
          workflows: root.workflows,
          scripts: root.scripts,
          permissions: root.permissions,
          env: root.env ?? root.environmentVariables,
          envFile: root.envFile,
          references: root.references,
          cloudGpu: root["cloud-gpu"] ?? root.cloudGpu,
          health: root.health ?? root.healthcheck,
          container: root.container,
        };

  const nameValue = asString(metadataRaw.name) ?? slugify(basename(options.directory));
  if (!isSlug(nameValue)) throw new Error(`Invalid environment name: ${nameValue}`);
  const title = asString(metadataRaw.title) ?? nameValue.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const description = asString(metadataRaw.description) ?? "";
  const image = asString(specRaw.image);
  if (!image) throw new Error(`Environment "${nameValue}" has no image`);

  const desktopEnabled = specRaw.desktop !== false;
  const workspace = normalizeWorkspace(specRaw.workspace, options.directory);
  const resources = normalizeResources(specRaw.resources);
  const permissions = normalizePermissions(specRaw.permissions);
  const runtimeRaw = isRecord(specRaw.runtime) ? specRaw.runtime : {};
  const desktop = normalizeViewer(
    isRecord(specRaw.desktop) ? specRaw.desktop : { enabled: desktopEnabled },
    desktopEnabled,
  );
  const envFile = asString(specRaw.envFile);
  const references = normalizeReferences(specRaw.references);
  const scripts = normalizeScriptList(specRaw.scripts);
  const cloudGpu = normalizeCloudGpu(specRaw["cloud-gpu"] ?? specRaw.cloudGpu);
  const envConfig = mergeEnv(
    envFile ? loadEnvFile(options.directory, envFile) : { disclosure: {}, nonDisclosure: {} },
    stringRecord(specRaw.env),
  );

  const manifest: Manifest = {
    apiVersion: asString(raw.apiVersion) ?? "agens.dev/v1",
    kind: "Environment",
    metadata: {
      name: nameValue,
      version: asString(metadataRaw.version) ?? "1.0.0",
      title,
      description,
      useFor: asString(metadataRaw.useFor) ?? asString(metadataRaw["use-for"]) ?? description,
      publisher: asString(metadataRaw.publisher),
      license: asString(metadataRaw.license),
      icon: asString(metadataRaw.icon),
      tags: typeof metadataRaw.tags === "string" ? [metadataRaw.tags] : asStringArray(metadataRaw.tags),
    },
    spec: {
      image,
      platform: asString(specRaw.platform),
      desktop,
      workspace,
      resources,
      runtime: {
        cua: runtimeRaw.cua !== false && desktop.enabled,
        mount: asString(runtimeRaw.mount) ?? "/opt/agens",
        driver: asString(runtimeRaw.driver) ?? "/opt/agens/cua-driver",
        socket: asString(runtimeRaw.socket) ?? "/tmp/agens-cua.sock",
      },
      mcp: normalizeMcp(specRaw.mcp ?? specRaw.mcps),
      skills: normalizeSkillList(specRaw.skills),
      workflows: normalizeWorkflowList(specRaw.workflows),
      scripts,
      permissions,
      env: envConfig.env,
      ...(envFile ? { envFile } : {}),
      ...(Object.keys(envConfig.disclosure).length ? { envDisclosure: envConfig.disclosure } : {}),
      ...(Object.keys(envConfig.nonDisclosure).length ? { envNonDisclosure: envConfig.nonDisclosure } : {}),
      ...(references ? { references } : {}),
      ...(cloudGpu ? { cloudGpu } : {}),
      health: normalizeHealth(specRaw.health ?? specRaw.healthcheck),
      container: normalizeContainer(specRaw.container, workspace.path),
    },
    sourceDir: resolve(options.directory),
  };
  manifest.hash = sha256(JSON.stringify(manifest));
  return manifest;
}

export function manifestPath(directory: string): string {
  const file = findManifestFile(directory);
  if (!file) throw new Error(`No manifest found in ${directory}`);
  return file;
}

export function environmentCard(manifest: Manifest, installed = false): EnvironmentCard {
  const tools = [
    ...manifest.spec.mcp.map((server) => `mcp.${server.name}.*`),
    ...(manifest.spec.runtime.cua ? ["cua.*"] : []),
    "shell.exec",
    "shell.read_file",
    "shell.write_file",
  ];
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
    tools,
    skills: manifest.spec.skills.map((skill) => skill.path),
    resources: manifest.spec.resources,
    installed,
    ...(manifest.spec.cloudGpu
      ? { gpu: { enabled: manifest.spec.cloudGpu.enabled, summary: cloudGpuSummary(manifest) } }
      : {}),
  };
}

export function cloudGpuSummary(manifest: Manifest): string {
  const gpu = manifest.spec.cloudGpu;
  if (!gpu?.enabled) return "disabled";
  const names = gpu.resources.gpuName.length ? gpu.resources.gpuName.join(" / ") : "provider default GPU";
  const count = gpu.resources.numGpus > 1 ? `${gpu.resources.numGpus}x ` : "";
  const vram = gpu.resources.minVramGb ? ` (>= ${gpu.resources.minVramGb} GB)` : "";
  const image = gpu.image === "inherit" ? manifest.spec.image : gpu.image ?? gpu.provider.defaultImage ?? "provider default CUDA image";
  return `${count}${names}${vram} via ${gpu.provider.name}; image ${image}; monolithic ${gpu.monolithic ? "on" : "off"}`;
}

export function manifestInstructions(manifest: Manifest): string {
  const lines = [
    `Environment: ${manifest.metadata.title} (${manifest.metadata.name} ${manifest.metadata.version})`,
    manifest.metadata.description,
    manifest.metadata.useFor ? `Use for: ${manifest.metadata.useFor}` : "",
    `Workspace: ${manifest.spec.workspace.path}`,
    manifest.spec.desktop.enabled
      ? `Desktop: ${manifest.spec.desktop.display}, viewer ${manifest.spec.desktop.viewer}`
      : "Desktop: disabled",
    manifest.spec.skills.length
      ? `Skills: ${manifest.spec.skills.map((skill) => skill.path).join(", ")}`
      : "Skills: none",
    manifest.spec.mcp.length
      ? `MCP servers: ${manifest.spec.mcp.map((server) => server.name).join(", ")}`
      : "MCP servers: none",
    manifest.spec.cloudGpu?.enabled
      ? `GPU: ${cloudGpuSummary(manifest)}. Remote provisioning is on demand; use the gpu.* tools.`
      : "",
  ];
  return lines.filter(Boolean).join("\n");
}
