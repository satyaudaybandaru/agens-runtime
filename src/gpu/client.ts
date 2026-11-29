import { request as httpRequest } from "node:http";

import {
  GpuProviderError,
  type GpuCreateRequest,
  type GpuInstance,
  type GpuOffer,
  type GpuOfferQuery,
  type GpuSshKey,
} from "./types.js";

export interface GpuServiceClientOptions {
  token: string;
  socketPath?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export class GpuServiceClient {
  private readonly token: string;
  private readonly socketPath?: string;
  private readonly baseUrl?: string;
  private readonly timeoutMs: number;

  constructor(options: GpuServiceClientOptions) {
    if (!options.socketPath && !options.baseUrl) throw new Error("A GPU gateway socketPath or baseUrl is required.");
    this.token = options.token;
    this.socketPath = options.socketPath;
    this.baseUrl = options.baseUrl?.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }

    const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const request = httpRequest({
        ...(this.socketPath ? { socketPath: this.socketPath } : {}),
        ...(this.baseUrl ? { hostname: new URL(this.baseUrl).hostname, port: new URL(this.baseUrl).port } : {}),
        path,
        method,
        headers,
        timeout: this.timeoutMs,
      }, (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        incoming.on("error", reject);
      });
      request.on("timeout", () => {
        request.destroy(new Error(`GPU gateway timed out after ${this.timeoutMs}ms.`));
      });
      request.on("error", reject);
      if (payload !== undefined) request.write(payload);
      request.end();
    });

    let parsed: unknown = undefined;
    try {
      parsed = response.text ? JSON.parse(response.text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (response.status < 200 || response.status >= 300) {
      const error = asRecord(asRecord(parsed).error);
      throw new GpuProviderError(
        typeof error.message === "string" ? error.message : response.text.slice(0, 300) || `GPU gateway returned ${response.status}.`,
        {
          code: typeof error.code === "string" ? error.code : "provider_error",
          status: response.status || 502,
          retryable: error.retryable === true,
        },
      );
    }
    return parsed as T;
  }

  async health(): Promise<{ ok: boolean; provider: string }> {
    return this.request("GET", "/v1/health");
  }

  async registerSshKey(publicKey: string): Promise<GpuSshKey> {
    return this.request("POST", "/v1/ssh-keys", { ssh_key: publicKey });
  }

  async searchOffers(query: GpuOfferQuery): Promise<GpuOffer[]> {
    const result = await this.request<{ offers?: GpuOffer[] }>("POST", "/v1/offers/search", { query });
    return Array.isArray(result.offers) ? result.offers : [];
  }

  async createInstance(request: GpuCreateRequest): Promise<GpuInstance> {
    return this.request("POST", "/v1/instances", request);
  }

  async getInstance(id: string): Promise<GpuInstance> {
    return this.request("GET", `/v1/instances/${encodeURIComponent(id)}`);
  }

  async listInstances(label?: string): Promise<GpuInstance[]> {
    const result = await this.request<{ instances?: GpuInstance[] }>("GET", `/v1/instances${label ? `?label=${encodeURIComponent(label)}` : ""}`);
    return Array.isArray(result.instances) ? result.instances : [];
  }

  async destroyInstance(id: string): Promise<void> {
    await this.request("DELETE", `/v1/instances/${encodeURIComponent(id)}`);
  }
}
