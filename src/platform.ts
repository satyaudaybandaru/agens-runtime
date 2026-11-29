import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { findOnPath } from "./util/command.js";

export type HostPlatform = "linux" | "darwin" | "win32" | "other";

export const platform: HostPlatform =
  process.platform === "linux" || process.platform === "darwin" || process.platform === "win32"
    ? process.platform
    : "other";

export const isWindows = platform === "win32";
export const isMac = platform === "darwin";
export const isLinux = platform === "linux";

export const arch = process.arch; // x64 | arm64 | ...
export const nodeVersion = process.version;

export function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export function vendorCuaDir(architecture = process.env.AGENS_CUA_ARCH ?? "x64"): string {
  return join(packageRoot(), "vendor", "cua", `linux-${architecture === "arm64" ? "arm64" : "x64"}`);
}

export function homeDirectory(): string {
  return homedir();
}

export async function detectContainerCli(preferred?: string): Promise<{ command: string; kind: "docker" | "podman" } | null> {
  const requested = preferred?.trim() || process.env.AGENS_DOCKER?.trim();
  const candidates = requested ? [requested] : ["docker", "podman"];
  for (const candidate of candidates) {
    const found = await findOnPath(candidate);
    if (found) return { command: found, kind: candidate.includes("podman") ? "podman" : "docker" };
  }
  return null;
}

export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not reserve a loopback port"));
        return;
      }
      const port = address.port;
      server.close(() => resolvePort(port));
    });
  });
}

export function platformLabel(): string {
  if (platform === "darwin") return `macOS (${arch})`;
  if (platform === "win32") return `Windows (${arch})`;
  if (platform === "linux") return `Linux (${arch})`;
  return `${process.platform} (${arch})`;
}

export async function openUrl(url: string): Promise<boolean> {
  const command = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const { spawn } = await import("node:child_process");
    return await new Promise<boolean>((resolve) => {
      const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    });
  } catch {
    return false;
  }
}
