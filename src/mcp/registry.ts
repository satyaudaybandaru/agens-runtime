import { readJson, writeJson } from "../config.js";
import { GLOBAL_ENV, type Journal, type JournalKind } from "../journal.js";
import type { McpAuthSpec, McpServerSpec } from "../types.js";
import type { Store } from "../store/store.js";

export interface StoredOAuthTokens {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint?: string;
  authorizationEndpoint?: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  redirectUri?: string;
}

export interface StoredMcpServer {
  name: string;
  title?: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env: Record<string, string>;
  cwd?: string;
  url?: string;
  headers: Record<string, string>;
  auth: McpAuthSpec;
  enabled: boolean;
  source?: string;
  createdAt: number;
  updatedAt: number;
  oauth?: StoredOAuthTokens;
}

export interface McpServerView {
  name: string;
  title?: string;
  description?: string;
  transport: "stdio" | "http";
  enabled: boolean;
  configured: boolean;
  needs: string[];
  authType: McpAuthSpec["type"];
  linkedEnvs: string[];
  command?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  authKeys: string[];
  source?: string;
}

interface McpRegistryFile {
  version: 1;
  servers: Record<string, StoredMcpServer>;
}

const EMPTY: McpRegistryFile = { version: 1, servers: {} };

function resolveTemplateValue(value: string): string {
  const exact = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.trim());
  if (exact) return process.env[exact[1]!] ?? "";
  return value;
}

function emptyKeys(record: Record<string, string>): string[] {
  return Object.entries(record).filter(([, value]) => !value.trim()).map(([key]) => key);
}

function normalizeAuth(spec: McpServerSpec): McpAuthSpec {
  const auth = spec.auth;
  if (auth) {
    return {
      ...auth,
      keys: auth.keys?.filter(Boolean) ?? [],
      scopes: auth.scopes?.filter(Boolean) ?? [],
    };
  }
  if (spec.transport === "http") {
    return { type: "headers", keys: emptyKeys(spec.headers ?? {}) };
  }
  return { type: "env", keys: emptyKeys(spec.env ?? {}) };
}

function mapResolved(record: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(record ?? {}).map(([key, value]) => [key, resolveTemplateValue(value)]));
}

export class McpRegistry {
  private readonly store: Store;
  private journal: Journal | null = null;

  constructor(store: Store) {
    this.store = store;
  }

  /** Activity logging is optional so the registry can be built before the journal. */
  attachJournal(journal: Journal): void {
    this.journal = journal;
  }

  private note(kind: JournalKind, summary: string, detail?: unknown): void {
    try {
      this.journal?.record({ env: GLOBAL_ENV, kind, actor: "agens", summary, detail });
    } catch {
      // Configuration still succeeds when activity cannot be written.
    }
  }

  private read(): McpRegistryFile {
    const raw = readJson<McpRegistryFile>(this.store.paths.mcps, EMPTY);
    return {
      version: 1,
      servers: raw.servers && typeof raw.servers === "object" ? raw.servers : {},
    };
  }

  private write(file: McpRegistryFile): void {
    writeJson(this.store.paths.mcps, { version: 1, servers: file.servers });
  }

  list(): StoredMcpServer[] {
    return Object.values(this.read().servers).sort((left, right) => left.name.localeCompare(right.name));
  }

  get(name: string): StoredMcpServer | undefined {
    return this.read().servers[name];
  }

  private save(server: StoredMcpServer): void {
    const file = this.read();
    server.updatedAt = Date.now();
    file.servers[server.name] = server;
    this.write(file);
  }

  /** Register or link the MCP definitions from a template. Existing credentials are never overwritten. */
  link(envName: string, specs: McpServerSpec[], source?: string): string[] {
    if (!specs.length) return [];
    const file = this.read();
    const linked: string[] = [];
    for (const spec of specs) {
      const existing = file.servers[spec.name];
      if (existing) {
        existing.title = spec.title ?? existing.title;
        existing.description = spec.description ?? existing.description;
        existing.command = spec.command ?? existing.command;
        existing.args = spec.args ?? existing.args;
        existing.cwd = spec.cwd ?? existing.cwd;
        existing.url = spec.url ?? existing.url;
        existing.env = { ...mapResolved(spec.env), ...existing.env };
        existing.headers = { ...mapResolved(spec.headers), ...existing.headers };
        const auth = normalizeAuth(spec);
        existing.auth = {
          ...auth,
          ...existing.auth,
          keys: [...new Set([...(auth.keys ?? []), ...(existing.auth?.keys ?? [])])],
          scopes: [...new Set([...(auth.scopes ?? []), ...(existing.auth?.scopes ?? [])])],
        };
        existing.source = existing.source ?? source;
      } else {
        if (!spec.command && !spec.url) {
          throw new Error(`MCP server "${spec.name}" is referenced but has no definition and is not configured globally.`);
        }
        const env = mapResolved(spec.env);
        const headers = mapResolved(spec.headers);
        const auth = normalizeAuth({ ...spec, env, headers });
        file.servers[spec.name] = {
          name: spec.name,
          title: spec.title,
          description: spec.description,
          transport: spec.url ? "http" : "stdio",
          command: spec.command,
          args: spec.args ?? [],
          env,
          cwd: spec.cwd,
          url: spec.url,
          headers,
          auth,
          enabled: true,
          source,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      }
      linked.push(spec.name);
    }
    this.write(file);
    return linked;
  }

  needs(name: string): string[] {
    const server = this.get(name);
    if (!server) return ["Not configured"];
    if (!server.enabled) return [];
    if (server.auth.type === "oauth") {
      const token = server.oauth?.accessToken;
      const unexpired = !server.oauth?.expiresAt || server.oauth.expiresAt > Date.now();
      return token && (unexpired || server.oauth?.refreshToken) ? [] : ["Sign in"];
    }
    if (server.auth.type === "env") {
      return (server.auth.keys ?? []).filter((key) => !server.env[key]?.trim());
    }
    if (server.auth.type === "headers") {
      return (server.auth.keys ?? []).filter((key) => !server.headers[key]?.trim());
    }
    return [];
  }

  isConfigured(name: string): boolean {
    return Boolean(this.get(name)) && this.needs(name).length === 0;
  }

  setCredentials(name: string, values: Record<string, string>): StoredMcpServer {
    const server = this.get(name);
    if (!server) throw new Error(`MCP server "${name}" is not configured`);
    if (server.transport === "http") {
      for (const [key, value] of Object.entries(values)) {
        if (!value.trim()) continue;
        if (key in server.headers || server.auth.keys?.includes(key)) server.headers[key] = value;
      }
      for (const key of server.auth.keys ?? []) {
        if (!(key in server.headers) && values[key]?.trim()) server.headers[key] = values[key]!;
      }
    } else {
      for (const [key, value] of Object.entries(values)) {
        if (!value.trim()) continue;
        if (key in server.env || server.auth.keys?.includes(key)) server.env[key] = value;
      }
      for (const key of server.auth.keys ?? []) {
        if (!(key in server.env) && values[key]?.trim()) server.env[key] = values[key]!;
      }
    }
    this.save(server);
    this.note("mcp.configure", `Saved credentials for MCP server ${name}`, { server: name, keys: Object.keys(values) });
    return server;
  }

  setEnabled(name: string, enabled: boolean): StoredMcpServer {
    const server = this.get(name);
    if (!server) throw new Error(`MCP server "${name}" is not configured`);
    server.enabled = enabled;
    this.save(server);
    this.note(enabled ? "mcp.enable" : "mcp.enable", `MCP server ${name} ${enabled ? "enabled" : "disabled"}`, { server: name, enabled });
    return server;
  }

  remove(name: string): boolean {
    const file = this.read();
    if (!file.servers[name]) return false;
    delete file.servers[name];
    this.write(file);
    this.note("mcp.unlink", `Removed MCP server ${name} from agens`);
    return true;
  }

  setOAuth(name: string, tokens: StoredOAuthTokens): StoredMcpServer {
    const server = this.get(name);
    if (!server) throw new Error(`MCP server "${name}" is not configured`);
    server.oauth = { ...server.oauth, ...tokens };
    this.save(server);
    // Token values are never written to the activity log.
    this.note("mcp.signin", tokens.accessToken ? `Signed in to MCP server ${name}` : `Cleared the sign-in for MCP server ${name}`, {
      server: name,
      scopes: tokens.scopes,
      expiresAt: tokens.expiresAt,
    });
    return server;
  }

  view(server: StoredMcpServer, linkedEnvs: string[] = []): McpServerView {
    const needs = this.needs(server.name);
    return {
      name: server.name,
      title: server.title,
      description: server.description,
      transport: server.transport,
      enabled: server.enabled,
      configured: needs.length === 0,
      needs,
      authType: server.auth.type,
      linkedEnvs,
      command: server.command,
      url: server.url,
      envKeys: Object.keys(server.env),
      headerKeys: Object.keys(server.headers),
      authKeys: server.auth.keys ?? [],
      source: server.source,
    };
  }

  views(environments: Array<{ name: string; mcp?: string[] }>): McpServerView[] {
    return this.list()
      .map((server) => this.view(server, environments.filter((env) => env.mcp?.includes(server.name)).map((env) => env.name)))
      .sort((left, right) => {
        if (left.configured !== right.configured) return left.configured ? 1 : -1;
        return left.name.localeCompare(right.name);
      });
  }
}
