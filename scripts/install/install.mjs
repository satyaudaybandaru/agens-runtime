#!/usr/bin/env node
// =============================================================================
// agens installer — shared core for Linux, macOS, and Windows
// -----------------------------------------------------------------------------
// Installs the CLI, the background UI engine, and (with --all) the desktop app.
// It never installs system applications: a strict preflight collects every
// missing dependency, prints the full list once, and stops before changing
// anything.
//
//   node scripts/install/install.mjs                 # CLI + MCP + engine + UI
//   node scripts/install/install.mjs --cli           # CLI + MCP + engine
//   node scripts/install/install.mjs --dry-run       # check and print the plan
//
// The shell and PowerShell files next to this one are thin launchers.
// =============================================================================
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform as hostPlatform, release as osRelease } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { registerApp as registerLinuxApp } from "./platform/linux.mjs";
import { registerApp as registerMacApp } from "./platform/macos.mjs";
import { registerApp as registerWindowsApp } from "./platform/windows.mjs";

const MIN_NODE = [22, 12];
const DEFAULT_PORT = 7788;
const MCP_NAME = "agens";
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const IS_WINDOWS = hostPlatform() === "win32";
const IS_MAC = hostPlatform() === "darwin";
const IS_LINUX = hostPlatform() === "linux";

// The desktop updater can launch this installer from a GUI session whose PATH
// does not include the Node version manager that owns process.execPath. Put
// that bin directory back so npm, npx, and their `#!/usr/bin/env node` shims
// resolve even when the shell PATH was never sourced.
const NODE_BIN_DIR = dirname(process.execPath);
const PATH_PARTS = (process.env.PATH ?? "").split(delimiter);
if (NODE_BIN_DIR && !PATH_PARTS.includes(NODE_BIN_DIR)) {
  process.env.PATH = [NODE_BIN_DIR, process.env.PATH].filter(Boolean).join(delimiter);
}

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
const bold = (text) => paint("1", text);
const dim = (text) => paint("2", text);

const options = {
  mode: "all",
  dryRun: false,
  port: DEFAULT_PORT,
  home: process.env.AGENS_HOME?.trim() || join(HOME, "Documents", "agens"),
  repoUrl: process.env.AGENS_REPO?.trim() || "",
  into: "",
  agents: [],
  skipDeps: false,
  skipBuild: false,
  noPath: false,
  noShortcuts: false,
  noLaunch: false,
};
let homeExplicit = Boolean(process.env.AGENS_HOME?.trim());

const result = {
  configured: [],
  already: [],
  skillOnly: [],
  mcpOnly: [],
  failed: [],
  absent: [],
  notes: [],
};

let activeRegistryFile = "";

function say(text) {
  process.stdout.write(`\n${bold(`==> ${text}`)}\n`);
}
function step(text) {
  process.stdout.write(`   - ${text}\n`);
}
function ok(text) {
  process.stdout.write(`   ${paint("32", "[ok]")} ${text}\n`);
}
function warn(text) {
  process.stdout.write(`   ${paint("33", "[!!]")} ${text}\n`);
}
function die(text) {
  process.stderr.write(`\n   [xx] ${text}\n\n`);
  process.exit(1);
}
function plan(text) {
  process.stdout.write(`   ${dim("[dry-run]")} ${text}\n`);
}
function joinList(values) {
  return values.length ? values.join(", ") : "none";
}

function usage() {
  process.stdout.write(`agens installer (${hostPlatform()})

Usage:
  node scripts/install/install.mjs [--all|--cli] [options]
  bash scripts/install/install.sh [--all|--cli] [options]
  powershell -File scripts\\install\\install.ps1 [-All|-Cli] [options]

Modes:
  --all (default)   CLI + MCP + background UI engine + desktop app and shortcuts
  --cli             CLI + MCP + background UI engine; no desktop app

Options:
  --dry-run              check everything and print the plan, change nothing
  --home <dir>           agens data directory (default: ~/Documents/agens, or $AGENS_HOME)
  --port <n>             local engine port (default: 7788)
  --repo <git-url>       clone agens when this script is not inside a checkout
  --into <dir>           where to clone (default: ~/agens)
  --agents a,b           only configure these agent ids
  --skip-deps            do not run npm ci
  --skip-build           do not build
  --no-path              do not edit PATH or the shell startup file
  --no-shortcuts         register the app but skip desktop shortcuts
  --no-launch            do not open the desktop app after installation
  -h, --help             this text

The installer never installs Node, Docker, Git, or system libraries. If one is
missing it prints every missing item and stops before changing anything.
`);
}

function parseArgs(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value) die(`${arg} needs a value`);
      index += 1;
      return value;
    };
    if (arg === "--all") options.mode = "all";
    else if (arg === "--cli") options.mode = "cli";
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--home") {
      options.home = next();
      homeExplicit = true;
    } else if (arg.startsWith("--home=")) {
      options.home = arg.slice("--home=".length);
      homeExplicit = true;
    }
    else if (arg === "--port") options.port = Number(next());
    else if (arg.startsWith("--port=")) options.port = Number(arg.slice("--port=".length));
    else if (arg === "--repo") options.repoUrl = next();
    else if (arg.startsWith("--repo=")) options.repoUrl = arg.slice("--repo=".length);
    else if (arg === "--into") options.into = next();
    else if (arg.startsWith("--into=")) options.into = arg.slice("--into=".length);
    else if (arg === "--agents") options.agents = next().split(",").map((value) => value.trim()).filter(Boolean);
    else if (arg.startsWith("--agents=")) options.agents = arg.slice("--agents=".length).split(",").map((value) => value.trim()).filter(Boolean);
    else if (arg === "--skip-deps") options.skipDeps = true;
    else if (arg === "--skip-build") options.skipBuild = true;
    else if (arg === "--no-path") options.noPath = true;
    else if (arg === "--no-shortcuts") options.noShortcuts = true;
    else if (arg === "--no-launch") options.noLaunch = true;
    else if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    } else die(`Unknown option: ${arg}  (see --help)`);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) die("--port must be a number between 1 and 65535");
  options.home = resolve(options.home.replace(/^~(?=$|[\\/])/, HOME));
  if (options.into) options.into = resolve(options.into.replace(/^~(?=$|[\\/])/, HOME));
}

function quoteCmdArg(value) {
  const text = String(value);
  if (text === "") return '""';
  if (!/[\s"&<>|^()%!]/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

function prepareSpawn(command, args) {
  if (IS_WINDOWS && (/\.(cmd|bat)$/i.test(command) || /^(npm|npx|pnpm|yarn)$/i.test(command))) {
    const line = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(" ");
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command, args, windowsVerbatimArguments: false };
}

function run(command, args, runOptions = {}) {
  const started = Date.now();
  const target = prepareSpawn(command, args);
  const completed = spawnSync(target.command, target.args, {
    encoding: "utf8",
    timeout: runOptions.timeout ?? 120_000,
    cwd: runOptions.cwd,
    env: runOptions.env,
    windowsHide: true,
    windowsVerbatimArguments: target.windowsVerbatimArguments,
    input: runOptions.input,
  });
  return {
    ok: !completed.error && completed.status === 0,
    code: completed.status ?? 1,
    stdout: completed.stdout ?? "",
    stderr: completed.stderr ?? "",
    error: completed.error,
    ms: Date.now() - started,
  };
}

function runLive(command, args, runOptions = {}) {
  const target = prepareSpawn(command, args);
  const completed = spawnSync(target.command, target.args, {
    stdio: "inherit",
    timeout: runOptions.timeout ?? 20 * 60_000,
    cwd: runOptions.cwd,
    env: runOptions.env,
    windowsHide: true,
    windowsVerbatimArguments: target.windowsVerbatimArguments,
  });
  if (completed.error) {
    warn(`${command}: ${completed.error.message}`);
  }
  return !completed.error && completed.status === 0;
}

function npmCommand() {
  return which("npm") || (IS_WINDOWS ? "npm.cmd" : "npm");
}

function which(name) {
  const probe = IS_WINDOWS ? "where.exe" : "which";
  const found = run(probe, [name], { timeout: 8_000 });
  if (!found.ok) return "";
  const lines = found.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (IS_WINDOWS) {
    return (
      lines.find((line) => /\.(exe|com)$/i.test(line))
      ?? lines.find((line) => /\.(cmd|bat)$/i.test(line))
      ?? lines.find((line) => /\.ps1$/i.test(line))
      ?? lines[0]
      ?? ""
    );
  }
  return lines[0] ?? "";
}

function detectCheckout() {
  const candidate = resolve(SCRIPT_DIR, "..", "..");
  try {
    const pkg = JSON.parse(readFileSync(join(candidate, "package.json"), "utf8"));
    if (pkg?.name === "agens") return candidate;
  } catch {
    // Not inside a checkout.
  }
  return "";
}

function targetRepo() {
  return options.into || join(HOME, "agens");
}

function windowsAppData() {
  return process.env.LOCALAPPDATA?.trim() || join(HOME, "AppData", "Local");
}

function wrapperDir() {
  return IS_WINDOWS ? join(windowsAppData(), "agens", "bin") : join(HOME, ".local", "bin");
}

function shellRcFile() {
  const shell = process.env.SHELL ?? "";
  if (shell.endsWith("/zsh")) return join(HOME, ".zshrc");
  if (shell.endsWith("/bash")) return join(HOME, ".bashrc");
  return join(HOME, ".profile");
}

// ---------------------------------------------------------------------------
// 1. strict preflight
// ---------------------------------------------------------------------------

const ELECTRON_LIBS = [
  ["libgtk-3.so.0", "GTK 3"],
  ["libnss3.so", "NSS"],
  ["libnspr4.so", "NSPR"],
  ["libasound.so.2", "ALSA"],
  ["libgbm.so.1", "GBM"],
  ["libxkbcommon.so.0", "xkbcommon"],
  ["libX11.so.6", "X11"],
  ["libXcomposite.so.1", "X composite"],
  ["libXdamage.so.1", "X damage"],
  ["libXrandr.so.2", "X randr"],
  ["libXfixes.so.3", "X fixes"],
  ["libatk-1.0.so.0", "ATK"],
  ["libatk-bridge-2.0.so.0", "ATK bridge"],
  ["libcups.so.2", "CUPS"],
  ["libdrm.so.2", "DRM"],
  ["libpango-1.0.so.0", "Pango"],
  ["libcairo.so.2", "Cairo"],
  ["libatspi.so.0", "AT-SPI"],
  ["libexpat.so.1", "expat"],
];

function linuxElectronLibraries() {
  const cache = run("ldconfig", ["-p"], { timeout: 15_000 });
  if (!cache.ok || !cache.stdout.trim()) return { skipped: true, missing: [] };
  const text = cache.stdout;
  const missing = ELECTRON_LIBS.filter(([library]) => !text.includes(library));
  return { skipped: false, missing };
}

function macVersion() {
  const sw = run("sw_vers", ["-productVersion"], { timeout: 5_000 });
  if (!sw.ok) return { major: 0, text: "" };
  const text = sw.stdout.trim();
  return { major: Number(text.split(".")[0]) || 0, text };
}

function freeDiskBytes(path) {
  try {
    const stats = statfsSync(existsSync(path) ? path : HOME);
    return stats.bavail * stats.bsize;
  } catch {
    return -1;
  }
}

function detectContainerEngine() {
  const candidates = ["docker", "podman"];
  const found = [];
  for (const name of candidates) {
    const path = which(name);
    if (!path) continue;
    const info = run(path, ["info"], { timeout: 20_000 });
    found.push({ name, path, running: info.ok });
  }
  return found;
}

function preflight({ needsGit }) {
  const problems = [];
  const warnings = [];
  const add = (title, detail) => problems.push({ title, detail });

  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
    add(`Node.js ${MIN_NODE[0]}.${MIN_NODE[1]}+`, `This is Node ${process.version}. Install a newer Node and run again.`);
  }

  if (!which("npm")) {
    add("npm", "npm ships with Node.js. Reinstall Node so npm is on PATH.");
  }
  if (needsGit && !which("git")) {
    add("Git", "Git is needed to clone agens from a repository URL. Install Git, or run this script from an existing checkout.");
  }

  const engines = detectContainerEngine();
  if (!engines.length) {
    add("Docker or Podman", [
      "Environments run in containers, so a container engine is required.",
      IS_LINUX ? "Linux:  https://docs.docker.com/engine/install/  (or install Podman from your distribution)" : "",
      IS_MAC ? "macOS:  https://docs.docker.com/desktop/setup/install/mac-install/  (or OrbStack/Podman)" : "",
      IS_WINDOWS ? "Windows: https://docs.docker.com/desktop/setup/install/windows-install/  (or Podman Desktop)" : "",
    ].filter(Boolean).join("\n"));
  } else if (!engines.some((engine) => engine.running)) {
    add("A running container engine", [
      `${engines.map((engine) => engine.name).join(" and ")} found, but the daemon is not answering.`,
      IS_MAC || IS_WINDOWS ? "Start Docker Desktop (or Podman Desktop) and run this again." : "Start the service (for example: sudo systemctl start docker) and run this again.",
      IS_LINUX ? "If it is a permission error, add your user to the docker group and sign in again." : "",
    ].filter(Boolean).join("\n"));
  }

  const diskPath = detectCheckout() || (existsSync(targetRepo()) ? targetRepo() : HOME);
  const free = freeDiskBytes(diskPath);
  if (free >= 0 && free < 1_500_000_000) {
    add("At least 1.5 GB of free disk space", `Only ${(free / 1_000_000_000).toFixed(1)} GB is free at ${diskPath}.`);
  }

  if (IS_LINUX && options.mode === "all") {
    const libs = linuxElectronLibraries();
    if (!libs.skipped && libs.missing.length) {
      add("Electron system libraries", [
        `Missing: ${libs.missing.map(([library, label]) => `${label} (${library})`).join(", ")}`,
        "Debian/Ubuntu: sudo apt install libgtk-3-0 libnss3 libnspr4 libasound2 libgbm1 libxkbcommon0 libx11-6 libxcomposite1 libxdamage1 libxrandr2 libxfixes3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libpango-1.0-0 libcairo2 libatspi2.0-0 libexpat1",
        "Fedora: sudo dnf install gtk3 nss nspr alsa-lib mesa-libgbm libxkbcommon libX11 libXcomposite libXdamage libXrandr libXfixes atk at-spi2-atk cups-libs libdrm pango cairo at-spi2-core expat",
      ].join("\n"));
    }
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      warnings.push("No graphical session detected (DISPLAY/WAYLAND_DISPLAY). The desktop app is still installed, but it needs a graphical session to open.");
    }
  }

  if (IS_MAC && options.mode === "all") {
    const mac = macVersion();
    if (mac.major && mac.major < 12) {
      add("macOS 12 or newer", `This is macOS ${mac.text}. Electron 45 does not run on older releases.`);
    }
  }

  if (IS_WINDOWS && options.mode === "all") {
    const majorRelease = Number(osRelease().split(".")[0]) || 0;
    if (majorRelease < 10) {
      add("Windows 10 or 11", `This is Windows ${osRelease()}. The desktop app requires Windows 10 or newer.`);
    }
  }

  return { problems, warnings, engines };
}

function printProblems(problems) {
  process.stderr.write(`\n${bold(`Missing ${problems.length === 1 ? "dependency" : "dependencies"}:`)}\n\n`);
  problems.forEach((problem, index) => {
    process.stderr.write(`  ${index + 1}. ${bold(problem.title)}\n`);
    for (const line of problem.detail.split("\n")) process.stderr.write(`     ${line}\n`);
    process.stderr.write("\n");
  });
  process.stderr.write("Nothing was changed. Install the items above, then run this installer again.\n\n");
}

// ---------------------------------------------------------------------------
// 2. checkout + data home
// ---------------------------------------------------------------------------

function locateOrClone(localRepo) {
  if (localRepo) {
    ok(`using the checkout at ${localRepo}`);
    return localRepo;
  }
  if (!options.repoUrl) return "";
  const target = targetRepo();
  if (options.dryRun) {
    plan(`clone ${options.repoUrl} into ${target}`);
    return target;
  }
  say("2/8  agens project");
  if (existsSync(join(target, ".git"))) {
    const updated = runLive("git", ["-C", target, "pull", "--ff-only"], { timeout: 10 * 60_000 });
    if (!updated) die(`could not update ${target}`);
    ok(`updated ${target}`);
    return target;
  }
  if (existsSync(target)) die(`${target} exists but is not a git repository. Choose another location with --into.`);
  mkdirSync(dirname(target), { recursive: true });
  const cloned = runLive("git", ["clone", "--depth", "1", options.repoUrl, target], { timeout: 10 * 60_000 });
  if (!cloned) die(`could not clone ${options.repoUrl}`);
  ok(`cloned into ${target}`);
  return target;
}

function ensureDataHome() {
  const registryFile = join(options.home, ".agens-registry.json");
  if (options.dryRun) {
    plan(`create ${options.home} (envs, runtime, logs, cache, skills)`);
    plan(`record the data directory in ${bootstrapFile()}`);
    plan(`create an empty marketplace index at ${registryFile}`);
    return { registryFile, bootstrap: bootstrapFile() };
  }
  for (const directory of [
    options.home,
    join(options.home, "envs"),
    join(options.home, "runtime", "linux"),
    join(options.home, "logs", "activity"),
    join(options.home, "cache", "updates"),
    join(options.home, "skills"),
  ]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      chmodSync(directory, 0o700);
    } catch {
      // Filesystems without POSIX modes are fine.
    }
  }
  const bootstrap = bootstrapFile();
  mkdirSync(dirname(bootstrap), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirname(bootstrap), 0o700);
  } catch {
    // Best effort.
  }
  writeFileSync(bootstrap, `${JSON.stringify({ version: 1, home: options.home, updatedAt: Date.now() }, null, 2)}\n`, { mode: 0o600 });
  ok(`data directory ${options.home}`);
  step(`recorded in ${bootstrap} (change it with agens home)`);

  if (!existsSync(registryFile)) {
    writeFileSync(registryFile, `${JSON.stringify({ version: 1, environments: [] }, null, 2)}\n`, { mode: 0o600 });
  }
  ok(`marketplace index: empty (${registryFile})`);
  step("a fresh install lists only environments you install yourself");
  return { registryFile, bootstrap };
}

function bootstrapFile() {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg || join(HOME, ".config"), "agens", "location.json");
}

function recordedHome() {
  try {
    const saved = JSON.parse(readFileSync(bootstrapFile(), "utf8"));
    if (typeof saved?.home === "string" && saved.home.trim() && existsSync(saved.home)) return saved.home;
  } catch {
    // No recorded location yet.
  }
  return "";
}

// ---------------------------------------------------------------------------
// 3. dependencies and build
// ---------------------------------------------------------------------------

function isRepoElectronRunning(repo) {
  if (!IS_WINDOWS) return false;
  const electronExe = join(repo, "node_modules", "electron", "dist", "electron.exe");
  if (!existsSync(electronExe)) return false;
  const probe = run("powershell.exe", [
    "-NoProfile",
    "-Command",
    `@(Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${powerShellLiteral(electronExe)} }).Count`,
  ], { timeout: 10_000 });
  return probe.ok && Number(probe.stdout.trim()) > 0;
}

function stopRepoElectron(repo) {
  if (!IS_WINDOWS) return false;
  const electronExe = join(repo, "node_modules", "electron", "dist", "electron.exe");
  if (!existsSync(electronExe)) return false;
  const stopped = run("powershell.exe", [
    "-NoProfile",
    "-Command",
    `$procs = @(Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${powerShellLiteral(electronExe)} }); if ($procs.Count -gt 0) { $procs | Stop-Process -Force; $procs | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue; Write-Output $procs.Count } else { Write-Output 0 }`,
  ], { timeout: 15_000 });
  return stopped.ok && Number(stopped.stdout.trim()) > 0;
}

function installDependencies(repo) {
  if (options.skipDeps) {
    step("skipped dependencies (--skip-deps)");
    return true;
  }
  if (options.dryRun) {
    plan(existsSync(join(repo, "package-lock.json")) ? "npm ci" : "npm install");
    return true;
  }
  const command = existsSync(join(repo, "package-lock.json")) ? "ci" : "install";
  if (IS_WINDOWS && isRepoElectronRunning(repo)) {
    step("stopping the running agens desktop app so dependencies can be updated");
    stopRepoElectron(repo);
    if (isRepoElectronRunning(repo)) {
      warn("the agens desktop app (electron.exe) is still running and locks files in node_modules");
      step("close the agens desktop app and re-run the installer, or pass -SkipDeps (--skip-deps) to reuse existing node_modules");
      return false;
    }
  }
  step("installing project dependencies (this can take a few minutes)");
  const okDeps = runLive(npmCommand(), [command, "--no-audit", "--no-fund"], { cwd: repo, timeout: 20 * 60_000 });
  if (!okDeps && isRepoElectronRunning(repo)) {
    warn("the agens desktop app (electron.exe) is currently running and locks files in node_modules");
    step("close the agens desktop app and re-run the installer, or pass -SkipDeps (--skip-deps) to reuse existing node_modules");
  }
  return okDeps;
}

function buildProject(repo) {
  if (options.skipBuild) {
    step("skipped the build (--skip-build)");
    return true;
  }
  if (options.dryRun) {
    plan(options.mode === "all" ? "npm run build:all" : "npm run build");
    return true;
  }
  step(options.mode === "all" ? "building the CLI and desktop UI" : "building the CLI");
  return runLive(npmCommand(), ["run", options.mode === "all" ? "build:all" : "build"], { cwd: repo, timeout: 20 * 60_000 });
}

function ensureElectronRuntime(repo) {
  if (options.mode !== "all") return;
  if (options.skipDeps) {
    step("skipped the Electron check (--skip-deps)");
    return;
  }
  if (options.dryRun) {
    plan("ensure the Electron runtime is present (downloaded on first install)");
    return;
  }
  try {
    const localRequire = createRequire(join(repo, "package.json"));
    const electronPath = localRequire("electron");
    if (!electronPath || !existsSync(electronPath)) throw new Error("the executable is missing");
    ok(`Electron runtime ${electronPath}`);
  } catch (error) {
    die(`The desktop app needs the Electron runtime, but it could not be installed: ${error instanceof Error ? error.message : String(error)}
     Run: cd "${repo}" && node node_modules/electron/install.js
     Or install with --cli if you only need the CLI and engine.`);
  }
}

// ---------------------------------------------------------------------------
// 4. CLI on PATH
// ---------------------------------------------------------------------------

function ensureRegistryEnv() {
  if (options.noPath || !activeRegistryFile) return;
  if (IS_WINDOWS) {
    if (options.dryRun) {
      plan(`set the user AGENS_REGISTRY_FILE to ${activeRegistryFile}`);
      return;
    }
    const setRegistry = run("powershell.exe", [
      "-NoProfile",
      "-Command",
      `[Environment]::SetEnvironmentVariable('AGENS_REGISTRY_FILE', ${powerShellLiteral(activeRegistryFile)}, 'User')`,
    ], { timeout: 15_000 });
    if (setRegistry.ok) step("recorded AGENS_REGISTRY_FILE for new terminals");
    else warn("could not set AGENS_REGISTRY_FILE; MCP entries still carry it");
    return;
  }
  const rc = shellRcFile();
  const marker = "# agens: registry";
  const contents = existsSync(rc) ? readFileSync(rc, "utf8") : "";
  if (contents.includes(marker) || contents.includes(`export AGENS_REGISTRY_FILE="${activeRegistryFile}"`)) {
    step(`${rc} already exports AGENS_REGISTRY_FILE`);
    return;
  }
  if (options.dryRun) {
    plan(`append AGENS_REGISTRY_FILE to ${rc}`);
    return;
  }
  try {
    mkdirSync(dirname(rc), { recursive: true });
    writeFileSync(rc, `${contents}${contents && !contents.endsWith("\n") ? "\n" : ""}\n${marker}\nexport AGENS_REGISTRY_FILE="${shellDouble(activeRegistryFile)}"\n`);
    step(`recorded AGENS_REGISTRY_FILE in ${rc}`);
  } catch {
    warn(`could not write ${rc}; set AGENS_REGISTRY_FILE by hand if you need the empty marketplace`);
  }
}

function addPathBlock(directory) {
  if (options.noPath) {
    step("skipped PATH changes (--no-path)");
    return;
  }
  if (IS_WINDOWS) {
    if (options.dryRun) {
      plan(`add ${directory} to the user Path`);
      return;
    }
    const current = run("powershell.exe", ["-NoProfile", "-Command", "[Environment]::GetEnvironmentVariable('Path','User')"], { timeout: 15_000 }).stdout.trim();
    const parts = current.split(";").map((value) => value.trim()).filter(Boolean);
    if (parts.some((value) => value.toLowerCase() === directory.toLowerCase())) {
      step("the user Path already contains the wrapper directory");
      return;
    }
    const next = [...parts, directory].join(";");
    const written = run("powershell.exe", [
      "-NoProfile",
      "-Command",
      `[Environment]::SetEnvironmentVariable('Path', ${powerShellLiteral(next)}, 'User')`,
    ], { timeout: 15_000 });
    if (written.ok) ok("added the wrapper directory to the user Path");
    else warn("could not update the user Path; add it by hand");
    return;
  }

  const rc = shellRcFile();
  const marker = "# agens: added by installer";
  const contents = existsSync(rc) ? readFileSync(rc, "utf8") : "";
  if (contents.includes(marker) || contents.includes("# agens: added by install.sh")) {
    step(`${rc} already has an agens block`);
    return;
  }
  if (options.dryRun) {
    plan(`append a PATH block to ${rc}`);
    return;
  }
  mkdirSync(dirname(rc), { recursive: true });
  const block = [`${marker}`, `export PATH="${shellDouble(directory)}:$PATH"`].join("\n");
  try {
    writeFileSync(rc, `${contents}${contents && !contents.endsWith("\n") ? "\n" : ""}\n${block}\n`);
    ok(`added the wrapper directory to ${rc}`);
    step(`open a new shell, or run: source ${rc}`);
  } catch {
    warn(`could not write ${rc}; add ${directory} to PATH by hand`);
  }
}

function shellDouble(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`");
}

function writePosixWrapper(file, repo, extraArgs = []) {
  const args = extraArgs.map((value) => `"${shellDouble(value)}"`).join(" ");
  const body = `#!/bin/sh\nexec "${shellDouble(process.execPath)}" "${shellDouble(join(repo, "bin", "agens.mjs"))}"${args ? ` ${args}` : ""} "$@"\n`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

function writeWindowsWrapper(file, repo, extraArgs = []) {
  const args = extraArgs.map((value) => `"${value}"`).join(" ");
  const body = `@echo off\r\n"${process.execPath}" "${join(repo, "bin", "agens.mjs")}"${args ? ` ${args}` : ""} %*\r\n`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

function registerCli(repo) {
  ensureRegistryEnv();
  let cliPath = which("agens");
  if (cliPath) {
    ok(`agens already resolves to ${cliPath}`);
  } else {
    if (options.dryRun) {
      plan("npm link");
    } else {
      step("linking agens onto PATH with npm link");
      const linked = runLive(npmCommand(), ["link", "--no-audit", "--no-fund"], { cwd: repo, timeout: 5 * 60_000 });
      if (!linked) warn("npm link failed; falling back to a user-local wrapper");
    }
    if (!options.dryRun) cliPath = which("agens");
    if (!cliPath && !options.dryRun) {
      const prefix = run(npmCommand(), ["prefix", "-g"], { cwd: repo, timeout: 30_000 });
      if (prefix.ok) {
        const candidate = IS_WINDOWS ? join(prefix.stdout.trim(), "agens.cmd") : join(prefix.stdout.trim(), "bin", "agens");
        if (existsSync(candidate)) cliPath = candidate;
      }
    }
    if (!cliPath) {
      const fallback = IS_WINDOWS ? join(wrapperDir(), "agens.cmd") : join(wrapperDir(), "agens");
      if (options.dryRun) {
        plan(`create a user-local wrapper at ${fallback}`);
      } else {
        if (IS_WINDOWS) writeWindowsWrapper(fallback, repo);
        else writePosixWrapper(fallback, repo);
        try {
          chmodSync(join(repo, "bin", "agens.mjs"), 0o755);
        } catch {
          // Best effort.
        }
        ok(`created ${fallback}`);
      }
      addPathBlock(wrapperDir());
      cliPath = fallback;
    } else {
      ok(`agens resolves to ${cliPath}`);
      addPathBlock(dirname(cliPath));
    }
  }

  if (options.dryRun) {
    return { command: "agens", args: ["mcp"], path: "agens" };
  }
  return { command: cliPath, args: ["mcp"], path: cliPath };
}

function registerUiLauncher(repo, cli) {
  const file = IS_WINDOWS ? join(wrapperDir(), "agens-ui.cmd") : join(wrapperDir(), "agens-ui");
  if (options.mode !== "all") return file;
  if (options.dryRun) {
    plan(`create the desktop launcher at ${file}`);
    return file;
  }
  if (IS_WINDOWS) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `@echo off\r\n"${process.execPath}" "${join(repo, "bin", "agens.mjs")}" ui %*\r\n`);
  } else {
    writePosixWrapper(file, repo, ["ui"]);
  }
  ok(`desktop launcher ${file}`);
  return file;
}

// ---------------------------------------------------------------------------
// 5. agents: MCP server + skill
// ---------------------------------------------------------------------------

function agentTable() {
  const skills = (name) => join(HOME, name, "skills");
  return [
    { id: "claude", label: "Claude Code", binary: "claude", configDir: join(HOME, ".claude"), file: join(HOME, ".claude.json"), root: "mcpServers", style: "claude", skills: skills(".claude") },
    { id: "codex", label: "Codex CLI", binary: "codex", configDir: join(HOME, ".codex"), file: join(HOME, ".codex", "config.toml"), root: "mcp_servers.agens", style: "toml", skills: skills(".codex") },
    { id: "opencode", label: "OpenCode", binary: "opencode", configDir: join(HOME, ".config", "opencode"), file: join(HOME, ".config", "opencode", "opencode.json"), root: "mcp", style: "json", skills: join(HOME, ".config", "opencode", "skills") },
    { id: "gemini", label: "Gemini CLI", binary: "gemini", configDir: join(HOME, ".gemini"), file: join(HOME, ".gemini", "settings.json"), root: "mcpServers", style: "json", skills: join(HOME, ".gemini", "skills") },
    { id: "cursor", label: "Cursor", binary: "cursor", configDir: join(HOME, ".cursor"), file: join(HOME, ".cursor", "mcp.json"), root: "mcpServers", style: "json", skills: join(HOME, ".cursor", "skills") },
    { id: "windsurf", label: "Windsurf", binary: "windsurf", configDir: join(HOME, ".codeium", "windsurf"), file: join(HOME, ".codeium", "windsurf", "mcp_config.json"), root: "mcpServers", style: "json", skills: "" },
    { id: "copilot", label: "GitHub Copilot CLI", binary: "copilot", configDir: join(HOME, ".copilot"), file: join(HOME, ".copilot", "mcp-config.json"), root: "mcpServers", style: "json", skills: "" },
    { id: "zed", label: "Zed", binary: "zed", configDir: join(HOME, ".config", "zed"), file: join(HOME, ".config", "zed", "settings.json"), root: "context_servers", style: "zed", skills: "" },
  ];
}

function powerShellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function jsonEscape(value) {
  return JSON.stringify(value);
}

function mcpEnv(registryFile) {
  return { AGENS_REGISTRY_FILE: registryFile };
}

function mcpValue(id, cli, registryFile) {
  const env = mcpEnv(registryFile);
  if (id === "opencode") {
    return { type: "local", command: [cli.command, ...cli.args], enabled: true, ...(Object.keys(env).length ? { env } : {}) };
  }
  if (id === "zed") {
    return { command: { path: cli.command, args: [...cli.args], ...(Object.keys(env).length ? { env } : {}) } };
  }
  return { command: cli.command, args: [...cli.args], ...(Object.keys(env).length ? { env } : {}) };
}

function backupOnce(file) {
  const backup = `${file}.agens-backup`;
  if (existsSync(file) && !existsSync(backup)) {
    try {
      copyFileSync(file, backup);
    } catch {
      // A failed backup must not stop the merge; the original is still intact.
    }
  }
}

function mergeJson(file, root, name, value, label) {
  if (options.dryRun) {
    step(`[dry-run] ${file}: ${root}.${name} for ${label}`);
    return { status: "written" };
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    let doc = {};
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8").trim();
      if (text) {
        doc = JSON.parse(text);
        if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { status: "failed", detail: "the file is not a JSON object" };
      }
    }
    const bucket = doc[root] && typeof doc[root] === "object" && !Array.isArray(doc[root]) ? doc[root] : {};
    if (bucket[name]) return { status: "exists" };
    backupOnce(file);
    bucket[name] = value;
    doc[root] = bucket;
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    return { status: "written" };
  } catch (error) {
    return { status: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

function tomlEscape(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function appendCodexToml(file, cli, registryFile) {
  if (options.dryRun) {
    step(`[dry-run] ${file}: [mcp_servers.agens]`);
    return { status: "written" };
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (/^\[mcp_servers\.agens\]/m.test(text)) return { status: "exists" };
    backupOnce(file);
    const env = mcpEnv(registryFile);
    const lines = [
      "",
      "[mcp_servers.agens]",
      `command = "${tomlEscape(cli.command)}"`,
      `args = [${cli.args.map((arg) => `"${tomlEscape(arg)}"`).join(", ")}]`,
    ];
    if (Object.keys(env).length) {
      lines.push(`env = { ${Object.entries(env).map(([key, value]) => `${key} = "${tomlEscape(value)}"`).join(", ")} }`);
    }
    writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${lines.join("\n")}\n`);
    return { status: "written" };
  } catch (error) {
    return { status: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

function installSkill(skillSource, destination) {
  if (!skillSource || !destination) return { status: "skipped", detail: "no known skills directory" };
  if (options.dryRun) {
    step(`[dry-run] copy the agens skill into ${destination}`);
    return { status: "written", detail: destination };
  }
  try {
    mkdirSync(destination, { recursive: true });
    const target = join(destination, "agens");
    rmSync(target, { recursive: true, force: true });
    cpSync(skillSource, target, { recursive: true });
    return { status: "written", detail: target };
  } catch (error) {
    return { status: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

function configureAgents(repo, cli, registryFile) {
  const skillSource = [
    join(repo, "agens-skill", "agens"),
    join(repo, "agens-agent-install-skill", "agens"),
    join(repo, "agents-skill", "agens"),
    join(repo, "..", "agens-skill", "agens"),
    join(repo, "..", "agens-agent-install-skill", "agens"),
  ].find((candidate) => existsSync(join(candidate, "SKILL.md"))) || "";
  if (skillSource) ok(`skill source ${skillSource}`);
  else warn("no agens skill folder found: agents get the MCP server but not the skill");

  let agents = agentTable();
  if (options.agents.length) {
    const wanted = new Set(options.agents);
    agents = agents.filter((agent) => wanted.has(agent.id));
    if (!agents.length) die(`--agents matched nothing. Known ids: ${agentTable().map((agent) => agent.id).join(" ")}`);
  }

  const detected = agents.filter((agent) => Boolean(which(agent.binary)) || existsSync(agent.configDir));

  for (const agent of agents) {
    if (!detected.includes(agent)) {
      result.absent.push(agent.id);
      continue;
    }
    step(`${agent.label} detected`);

    let merge;
    const claude = agent.style === "claude" ? which("claude") : "";
    if (agent.style === "claude" && !options.dryRun && claude) {
      const existing = run(claude, ["mcp", "get", MCP_NAME], { timeout: 15_000 });
      if (existing.ok) {
        merge = { status: "exists" };
      } else {
        const env = mcpEnv(registryFile);
        const args = ["mcp", "add", "--scope", "user", ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), MCP_NAME, "--", cli.command, ...cli.args];
        const added = run(claude, args, { timeout: 30_000 });
        merge = added.ok ? { status: "written" } : mergeJson(agent.file, agent.root, MCP_NAME, mcpValue(agent.id, cli, registryFile), agent.label);
      }
    } else if (agent.style === "toml") {
      merge = appendCodexToml(agent.file, cli, registryFile);
    } else {
      merge = mergeJson(agent.file, agent.root, MCP_NAME, mcpValue(agent.id, cli, registryFile), agent.label);
    }

    if (merge.status === "written") {
      ok(`${agent.label}: MCP server configured (${agent.file})`);
    } else if (merge.status === "exists") {
      result.already.push(agent.id);
      ok(`${agent.label}: already had a ${MCP_NAME} server, left untouched`);
    } else {
      result.failed.push(agent.id);
      warn(`${agent.label}: could not write ${agent.file}${merge.detail ? ` (${merge.detail})` : ""}`);
      warn(`${agent.label}: add the block printed at the end by hand`);
    }

    const skill = installSkill(skillSource, agent.skills);
    if (skill.status === "written") {
      if (merge.status === "written") result.configured.push(agent.id);
      else if (merge.status === "exists") result.skillOnly.push(agent.id);
      ok(`${agent.label}: skill at ${skill.detail}`);
    } else if (agent.skills) {
      warn(`${agent.label}: skill not installed (${skill.detail})`);
      if (merge.status === "written") result.mcpOnly.push(agent.id);
    } else {
      step(`${agent.label}: no documented skills directory`);
      if (merge.status === "written") result.mcpOnly.push(agent.id);
    }
  }

  if (skillSource && !options.dryRun) {
    const reference = installSkill(skillSource, join(options.home, "skills"));
    if (reference.status === "written") step(`reference skill copy: ${reference.detail}`);
  }

  return { skillSource, detected: detected.map((agent) => agent.id) };
}

// ---------------------------------------------------------------------------
// 6. desktop app + background engine
// ---------------------------------------------------------------------------

function registerDesktopApp(repo, cli, uiLauncher) {
  if (options.mode !== "all") {
    step("CLI mode: no desktop app or shortcuts");
    return { appPath: "", shortcuts: [] };
  }
  const context = {
    repo,
    home: options.home,
    nodePath: process.execPath,
    entry: join(repo, "bin", "agens.mjs"),
    uiLauncher,
    dryRun: options.dryRun,
    log: step,
    plan,
    shortcut: !options.noShortcuts,
  };
  if (IS_LINUX) return registerLinuxApp(context);
  if (IS_MAC) return registerMacApp(context);
  if (IS_WINDOWS) return registerWindowsApp(context);
  return { appPath: "", shortcuts: [] };
}

function enableEngine(repo, registryFile) {
  if (options.dryRun) {
    plan(`install and start the background UI engine on port ${options.port}`);
    return true;
  }
  const env = {
    ...process.env,
    AGENS_HOME: options.home,
    AGENS_REGISTRY_FILE: registryFile,
  };
  const started = run(process.execPath, [join(repo, "bin", "agens.mjs"), "ui-manager", "on", "--port", String(options.port)], { env, timeout: 60_000 });
  if (!started.ok) {
    const detail = (started.stderr || started.stdout).trim().split(/\r?\n/).slice(-3).join(" ");
    if (detail) warn(detail);
  }
  return started.ok;
}

// ---------------------------------------------------------------------------
// 7. report
// ---------------------------------------------------------------------------

function printManualSchemas(cli, registryFile) {
  const env = mcpEnv(registryFile);
  const generic = { mcpServers: { [MCP_NAME]: { command: cli.command, args: [...cli.args], ...(Object.keys(env).length ? { env } : {}) } } };
  const openCode = { mcp: { [MCP_NAME]: mcpValue("opencode", cli, registryFile) } };
  process.stdout.write(`\n${bold("Manual MCP setup")} (use this if an agent was not detected or you want another client):\n\n`);
  process.stdout.write(`  JSON clients (Claude, Cursor, Windsurf, Gemini):\n${JSON.stringify(generic, null, 2).split("\n").map((line) => `    ${line}`).join("\n")}\n\n`);
  process.stdout.write(`  OpenCode:\n${JSON.stringify(openCode, null, 2).split("\n").map((line) => `    ${line}`).join("\n")}\n\n`);
  const lines = [
    "[mcp_servers.agens]",
    `command = "${tomlEscape(cli.command)}"`,
    `args = [${cli.args.map((arg) => `"${tomlEscape(arg)}"`).join(", ")}]`,
  ];
  if (Object.keys(env).length) {
    lines.push(`env = { ${Object.entries(env).map(([key, value]) => `${key} = "${tomlEscape(value)}"`).join(", ")} }`);
  }
  process.stdout.write(`  Codex TOML (~/.codex/config.toml):\n${lines.map((line) => `    ${line}`).join("\n")}\n\n`);
  process.stdout.write(`  Raw launch command:\n    "${cli.command}" ${cli.args.map((arg) => `"${arg}"`).join(" ")}\n\n`);
}

function launchDesktop(repo, home) {
  if (options.mode !== "all") return { status: "cli" };
  if (options.noLaunch) {
    step("skipped the app launch (--no-launch)");
    return { status: "skipped" };
  }
  if (options.dryRun) {
    plan("open the desktop app after installation");
    return { status: "dry-run" };
  }
  if (IS_LINUX && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    warn("no graphical session detected; open the app from the shortcut or with `agens ui`");
    return { status: "headless" };
  }
  const env = { ...process.env, AGENS_HOME: home, AGENS_PORT: String(options.port) };
  if (activeRegistryFile) env.AGENS_REGISTRY_FILE = activeRegistryFile;
  const child = spawn(process.execPath, [join(repo, "bin", "agens.mjs"), "ui"], {
    detached: true,
    stdio: "ignore",
    env,
    windowsHide: false,
  });
  child.once("error", () => undefined);
  child.unref();
  ok("desktop app launch requested (it may take a moment)");
  return { status: "launched" };
}

function finalReport(repo, cli, registryFile, ui) {
  const dry = options.dryRun;
  process.stdout.write("\n");
  process.stdout.write(`${bold(dry ? "Dry run complete — nothing was changed." : "Setup successful.")}\n\n`);
  process.stdout.write(`  mode:        ${options.mode === "all" ? "all (CLI + MCP + engine + desktop app)" : "cli (CLI + MCP + engine)"}\n`);
  process.stdout.write(`  CLI:         ${dry ? "npm link or a user-local wrapper" : cli.path}\n`);
  process.stdout.write(`  data:        ${options.home}\n`);
  process.stdout.write(`  engine:      ${dry ? `would run on http://127.0.0.1:${options.port}` : `http://127.0.0.1:${options.port} (toggle: agens ui-manager on|off|status)`}\n`);
  if (options.mode === "all") {
    process.stdout.write(`  desktop app: ${dry ? "would be registered" : (ui.appPath || "registered")}\n`);
    if (ui.shortcuts?.length) {
      for (const shortcut of ui.shortcuts) process.stdout.write(`  shortcut:    ${shortcut}\n`);
    }
    const launch = ui.launch?.status;
    if (launch === "launched") process.stdout.write("  desktop UI:  opened after installation; it does not start at sign-in\n");
    else if (launch === "dry-run") process.stdout.write("  desktop UI:  would open after installation; it does not start at sign-in\n");
    else if (launch === "skipped") process.stdout.write("  desktop UI:  not opened (--no-launch); open it with `agens ui`\n");
    else if (launch === "headless") process.stdout.write("  desktop UI:  not opened (no graphical session); open it from the shortcut or `agens ui`\n");
    else process.stdout.write("  desktop UI:  open it from the app/shortcut or `agens ui`\n");
  }
  process.stdout.write("  marketplace: empty (no sample environments are bundled)\n");
  process.stdout.write(`  MCP:         ${joinList([...new Set([...result.configured, ...result.already, ...result.skillOnly, ...result.mcpOnly])])}\n`);
  if (result.failed.length) process.stdout.write(`  MCP failed:  ${joinList(result.failed)}\n`);
  if (result.absent.length) process.stdout.write(`  not found:   ${joinList(result.absent)}\n`);
  printManualSchemas(cli, registryFile);
  process.stdout.write(`  Verify with: agens doctor && agens list\n`);
  process.stdout.write(IS_WINDOWS
    ? `  Uninstall later with: powershell -NoProfile -ExecutionPolicy Bypass -File "${join(repo, "scripts", "uninstall", "uninstall.ps1")}" (keeps environments and workspaces)\n`
    : `  Uninstall later with: bash "${join(repo, "scripts", "uninstall", "uninstall.sh")}" (keeps environments and workspaces)\n`);
  process.stdout.write(`  Install the reference template with: agens install "${join(repo, "reference-template")}"\n`);
  process.stdout.write(`  Start it with: agens start reference --project smoke\n`);
  if (!dry) process.stdout.write(`  Project checkout: ${repo}\n`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  parseArgs(process.argv.slice(2));
  say(`agens installer — ${hostPlatform()} (${process.arch})`);
  process.stdout.write(`   mode: ${options.mode}${options.dryRun ? " (dry run)" : ""}\n`);
  if (!homeExplicit) {
    const saved = recordedHome();
    if (saved) {
      options.home = saved;
      step(`using the recorded data directory ${saved}`);
    }
  }

  const localRepo = detectCheckout();
  const repo = localRepo || (options.repoUrl ? targetRepo() : "");
  if (!repo) {
    die("No agens checkout found next to this script and no --repo given.\n     Run it from inside a clone, or pass: --repo https://github.com/satyaudaybandaru/agens-runtime.git");
  }

  say("1/8  Dependency check");
  const { problems, warnings } = preflight({ needsGit: !localRepo });
  for (const warning of warnings) warn(warning);
  if (problems.length) {
    printProblems(problems);
    process.exit(1);
  }
  ok(`Node ${process.versions.node}, npm, and a running container engine`);
  step("everything required for this mode is present");

  let checkout = localRepo;
  if (!checkout) {
    checkout = locateOrClone(localRepo);
    if (!checkout) die("Could not obtain the agens checkout");
  } else {
    say("2/8  agens project");
    ok(`using the checkout at ${checkout}`);
  }

  say("3/8  agens home");
  const { registryFile } = ensureDataHome();
  process.env.AGENS_REGISTRY_FILE = registryFile;
  activeRegistryFile = registryFile;

  say("4/8  Dependencies and build");
  if (!installDependencies(checkout)) die("The project dependencies could not be installed");
  if (!buildProject(checkout)) die("The project could not be built");
  ensureElectronRuntime(checkout);

  say("5/8  Command line");
  const cli = registerCli(checkout);
  const uiLauncher = registerUiLauncher(checkout, cli);

  say("6/8  Coding agents");
  configureAgents(checkout, cli, registryFile);

  say("7/8  Desktop app and background engine");
  const ui = registerDesktopApp(checkout, cli, uiLauncher);
  const engineOk = enableEngine(checkout, registryFile);
  if (options.dryRun) step("the background engine would be installed and started");
  else if (engineOk) ok(`background UI engine enabled on http://127.0.0.1:${options.port}`);
  else warn("the background UI engine could not be started; run `agens ui-manager on` to retry");

  ui.launch = launchDesktop(checkout, options.home);

  say("8/8  Done");
  finalReport(checkout, cli, registryFile, ui);
}

main().catch((error) => {
  process.stderr.write(`\n   [xx] ${error instanceof Error ? error.message : String(error)}\n\n`);
  process.exit(1);
});
