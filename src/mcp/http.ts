import type { ToolDefinition, ToolResult } from "../types.js";

interface PendingReply {
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface JsonRpcMessage {
  id?: unknown;
  result?: unknown;
  error?: unknown;
  method?: unknown;
}

function parseRpc(text: string): JsonRpcMessage | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonRpcMessage : null;
  } catch {
    return null;
  }
}

function unwrap(message: JsonRpcMessage): unknown {
  if (message.error && typeof message.error === "object") {
    const error = message.error as { code?: unknown; message?: unknown };
    throw new Error(typeof error.message === "string" ? error.message : "MCP request failed");
  }
  return message.result;
}

async function readEventReply(response: Response, id: number, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The MCP server returned an empty event stream");
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
      let separator: number;
      while ((separator = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const data = block.split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        const message = parseRpc(data);
        if (message?.id === id) return unwrap(message);
      }
    }
  } finally {
    if (signal.aborted) await reader.cancel().catch(() => undefined);
  }
  throw new Error("The MCP server closed the stream without answering");
}

export class HttpMcpClient {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly label: string;
  private sessionId: string | null = null;
  private protocolVersion = "2025-06-18";
  private nextId = 1;
  private closed = false;
  private tools: ToolDefinition[] = [];

  constructor(options: { url: string; headers?: Record<string, string>; label?: string }) {
    this.url = options.url;
    this.headers = options.headers ?? {};
    this.label = options.label ?? "MCP";
  }

  get alive(): boolean {
    return !this.closed;
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error(`${this.label} is closed`);
    await this.request("initialize", {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: { name: "agens", version: "1.0.0" },
    }, 30_000);
    await this.notify("notifications/initialized", {});
  }

  async listTools(refresh = false): Promise<ToolDefinition[]> {
    if (this.tools.length && !refresh) return this.tools;
    const result = await this.request("tools/list", {}, 30_000);
    const tools = result && typeof result === "object" && Array.isArray((result as { tools?: unknown }).tools)
      ? (result as { tools: ToolDefinition[] }).tools
      : [];
    this.tools = tools.filter((tool) => tool && typeof tool.name === "string");
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    return await this.request("tools/call", { name, arguments: args }, 120_000) as ToolResult;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.sessionId) return;
    try {
      await fetch(this.url, {
        method: "DELETE",
        headers: this.requestHeaders(),
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
    } catch {
      // The server may not support session deletion.
    }
  }

  private requestHeaders(): Headers {
    const headers = new Headers();
    for (const [key, value] of Object.entries(this.headers)) {
      if (value) headers.set(key, value);
    }
    headers.set("accept", "application/json, text/event-stream");
    if (this.sessionId) headers.set("mcp-session-id", this.sessionId);
    headers.set("mcp-protocol-version", this.protocolVersion);
    return headers;
  }

  private async notify(method: string, params: unknown): Promise<void> {
    const headers = this.requestHeaders();
    headers.set("content-type", "application/json");
    const response = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }),
      signal: AbortSignal.timeout(20_000),
    }).catch((cause) => {
      throw new Error(`${this.label} is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`${this.label} answered HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
    }
    await response.body?.cancel().catch(() => undefined);
  }

  private async request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed) throw new Error(`${this.label} is closed`);
    const id = this.nextId++;
    const headers = this.requestHeaders();
    headers.set("content-type", "application/json");
    let response: Response;
    try {
      response = await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new Error(`${this.label} is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      const auth = response.status === 401 || response.status === 403 ? " The server needs authentication." : "";
      throw new Error(`${this.label} answered HTTP ${response.status}.${auth}${detail ? ` ${detail.slice(0, 300)}` : ""}`);
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      return await readEventReply(response, id, AbortSignal.timeout(timeoutMs));
    }
    const text = await response.text();
    const message = parseRpc(text);
    if (!message) throw new Error(`${this.label} returned an invalid MCP response`);
    return unwrap(message);
  }
}
