import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

import { agensHome } from "../config.js";
import { packageRoot, platform } from "../platform.js";

const DEFAULT_PORT = 7788;
const SERVICE_NAME = "agens-ui";
const MAC_LABEL = "dev.agens.ui";
const WINDOWS_TASK = "agens-ui";

export interface UiManagerState {
  version: 1;
  port: number;
  env: Record<string, string>;
  updatedAt: number;
}

export interface UiManagerStatus {
  supported: boolean;
  installed: boolean;
  enabled: boolean;
  running: boolean;
  port: number;
  manager: string;
  logHint: string;
  engineUrl: string;
  serviceFile: string;
  notes: string[];
}

export interface UiManagerResult extends UiManagerStatus {
  changed: boolean;
}

function stateFile(): string {
  return join(agensHome(), "runtime", "ui-manager.json");
}

function readState(): UiManagerState | null {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), "utf8")) as Partial<UiManagerState>;
    if (!raw || typeof raw !== "object") return null;
    const savedPort = raw.port;
    return {
      version: 1,
      port: typeof savedPort === "number" && Number.isInteger(savedPort) && savedPort > 0 ? savedPort : DEFAULT_PORT,
      env: raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
        ? Object.fromEntries(Object.entries(raw.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
        : {},
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

function writeState(state: UiManagerState): void {
  const file = stateFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

function removeState(): void {
  rmSync(stateFile(), { force: true });
}

/** The port the installer chose, so `agens ui` connects to the same engine. */
export function configuredUiPort(): number {
  return readState()?.port ?? DEFAULT_PORT;
}

/** Environment the service and the UI should inherit (registry, container CLI). */
export function configuredUiEnv(): Record<string, string> {
  return readState()?.env ?? {};
}

/** Environment variables worth pinning into a per-user service. */
export function captureServiceEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["AGENS_REGISTRY_FILE", "AGENS_DOCKER", "AGENS_DEBUG"]) {
    const value = process.env[key]?.trim();
    if (value) env[key] = value;
  }
  return env;
}

function run(command: string, args: string[], timeout = 20_000): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function nodeBinary(): string {
  return process.execPath;
}

function cliEntry(): string {
  return join(packageRoot(), "bin", "agens.mjs");
}

function serveArgs(port: number): string[] {
  return [cliEntry(), "serve", "--host", "127.0.0.1", "--port", String(port), "--no-update-sweep"];
}

async function engineResponds(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(900) });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => null)) as { ok?: boolean; version?: string } | null;
    return body?.ok === true && typeof body.version === "string";
  } catch {
    return false;
  }
}

async function waitForEngine(port: number): Promise<boolean> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (await engineResponds(port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

function serviceFileFor(): string {
  if (platform === "linux") return join(homedir(), ".config", "systemd", "user", `${SERVICE_NAME}.service`);
  if (platform === "darwin") return join(homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
  if (platform === "win32") return join(localAppData(), "agens", "bin", "agens-engine.vbs");
  return "";
}

function localAppData(): string {
  return process.env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
}

function windowsStartupFile(): string {
  const appData = process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
  return join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "agens-ui.vbs");
}

// ---------------------------------------------------------------------------
// systemd (Linux)
// ---------------------------------------------------------------------------

function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function linuxUnit(port: number, env: Record<string, string>): string {
  const lines = [
    "[Unit]",
    "Description=agens UI engine (local API)",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `Nice=10`,
    ...Object.entries(env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`),
    `ExecStart=${[nodeBinary(), ...serveArgs(port)].map(systemdQuote).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=3",
    "StartLimitBurst=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return lines.join("\n");
}

function linuxLingerNote(notes: string[]): void {
  const user = userInfo().username;
  const shown = run("loginctl", ["show-user", user, "-p", "Linger"]);
  if (!shown.ok) {
    notes.push(`the engine starts when you sign in; for boot start run: sudo loginctl enable-linger ${user}`);
    return;
  }
  if (/Linger=yes/.test(shown.stdout)) {
    notes.push("lingering is enabled: the engine also starts at boot, before sign-in");
    return;
  }
  const enabled = run("loginctl", ["enable-linger", user]);
  if (enabled.ok) {
    notes.push("enabled linger: the engine also starts at boot, before sign-in");
  } else {
    notes.push(`the engine starts when you sign in; for boot start run: sudo loginctl enable-linger ${user}`);
  }
}

function enableLinux(port: number, env: Record<string, string>, changed: boolean): UiManagerResult {
  const unit = serviceFileFor();
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, linuxUnit(port, env), { mode: 0o600 });
  const reload = run("systemctl", ["--user", "daemon-reload"]);
  if (!reload.ok) throw new Error(`Could not reach the systemd user manager: ${reload.stderr.trim() || "systemctl --user failed"}`);
  const enabled = run("systemctl", ["--user", "enable", `${SERVICE_NAME}.service`]);
  if (!enabled.ok) throw new Error(`Could not enable agens-ui.service: ${enabled.stderr.trim()}`);
  const restarted = run("systemctl", ["--user", "restart", `${SERVICE_NAME}.service`]);
  if (!restarted.ok) throw new Error(`Could not start agens-ui.service: ${restarted.stderr.trim()}`);
  const notes: string[] = [];
  linuxLingerNote(notes);
  notes.push(`stop or start it with: agens ui-manager off | on`);
  return {
    ...baseStatus(port, true, true, true, "systemd user service", "journalctl --user -u agens-ui -f", unit),
    changed,
    notes,
  };
}

function disableLinux(): UiManagerResult {
  const unit = serviceFileFor();
  run("systemctl", ["--user", "stop", `${SERVICE_NAME}.service`]);
  run("systemctl", ["--user", "disable", `${SERVICE_NAME}.service`]);
  rmSync(unit, { force: true });
  run("systemctl", ["--user", "daemon-reload"]);
  return {
    ...baseStatus(DEFAULT_PORT, false, false, false, "systemd user service", "journalctl --user -u agens-ui", unit),
    changed: true,
    notes: ["the engine is stopped; CLI and MCP keep working without it"],
  };
}

function statusLinux(port: number): UiManagerStatus {
  const unit = serviceFileFor();
  const installed = existsSync(unit);
  const enabled = installed && run("systemctl", ["--user", "is-enabled", `${SERVICE_NAME}.service`]).stdout.trim().startsWith("enabled");
  const active = installed && run("systemctl", ["--user", "is-active", `${SERVICE_NAME}.service`]).stdout.trim() === "active";
  return baseStatus(port, installed, enabled, active, "systemd user service", "journalctl --user -u agens-ui -f", unit);
}

// ---------------------------------------------------------------------------
// launchd (macOS)
// ---------------------------------------------------------------------------

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function macPlist(port: number, env: Record<string, string>, logFile: string): string {
  const args = [nodeBinary(), ...serveArgs(port)]
    .map((value) => `    <string>${xmlEscape(value)}</string>`)
    .join("\n");
  const envLines = Object.entries(env)
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envLines}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`;
}

function enableMac(port: number, env: Record<string, string>, changed: boolean): UiManagerResult {
  const plist = serviceFileFor();
  mkdirSync(dirname(plist), { recursive: true });
  const logs = join(agensHome(), "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const logFile = join(logs, "ui-engine.log");
  writeFileSync(plist, macPlist(port, env, logFile), { mode: 0o600 });
  const domain = `gui/${userInfo().uid}`;
  run("launchctl", ["bootout", domain, plist]);
  run("launchctl", ["enable", `${domain}/${MAC_LABEL}`]);
  let loaded = run("launchctl", ["bootstrap", domain, plist]);
  if (!loaded.ok) loaded = run("launchctl", ["load", "-w", plist]);
  if (!loaded.ok) throw new Error(`Could not load ${plist}: ${loaded.stderr.trim()}`);
  return {
    ...baseStatus(port, true, true, true, "launchd user agent", `tail -f ${logFile}`, plist),
    changed,
    notes: ["the engine starts when you sign in", "the desktop UI is never started automatically"],
  };
}

function disableMac(): UiManagerResult {
  const plist = serviceFileFor();
  const domain = `gui/${userInfo().uid}`;
  run("launchctl", ["bootout", domain, plist]);
  run("launchctl", ["unload", plist]);
  rmSync(plist, { force: true });
  return {
    ...baseStatus(DEFAULT_PORT, false, false, false, "launchd user agent", "syslog", plist),
    changed: true,
    notes: ["the engine is stopped; CLI and MCP keep working without it"],
  };
}

function statusMac(port: number): UiManagerStatus {
  const plist = serviceFileFor();
  const installed = existsSync(plist);
  const active = installed && run("launchctl", ["print", `gui/${userInfo().uid}/${MAC_LABEL}`]).ok;
  return baseStatus(port, installed, installed, active, "launchd user agent", "log show --predicate 'process == \"node\"' --last 5m", plist);
}

// ---------------------------------------------------------------------------
// Task Scheduler (Windows)
// ---------------------------------------------------------------------------

function windowsLauncher(port: number, env: Record<string, string>): string {
  const command = `"${nodeBinary()}" ${serveArgs(port).map((value) => `"${value}"`).join(" ")}`;
  const envLines = Object.entries(env)
    .map(([key, value]) => `env("${key.replace(/"/g, '""')}") = "${value.replace(/"/g, '""')}"`)
    .join("\r\n");
  return `Set shell = CreateObject("WScript.Shell")\r\nSet env = shell.Environment("PROCESS")\r\n${envLines}${envLines ? "\r\n" : ""}shell.CurrentDirectory = "${packageRoot().replace(/"/g, '""')}"\r\nshell.Run "${command.replace(/"/g, '""')}", 0, False\r\n`;
}

function windowsStartupLauncher(engineLauncher: string): string {
  const command = `wscript.exe //B //Nologo "${engineLauncher}"`;
  return `Set shell = CreateObject("WScript.Shell")\r\nshell.Run "${command.replace(/"/g, '""')}", 0, False\r\n`;
}

function enableWindows(port: number, env: Record<string, string>, changed: boolean): UiManagerResult {
  const launcher = serviceFileFor();
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, windowsLauncher(port, env));
  const target = `wscript.exe //B //Nologo "${launcher}"`;
  const created = run("schtasks.exe", ["/Create", "/F", "/SC", "ONLOGON", "/TN", WINDOWS_TASK, "/RL", "LIMITED", "/TR", target]);
  if (created.ok) {
    const started = run("schtasks.exe", ["/Run", "/TN", WINDOWS_TASK]);
    if (started.ok) {
      return {
        ...baseStatus(port, true, true, true, "Task Scheduler logon task", `%LOCALAPPDATA%\\agens\\bin\\agens-engine.vbs`, launcher),
        changed,
        notes: ["the engine starts when you sign in", "the desktop UI is never started automatically"],
      };
    }
    const direct = run("wscript.exe", ["//B", "//Nologo", launcher]);
    if (!direct.ok) throw new Error(`The agens-ui task was registered but the engine could not be started: ${direct.stderr.trim()}`);
    return {
      ...baseStatus(port, true, true, true, "Task Scheduler logon task", `%LOCALAPPDATA%\\agens\\bin\\agens-engine.vbs`, launcher),
      changed,
      notes: ["the engine starts when you sign in", "the desktop UI is never started automatically"],
    };
  }

  // Task Scheduler can be unavailable in locked-down environments. A Startup
  // folder launcher is per-user and needs no administrator rights.
  const startup = windowsStartupFile();
  mkdirSync(dirname(startup), { recursive: true });
  writeFileSync(startup, windowsStartupLauncher(launcher));
  const started = run("wscript.exe", ["//B", "//Nologo", launcher]);
  if (!started.ok) throw new Error(`Could not start the agens engine: ${started.stderr.trim() || started.stdout.trim()}`);
  return {
    ...baseStatus(port, true, true, true, "Startup folder launcher", `%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\agens-ui.vbs`, launcher),
    changed,
    notes: [
      "Task Scheduler was unavailable, so the engine will start from the user Startup folder",
      "no administrator rights are required",
      "the desktop UI is never started automatically",
    ],
  };
}

function disableWindows(): UiManagerResult {
  run("schtasks.exe", ["/End", "/TN", WINDOWS_TASK]);
  run("schtasks.exe", ["/Delete", "/F", "/TN", WINDOWS_TASK]);
  const launcher = serviceFileFor();
  rmSync(launcher, { force: true });
  rmSync(windowsStartupFile(), { force: true });
  return {
    ...baseStatus(DEFAULT_PORT, false, false, false, "Task Scheduler logon task", "Task Scheduler", launcher),
    changed: true,
    notes: ["the engine is stopped; CLI and MCP keep working without it"],
  };
}

function statusWindows(port: number): UiManagerStatus {
  const launcher = serviceFileFor();
  const task = run("schtasks.exe", ["/Query", "/TN", WINDOWS_TASK]).ok;
  const startup = existsSync(windowsStartupFile());
  const installed = existsSync(launcher) && (task || startup);
  const manager = task ? "Task Scheduler logon task" : startup ? "Startup folder launcher" : "Task Scheduler logon task";
  return baseStatus(port, installed, installed, false, manager, task ? "Task Scheduler" : "Startup folder", launcher);
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

function baseStatus(
  port: number,
  installed: boolean,
  enabled: boolean,
  running: boolean,
  manager: string,
  logHint: string,
  serviceFile: string,
): UiManagerStatus {
  const notes = installed ? [] : ["no background UI engine is installed"];
  if (installed && !running) notes.push("run `agens ui-manager on` to start it, or `agens ui` to open the app directly");
  return {
    supported: platform === "linux" || platform === "darwin" || platform === "win32",
    installed,
    enabled,
    running,
    port,
    manager,
    logHint,
    engineUrl: `http://127.0.0.1:${port}`,
    serviceFile,
    notes,
  };
}

export async function uiManagerStatus(port = configuredUiPort()): Promise<UiManagerStatus> {
  if (platform === "linux") {
    const status = statusLinux(port);
    status.running = await engineResponds(port);
    return status;
  }
  if (platform === "darwin") {
    const status = statusMac(port);
    status.running = await engineResponds(port);
    return status;
  }
  if (platform === "win32") {
    const status = statusWindows(port);
    status.running = await engineResponds(port);
    return status;
  }
  return {
    ...baseStatus(port, false, false, false, "unsupported platform", "", ""),
    supported: false,
    notes: ["the background UI engine is supported on Linux, macOS, and Windows"],
  };
}

export async function enableUiManager(options: { port?: number } = {}): Promise<UiManagerResult> {
  const port = options.port ?? configuredUiPort();
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port must be a number between 1 and 65535");
  const before = await uiManagerStatus(port);
  const env = { ...(readState()?.env ?? {}), ...captureServiceEnv() };
  writeState({ version: 1, port, env, updatedAt: Date.now() });
  let result: UiManagerResult;
  if (platform === "linux") result = enableLinux(port, env, !before.running);
  else if (platform === "darwin") result = enableMac(port, env, !before.running);
  else if (platform === "win32") result = enableWindows(port, env, !before.running);
  else throw new Error("The background UI engine is supported on Linux, macOS, and Windows");
  if (!(await waitForEngine(port))) {
    throw new Error(`The service was installed, but the engine is not answering on http://127.0.0.1:${port}.\n     Check the service log (${result.logHint}) and run \`agens ui-manager status\`.`);
  }
  result.running = true;
  return result;
}

export async function disableUiManager(): Promise<UiManagerResult> {
  const port = configuredUiPort();
  let result: UiManagerResult;
  if (platform === "linux") result = disableLinux();
  else if (platform === "darwin") result = disableMac();
  else if (platform === "win32") result = disableWindows();
  else throw new Error("The background UI engine is supported on Linux, macOS, and Windows");
  removeState();
  result.supported = true;
  result.port = port;
  result.engineUrl = `http://127.0.0.1:${port}`;
  return result;
}

export function uiManagerServiceFile(): string {
  return serviceFileFor();
}
