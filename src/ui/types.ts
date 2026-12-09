export interface EnvironmentUpdateView {
  available: boolean;
  kind: string;
  source: string;
  checkedAt: number;
  currentVersion: string;
  remoteVersion?: string;
  remoteCommit?: string;
  summary?: string[];
  note?: string;
  error?: string;
}

export interface AppBuildInfo {
  version: string;
  commit?: string;
  shortCommit?: string;
  branch?: string;
  builtAt?: number;
  repoUrl: string;
  directory: string;
  stamped: boolean;
}

export interface AppUpdateCheck {
  checkedAt: number;
  available: boolean;
  checkable: boolean;
  currentVersion: string;
  currentCommit?: string;
  remoteCommit?: string;
  remoteVersion?: string;
  note?: string;
  error?: string;
  fake?: boolean;
}

export interface AppUpdateSettings {
  repoUrl: string;
  ref?: string;
  directory: string;
}

export interface AppUpdateJobLine {
  at: number;
  message: string;
}

export type AppUpdateJobPhase = "preparing" | "pulling" | "installing" | "done" | "error";

export interface AppUpdateJob {
  id: string;
  phase: AppUpdateJobPhase;
  message: string;
  startedAt: number;
  updatedAt: number;
  fromCommit?: string;
  toCommit?: string;
  fromVersion: string;
  toVersion: string;
  requiresRestart: boolean;
  fake: boolean;
  lines: AppUpdateJobLine[];
  error?: string;
  /** The update needs agens closed and `agens app-update` run from a terminal. */
  manual?: boolean;
}

export interface AppUpdateStatus {
  current: AppBuildInfo;
  check: AppUpdateCheck | null;
  dismissed: boolean;
  dismissedCommit?: string;
  settings: AppUpdateSettings;
  activeJob?: AppUpdateJob | null;
}

export interface UpdateChanges {
  template: boolean;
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
  container: boolean;
  image: boolean;
  dockerfile: boolean;
}

export interface UpdateCheck {
  env: string;
  kind: string;
  source: string;
  checkedAt: number;
  checkable: boolean;
  available: boolean;
  deep: boolean;
  currentVersion: string;
  remoteVersion?: string;
  currentCommit?: string;
  remoteCommit?: string;
  changes?: UpdateChanges;
  /** Human-readable form of `changes`, computed on the server. */
  summary?: string[];
  note?: string;
  error?: string;
}

export type JournalActor = "agent" | "user" | "agens";

export interface JournalEvent {
  id: string;
  at: number;
  env: string;
  kind: string;
  actor: JournalActor;
  summary: string;
  detail?: string;
  session?: string;
  agent?: string;
}

export interface JournalMeta {
  env: string;
  events: number;
  firstAt: number | null;
  lastAt: number | null;
  bytes: number;
  installed?: boolean;
}

export interface UpdateApplyResult {
  env: string;
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  fromCommit?: string;
  toCommit?: string;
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

export interface EnvironmentCard {
  name: string;
  version: string;
  title: string;
  description: string;
  useFor: string;
  tags: string[];
  image: string;
  desktop: boolean;
  viewer: string;
  tools: string[];
  skills: string[];
  workflows?: string[];
  mcp?: string[];
  mcpIssues?: string[];
  /** Staged projects created inside this environment. */
  projects?: ProjectView[];
  /** Cached update check for an installed environment. */
  update?: EnvironmentUpdateView;
  resources: { cpus: number; memory: string; pids: number; shm: string };
  installed: boolean;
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
  workflows?: Array<{ name: string; title?: string; description?: string; root: string; main: string; path: string; files?: string[] }>;
  upstream?: { kind: string; locator: string; ref?: string; commit?: string; checkedAt?: number; available?: boolean; error?: string };
  update?: UpdateCheck;
  settings?: { allowRoot?: boolean };
  images?: string[];
  updatedAt?: number;
}

export interface SkillRef {
  path: string;
  title?: string;
  description?: string;
  source?: string;
  sha256?: string;
  optional?: boolean;
  installer?: string;
  skill?: string;
}

export interface Manifest {
  apiVersion: string;
  kind: "Environment";
  metadata: {
    name: string;
    version: string;
    title: string;
    description: string;
    useFor: string;
    publisher?: string;
    license?: string;
    tags: string[];
  };
  spec: {
    image: string;
    desktop: {
      enabled: boolean;
      display: string;
      viewer: string;
      port: number;
      url?: string;
    };
    workspace: { path: string; mode: string; volume?: string; hostPath?: string };
    resources: { cpus: number; memory: string; pids: number; shm: string };
    runtime: { cua: boolean; mount: string; driver: string; socket: string };
    mcp: Array<{
      name: string;
      title?: string;
      description?: string;
      transport?: "stdio" | "http";
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      headers?: Record<string, string>;
      auth?: { type: string; keys?: string[]; scopes?: string[] };
    }>;
    skills: SkillRef[];
    workflows: Array<{ name: string; title?: string; description?: string; source?: string; path?: string; main?: string; optional?: boolean }>;
    permissions: { network: string; filesystem: string; clipboard: boolean; devices: string[] };
  };
}

export interface McpServerView {
  name: string;
  title?: string;
  description?: string;
  transport: "stdio" | "http";
  enabled: boolean;
  configured: boolean;
  needs: string[];
  authType: "none" | "env" | "headers" | "oauth";
  linkedEnvs: string[];
  command?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  authKeys: string[];
  source?: string;
}

export interface McpSignInStatus {
  phase: "waiting" | "succeeded" | "failed" | "cancelled";
  flowId: string;
  authorizationUrl: string | null;
  message?: string;
}

export interface CollaborationActivity {
  at: number;
  source: "terminal" | "desktop";
  text: string;
}

export interface AgentMessage {
  id: string;
  at: number;
  text: string;
  sessionId: string;
  env: string;
  agentName?: string;
  source?: "agent" | "agens";
}

export interface CollaborationState {
  active: boolean;
  leaseId?: string;
  since: number;
  lastActionAt: number;
  shareActivity: boolean;
  activity?: CollaborationActivity[];
  notice?: string;
}

export interface SessionRecord {
  id: string;
  env: string;
  container: string;
  volume: string;
  workspaceHost?: string | null;
  project?: string | null;
  projectRoot?: string | null;
  projectContainer?: string | null;
  projectSshPort?: number | null;
  projectStage?: string | null;
  viewerPort: number | null;
  viewerUrl: string | null;
  sshPort?: number | null;
  sshUser?: string | null;
  state: "starting" | "ready" | "agent" | "user" | "stopping" | "stopped" | "error";
  createdAt: number;
  updatedAt: number;
  lastAgentAt: number | null;
  lastUserAt: number | null;
  control: { holder: "agent" | "user"; leaseId?: string; since: number } | null;
  agentName?: string | null;
  agentNotice?: string | null;
  agentMessages?: AgentMessage[];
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

export interface Health {
  ok: boolean;
  version: string;
  platform: string;
  home: string;
  docker: { available: boolean; serverVersion: string | null; clientVersion: string | null; error: string | null };
  diskFreeBytes: number | null;
  environments: number;
  sessions: number;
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

export interface EnvironmentDetailPayload {
  installed: InstalledEnvironment;
  manifest: Manifest;
  projects?: ProjectView[];
  project?: ProjectView | null;
  projectContext?: string;
}

export interface ProjectView {
  slug: string;
  title: string;
  root: string;
  workflow: string;
  status: "active" | "completed";
  currentStage: string;
  deliveryPath?: string;
  updatedAt?: number;
  loops?: Array<{
    id: string;
    title?: string;
    start: string;
    end: string;
    maxIterations: number;
    conditions: Array<{ id: string; text: string; action?: string }>;
    source: "template" | "agent";
    status: "active" | "completed" | "abandoned";
    iteration: number;
    iterations: Array<{ id: string; iteration: number; status: string; archiveRoot?: string }>;
    createdAt?: number;
    updatedAt?: number;
  }>;
  loopGate?: { stage: string; loopIds: string[]; pendingLoopIds?: string[]; createdAt: number } | null;
  visibleIterations?: Record<string, { min: number; max: number }>;
  runs?: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    notRun: number;
    protocols: string[];
    latest?: Array<{
      id: string;
      name: string;
      status: string;
      stage: string;
      protocol: string;
      measurements: number;
    }>;
  };
  stages: Array<{
    id: string;
    title: string;
    status: "pending" | "active" | "completed";
    keyHeld: boolean;
    startedAt?: number;
    completedAt?: number;
    approvedAt?: number;
    timing?: {
      startedAt?: number;
      submittedAt?: number;
      approvedAt?: number;
      completedAt?: number;
      agentWorkMinutes?: number;
      reviewWaitMinutes?: number;
      totalMinutes?: number;
    };
    deliverables: Array<{
      path: string;
      optional: boolean;
      present: boolean;
      bytes: number;
      error?: string;
    }>;
    questions?: Array<{ id: string; text: string; description?: string }>;
    review?: {
      state: "none" | "questions_pending" | "user_review" | "interrupted" | "approved" | "rejected";
      questions: Array<{ id: string; text: string; description?: string }>;
      answers: Array<{ questionId: string; text: string; at: number }>;
      submittedAt?: number;
      reviewedAt?: number;
      reviewer?: { mode: "human" | "evaluator_agent"; id?: string };
      decision?: "approved" | "interrupted" | "rejected";
      history: Array<{ at: number; actor: string; action: string; detail?: string }>;
    };
  }>;
}

export type InputAction =
  | { kind: "click"; x: number; y: number; button?: "left" | "middle" | "right"; count?: number }
  | { kind: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount?: number }
  | { kind: "key"; key: string }
  | { kind: "text"; text: string };

export interface ToolResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
}

export type InstallPhase = "running" | "done" | "error";

export interface InstallJobLine {
  at: number;
  message: string;
}

/** A background install, as the job view shows it. */
export interface InstallJob {
  id: string;
  source: string;
  request?: {
    source: string;
    name?: string;
    remote?: boolean;
    template?: string;
    ref?: string;
    pull?: boolean;
    prepare?: boolean;
  };
  phase: InstallPhase;
  message: string;
  startedAt: number;
  updatedAt: number;
  lines: InstallJobLine[];
  error?: string;
  environment?: {
    name: string;
    title?: string;
    version: string;
    image: string;
    desktop: boolean;
    skills: number;
    workflows: number;
  };
}
