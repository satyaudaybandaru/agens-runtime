import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export class McpProtocolError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpProtocolError";
    this.code = code;
    this.data = data;
  }
}

export function isRequest(value: unknown): value is JsonRpcRequest {
  return Boolean(value) && typeof value === "object" && "id" in (value as object) && "method" in (value as object);
}

export function isNotification(value: unknown): value is JsonRpcNotification {
  return Boolean(value) && typeof value === "object" && !("id" in (value as object)) && "method" in (value as object);
}

export function writeFrame(output: Writable, value: unknown): void {
  output.write(`${JSON.stringify(value)}\n`);
}

export function resultFrame(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function errorFrame(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

export function readFrames(input: Readable, onFrame: (frame: unknown) => void, onError?: (error: Error) => void): () => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let closed = false;

  const push = (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        onFrame(JSON.parse(line));
      } catch (error) {
        onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (buffer.length > 16 * 1024 * 1024) {
      buffer = "";
      onError?.(new Error("MCP frame exceeded the 16 MB limit"));
    }
  };

  const onData = (chunk: Buffer | string) => push(typeof chunk === "string" ? chunk : decoder.write(chunk));
  const onEnd = () => {
    if (closed) return;
    closed = true;
    const rest = decoder.end();
    if (rest) push(rest);
    if (buffer.trim()) {
      try {
        onFrame(JSON.parse(buffer.trim()));
      } catch (error) {
        onError?.(error instanceof Error ? error : new Error(String(error)));
      }
      buffer = "";
    }
  };

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", onEnd);
  input.on("error", (error) => onError?.(error));

  return () => {
    closed = true;
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
  };
}
