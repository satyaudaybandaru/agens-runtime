import type {
  AppUpdateJob,
  AppUpdateStatus,
  ContainerStats,
  InstallJob,
  JournalEvent,
  JournalMeta,
  EnvFileSummary,
  EnvironmentCard,
  EnvironmentDetailPayload,
  EnvUpdateResult,
  Health,
  InputAction,
  InstalledEnvironment,
  McpServerView,
  McpSignInStatus,
  SessionRecord,
  ToolResult,
  UpdateApplyResult,
  UpdateCheck,
} from "./types";

export const apiBase = (window.agens?.apiBase ?? "").replace(/\/+$/, "");

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  if (!response.ok) throw new Error(payload?.error ?? `${response.status} ${response.statusText}`);
  return payload as T;
}

function encode(value: string): string {
  return encodeURIComponent(value);
}

export interface StorageSettings {
  home: string;
  recordedHome: string | null;
  legacyHome: string | null;
  overriddenByEnv: boolean;
}

export const api = {
  health: () => request<Health>("/api/health"),
  appUpdate: () => request<AppUpdateStatus>("/api/app-update"),
  checkAppUpdate: (options: { force?: boolean; fake?: "available" | "current" } = {}) =>
    request<AppUpdateStatus>("/api/app-update/check", { method: "POST", body: JSON.stringify(options) }),
  dismissAppUpdate: (commit?: string) =>
    request<AppUpdateStatus>("/api/app-update/dismiss", { method: "POST", body: JSON.stringify({ commit }) }),
  applyAppUpdate: (options: { fake?: "available" | "current"; dir?: string } = {}) =>
    request<{ job: AppUpdateJob }>("/api/app-update/apply", { method: "POST", body: JSON.stringify(options) }),
  appUpdateJob: (id: string) => request<{ job: AppUpdateJob }>(`/api/app-update/jobs/${encode(id)}`),
  settings: () => request<StorageSettings>("/api/settings"),
  setHome: (path: string, move = true) =>
    request<{ from: string; to: string; moved: boolean; restartRequired: boolean }>("/api/settings/home", {
      method: "POST",
      body: JSON.stringify({ path, move }),
    }),
  envs: () => request<{ environments: EnvironmentCard[] }>("/api/envs"),
  env: (name: string) => request<EnvironmentDetailPayload>(`/api/envs/${encode(name)}`),
  envFile: (name: string) => request<EnvFileSummary>(`/api/envs/${encode(name)}/env`),
  updateEnvFile: (name: string, content: string, options: { replace?: boolean } = {}) =>
    request<{ result: EnvUpdateResult; appliesOnNextStart: boolean }>(`/api/envs/${encode(name)}/env`, {
      method: "POST",
      body: JSON.stringify({ content, ...options }),
    }),
  deliverProject: (name: string) =>
    request<{ destination: string; files: number; bytes: number }>(`/api/envs/${encode(name)}/project/deliver`, {
      method: "POST",
      body: "{}",
    }),
  openProject: (name: string, project: string) =>
    request<{ opened: boolean; path: string }>(`/api/envs/${encode(name)}/projects/${encode(project)}/open`, {
      method: "POST",
      body: "{}",
    }),
  openEnvFolder: (name: string, folder: "skills" | "workflows") =>
    request<{ opened: boolean; path: string }>(`/api/envs/${encode(name)}/open-folder`, {
      method: "POST",
      body: JSON.stringify({ folder }),
    }),
  openStorage: (name: string) =>
    request<{ opened: boolean; path: string }>(`/api/envs/${encode(name)}/open-storage`, {
      method: "POST",
      body: "{}",
    }),
  loopFiles: (name: string, project: string, loopId: string, iteration?: number) =>
    request<{ loop: unknown; files: Record<string, string> }>(
      `/api/envs/${encode(name)}/projects/${encode(project)}/loops/${encode(loopId)}/files${iteration ? `?iteration=${iteration}` : ""}`,
    ),
  reviewProject: (name: string, project: string, action: "approve" | "interrupt" | "reject" | "talk", options: { stage?: string; message?: string } = {}) =>
    request<Record<string, unknown>>(`/api/envs/${encode(name)}/projects/${encode(project)}/review`, {
      method: "POST",
      body: JSON.stringify({ action, ...options }),
    }),
  setEnvSettings: (name: string, settings: { allowRoot?: boolean }) =>
    request<{ installed: InstalledEnvironment }>(`/api/envs/${encode(name)}/settings`, {
      method: "POST",
      body: JSON.stringify(settings),
    }),
  mcps: () => request<{ mcps: McpServerView[] }>("/api/mcps"),
  configureMcp: (name: string, values: Record<string, string>) =>
    request<{ mcps: McpServerView[] }>(`/api/mcps/${encode(name)}/configure`, {
      method: "POST",
      body: JSON.stringify({ values }),
    }),
  setMcpEnabled: (name: string, enabled: boolean) =>
    request<{ mcps: McpServerView[] }>(`/api/mcps/${encode(name)}/enabled`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  testMcp: (name: string) =>
    request<{ ok: boolean; tools?: string[]; error?: string }>(`/api/mcps/${encode(name)}/test`, {
      method: "POST",
      body: "{}",
    }),
  startMcpSignIn: (name: string) =>
    request<{ status: McpSignInStatus }>(`/api/mcps/${encode(name)}/sign-in`, {
      method: "POST",
      body: "{}",
    }),
  mcpSignInStatus: (flowId: string) =>
    request<{ status: McpSignInStatus }>(`/api/mcps/sign-in/${encode(flowId)}`),
  cancelMcpSignIn: (flowId: string) =>
    request<{ cancelled: boolean }>(`/api/mcps/sign-in/${encode(flowId)}`, { method: "DELETE" }),
  sessions: () => request<{ sessions: SessionRecord[] }>("/api/sessions"),
  session: (id: string) => request<{ session: SessionRecord }>(`/api/sessions/${encode(id)}`),
  stats: (id: string) => request<{ stats: ContainerStats | null }>(`/api/sessions/${encode(id)}/stats`),
  start: (name: string) => request<{ session: SessionRecord; manifest: unknown }>(`/api/envs/${encode(name)}/start`, { method: "POST", body: JSON.stringify({ projectOptional: true }) }),
  stop: (name: string) => request<{ session: SessionRecord }>(`/api/envs/${encode(name)}/stop`, { method: "POST", body: "{}" }),
  remove: (name: string, deletePersistentStorage = false) =>
    request<{ removed: boolean; storageDeleted: boolean; workspaceHost: string | null; imagesRemoved?: string[]; imagesFailed?: Array<{ image: string; error: string }> }>(`/api/envs/${encode(name)}/remove`, {
      method: "POST",
      body: JSON.stringify({ keepImage: false, deletePersistentStorage }),
    }),
  install: (body: { source: string; name?: string; remote?: boolean; template?: string; ref?: string; pull?: boolean; prepare?: boolean }) =>
    request<{ job: InstallJob }>("/api/envs/install", { method: "POST", body: JSON.stringify(body) }),
  installJob: (id: string) => request<{ job: InstallJob }>(`/api/install/${encode(id)}`),
  installs: () => request<{ jobs: InstallJob[] }>("/api/installs"),
  checkUpdate: (name: string, options: { deep?: boolean; force?: boolean } = {}) =>
    request<{ update: UpdateCheck }>(`/api/envs/${encode(name)}/check-update`, { method: "POST", body: JSON.stringify(options) }),
  applyUpdate: (name: string, options: { force?: boolean; pull?: boolean; restart?: boolean; recreate?: boolean } = {}) =>
    request<{ result: UpdateApplyResult; environment: InstalledEnvironment }>(`/api/envs/${encode(name)}/update`, {
      method: "POST",
      body: JSON.stringify(options),
    }),
  checkAllUpdates: (options: { deep?: boolean; force?: boolean } = {}) =>
    request<{ updates: UpdateCheck[] }>("/api/updates/check", { method: "POST", body: JSON.stringify(options) }),
  logs: () => request<{ environments: JournalMeta[] }>("/api/logs"),
  logEvents: (env: string, options: { tail?: number; head?: number; since?: number; until?: number; contains?: string; kinds?: string[]; actors?: string[] } = {}) => {
    const params = new URLSearchParams();
    if (options.tail !== undefined) params.set("tail", String(options.tail));
    if (options.head !== undefined) params.set("head", String(options.head));
    if (options.since !== undefined) params.set("since", String(options.since));
    if (options.until !== undefined) params.set("until", String(options.until));
    if (options.contains) params.set("contains", options.contains);
    if (options.kinds?.length) params.set("kinds", options.kinds.join(","));
    if (options.actors?.length) params.set("actors", options.actors.join(","));
    const query = params.toString();
    return request<{ env: string; events: JournalEvent[]; meta: JournalMeta }>(`/api/logs/${encode(env)}${query ? `?${query}` : ""}`);
  },
  deleteLogs: (env: string) =>
    request<{ env: string; deleted: boolean; bytes: number }>(`/api/logs/${encode(env)}`, { method: "DELETE" }),
  collaborate: (id: string, active: boolean, leaseId?: string) =>
    request<{ session: SessionRecord }>(`/api/sessions/${encode(id)}/collaborate`, {
      method: "POST",
      body: JSON.stringify({ active, leaseId }),
    }),
  shareActivity: (id: string, share: boolean) =>
    request<{ session: SessionRecord }>(`/api/sessions/${encode(id)}/share-activity`, {
      method: "POST",
      body: JSON.stringify({ share }),
    }),
  createTerminal: (id: string, cols: number, rows: number) =>
    request<{ terminal: { id: string; sessionId: string; cols: number; rows: number } }>(`/api/sessions/${encode(id)}/terminal`, {
      method: "POST",
      body: JSON.stringify({ cols, rows }),
    }),
  terminalEventsUrl: (id: string) => `${apiBase}/api/terminals/${encode(id)}/events`,
  terminalInput: (id: string, data: string) =>
    request<{ ok: boolean }>(`/api/terminals/${encode(id)}/input`, {
      method: "POST",
      body: JSON.stringify({ data }),
    }),
  terminalResize: (id: string, cols: number, rows: number) =>
    request<{ ok: boolean }>(`/api/terminals/${encode(id)}/resize`, {
      method: "POST",
      body: JSON.stringify({ cols, rows }),
    }),
  closeTerminal: (id: string) =>
    request<{ closed: boolean }>(`/api/terminals/${encode(id)}`, { method: "DELETE" }),
  input: (id: string, action: InputAction) =>
    request<ToolResult>(`/api/sessions/${encode(id)}/input`, {
      method: "POST",
      body: JSON.stringify(action),
    }),
  skill: (name: string, path: string) =>
    request<{ path: string; content: string }>(`/api/envs/${encode(name)}/skill?path=${encodeURIComponent(path)}`),
  framesUrl: (id: string) => `${apiBase}/api/sessions/${encode(id)}/frames`,
};

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function shortDescription(value: string, max = 76): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function relativeTime(timestamp: number | null | undefined): string {
  if (!timestamp) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 5) return "now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}
