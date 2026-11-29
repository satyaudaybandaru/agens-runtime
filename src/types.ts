export type JsonSchema = Record<string, unknown>;

export type ViewerKind = "none" | "novnc" | "vnc" | "web";

export interface DesktopConfig {
  enabled: boolean;
  display: string;
  resolution?: string;
  viewer: ViewerKind;
  /** Container port for the viewer. Defaults to 6080 for noVNC, 5900 for raw VNC. */
  port: number;
  /** Optional viewer URL template. Supports {host}, {port}, {password}. */
  url?: string;
  password?: string;
}

export interface WorkspaceConfig {
  path: string;
  /** Docker volume name when mode is "volume". */
  volume?: string;
  /** Host directory when mode is "bind"; defaults to <env>/workspace. */
  hostPath?: string;
  mode: "bind" | "volume" | "ephemeral" | "container";
}

export interface SkillRef {
  /** Path to the installed SKILL.md, relative to the environment directory. */
  path: string;
  title?: string;
  description?: string;
  /** Link, GitHub repo, npm package, or local file for a .agens template. */
  source?: string;
  /** Optional integrity check for direct file downloads. */
  sha256?: string;
  optional?: boolean;
  /** "file" downloads a URL; "npx" uses the skills CLI; "auto" decides from the source. */
  installer?: "auto" | "file" | "npx";
  /** Skill name inside a multi-skill package. */
  skill?: string;
}

export interface PermissionsConfig {
  network: "none" | "proxy" | "full";
  filesystem: "workspace" | "full";
  clipboard: boolean;
  devices: string[];
}

export interface ResourcesConfig {
  cpus: number;
  memory: string;
  pids: number;
  shm: string;
}

export interface ContainerConfig {
  user?: string;
  workdir: string;
  entrypoint?: string[];
  command?: string[];
  privileged: boolean;
  extraArgs: string[];
}

export interface HealthConfig {
  command?: string[];
  timeoutMs: number;
}

export interface ManifestMetadata {
  name: string;
  version: string;
  title: string;
  description: string;
  useFor: string;
  publisher?: string;
  license?: string;
  icon?: string;
  tags: string[];
}

export interface EnvVariableSpec {
  value: string;
  /** Free-form note shown to the agent only for disclosed variables. */
  description?: string;
}

export interface DisclosedEnvVar {
  name: string;
  value: string;
  description?: string;
}

export interface ReferenceSpec {
  name: string;
  url?: string;
  /** Why this resource matters and when to use it. */
  description?: string;
}

export interface ScriptRef {
  /** Stable name shown to the agent. */
  name: string;
  /** File or folder relative to the template directory. It is copied under the workspace root. */
  location: string;
  /** When and how the agent should use the script. */
  description?: string;
}

export interface AgentScript {
  name: string;
  location: string;
  /** Container-visible path the agent can run or read. */
  path: string;
  description?: string;
}

export interface CloudGpuBudget {
  /** null means no limit. */
  maxHourlyPrice: number | null;
  /** null means no limit. */
  maxRuntimeMinutes: number | null;
  /** null means no limit. */
  maxCostUsd: number | null;
  idleTimeoutMinutes: number;
  keepAlive: boolean;
}

export interface CloudGpuProviderConfig {
  name: string;
  runtype: "ssh_direct" | "ssh" | "jupyter_direct";
  diskGb: number;
  cancelUnavail: boolean;
  defaultImage?: string;
  labelPrefix: string;
  /** Non-secret endpoint override. */
  endpoint?: string;
}

export interface CloudGpuResources {
  gpuName: string[];
  numGpus: number;
  minVramGb?: number;
  minCuda?: string;
  minReliability?: number;
  verified: boolean;
  minInetDownMbps?: number;
  minDiskGb?: number;
}

export interface CloudGpuPythonPackages {
  index?: string;
  packages: string[];
}

export interface CloudGpuPackages {
  pythonVersion?: string;
  manager: "uv" | "pip";
  /** Let the session venv read the image's site-packages (for a CUDA torch base). */
  systemSitePackages: boolean;
  /** Remote system packages. Local system packages belong in the image. */
  system: string[];
  python: {
    shared: string[];
    local: CloudGpuPythonPackages;
    remote: CloudGpuPythonPackages;
  };
}

export interface CloudGpuSetupStep {
  name: string;
  run: string;
  workdir?: string;
  timeoutMinutes?: number;
}

export interface CloudGpuEnvVar {
  /** Literal value. Prefer fromEnv for secrets. */
  value?: string;
  /** Resolve from the agens host environment at provision/job time. */
  fromEnv?: string;
  secret: boolean;
  description?: string;
}

export interface CloudGpuConfig {
  enabled: boolean;
  /**
   * true installs the remote package set in the local environment as well.
   * Only useful when the local container has GPU passthrough.
   */
  monolithic: boolean;
  /** Omit for provider.defaultImage. "inherit" reuses spec.image. */
  image?: string;
  budget: CloudGpuBudget;
  provider: CloudGpuProviderConfig;
  resources: CloudGpuResources;
  packages: CloudGpuPackages;
  setup: CloudGpuSetupStep[];
  env: Record<string, CloudGpuEnvVar>;
}

export interface ManifestSpec {
  image: string;
  platform?: string;
  desktop: DesktopConfig;
  workspace: WorkspaceConfig;
  resources: ResourcesConfig;
  runtime: {
    cua: boolean;
    /** Path inside the container where agens mounts the runtime bundle. */
    mount: string;
    driver: string;
    socket: string;
  };
  mcp: McpServerSpec[];
  skills: SkillRef[];
  workflows: WorkflowRef[];
  /** Template-provided files or folders copied into the persistent project workspace. */
  scripts: ScriptRef[];
  permissions: PermissionsConfig;
  /** Resolved container environment, including disclosed and non-disclosed values. */
  env: Record<string, string>;
  /** Path to the optional .env template file, relative to the environment directory. */
  envFile?: string;
  /** Variables explicitly disclosed to the agent, with optional descriptions. */
  envDisclosure?: Record<string, EnvVariableSpec>;
  /** Variables configured for the container but not mentioned in the agent context. */
  envNonDisclosure?: Record<string, EnvVariableSpec>;
  /** Always-on references injected into the agent's main workflow context. */
  references?: ReferenceSpec[];
  /** Optional remote GPU execution configuration. */
  cloudGpu?: CloudGpuConfig;
  health: HealthConfig;
  container: ContainerConfig;
}

export interface Manifest {
  apiVersion: string;
  kind: "Environment";
  metadata: ManifestMetadata;
  spec: ManifestSpec;
  /** Absolute directory the manifest was loaded from; not serialized. */
  sourceDir?: string;
  /** Content hash of the normalized manifest. */
  hash?: string;
}

export interface EnvFileSummary {
  file: string;
  disclosure: string[];
  nonDisclosure: string[];
  total: number;
}

export interface EnvUpdateResult {
  environment: string;
  file: string;
  added: string[];
  updated: string[];
  unchanged: string[];
  removed: string[];
  total: number;
}

export interface EnvironmentCard {
  name: string;
  version: string;
  title: string;
  description: string;
  useFor: string;
  tags: string[];
  image: string;
  desktop: boolean;
  viewer: ViewerKind;
  tools: string[];
  skills: string[];
  workflows?: string[];
  mcp?: string[];
  /** Linked MCP servers that still need credentials or a sign-in. */
  mcpIssues?: string[];
  /** Cached update information for an installed environment. */
  update?: EnvironmentUpdateView;
  resources: ResourcesConfig;
  installed: boolean;
  /** Optional remote GPU availability, summarized for discovery. */
  gpu?: { enabled: boolean; summary: string };
}

export interface McpAuthSpec {
  type: "none" | "env" | "headers" | "oauth";
  /** Environment variables or HTTP headers that must be filled in. */
  keys?: string[];
  scopes?: string[];
  authorizationUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  registrationUrl?: string;
}

export interface McpServerSpec {
  name: string;
  title?: string;
  transport?: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  auth?: McpAuthSpec;
  description?: string;
}

export interface WorkflowRef {
  name: string;
  title?: string;
  description?: string;
  /** Local path or GitHub URL. */
  source?: string;
  /** Destination directory relative to the environment directory. */
  path?: string;
  /** Main workflow file, required when the source is a directory. */
  main?: string;
  optional?: boolean;
}

export interface InstalledWorkflowRef {
  name: string;
  title?: string;
  description?: string;
  root: string;
  main: string;
  path: string;
  files?: string[];
}

export type UpstreamKind = "git" | "directory" | "file" | "registry" | "image" | "archive" | "none";

/** Where an installed environment came from, so updates can be checked and fetched. */
export interface EnvironmentUpstream {
  kind: UpstreamKind;
  /** Clone URL, absolute directory, template file, registry name, or image reference. */
  locator: string;
  /** Branch, tag, or commit asked for at install time. */
  ref?: string;
  /** Commit actually installed; git sources only. */
  commit?: string;
  /** Path of the .agens template inside the source, when one was chosen. */
  template?: string;
  /** Subdirectory inside a repository, when the source URL pointed at one. */
  subpath?: string;
  /** How the environment was installed: from one template file or a whole directory. */
  mode?: "template" | "directory";
  /** Hash of the upstream file tree that was installed. */
  tree?: string;
  /** Source repository state, when the template lives inside a git working copy. */
  repoHead?: string;
  /** Last check results, kept so the UI and CLI do not hit the network every time. */
  checkedAt?: number;
  remoteCommit?: string;
  remoteTree?: string;
  remoteVersion?: string;
  available?: boolean;
  error?: string;
}

/** What an update would change, split by the areas agens manages. */
export interface UpdateChanges {
  /** The manifest itself differs. */
  template: boolean;
  /** Manifest sections that differ, for example `image` or `resources`. */
  sections: string[];
  filesAdded: string[];
  filesChanged: string[];
  filesRemoved: string[];
  skillsAdded: string[];
  skillsChanged: string[];
  skillsRemoved: string[];
  workflowsAdded: string[];
  workflowsChanged: string[];
  workflowsRemoved: string[];
  mcpAdded: string[];
  mcpRemoved: string[];
  mcpChanged: string[];
  /** True when the container has to be recreated to apply the update. */
  container: boolean;
  /** The image reference changed. */
  image: boolean;
  /** A Dockerfile or entrypoint changed, so a locally built image is stale. */
  dockerfile: boolean;
}

export interface UpdateCheck {
  env: string;
  kind: UpstreamKind;
  source: string;
  checkedAt: number;
  /** False when the source cannot be reached or remembered. */
  checkable: boolean;
  available: boolean;
  /** True when per-file changes were computed. */
  deep: boolean;
  currentVersion: string;
  remoteVersion?: string;
  currentCommit?: string;
  remoteCommit?: string;
  changes?: UpdateChanges;
  /** Human-readable form of `changes`, computed on the server so every surface matches. */
  summary?: string[];
  /** Extra information, for example that the source working copy is behind its remote. */
  note?: string;
  error?: string;
}

export interface UpdateApplyResult {
  env: string;
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  fromCommit?: string;
  toCommit?: string;
  changes?: UpdateChanges;
  summary: string[];
  containerRecreated: boolean;
  imagePulled: boolean;
  imageBuilt: boolean;
  wasRunning: boolean;
  restarted: boolean;
  mcpLinked: string[];
  mcpUnlinked: string[];
  log: string[];
}

/** Card-level summary the UI can render without another network call. */
export interface EnvironmentUpdateView {
  available: boolean;
  kind: UpstreamKind;
  source: string;
  checkedAt: number;
  currentVersion: string;
  remoteVersion?: string;
  remoteCommit?: string;
  summary?: string[];
  note?: string;
  error?: string;
}

export interface EnvironmentSettings {
  /** Let the agent run shell tools as root inside this environment. */
  allowRoot?: boolean;
}

export interface InstalledEnvironment {
  name: string;
  directory: string;
  manifestPath: string;
  image: string;
  version: string;
  source: string;
  installedAt: number;
  hash: string;
  /** Global MCP server names linked to this environment. */
  mcp?: string[];
  workflows?: InstalledWorkflowRef[];
  upstream?: EnvironmentUpstream;
  /** Cached result of the last update check. */
  update?: UpdateCheck;
  /** User-controlled per-environment settings. */
  settings?: EnvironmentSettings;
  /** Image refs seen for this environment; used by remove to clean owned images. */
  images?: string[];
  updatedAt?: number;
}

export type SessionState = "starting" | "ready" | "agent" | "user" | "stopping" | "stopped" | "error";

export interface SessionControl {
  holder: "agent" | "user";
  leaseId?: string;
  since: number;
}

export interface CollaborationActivity {
  at: number;
  source: "terminal" | "desktop";
  text: string;
}

export interface CollaborationState {
  active: boolean;
  leaseId?: string;
  since: number;
  lastActionAt: number;
  /** Whether terminal commands and desktop actions are shared with the agent. */
  shareActivity: boolean;
  /** Recent shared actions, newest last. */
  activity?: CollaborationActivity[];
  /** A note the agent sees on its next envs_status/envs_call. */
  notice?: string;
}

export type AgentNoticeLevel = "info" | "warning" | "critical";

/** A durable, per-session message agens pushes to the attached agent. */
export interface AgentNotice {
  id: string;
  at: number;
  level: AgentNoticeLevel;
  /** Stable producer key, e.g. gpu.idle, gpu.job.finished, gpu.budget. */
  kind: string;
  text: string;
  data?: unknown;
  readAt?: number;
}

export interface AgentMessage {
  id: string;
  at: number;
  text: string;
  sessionId: string;
  env: string;
  agentName?: string;
  /** agens itself, or the attached agent. */
  source?: "agent" | "agens";
}

export interface SessionRecord {
  id: string;
  env: string;
  container: string;
  volume: string;
  workspaceHost?: string | null;
  /** Staged project bound to this session, when the environment uses one. */
  project?: string | null;
  /** Host directory of the staged project. */
  projectRoot?: string | null;
  /** Container that runs project-scoped shell and file tools. */
  projectContainer?: string | null;
  /** Published SSH port for the project container. */
  projectSshPort?: number | null;
  /** Workspace path inside the environment container. */
  workspacePath?: string | null;
  /** Current stage id mirrored for quick status reads. */
  projectStage?: string | null;
  viewerPort: number | null;
  viewerUrl: string | null;
  sshPort?: number | null;
  sshUser?: string | null;
  state: SessionState;
  createdAt: number;
  updatedAt: number;
  lastAgentAt: number | null;
  lastUserAt: number | null;
  control: SessionControl | null;
  agentName?: string | null;
  /** A note for the attached agent, for example when a person stops the environment. */
  agentNotice?: string | null;
  /** Messages the agent sent to the person while collaborating. */
  agentMessages?: AgentMessage[];
  /** Durable notifications awaiting delivery to the attached agent. */
  notices?: AgentNotice[];
  collaboration?: CollaborationState | null;
  error?: string;
}

export interface ContainerStats {
  cpu: string;
  memory: string;
  memoryPercent: string;
  netIO: string;
  blockIO: string;
  pids: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; text?: string; blob?: string } };

export interface ToolResult {
  content: ToolContent[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface SessionWithManifest {
  session: SessionRecord;
  manifest: Manifest;
}
