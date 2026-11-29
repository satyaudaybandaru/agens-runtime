import { existsSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { GpuProviderError, type GpuCreateRequest, type GpuOfferQuery, type GpuProvider } from "./types.js";

const MAX_BODY = 2 * 1024 * 1024;

export interface GpuServiceOptions {
  provider: GpuProvider;
  token: string;
}

export interface GpuService {
  readonly provider: GpuProvider;
  readonly server: Server;
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  response.end(text);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY) throw new GpuProviderError("Request body is too large.", { code: "invalid_request", status: 413 });
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new GpuProviderError("Request body is not valid JSON.", { code: "invalid_request", status: 400 });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? "";
  return header === `Bearer ${token}`;
}

function routePath(request: IncomingMessage): { pathname: string; query: URLSearchParams } {
  const url = new URL(request.url ?? "/", "http://agens.local");
  return { pathname: url.pathname, query: url.searchParams };
}

/**
 * Stateless provider gateway. It owns the provider credential and request
 * shapes, never lifecycle state, SSH keys, workspaces, or jobs.
 */
export function createGpuService(options: GpuServiceOptions): GpuService {
  const provider = options.provider;

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const { pathname, query } = routePath(request);
    try {
      if (request.method === "GET" && pathname === "/v1/health") {
        sendJson(response, 200, { ok: true, provider: provider.name });
        return;
      }
      if (!authorized(request, options.token)) {
        sendJson(response, 401, { error: { code: "unauthorized", message: "Invalid gateway token.", retryable: false } });
        return;
      }

      if (request.method === "POST" && pathname === "/v1/ssh-keys") {
        const body = asRecord(await readJson(request));
        const sshKey = typeof body.ssh_key === "string" ? body.ssh_key : typeof body.public_key === "string" ? body.public_key : "";
        if (!sshKey.trim()) throw new GpuProviderError("ssh_key is required.", { code: "invalid_request", status: 400 });
        sendJson(response, 200, await provider.registerSshKey(sshKey.trim()));
        return;
      }

      if (request.method === "POST" && pathname === "/v1/offers/search") {
        const body = asRecord(await readJson(request));
        const offerQuery = asRecord(body.query ?? body) as GpuOfferQuery;
        sendJson(response, 200, { offers: await provider.searchOffers(offerQuery) });
        return;
      }

      if (request.method === "POST" && pathname === "/v1/instances") {
        const body = asRecord(await readJson(request));
        const create: GpuCreateRequest = {
          offerId: String(body.offerId ?? body.offer_id ?? ""),
          image: String(body.image ?? ""),
          diskGb: Number(body.diskGb ?? body.disk_gb ?? 64),
          runtype: body.runtype === "ssh" || body.runtype === "jupyter_direct" ? body.runtype : "ssh_direct",
          label: String(body.label ?? ""),
          ...(typeof body.onstart === "string" ? { onstart: body.onstart } : {}),
          ...(body.env && typeof body.env === "object" && !Array.isArray(body.env) ? { env: body.env as Record<string, string> } : {}),
          ...(body.cancelUnavail !== undefined ? { cancelUnavail: body.cancelUnavail === true } : {}),
          ...(typeof body.clientToken === "string" ? { clientToken: body.clientToken } : {}),
        };
        if (!create.offerId) throw new GpuProviderError("offerId is required.", { code: "invalid_request", status: 400 });
        if (!create.image) throw new GpuProviderError("image is required.", { code: "invalid_request", status: 400 });
        sendJson(response, 201, await provider.createInstance(create));
        return;
      }

      const instanceMatch = /^\/v1\/instances\/([^/]+)$/.exec(pathname);
      if (instanceMatch) {
        const id = decodeURIComponent(instanceMatch[1]!);
        if (request.method === "GET") {
          sendJson(response, 200, await provider.getInstance(id));
          return;
        }
        if (request.method === "DELETE") {
          await provider.destroyInstance(id);
          sendJson(response, 200, { ok: true });
          return;
        }
      }

      if (request.method === "GET" && pathname === "/v1/instances") {
        const label = query.get("label") ?? undefined;
        sendJson(response, 200, { instances: await provider.listInstances(label) });
        return;
      }

      sendJson(response, 404, { error: { code: "not_found", message: `No route for ${request.method} ${pathname}.`, retryable: false } });
    } catch (cause) {
      const error = cause instanceof GpuProviderError
        ? cause
        : new GpuProviderError(cause instanceof Error ? cause.message : String(cause), { code: "provider_error", status: 502, retryable: true });
      sendJson(response, error.status, { error: { code: error.code, message: error.message, retryable: error.retryable } });
    }
  };

  const server = createServer((request, response) => {
    void handle(request, response);
  });
  return { provider, server, handle };
}

export interface RunningGpuService {
  readonly provider: GpuProvider;
  readonly socketPath?: string;
  readonly url?: string;
  close(): Promise<void>;
}

/** Start the gateway on a Unix socket (default) or a test-only TCP port. */
export async function startGpuService(options: GpuServiceOptions & {
  socketPath?: string;
  host?: string;
  port?: number;
  replaceStaleSocket?: boolean;
}): Promise<RunningGpuService> {
  const service = createGpuService(options);
  if (options.socketPath) {
    if (options.replaceStaleSocket && existsSync(options.socketPath)) {
      try { unlinkSync(options.socketPath); } catch { /* best effort */ }
    }
    await new Promise<void>((resolve, reject) => {
      service.server.once("error", reject);
      service.server.listen(options.socketPath!, () => resolve());
    });
    return {
      provider: service.provider,
      socketPath: options.socketPath,
      close: async () => {
        await new Promise<void>((resolve) => service.server.close(() => resolve()));
        try { unlinkSync(options.socketPath!); } catch { /* best effort */ }
      },
    };
  }

  await new Promise<void>((resolve, reject) => {
    service.server.once("error", reject);
    service.server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => resolve());
  });
  const address = service.server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  return {
    provider: service.provider,
    url: `http://${options.host ?? "127.0.0.1"}:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => service.server.close(() => resolve()));
    },
  };
}
