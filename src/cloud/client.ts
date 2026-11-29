import type { ToolDefinition, ToolResult } from "../types.js";
import { loadCredentials, saveCredentials, type CloudCredentials, type CloudUser } from "./credentials.js";

export const DEFAULT_CLOUD_URL = process.env.AGENS_CLOUD_URL?.trim() || "http://127.0.0.1:8081";

export class CloudError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message);
  }
}

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: string;
}

export interface CloudInstance {
  id: string;
  env?: string;
  state: string;
  class: string;
  region: string;
  storageId?: string;
  runnerId?: string;
  createdAt: string;
  updatedAt?: string;
  startedAt?: string;
  stoppedAt?: string;
  billedSeconds?: number;
  billedMicros?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface Placement {
  runnerId: string;
  runnerUrl: string;
  token: string;
  tokenExpiresAt: string;
}

export interface CreatedInstance {
  instance: CloudInstance;
  placement: Placement;
  storage: { id: string; state: string; bytes?: number };
}

export interface CreditSummary {
  balanceMicros: number;
  reservedMicros: number;
  availableMicros: number;
  currency: string;
  priceVersion?: number;
}

export interface UsageLine {
  kind: string;
  meterId: string;
  env?: string;
  instanceId?: string;
  storageId?: string;
  seconds?: number;
  bytes?: number;
  gbHours?: number;
  amountMicros: number;
  priceVersion?: number;
  createdAt: string;
}

export interface UsageReport {
  period: { from: string; to: string };
  totals: { computeMicros: number; storageMicros: number; creditsMicros: number };
  lines: UsageLine[];
}

export interface LedgerEntry {
  id: string;
  kind: string;
  amountMicros: number;
  balanceAfterMicros: number;
  meterId?: string;
  instanceId?: string;
  storageId?: string;
  priceVersion?: number;
  description: string;
  createdAt: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class CloudClient {
  private credentials: CloudCredentials | null;
  private readonly baseUrl: string;

  private constructor(baseUrl: string, credentials: CloudCredentials | null) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.credentials = credentials;
  }

  static anonymous(baseUrl = DEFAULT_CLOUD_URL): CloudClient {
    return new CloudClient(baseUrl, null);
  }

  static fromStore(baseUrl?: string): CloudClient {
    const credentials = loadCredentials();
    if (!credentials) throw new CloudError("Not signed in. Run `agens login`.", "not_signed_in", 401);
    return new CloudClient(baseUrl ?? credentials.baseUrl ?? DEFAULT_CLOUD_URL, credentials);
  }

  get user(): CloudUser | undefined {
    return this.credentials?.user;
  }

  get url(): string {
    return this.baseUrl;
  }

  private persist(): void {
    if (this.credentials) saveCredentials(this.credentials);
  }

  private async access(): Promise<string> {
    if (!this.credentials) return "";
    if (this.credentials.accessToken && (this.credentials.accessExpiresAt ?? 0) > Date.now() + 30_000) {
      return this.credentials.accessToken;
    }
    await this.refresh();
    return this.credentials.accessToken ?? "";
  }

  private applyTokens(tokens: TokenPair): void {
    if (!this.credentials) return;
    this.credentials.accessToken = tokens.accessToken;
    this.credentials.accessExpiresAt = Date.now() + tokens.expiresIn * 1000;
    this.credentials.refreshToken = tokens.refreshToken;
    this.persist();
  }

  async refresh(): Promise<void> {
    if (!this.credentials) throw new CloudError("Not signed in. Run `agens login`.", "not_signed_in", 401);
    const response = await fetch(`${this.baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: this.credentials.refreshToken }),
    });
    const payload = await response.json().catch(() => null) as (TokenPair & { error?: { message?: string } }) | null;
    if (!response.ok || !payload) {
      throw new CloudError(payload?.error?.message ?? "The session expired. Run `agens login` again.", "invalid_grant", response.status);
    }
    this.applyTokens(payload);
  }

  private async request<T>(path: string, init: { method?: string; body?: unknown; token?: string; retry?: boolean; headers?: Record<string, string> } = {}): Promise<T> {
    const token = init.token ?? (await this.access());
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.headers ?? {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (response.status === 401 && init.retry !== false && this.credentials) {
      await this.refresh();
      return this.request<T>(path, { ...init, retry: false });
    }
    const raw = await response.text();
    const payload = raw ? JSON.parse(raw) : null;
    if (!response.ok) {
      const error = (payload as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
      throw new CloudError(error?.message ?? `${response.status} ${response.statusText}`, error?.code ?? "cloud_error", response.status);
    }
    return payload as T;
  }

  // ---- auth ----------------------------------------------------------------

  async startDevice(clientName = "agens"): Promise<DeviceStart> {
    return this.request<DeviceStart>("/v1/auth/device/start", {
      method: "POST",
      body: { client: { name: clientName } },
      token: "",
    });
  }

  async deviceToken(deviceCode: string): Promise<TokenPair | "pending"> {
    const response = await fetch(`${this.baseUrl}/v1/auth/device/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode }),
    });
    if (response.status === 428) return "pending";
    const payload = await response.json().catch(() => null) as (TokenPair & { error?: { message?: string } }) | null;
    if (!response.ok || !payload) {
      throw new CloudError(payload?.error?.message ?? "The device code is no longer valid.", "device_token_failed", response.status);
    }
    return payload;
  }

  async waitForDevice(start: DeviceStart): Promise<TokenPair> {
    const deadline = Date.now() + start.expiresIn * 1000;
    while (Date.now() < deadline) {
      await sleep(Math.max(2, start.interval) * 1000);
      const result = await this.deviceToken(start.deviceCode);
      if (result !== "pending") return result;
    }
    throw new CloudError("The device code expired before it was approved.", "expired_token", 410);
  }

  completeLogin(tokens: TokenPair, user?: CloudUser): void {
    this.credentials = {
      version: 1,
      baseUrl: this.baseUrl,
      refreshToken: tokens.refreshToken,
      accessToken: tokens.accessToken,
      accessExpiresAt: Date.now() + tokens.expiresIn * 1000,
      ...(user ? { user } : {}),
    };
    this.persist();
  }

  async me(): Promise<{ user: CloudUser; credits: CreditSummary }> {
    return this.request<{ user: CloudUser; credits: CreditSummary }>("/v1/me");
  }

  async logout(): Promise<void> {
    await this.request("/v1/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
  }

  // ---- billing -------------------------------------------------------------

  credits(): Promise<CreditSummary> {
    return this.request<CreditSummary>("/v1/credits");
  }

  usage(options: { from?: string; to?: string } = {}): Promise<UsageReport> {
    const params = new URLSearchParams();
    if (options.from) params.set("from", options.from);
    if (options.to) params.set("to", options.to);
    const suffix = params.toString() ? `?${params}` : "";
    return this.request<UsageReport>(`/v1/usage${suffix}`);
  }

  ledger(): Promise<{ entries: LedgerEntry[] }> {
    return this.request<{ entries: LedgerEntry[] }>("/v1/ledger");
  }

  // ---- instances -----------------------------------------------------------

  createInstance(body: {
    source: { type: string; url: string; ref?: string; template?: string };
    class?: string;
    region?: string;
    persistentStorageId?: string;
  }, idempotencyKey?: string): Promise<CreatedInstance> {
    return this.request<CreatedInstance>("/v1/instances", {
      method: "POST",
      body,
      headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : {},
    });
  }

  listInstances(): Promise<{ items: CloudInstance[] }> {
    return this.request<{ items: CloudInstance[] }>("/v1/instances");
  }

  async getInstance(id: string): Promise<CloudInstance> {
    const result = await this.request<{ instance: CloudInstance }>(`/v1/instances/${encodeURIComponent(id)}`);
    return result.instance;
  }

  terminate(id: string): Promise<{ instance: CloudInstance }> {
    return this.request<{ instance: CloudInstance }>(`/v1/instances/${encodeURIComponent(id)}/terminate`, { method: "POST", body: {} });
  }

  resume(id: string): Promise<{ instance: CloudInstance; placement: Placement }> {
    return this.request<{ instance: CloudInstance; placement: Placement }>(`/v1/instances/${encodeURIComponent(id)}/resume`, { method: "POST", body: {} });
  }

  deleteInstance(id: string, purgeStorage: boolean): Promise<{ instance: CloudInstance }> {
    return this.request<{ instance: CloudInstance }>(`/v1/instances/${encodeURIComponent(id)}?deletePersistentStorage=${purgeStorage}`, { method: "DELETE" });
  }

  placementFor(id: string): Promise<Placement> {
    return this.request<Placement>(`/v1/instances/${encodeURIComponent(id)}/token`, { method: "POST", body: {} });
  }

  // ---- runner (agent path) -------------------------------------------------

  async runnerTools(placement: Placement, id: string): Promise<{ tools: ToolDefinition[] }> {
    return this.runner<{ tools: ToolDefinition[] }>(placement, id, "/tools");
  }

  async runnerCall(placement: Placement, id: string, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    return this.runner<ToolResult>(placement, id, "/tools/call", "POST", { tool, arguments: args });
  }

  async runnerScreenshot(placement: Placement, id: string): Promise<{ mimeType: string; data: string }> {
    return this.runner<{ mimeType: string; data: string }>(placement, id, "/screenshot");
  }

  async runnerContent<T>(placement: Placement, id: string, suffix: string, method = "GET", body?: unknown): Promise<T> {
    return this.runner<T>(placement, id, suffix, method, body);
  }

  private async runner<T>(placement: Placement, id: string, suffix: string, method = "GET", body?: unknown): Promise<T> {
    const response = await fetch(`${placement.runnerUrl.replace(/\/+$/, "")}/v1/instances/${encodeURIComponent(id)}${suffix}`, {
      method,
      headers: {
        authorization: `Bearer ${placement.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const raw = await response.text();
    const payload = raw ? JSON.parse(raw) : null;
    if (!response.ok) {
      const error = (payload as { error?: { code?: string; message?: string } } | null)?.error;
      throw new CloudError(error?.message ?? `${response.status} ${response.statusText}`, error?.code ?? "runner_error", response.status);
    }
    return payload as T;
  }
}
