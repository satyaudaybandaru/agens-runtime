// Adapted from OpenMausBot (https://github.com/milind-soni/OpenMausBot)
// Copyright (c) 2026 Milind Soni and OpenMausBot contributors - Licensed under the Apache License, Version 2.0.
// See THIRD_PARTY_LICENSES.md in the root directory for full license text.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { AgensPaths } from "../config.js";
import { vendorCuaDir } from "../platform.js";
import type { Manifest } from "../types.js";
import type { DockerRuntime } from "./docker.js";

export const CUA_DRIVER_VERSION = "0.37.0";
const CUA_SOURCE_IMAGE = process.env.AGENS_CUA_IMAGE?.trim() || "localhost/openmausbot/cua-local-vm:driver-0.37.0-v8";

const DRIVER_FILES = ["cua-driver", "libxkbcommon.so.0.0.0", "libxkbcommon.so.0"] as const;

function linkTarget(path: string): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, 0o755);
  } catch {
    // Windows does not understand POSIX modes.
  }
}

async function extractFromImage(docker: DockerRuntime, targetDir: string): Promise<boolean> {
  if (!(await docker.imageExists(CUA_SOURCE_IMAGE))) return false;
  const created = await docker.run(["create", CUA_SOURCE_IMAGE], { timeoutMs: 60_000 });
  if (created.code !== 0) return false;
  const id = created.stdout.trim().split(/\r?\n/).pop()?.trim();
  if (!id) return false;
  try {
    const copies: Array<[string, string]> = [
      ["/usr/local/libexec/openmausbot/cua-driver", join(targetDir, "cua-driver")],
      ["/usr/lib/x86_64-linux-gnu/libxkbcommon.so.0.0.0", join(targetDir, "libxkbcommon.so.0.0.0")],
      ["/lib/x86_64-linux-gnu/libxkbcommon.so.0.0.0", join(targetDir, "libxkbcommon.so.0.0.0")],
    ];
    let driver = false;
    for (const [source, destination] of copies) {
      const result = await docker.run(["cp", `${id}:${source}`, destination], { timeoutMs: 120_000 });
      if (result.code === 0 && existsSync(destination) && destination.endsWith("cua-driver")) driver = true;
    }
    return driver;
  } finally {
    await docker.run(["rm", "-f", id], { timeoutMs: 30_000 }).catch(() => undefined);
  }
}

/** Copies or extracts the pinned Linux Cua driver into the agens data directory. */
export async function ensureCuaRuntime(paths: AgensPaths, docker: DockerRuntime): Promise<string> {
  const targetDir = join(paths.runtime, "cua");
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const targetDriver = join(targetDir, "cua-driver");
  const targetLib = join(targetDir, "libxkbcommon.so.0.0.0");
  if (!existsSync(targetDriver) || !existsSync(targetLib)) {
    const vendor = vendorCuaDir();
    if (existsSync(join(vendor, "cua-driver")) && existsSync(join(vendor, "libxkbcommon.so.0.0.0"))) {
      copyFileSync(join(vendor, "cua-driver"), targetDriver);
      copyFileSync(join(vendor, "libxkbcommon.so.0.0.0"), targetLib);
    } else if (!(await extractFromImage(docker, targetDir))) {
      throw new Error(
        `The Cua driver runtime is missing. Expected ${join(vendor, "cua-driver")}, or a local image ${CUA_SOURCE_IMAGE} to extract it from.`,
      );
    }
    linkTarget(targetDriver);
    linkTarget(targetLib);
  }
  const link = join(targetDir, "libxkbcommon.so.0");
  if (!existsSync(link)) {
    try {
      const { symlinkSync } = await import("node:fs");
      symlinkSync("libxkbcommon.so.0.0.0", link);
    } catch {
      // Windows often cannot create symlinks without elevation; a copy works the same inside the Linux container.
      try {
        copyFileSync(targetLib, link);
      } catch {
        // The container will report the missing shared library when the driver starts.
      }
    }
  }
  return targetDir;
}

export function cuaSocket(manifest: Manifest): string {
  return manifest.spec.runtime.socket;
}

export function cuaDriver(manifest: Manifest): string {
  return `${manifest.spec.runtime.mount}/cua-driver`;
}

export function cuaEnv(manifest: Manifest): Record<string, string> {
  return {
    LD_LIBRARY_PATH: manifest.spec.runtime.mount,
    DISPLAY: manifest.spec.desktop.display,
    HOME: "/root",
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
    CUA_DRIVER_INSTALL_CHANNEL: "python_package",
  };
}

export function cuaExecArgs(manifest: Manifest, container: string, args: string[], options: { interactive?: boolean } = {}): string[] {
  const output = ["exec"];
  if (options.interactive) output.push("-i");
  output.push("-u", "root");
  for (const [key, value] of Object.entries(cuaEnv(manifest))) output.push("-e", `${key}=${value}`);
  output.push(container, cuaDriver(manifest), ...args);
  return output;
}

export function cuaMcpArgs(manifest: Manifest, container: string): string[] {
  return cuaExecArgs(manifest, container, ["mcp", "--socket", cuaSocket(manifest)], { interactive: true });
}

export async function cuaStatus(docker: DockerRuntime, manifest: Manifest, container: string): Promise<{ ok: boolean; output: string }> {
  const result = await docker.run(cuaExecArgs(manifest, container, ["status", "--socket", cuaSocket(manifest)]), {
    timeoutMs: 15_000,
  });
  const output = `${result.stdout}\n${result.stderr}`.trim();
  return { ok: result.code === 0 && /running/i.test(output), output };
}

/** A daemon can be alive while its X server is stale after a container stop/start. */
async function desktopAnswers(docker: DockerRuntime, manifest: Manifest, container: string): Promise<boolean> {
  const result = await docker.run(
    cuaExecArgs(manifest, container, ["call", "get_screen_size", "{}", "--socket", cuaSocket(manifest)]),
    { timeoutMs: 15_000 },
  );
  return result.code === 0 && !/connection refused|failed|error/i.test(`${result.stdout}${result.stderr}`);
}

function shellLine(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Docker stop/start keeps `/tmp`, so an X11 entrypoint can fail its second Xvfb start
 * with a stale lock. Repair the common Xvfb + fluxbox + x11vnc + websockify stack
 * before starting Cua. A fresh container usually already passes the probe.
 */
async function ensureDesktop(docker: DockerRuntime, manifest: Manifest, container: string): Promise<void> {
  if (!manifest.spec.desktop.enabled) return;
  const display = manifest.spec.desktop.display;
  const displayNumber = display.startsWith(":") ? display.slice(1) : display;
  const user = manifest.spec.env.LAB_USER ?? manifest.spec.env.USER ?? "lab";
  const websockifyPort = manifest.spec.desktop.port;
  const script = `set +e
export DISPLAY=${shellLine(display)}
lock=${shellLine(`/tmp/.X${displayNumber}-lock`)}
if [ -f "$lock" ]; then
  pid=$(cat "$lock" 2>/dev/null || true)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    exit 0
  fi
fi
if command -v xset >/dev/null 2>&1 && xset q >/dev/null 2>&1; then
  exit 0
fi
pkill -x cua-driver >/dev/null 2>&1 || true
pkill -x x11vnc >/dev/null 2>&1 || true
pkill -x fluxbox >/dev/null 2>&1 || true
pkill -x Xvfb >/dev/null 2>&1 || true
rm -f ${shellLine(`/tmp/.X${displayNumber}-lock`)} ${shellLine(`/tmp/.X11-unix/X${displayNumber}`)}
if ! command -v Xvfb >/dev/null 2>&1; then
  echo 'This image has no Xvfb; provide a desktop entrypoint or set desktop.enabled: false.' >&2
  exit 3
fi
nohup Xvfb ${shellLine(display)} -screen 0 1280x800x24 -nolisten tcp >/tmp/agens-xvfb.log 2>&1 &
sleep 0.8
if id ${shellLine(user)} >/dev/null 2>&1; then
  nohup su -s /bin/bash ${shellLine(user)} -c ${shellLine(`DISPLAY=${display} fluxbox`)} >/tmp/agens-fluxbox.log 2>&1 &
else
  nohup fluxbox >/tmp/agens-fluxbox.log 2>&1 &
fi
if command -v x11vnc >/dev/null 2>&1; then
  nohup x11vnc -display "$DISPLAY" -forever -shared -rfbport 5900 -localhost -nopw >/tmp/agens-x11vnc.log 2>&1 &
fi
if command -v websockify >/dev/null 2>&1; then
  nohup websockify --web=/usr/share/novnc ${websockifyPort} 127.0.0.1:5900 >/tmp/agens-novnc.log 2>&1 &
fi
sleep 0.4
if command -v xset >/dev/null 2>&1; then
  xset q >/dev/null 2>&1 || true
fi
exit 0
`;
  const result = await docker.execShell(container, script, { timeoutMs: 30_000, user: "root" });
  if (process.env.AGENS_DEBUG) {
    process.stderr.write(`[agens] ensureDesktop ${container}: code=${result.code}\n${result.stdout}${result.stderr}\n`);
  }
  if (result.code === 3) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || "The environment has no desktop server");
  }
}

/** Clear the X11/desktop processes and locks so a later `docker start` can run the entrypoint cleanly. */
export async function cleanupDesktopBeforeStop(docker: DockerRuntime, manifest: Manifest, container: string): Promise<void> {
  if (!manifest.spec.desktop.enabled) return;
  const displayNumber = manifest.spec.desktop.display.startsWith(":")
    ? manifest.spec.desktop.display.slice(1)
    : manifest.spec.desktop.display;
  const script = [
    "pkill -x cua-driver >/dev/null 2>&1 || true",
    "pkill -x x11vnc >/dev/null 2>&1 || true",
    "pkill -x fluxbox >/dev/null 2>&1 || true",
    "pkill -x Xvfb >/dev/null 2>&1 || true",
    "pkill -x websockify >/dev/null 2>&1 || true",
    `rm -f ${shellLine(`/tmp/.X${displayNumber}-lock`)} ${shellLine(`/tmp/.X11-unix/X${displayNumber}`)} 2>/dev/null || true`,
    "sleep 0.3",
    "exit 0",
  ].join("; ");
  await docker.execShell(container, script, { timeoutMs: 15_000, user: "root" }).catch(() => undefined);
}

export async function startCuaDaemon(docker: DockerRuntime, manifest: Manifest, container: string): Promise<void> {
  await ensureDesktop(docker, manifest, container);

  // One driver call is enough to prove both the daemon and the X display are
  // usable; the old status probe added an extra docker exec to every start.
  if (await desktopAnswers(docker, manifest, container)) return;

  await docker.execShell(container, "pkill -x cua-driver >/dev/null 2>&1; sleep 0.4; exit 0", { timeoutMs: 10_000, user: "root" });

  const log = "/tmp/agens-cua.log";
  const command = [
    `export LD_LIBRARY_PATH=${JSON.stringify(manifest.spec.runtime.mount)}`,
    `export DISPLAY=${JSON.stringify(manifest.spec.desktop.display)}`,
    "export HOME=/root",
    "export CUA_DRIVER_RS_TELEMETRY_ENABLED=0",
    "export CUA_DRIVER_INSTALL_CHANNEL=python_package",
    `nohup ${JSON.stringify(`${manifest.spec.runtime.mount}/cua-driver`)} serve --socket ${JSON.stringify(cuaSocket(manifest))} --permission-mode standard >${JSON.stringify(log)} 2>&1 &`,
  ].join("; ");
  await docker.execDetached(container, command, { user: "root" });

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (await desktopAnswers(docker, manifest, container)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  let last = "";
  try {
    last = (await cuaStatus(docker, manifest, container)).output;
  } catch {
    // ignored
  }
  let logText = "";
  try {
    const result = await docker.exec(container, ["sh", "-lc", `tail -n 40 ${JSON.stringify(log)}`], { timeoutMs: 10_000 });
    logText = `${result.stdout}\n${result.stderr}`.trim();
  } catch {
    // ignored
  }
  throw new Error(`Cua driver did not start in ${container}. ${last}${logText ? `\n${logText}` : ""}`);
}

export function cuaVersion(): string {
  return CUA_DRIVER_VERSION;
}

export function readCuaLicense(): string {
  try {
    return readFileSync(join(vendorCuaDir(), "NOTICE"), "utf8");
  } catch {
    return "Cua Driver 0.37.0 (trycua/cua-driver), redistributed for local desktop automation.";
  }
}
