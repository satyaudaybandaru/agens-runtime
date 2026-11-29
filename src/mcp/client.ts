import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { windowsSpawn } from "../util/command.js";
import { McpProtocolError, readFrames, writeFrame, type JsonRpcId } from "./protocol.js";
import type { ToolDefinition, ToolResult } from "../types.js";

export interface McpClientOptions {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  label: string;
  timeoutMs?: number;
  /** Diagnostics go to stderr, never stdout: stdout belongs to the MCP protocol. */
  onStderr?: (line: string) => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;

export class McpClient {
  private readonly options: McpClientOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<JsonRpcId, Pending>();
  private nextId = 1;
  private stderrTail = "";
  private closed = false;
  private starting: Promise<void> | null = null;
  private tools: ToolDefinition[] = [];
  private onToolsChanged?: () => void;

  constructor(options: McpClientOptions) {
    this.options = options;
  }

  get label(): string {
    return this.options.label;
  }

  get alive(): boolean {
    return Boolean(this.child && !this.closed && this.child.exitCode === null);
  }

  get lastStderr(): string {
    return this.stderrTail;
  }

  async start(): Promise<void> {
    if (this.alive) return;
    if (this.starting) return this.starting;
    this.starting = this.startInternal();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async startInternal(): Promise<void> {
    this.closed = false;
    const target = windowsSpawn(this.options.command, this.options.args);
    const child = spawn(target.command, target.args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.stderrTail = "";

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-16_384);
      if (this.options.onStderr) {
        for (const line of chunk.split(/\r?\n/).filter(Boolean)) this.options.onStderr(line);
      }
    });
    child.once("error", (error) => this.failAll(error));
    child.once("close", (code) => {
      this.closed = true;
      this.failAll(new Error(`${this.options.label} exited${code === null ? "" : ` with code ${code}`}`));
    });

    readFrames(
      child.stdout,
      (frame) => this.handleFrame(frame),
      (error) => this.failAll(error),
    );

    await this.initializeHandshake();
  }

  private handleFrame(frame: unknown): void {
    if (!frame || typeof frame !== "object") return;
    const message = frame as Record<string, unknown>;

    if (typeof message.method === "string" && !("id" in message)) {
      if (message.method === "notifications/tools/list_changed") this.onToolsChanged?.();
      return;
    }

    if (!("id" in message)) return;
    const id = message.id as JsonRpcId;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error && typeof message.error === "object") {
      const error = message.error as { code?: unknown; message?: unknown; data?: unknown };
      pending.reject(new McpProtocolError(
        typeof error.code === "number" ? error.code : -32603,
        typeof error.message === "string" ? error.message : `${pending.method} failed`,
        error.data,
      ));
      return;
    }
    pending.resolve(message.result);
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  request<T = unknown>(method: string, params: unknown = {}, timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS): Promise<T> {
    if (!this.child || this.closed) return Promise.reject(new Error(`${this.options.label} is not running`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.options.label} did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        method,
      });
      try {
        writeFrame(this.child!.stdin, { jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown = {}): void {
    if (!this.child || this.closed) return;
    writeFrame(this.child.stdin, { jsonrpc: "2.0", method, params });
  }

  private async initializeHandshake(): Promise<void> {
    const base = {
      capabilities: {},
      clientInfo: { name: "agens", version: "0.1.0-alpha.1" },
    };
    let lastError: Error | null = null;
    for (const protocolVersion of ["2025-06-18", "2024-11-05"]) {
      try {
        await this.request("initialize", { ...base, protocolVersion }, 30_000);
        this.notify("notifications/initialized");
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw new Error(`${this.options.label} did not initialize: ${lastError?.message ?? "unknown error"}\n${this.stderrTail}`);
  }

  async listTools(force = false): Promise<ToolDefinition[]> {
    await this.start();
    if (this.tools.length && !force) return this.tools;
    const result = await this.request<{ tools?: ToolDefinition[] }>("tools/list", {}, 60_000);
    this.tools = Array.isArray(result?.tools)
      ? result.tools.filter(isToolDefinition).map((tool) => ({
          name: tool.name,
          description: typeof tool.description === "string" ? tool.description : "",
          inputSchema: tool.inputSchema,
        }))
      : [];
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    await this.start();
    const result = await this.request<ToolResult>("tools/call", { name, arguments: args }, this.options.timeoutMs ?? 180_000);
    if (!result || typeof result !== "object") return { content: [{ type: "text", text: "The MCP server returned no result." }], isError: true };
    const content = Array.isArray(result.content) ? result.content : [];
    return {
      content: content as ToolResult["content"],
      ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
      ...(result.isError === true ? { isError: true } : {}),
    };
  }

  setToolsChangedHandler(handler: () => void): void {
    this.onToolsChanged = handler;
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = null;
    this.failAll(new Error(`${this.options.label} closed`));
    if (!child || child.exitCode !== null) return;
    child.stdin.end();
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3_000);
      timer.unref?.();
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function isToolDefinition(value: unknown): value is ToolDefinition {
  if (!value || typeof value !== "object") return false;
  const tool = value as Record<string, unknown>;
  return typeof tool.name === "string" && Boolean(tool.inputSchema) && typeof tool.inputSchema === "object";
}
