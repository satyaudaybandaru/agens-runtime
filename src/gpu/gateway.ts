import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CloudGpuConfig } from "../types.js";
import { GpuServiceClient } from "./client.js";
import { FakeProvider } from "./providers/fake.js";
import { VastProvider } from "./providers/vast.js";
import { startGpuService, type RunningGpuService } from "./service.js";
import { GpuProviderError, type GpuProvider } from "./types.js";

const running = new Map<string, RunningGpuService>();

export function gpuHome(home: string): string {
  const directory = join(home, "gpu");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function gpuToken(home: string): string {
  const file = join(gpuHome(home), "gateway.token");
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) return existing;
  }
  const token = randomBytes(32).toString("hex");
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

function vastCredential(home: string): string {
  const file = join(gpuHome(home), "providers", "vast.json");
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { apiKey?: unknown; api_key?: unknown };
      const value = typeof parsed.apiKey === "string" ? parsed.apiKey : typeof parsed.api_key === "string" ? parsed.api_key : "";
      if (value.trim()) return value.trim();
    } catch {
      // Fall through to the environment variable.
    }
  }
  return process.env.VAST_API_KEY?.trim() ?? "";
}

function providerFor(home: string, config: CloudGpuConfig): GpuProvider {
  const name = config.provider.name.trim().toLowerCase();
  if (name === "fake") return new FakeProvider();
  if (name === "vastai") {
    const apiKey = vastCredential(home);
    if (!apiKey) {
      throw new GpuProviderError(
        `Vast.ai API key is not configured. Write it to ${join(gpuHome(home), "providers", "vast.json")} as {"apiKey":"..."} or set VAST_API_KEY.`,
        { code: "provider_auth", status: 401 },
      );
    }
    return new VastProvider({
      apiKey,
      ...(config.provider.endpoint ? { baseUrl: config.provider.endpoint } : {}),
    });
  }
  throw new GpuProviderError(`Unknown GPU provider "${config.provider.name}".`, { code: "invalid_provider", status: 400 });
}

export interface GpuGatewayEndpoint {
  provider: string;
  socketPath: string;
  token: string;
}

/**
 * The gateway is stateless. agens starts it on demand on a Unix socket, and the
 * client speaks HTTP to it. Extracting it into a child process later changes
 * only this supervisor, not the tools, registry, or manager.
 */
export async function ensureGpuGateway(home: string, config: CloudGpuConfig): Promise<GpuGatewayEndpoint> {
  const providerName = config.provider.name.trim().toLowerCase();
  const socketPath = join(gpuHome(home), `gateway-${providerName.replace(/[^a-z0-9_-]/g, "-")}.sock`);
  const token = gpuToken(home);
  const existing = running.get(socketPath);
  if (existing) return { provider: providerName, socketPath, token };

  // Another agens process may already own the socket. Use it if it is healthy.
  if (existsSync(socketPath)) {
    const probe = new GpuServiceClient({ socketPath, token });
    const health = await probe.health().catch(() => null);
    if (health?.ok) return { provider: providerName, socketPath, token };
  }

  const provider = providerFor(home, config);
  try {
    const service = await startGpuService({ provider, token, socketPath, replaceStaleSocket: true });
    running.set(socketPath, service);
    return { provider: providerName, socketPath, token };
  } catch (cause) {
    // Another agens process may already own the socket. Use it if it is healthy.
    const message = cause instanceof Error ? cause.message : String(cause);
    if (/EADDRINUSE|address already in use/i.test(message)) {
      const client = new GpuServiceClient({ socketPath, token });
      const health = await client.health().catch(() => null);
      if (health?.ok) return { provider: providerName, socketPath, token };
    }
    throw cause;
  }
}

export async function gpuClient(home: string, config: CloudGpuConfig): Promise<GpuServiceClient> {
  const endpoint = await ensureGpuGateway(home, config);
  return new GpuServiceClient({ socketPath: endpoint.socketPath, token: endpoint.token });
}

export async function closeGpuGateways(): Promise<void> {
  const services = [...running.values()];
  running.clear();
  await Promise.allSettled(services.map((service) => service.close()));
}
