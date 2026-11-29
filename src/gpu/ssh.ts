import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Client, type ClientChannel, type SFTPWrapper } from "ssh2";

// ssh2 is CommonJS; Node's named-export detection does not expose `utils`.
const require = createRequire(import.meta.url);
const { utils } = require("ssh2") as typeof import("ssh2");

import { GpuProviderError, type GpuConnection } from "./types.js";

export interface SshKey {
  privateKey: string;
  publicKey: string;
  fingerprint: string;
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  code: number;
  hostFingerprint: string;
}

function fingerprintOf(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

function publicKeyFingerprint(publicKey: string): string {
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2) return "";
  try {
    return fingerprintOf(Buffer.from(parts[1]!, "base64"));
  } catch {
    return "";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new GpuProviderError(message, { code: "ssh_timeout", status: 504, retryable: true }));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * SSH transport for GPU instances. The key is persistent, the host key is
 * pinned on first use, and no agent ever receives the credential.
 */
export class SshManager {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  private get privateKeyPath(): string {
    return join(this.directory, "id_ed25519");
  }

  private get publicKeyPath(): string {
    return join(this.directory, "id_ed25519.pub");
  }

  ensureKey(): SshKey {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (existsSync(this.privateKeyPath) && existsSync(this.publicKeyPath)) {
      const privateKey = readFileSync(this.privateKeyPath, "utf8");
      const publicKey = readFileSync(this.publicKeyPath, "utf8").trim();
      return { privateKey, publicKey, fingerprint: publicKeyFingerprint(publicKey) };
    }
    const pair = utils.generateKeyPairSync("ed25519", { comment: "agens-gpu" });
    writeFileSync(this.privateKeyPath, pair.private, { mode: 0o600 });
    writeFileSync(this.publicKeyPath, `${pair.public.trim()}\n`, { mode: 0o644 });
    chmodSync(this.privateKeyPath, 0o600);
    chmodSync(this.publicKeyPath, 0o644);
    return {
      privateKey: pair.private,
      publicKey: pair.public.trim(),
      fingerprint: publicKeyFingerprint(pair.public),
    };
  }

  private async connect(
    connection: GpuConnection,
    options: { pinnedHostKey?: string; timeoutMs?: number } = {},
  ): Promise<{ client: Client; hostFingerprint: string }> {
    const key = this.ensureKey();
    const client = new Client();
    let hostFingerprint = "";
    let hostMismatch = false;

    const ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        client.end();
        finish(new GpuProviderError(`Timed out connecting to ${connection.host}:${connection.port}.`, { code: "ssh_timeout", status: 504, retryable: true }));
      }, options.timeoutMs ?? 30_000);
      client.on("ready", () => finish());
      // Keep this listener attached: ssh2 can emit a second error after the
      // handshake fails, and an unhandled error event would crash the process.
      client.on("error", (error: Error) => finish(error));
      client.on("close", () => finish(new Error("SSH connection closed before handshake")));
      try {
        client.connect({
        host: connection.host,
        port: connection.port,
        username: connection.user,
        privateKey: key.privateKey,
        readyTimeout: options.timeoutMs ?? 30_000,
        keepaliveInterval: 15_000,
          hostVerifier: (hostKey: Buffer) => {
            hostFingerprint = fingerprintOf(hostKey);
            if (options.pinnedHostKey && options.pinnedHostKey !== hostFingerprint) {
              hostMismatch = true;
              return false;
            }
            return true;
          },
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });

    try {
      await ready;
    } catch (cause) {
      client.end();
      if (hostMismatch) {
        throw new GpuProviderError("Remote host key changed. Refusing the connection.", { code: "ssh_host_key", status: 409 });
      }
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new GpuProviderError(`SSH connection failed: ${message}`, { code: "ssh_failed", status: 502, retryable: true });
    }
    return { client, hostFingerprint };
  }

  private async withClient<T>(
    connection: GpuConnection,
    options: { pinnedHostKey?: string; timeoutMs?: number },
    action: (client: Client, hostFingerprint: string) => Promise<T>,
  ): Promise<{ result: T; hostFingerprint: string }> {
    const { client, hostFingerprint } = await this.connect(connection, options);
    try {
      return { result: await action(client, hostFingerprint), hostFingerprint };
    } finally {
      client.end();
    }
  }

  async exec(
    connection: GpuConnection,
    command: string,
    options: { pinnedHostKey?: string; timeoutMs?: number } = {},
  ): Promise<SshExecResult> {
    return this.execWithInput(connection, command, undefined, options);
  }

  async execWithInput(
    connection: GpuConnection,
    command: string,
    input: Buffer | string | undefined,
    options: { pinnedHostKey?: string; timeoutMs?: number } = {},
  ): Promise<SshExecResult> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const { result } = await this.withClient(connection, options, (client, hostFingerprint) => new Promise<SshExecResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        action();
      };
      client.exec(command, (error, stream: ClientChannel) => {
        if (error) {
          finish(() => reject(error));
          return;
        }
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => stdout.push(chunk));
        stream.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
        stream.on("close", (code: number | null) => {
          finish(() => resolve({
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
            code: code ?? 1,
            hostFingerprint,
          }));
        });
        stream.on("error", (streamError: Error) => finish(() => reject(streamError)));
        timer = setTimeout(() => {
          try {
            stream.close();
          } catch {
            // The channel may already be closed.
          }
          finish(() => reject(new GpuProviderError(
            `SSH command timed out after ${timeoutMs} ms.`,
            { code: "ssh_timeout", status: 504, retryable: true },
          )));
        }, timeoutMs);
        if (input !== undefined) stream.end(input);
      });
    }));
    return result;
  }

  async upload(
    connection: GpuConnection,
    localPath: string,
    remotePath: string,
    options: { pinnedHostKey?: string; timeoutMs?: number } = {},
  ): Promise<string> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const { result } = await this.withClient(connection, options, (client) => withTimeout(new Promise<string>((resolve, reject) => {
      client.sftp((error, sftp: SFTPWrapper) => {
        if (error) {
          reject(error);
          return;
        }
        sftp.fastPut(localPath, remotePath, (putError) => {
          sftp.end();
          if (putError) reject(putError);
          else resolve(remotePath);
        });
      });
    }), timeoutMs, `SFTP upload timed out after ${timeoutMs} ms.`));
    return result;
  }

  async download(
    connection: GpuConnection,
    remotePath: string,
    localPath: string,
    options: { pinnedHostKey?: string; timeoutMs?: number } = {},
  ): Promise<string> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const { result } = await this.withClient(connection, options, (client) => withTimeout(new Promise<string>((resolve, reject) => {
      client.sftp((error, sftp: SFTPWrapper) => {
        if (error) {
          reject(error);
          return;
        }
        sftp.fastGet(remotePath, localPath, (getError) => {
          sftp.end();
          if (getError) reject(getError);
          else resolve(localPath);
        });
      });
    }), timeoutMs, `SFTP download timed out after ${timeoutMs} ms.`));
    return result;
  }

  async readFile(
    connection: GpuConnection,
    remotePath: string,
    options: { pinnedHostKey?: string; timeoutMs?: number } = {},
  ): Promise<string> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const { result } = await this.withClient(connection, options, (client) => withTimeout(new Promise<string>((resolve, reject) => {
      client.sftp((error, sftp: SFTPWrapper) => {
        if (error) {
          reject(error);
          return;
        }
        sftp.readFile(remotePath, (readError, data) => {
          sftp.end();
          if (readError) reject(readError);
          else resolve(data.toString("utf8"));
        });
      });
    }), timeoutMs, `SFTP read timed out after ${timeoutMs} ms.`));
    return result;
  }

  async writeFile(
    connection: GpuConnection,
    remotePath: string,
    content: string | Buffer,
    options: { pinnedHostKey?: string; timeoutMs?: number } = {},
  ): Promise<string> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const { result } = await this.withClient(connection, options, (client) => withTimeout(new Promise<string>((resolve, reject) => {
      client.sftp((error, sftp: SFTPWrapper) => {
        if (error) {
          reject(error);
          return;
        }
        sftp.writeFile(remotePath, content, (writeError) => {
          sftp.end();
          if (writeError) reject(writeError);
          else resolve(remotePath);
        });
      });
    }), timeoutMs, `SFTP write timed out after ${timeoutMs} ms.`));
    return result;
  }

  async list(
    connection: GpuConnection,
    remotePath: string,
    options: { pinnedHostKey?: string; timeoutMs?: number } = {},
  ): Promise<Array<{ name: string; size: number; modified: number; directory: boolean }>> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const { result } = await this.withClient(connection, options, (client) => withTimeout(new Promise<Array<{ name: string; size: number; modified: number; directory: boolean }>>((resolve, reject) => {
      client.sftp((error, sftp: SFTPWrapper) => {
        if (error) {
          reject(error);
          return;
        }
        sftp.readdir(remotePath, (readError, entries) => {
          sftp.end();
          if (readError) reject(readError);
          else {
            resolve(entries.map((entry) => ({
              name: entry.filename,
              size: entry.attrs.size,
              modified: entry.attrs.mtime,
              directory: (entry.attrs.mode & 0o170000) === 0o040000,
            })));
          }
        });
      });
    }), timeoutMs, `SFTP list timed out after ${timeoutMs} ms.`));
    return result;
  }
}
