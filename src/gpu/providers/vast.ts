import { createHash } from "node:crypto";

import {
  GpuProviderError,
  type GpuConnection,
  type GpuCreateRequest,
  type GpuInstance,
  type GpuInstanceStatus,
  type GpuOffer,
  type GpuOfferQuery,
  type GpuProvider,
  type GpuSshKey,
} from "../types.js";

const DEFAULT_BASE = "https://console.vast.ai/api/v0";
const DEFAULT_TIMEOUT_MS = 30_000;

interface VastProviderOptions {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function statusOf(value: unknown): GpuInstanceStatus {
  switch (value) {
    case "running": return "running";
    case "loading": return "loading";
    case "stopped": return "stopped";
    case "exited": return "exited";
    case "offline": return "offline";
    case "unknown": return "unknown";
    case null:
    case undefined:
    case "": return "provisioning";
    default: return "unknown";
  }
}

function sshFingerprint(publicKey: string): string | undefined {
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2) return undefined;
  try {
    const blob = Buffer.from(parts[1]!, "base64");
    return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
  } catch {
    return undefined;
  }
}

function connectionOf(raw: Record<string, unknown>): GpuConnection | undefined {
  const host = asString(raw.ssh_host);
  const port = asNumber(raw.ssh_port);
  if (!host || !port) return undefined;
  return { host, port, user: asString(raw.ssh_user) ?? "root" };
}

function directConnectionOf(raw: Record<string, unknown>): GpuConnection | undefined {
  // ssh_direct and jupyter_direct expose container port 22 on a mapped host
  // port. The API's ssh_host/ssh_port fields are the proxy endpoint.
  const host = asString(raw.public_ipaddr) ?? asString(raw.public_ipaddress);
  if (!host) return undefined;
  let port = 22;
  const ports = raw.ports;
  if (ports && typeof ports === "object" && !Array.isArray(ports)) {
    const mapping = (ports as Record<string, unknown>)["22/tcp"];
    if (Array.isArray(mapping)) {
      for (const entry of mapping) {
        if (!entry || typeof entry !== "object") continue;
        const value = (entry as Record<string, unknown>).HostPort ?? (entry as Record<string, unknown>).host_port;
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed > 0) {
          port = parsed;
          break;
        }
      }
    }
  }
  return { host, port, user: asString(raw.ssh_user) ?? "root" };
}

function instanceOf(rawValue: unknown, provider: string): GpuInstance {
  const raw = asRecord(rawValue);
  const gpuRamMb = asNumber(raw.gpu_ram) ?? asNumber(raw.gpu_total_ram);
  return {
    id: String(raw.id ?? raw.instance_id ?? raw.new_contract ?? ""),
    provider,
    status: statusOf(raw.actual_status ?? raw.status),
    ...(connectionOf(raw) ? { connection: connectionOf(raw) } : {}),
    ...(directConnectionOf(raw) ? { directConnection: directConnectionOf(raw) } : {}),
    ...(asString(raw.gpu_name) ? { gpuName: asString(raw.gpu_name) } : {}),
    ...(asNumber(raw.num_gpus) !== undefined ? { numGpus: asNumber(raw.num_gpus) } : {}),
    ...(gpuRamMb !== undefined ? { vramGb: Math.max(1, Math.round(gpuRamMb / 1024)) } : {}),
    ...(asNumber(raw.dph_total) !== undefined ? { hourlyUsd: asNumber(raw.dph_total) } : {}),
    ...(asString(raw.label) ? { label: asString(raw.label) } : {}),
    ...(asString(raw.image) ? { image: asString(raw.image) } : {}),
  };
}

function offerOf(rawValue: unknown, provider: string): GpuOffer {
  const raw = asRecord(rawValue);
  const gpuRamMb = asNumber(raw.gpu_ram) ?? asNumber(raw.gpu_total_ram);
  return {
    id: String(raw.id ?? ""),
    provider,
    gpuName: asString(raw.gpu_name) ?? "unknown",
    numGpus: asNumber(raw.num_gpus) ?? 1,
    ...(gpuRamMb !== undefined ? { vramGb: Math.max(1, Math.round(gpuRamMb / 1024)) } : {}),
    hourlyUsd: asNumber(raw.dph_total) ?? asNumber(raw.min_bid) ?? 0,
    ...(asNumber(raw.reliability2) !== undefined
      ? { reliability: asNumber(raw.reliability2) }
      : asNumber(raw.reliability) !== undefined
        ? { reliability: asNumber(raw.reliability) }
        : {}),
    ...(asNumber(raw.inet_down) !== undefined ? { inetDownMbps: asNumber(raw.inet_down) } : {}),
    ...(asNumber(raw.disk_space) !== undefined ? { diskGb: asNumber(raw.disk_space) } : {}),
    ...(asString(raw.geolocation) ? { geolocation: asString(raw.geolocation) } : {}),
    ...(asNumber(raw.cuda_max_good) !== undefined ? { cudaMaxGood: asNumber(raw.cuda_max_good) } : {}),
  };
}

/**
 * Vast.ai REST adapter. This is the only file that knows Vast-specific request
 * shapes. The gateway, registry, tools, sync, runner, and watchdog stay generic.
 */
export class VastProvider implements GpuProvider {
  readonly name = "vastai";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly v1Base: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: VastProviderOptions) {
    if (!options.apiKey.trim()) {
      throw new GpuProviderError("Vast.ai API key is not configured.", { code: "provider_auth", status: 401 });
    }
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
    // Vast deprecated the v0 instance list; offers, create, status, destroy,
    // and SSH keys are still served from v0.
    this.v1Base = this.baseUrl.replace(/\/v0$/, "/v1");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(method: string, path: string, body?: unknown, base = this.baseUrl): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new GpuProviderError(`Vast.ai request failed: ${message}`, { code: "provider_unavailable", status: 502, retryable: true });
    }
    const text = await response.text();
    let parsed: unknown = undefined;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const record = asRecord(parsed);
      const message = asString(record.msg) ?? asString(record.error) ?? asString(record.message) ?? text.slice(0, 300) ?? `HTTP ${response.status}`;
      const code =
        response.status === 401 || response.status === 403 ? "provider_auth"
          : response.status === 429 ? "rate_limited"
            : response.status >= 500 ? "provider_unavailable"
              : "invalid_request";
      throw new GpuProviderError(message, {
        code,
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
      });
    }
    return parsed;
  }

  async searchOffers(query: GpuOfferQuery): Promise<GpuOffer[]> {
    const names = (query.gpuName ?? []).map((name) => name.trim()).filter(Boolean);
    const filters: Record<string, unknown> = {
      rentable: { eq: true },
      type: "on-demand",
      order: [["dph_total", "asc"]],
      limit: Math.max(1, Math.min(100, query.limit ?? 10)),
    };
    if (query.verified !== false) filters.verified = { eq: true };
    if (names.length === 1) filters.gpu_name = { eq: names[0] };
    else if (names.length > 1) filters.gpu_name = { in: names };
    if (query.numGpus && query.numGpus > 1) filters.num_gpus = { gte: query.numGpus };
    if (query.minVramGb) filters.gpu_ram = { gte: query.minVramGb * 1024 };
    if (query.minCuda) {
      const cuda = Number.parseFloat(query.minCuda);
      if (Number.isFinite(cuda)) filters.cuda_max_good = { gte: cuda };
    }
    if (query.minReliability !== undefined) filters.reliability = { gte: query.minReliability };
    if (query.maxHourlyPrice !== null && query.maxHourlyPrice !== undefined) filters.dph_total = { lte: query.maxHourlyPrice };
    if (query.minInetDownMbps) filters.inet_down = { gte: query.minInetDownMbps };
    if (query.minDiskGb) filters.disk_space = { gte: query.minDiskGb };
    // Direct SSH needs an open port. Proxy SSH works without one.
    if (query.runtype !== "ssh") filters.direct_port_count = { gte: 1 };

    const parsed = asRecord(await this.request("POST", "/bundles/", filters));
    const offers = Array.isArray(parsed.offers) ? parsed.offers : [];
    return offers
      .map((offer) => offerOf(offer, this.name))
      .filter((offer) => offer.id && (!query.maxHourlyPrice || offer.hourlyUsd <= query.maxHourlyPrice));
  }

  async createInstance(request: GpuCreateRequest): Promise<GpuInstance> {
    const body: Record<string, unknown> = {
      image: request.image,
      disk: request.diskGb,
      runtype: request.runtype,
      label: request.label,
      cancel_unavail: request.cancelUnavail !== false,
    };
    if (request.onstart) body.onstart = request.onstart;
    if (request.env && Object.keys(request.env).length) body.env = request.env;

    const parsed = asRecord(await this.request("PUT", `/asks/${encodeURIComponent(request.offerId)}/`, body));
    if (parsed.success === false) {
      throw new GpuProviderError(asString(parsed.msg) ?? "Vast.ai refused the instance request.", {
        code: "offer_unavailable",
        status: 409,
        retryable: true,
      });
    }
    const id = asNumber(parsed.new_contract) ?? asNumber(parsed.instance_id) ?? asNumber(parsed.id);
    if (id === undefined) {
      throw new GpuProviderError("Vast.ai did not return an instance id.", { code: "provider_error", status: 502 });
    }
    return {
      id: String(id),
      provider: this.name,
      status: "provisioning",
      image: request.image,
      label: request.label,
    };
  }

  async getInstance(id: string): Promise<GpuInstance> {
    const parsed = asRecord(await this.request("GET", `/instances/${encodeURIComponent(id)}/`));
    const raw = parsed.instances ?? parsed.instance;
    if (raw === null || raw === undefined) {
      return { id, provider: this.name, status: "destroyed" };
    }
    return instanceOf(raw, this.name);
  }

  async listInstances(label?: string): Promise<GpuInstance[]> {
    const parsed = asRecord(await this.request("GET", "/instances/", undefined, this.v1Base));
    const raw = Array.isArray(parsed.instances) ? parsed.instances : [];
    return raw
      .map((entry) => instanceOf(entry, this.name))
      .filter((instance) => instance.id)
      .filter((instance) => !label || (instance.label ?? "").includes(label));
  }

  async destroyInstance(id: string): Promise<void> {
    await this.request("DELETE", `/instances/${encodeURIComponent(id)}/`);
  }

  async registerSshKey(publicKey: string): Promise<GpuSshKey> {
    const parsed = asRecord(await this.request("POST", "/ssh/", { ssh_key: publicKey }));
    const key = asRecord(parsed.key);
    return {
      ...(asNumber(key.id) !== undefined ? { id: String(asNumber(key.id)) } : {}),
      ...(sshFingerprint(publicKey) ? { fingerprint: sshFingerprint(publicKey) } : {}),
    };
  }
}

export { sshFingerprint };
