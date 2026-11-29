import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

import type { McpRegistry, StoredMcpServer } from "./registry.js";

export type McpSignInPhase = "waiting" | "succeeded" | "failed" | "cancelled";

export interface McpSignInStatus {
  phase: McpSignInPhase;
  flowId: string;
  authorizationUrl: string | null;
  message?: string;
}

interface AuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopes?: string[];
  resource?: string;
}

interface Flow {
  id: string;
  name: string;
  serverUrl: string;
  status: McpSignInStatus;
  verifier: string;
  state: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  expiresAt: number;
  server: Server | null;
}

const FLOW_LIFETIME_MS = 10 * 60_000;

function base64url(value: Buffer): string {
  return value.toString("base64url");
}

function normalizeEndpoint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function originOf(value: string): string {
  return new URL(value).origin;
}

function appendWellKnown(base: string, suffix: string): string {
  return new URL(suffix, `${originOf(base)}/`).href;
}

async function loadJson(url: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const body = await response.json() as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function discover(server: StoredMcpServer): Promise<AuthMetadata> {
  const configured = server.auth;
  if (configured.authorizationUrl && configured.tokenUrl) {
    return {
      authorizationEndpoint: configured.authorizationUrl,
      tokenEndpoint: configured.tokenUrl,
      registrationEndpoint: configured.registrationUrl,
      scopes: configured.scopes,
    };
  }
  const serverUrl = server.url!;
  let authServer = originOf(serverUrl);
  const resourceCandidates = [
    appendWellKnown(serverUrl, ".well-known/oauth-protected-resource"),
    appendWellKnown(serverUrl, `.well-known/oauth-protected-resource${new URL(serverUrl).pathname}`),
  ];
  for (const candidate of resourceCandidates) {
    const resource = await loadJson(candidate);
    const servers = resource?.authorization_servers;
    if (Array.isArray(servers) && typeof servers[0] === "string") {
      try {
        authServer = originOf(servers[0]);
        break;
      } catch {
        // Try the next discovery document.
      }
    }
  }
  const metadataUrls = [
    appendWellKnown(authServer, ".well-known/oauth-authorization-server"),
    appendWellKnown(authServer, ".well-known/openid-configuration"),
  ];
  for (const metadataUrl of metadataUrls) {
    const metadata = await loadJson(metadataUrl);
    const authorizationEndpoint = normalizeEndpoint(metadata?.authorization_endpoint);
    const tokenEndpoint = normalizeEndpoint(metadata?.token_endpoint);
    if (!authorizationEndpoint || !tokenEndpoint) continue;
    return {
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint: normalizeEndpoint(metadata?.registration_endpoint),
      scopes: Array.isArray(metadata?.scopes_supported)
        ? (metadata.scopes_supported as unknown[]).filter((entry): entry is string => typeof entry === "string")
        : configured.scopes,
    };
  }
  throw new Error("Could not discover OAuth endpoints for this MCP server. Add authorizationUrl and tokenUrl to the template's mcp auth section.");
}

export class McpOAuthManager {
  private readonly registry: McpRegistry;
  private readonly flows = new Map<string, Flow>();

  constructor(registry: McpRegistry) {
    this.registry = registry;
  }

  get(name: string): McpSignInStatus | null {
    for (const flow of this.flows.values()) {
      if (flow.name === name) return flow.status;
    }
    return null;
  }

  status(flowId: string): McpSignInStatus | null {
    return this.flows.get(flowId)?.status ?? null;
  }

  cancel(flowId: string): void {
    const flow = this.flows.get(flowId);
    if (!flow || flow.status.phase !== "waiting") return;
    flow.status = { ...flow.status, phase: "cancelled", authorizationUrl: null };
    flow.server?.close();
    flow.server = null;
  }

  async start(name: string): Promise<McpSignInStatus> {
    const server = this.registry.get(name);
    if (!server) throw new Error(`MCP server "${name}" is not configured`);
    if (server.transport !== "http" || !server.url) throw new Error("OAuth sign-in is only available for HTTP MCP servers");
    const existing = this.get(name);
    if (existing?.phase === "waiting") return existing;

    const flowId = `mcp-${randomBytes(12).toString("hex")}`;
    const state = base64url(randomBytes(24));
    const verifier = base64url(randomBytes(48));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const metadata = await discover(server);
    const callback = createServer();
    await new Promise<void>((resolve, reject) => {
      callback.once("error", reject);
      callback.listen(0, "127.0.0.1", () => resolve());
    });
    const address = callback.address();
    if (!address || typeof address === "string") {
      callback.close();
      throw new Error("Could not start the OAuth callback listener");
    }
    const redirectUri = `http://127.0.0.1:${address.port}/oauth/callback`;

    let clientId = server.auth.clientId ?? server.oauth?.clientId;
    let clientSecret = server.auth.clientSecret ?? server.oauth?.clientSecret;
    if (!clientId) {
      if (!metadata.registrationEndpoint) {
        callback.close();
        throw new Error("This MCP server needs a client ID or a dynamic client registration endpoint. Add oauth.clientId to the template.");
      }
      const registration = await fetch(metadata.registrationEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          client_name: "agens",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
        signal: AbortSignal.timeout(10_000),
      }).catch((cause) => {
        throw new Error(`OAuth client registration failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      });
      const body = await registration.json().catch(() => null) as Record<string, unknown> | null;
      if (!registration.ok || typeof body?.client_id !== "string") {
        callback.close();
        throw new Error(`OAuth client registration failed (HTTP ${registration.status})`);
      }
      clientId = body.client_id;
      if (typeof body.client_secret === "string") clientSecret = body.client_secret;
    }

    const authorizationUrl = new URL(metadata.authorizationEndpoint);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", clientId);
    authorizationUrl.searchParams.set("redirect_uri", redirectUri);
    authorizationUrl.searchParams.set("state", state);
    authorizationUrl.searchParams.set("code_challenge", challenge);
    authorizationUrl.searchParams.set("code_challenge_method", "S256");
    authorizationUrl.searchParams.set("resource", server.url);
    const scopes = server.auth.scopes?.length ? server.auth.scopes : metadata.scopes;
    if (scopes?.length) authorizationUrl.searchParams.set("scope", scopes.join(" "));

    const flow: Flow = {
      id: flowId,
      name,
      serverUrl: server.url,
      status: { phase: "waiting", flowId, authorizationUrl: authorizationUrl.href },
      verifier,
      state,
      redirectUri,
      clientId,
      clientSecret,
      tokenEndpoint: metadata.tokenEndpoint,
      expiresAt: Date.now() + FLOW_LIFETIME_MS,
      server: callback,
    };
    this.flows.set(flowId, flow);
    const timeout = setTimeout(() => {
      if (flow.status.phase === "waiting") {
        flow.status = { ...flow.status, phase: "failed", authorizationUrl: null, message: "The sign-in request expired." };
        callback.close();
      }
    }, FLOW_LIFETIME_MS);
    callback.on("close", () => clearTimeout(timeout));

    callback.on("request", (req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", redirectUri);
        if (url.pathname !== "/oauth/callback") {
          res.writeHead(404).end("Not found");
          return;
        }
        const code = url.searchParams.get("code");
        const error = url.searchParams.get("error");
        const returnedState = url.searchParams.get("state");
        if (!code || error || returnedState !== flow.state) {
          flow.status = {
            ...flow.status,
            phase: "failed",
            authorizationUrl: null,
            message: error ?? "The sign-in callback did not include a valid code.",
          };
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end("<h1>Sign-in failed</h1><p>You can close this window.</p>");
          callback.close();
          return;
        }
        try {
          const form = new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: flow.redirectUri,
            client_id: flow.clientId,
            code_verifier: flow.verifier,
            resource: flow.serverUrl,
          });
          const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
          if (flow.clientSecret) headers.authorization = `Basic ${Buffer.from(`${flow.clientId}:${flow.clientSecret}`).toString("base64")}`;
          const tokenResponse = await fetch(flow.tokenEndpoint, {
            method: "POST",
            headers,
            body: form.toString(),
            signal: AbortSignal.timeout(15_000),
          });
          const body = await tokenResponse.json().catch(() => null) as Record<string, unknown> | null;
          if (!tokenResponse.ok || typeof body?.access_token !== "string") {
            throw new Error(`Token exchange failed (HTTP ${tokenResponse.status})`);
          }
          this.registry.setOAuth(name, {
            accessToken: body.access_token,
            refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
            expiresAt: typeof body.expires_in === "number" ? Date.now() + body.expires_in * 1000 : undefined,
            tokenEndpoint: flow.tokenEndpoint,
            clientId: flow.clientId,
            clientSecret: flow.clientSecret,
            redirectUri: flow.redirectUri,
            scopes: scopes?.length ? scopes : undefined,
          });
          flow.status = { phase: "succeeded", flowId, authorizationUrl: null };
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<h1>Connected</h1><p>You can close this window and return to agens.</p>");
        } catch (cause) {
          flow.status = {
            phase: "failed",
            flowId,
            authorizationUrl: null,
            message: cause instanceof Error ? cause.message : String(cause),
          };
          res.writeHead(500, { "content-type": "text/html; charset=utf-8" }).end("<h1>Sign-in failed</h1><p>You can close this window.</p>");
        } finally {
          callback.close();
        }
      })().catch(() => {
        res.writeHead(500).end("Sign-in failed");
        callback.close();
      });
    });

    return flow.status;
  }

  /** Return a valid access token, refreshing it when the stored one is close to expiry. */
  async accessToken(name: string): Promise<string | null> {
    const server = this.registry.get(name);
    if (!server?.oauth?.accessToken) return null;
    const expiresAt = server.oauth.expiresAt;
    if (!expiresAt || expiresAt > Date.now() + 60_000) return server.oauth.accessToken;
    if (!server.oauth.refreshToken || !server.oauth.tokenEndpoint) return null;
    try {
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: server.oauth.refreshToken,
        client_id: server.oauth.clientId ?? "",
      });
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
      if (server.oauth.clientSecret && server.oauth.clientId) {
        headers.authorization = `Basic ${Buffer.from(`${server.oauth.clientId}:${server.oauth.clientSecret}`).toString("base64")}`;
      }
      const response = await fetch(server.oauth.tokenEndpoint, {
        method: "POST",
        headers,
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || typeof body?.access_token !== "string") return null;
      this.registry.setOAuth(name, {
        accessToken: body.access_token,
        refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : server.oauth.refreshToken,
        expiresAt: typeof body.expires_in === "number" ? Date.now() + body.expires_in * 1000 : undefined,
      });
      return body.access_token;
    } catch {
      return null;
    }
  }
}
