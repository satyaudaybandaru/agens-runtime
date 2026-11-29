#!/usr/bin/env node
// =============================================================================
// agens uninstaller — Linux, macOS, and Windows
// -----------------------------------------------------------------------------
// Removes everything the installer registered: the background engine, desktop
// app and shortcuts, CLI links and PATH entries, MCP servers, skills, caches,
// runtime state, and logs.
//
// It deliberately keeps your data:
//   - <home>/envs (environments and workspaces)
//   - <home>/projects (staged projects and their state)
//   - <home>/catalog.json, config.json, mcps.json, and the marketplace index
//   - the recorded data location in ~/.config/agens/location.json
//
// It does not touch Docker containers, images, or volumes, and does not remove
// Node, Docker, Git, or any other software.
//
//   node scripts/uninstall/uninstall.mjs --dry-run
//   node scripts/uninstall/uninstall.mjs
// =============================================================================
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform as hostPlatform, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOME = homedir();
const IS_WINDOWS = hostPlatform() === "win32";
const IS_MAC = hostPlatform() === "darwin";
const IS_LINUX = hostPlatform() === "linux";
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CHECKOUT = resolve(SCRIPT_DIR, "..", "..");

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
const bold = (text) => paint("1", text);
const dim = (text) => paint("2", text);

const options = { dryRun: false, home: "" };
let removed = 0;
let planned = 0;
const failures = [];

function say(text) {
  process.stdout.write(`\n${bold(`==> ${text}`)}\n`);
}
function ok(text) {
  removed += 1;
  process.stdout.write(`   ${paint("32", "[removed]")} ${text}\n`);
}
function plan(text) {
  planned += 1;
  process.stdout.write(`   ${dim("[dry-run]")} ${text}\n`);
}
function note(text) {
  process.stdout.write(`   - ${text}\n`);
}
function warn(text) {
  failures.push(text);
  process.stdout.write(`   ${paint("33", "[!!]")} ${text}\n`);
}

function usage() {
  process.stdout.write(`agens uninstaller (${hostPlatform()})

Usage:
  node scripts/uninstall/uninstall.mjs [--dry-run] [--home <dir>]
  bash scripts/uninstall/uninstall.sh [--dry-run]
  powershell -File scripts\\uninstall\\uninstall.ps1 [-DryRun]

Options:
  --dry-run       print every removal, change nothing
  --home <dir>    agens data directory (default: $AGENS_HOME, the recorded
                  location, or ~/Documents/agens)
  -h, --help      this text

Kept: environments, workspaces, projects, catalog/config/MCP credentials, and
the recorded data location. Removed: service, app/shortcuts, CLI links and PATH
entries, MCP registrations, skills, caches, runtime state, and logs.

Docker containers, images, volumes, Node, Docker, Git, and other software are
never touched.
`);
}

function parseArgs(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--home") {
      options.home = argv[index + 1] ?? "";
      if (!options.home) {
        process.stderr.write("--home needs a directory\n");
        process.exit(2);
      }
      index += 1;
    } else if (arg.startsWith("--home=")) options.home = arg.slice("--home=".length);
    else if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    } else {
      process.stderr.write(`Unknown option: ${arg}  (see --help)\n`);
      process.exit(2);
    }
  }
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

function run(command, args, timeout = 30_000) {
  const target = prepareSpawn(command, args);
  const result = spawnSync(target.command, target.args, {
    encoding: "utf8",
    timeout,
    windowsHide: true,
    windowsVerbatimArguments: target.windowsVerbatimArguments,
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function which(name) {
  const probe = IS_WINDOWS ? "where.exe" : "which";
  const found = run(probe, [name], 8_000);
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

function bootstrapFile() {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg || join(HOME, ".config"), "agens", "location.json");
}

function recordedHome() {
  try {
    const saved = JSON.parse(readFileSync(bootstrapFile(), "utf8"));
    if (typeof saved?.home === "string" && saved.home.trim()) return saved.home;
  } catch {
    // No recorded location.
  }
  return "";
}

function resolveHome() {
  const explicit = options.home.trim() || process.env.AGENS_HOME?.trim();
  if (explicit) return resolve(explicit.replace(/^~(?=$|[\\/])/, HOME));
  const saved = recordedHome();
  if (saved) return resolve(saved);
  return join(HOME, "Documents", "agens");
}

function userDesktop() {
  if (IS_WINDOWS) return windowsFolder("Desktop", join(HOME, "Desktop"));
  try {
    const file = join(process.env.XDG_CONFIG_HOME?.trim() || join(HOME, ".config"), "user-dirs.dirs");
    const match = /^XDG_DESKTOP_DIR="(.+)"$/m.exec(readFileSync(file, "utf8"));
    if (match) return match[1].replace(/^\$HOME/, HOME).replace(/^\$\{HOME\}/, HOME);
  } catch {
    // Fall back below.
  }
  return join(HOME, "Desktop");
}

function windowsFolder(name, fallback) {
  if (!IS_WINDOWS) return fallback;
  const result = run("powershell.exe", ["-NoProfile", "-Command", `[Environment]::GetFolderPath('${name}')`], 15_000);
  return result.stdout.trim() || fallback;
}

function localAppData() {
  return process.env.LOCALAPPDATA?.trim() || join(HOME, "AppData", "Local");
}

function isDirectoryEmpty(path) {
  try {
    return existsSync(path) && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

function removeEmptyDirectory(path) {
  try {
    if (!isDirectoryEmpty(path)) return false;
    if (options.dryRun) {
      plan(`remove empty directory ${path}`);
      return true;
    }
    rmdirSync(path);
    return true;
  } catch {
    // Best effort.
  }
  return false;
}

function removeFile(file, label, contains) {
  if (!file || !existsSync(file)) {
    note(`${label} was not present`);
    return false;
  }
  if (contains) {
    try {
      if (!readFileSync(file, "utf8").includes(contains)) {
        note(`${label} was left alone (not an agens file)`);
        return false;
      }
    } catch {
      note(`${label} was left alone (could not read it)`);
      return false;
    }
  }
  if (options.dryRun) {
    plan(`remove ${label} (${file})`);
    return true;
  }
  try {
    rmSync(file, { force: true });
    ok(`${label} (${file})`);
    return true;
  } catch (error) {
    warn(`could not remove ${label} (${file}): ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function removeDirectory(directory, label) {
  if (!directory || !existsSync(directory)) {
    note(`${label} was not present`);
    return false;
  }
  if (options.dryRun) {
    plan(`remove ${label} (${directory})`);
    return true;
  }
  try {
    rmSync(directory, { recursive: true, force: true });
    ok(`${label} (${directory})`);
    return true;
  } catch (error) {
    warn(`could not remove ${label} (${directory}): ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function stripAgensBlocks(text) {
  const markers = new Set([
    "# agens: added by installer",
    "# agens: added by install.sh",
    "# agens: registry",
  ]);
  const lines = text.split(/\r?\n/);
  const kept = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!markers.has(lines[index].trim())) {
      kept.push(lines[index]);
      continue;
    }
    index += 1;
    while (index < lines.length) {
      const line = lines[index].trim();
      if (line === "" || /^export (PATH|AGENS_REGISTRY_FILE)=/.test(line)) {
        index += 1;
        continue;
      }
      break;
    }
    index -= 1;
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n");
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

function removeService() {
  if (IS_LINUX) {
    const unit = join(HOME, ".config", "systemd", "user", "agens-ui.service");
    if (!existsSync(unit)) {
      if (!options.dryRun) run("systemctl", ["--user", "disable", "--now", "agens-ui.service"]);
      note("background engine unit was not present");
      return;
    }
    if (options.dryRun) {
      plan("stop and disable agens-ui.service");
      plan(`remove background engine unit (${unit})`);
      return;
    }
    run("systemctl", ["--user", "disable", "--now", "agens-ui.service"]);
    removeFile(unit, "background engine unit");
    run("systemctl", ["--user", "daemon-reload"]);
    return;
  }
  if (IS_MAC) {
    const plist = join(HOME, "Library", "LaunchAgents", "dev.agens.ui.plist");
    const domain = `gui/${userInfo().uid}`;
    if (!existsSync(plist)) {
      if (!options.dryRun) {
        run("launchctl", ["bootout", domain, plist]);
        run("launchctl", ["unload", plist]);
      }
      note("background engine LaunchAgent was not present");
      return;
    }
    if (options.dryRun) {
      plan(`unload and remove ${plist}`);
      return;
    }
    run("launchctl", ["bootout", domain, plist]);
    run("launchctl", ["unload", plist]);
    removeFile(plist, "background engine LaunchAgent");
    return;
  }
  if (IS_WINDOWS) {
    const launcher = join(localAppData(), "agens", "bin", "agens-engine.vbs");
    const startup = join(process.env.APPDATA?.trim() || join(HOME, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "agens-ui.vbs");
    if (!existsSync(launcher) && !existsSync(startup)) {
      if (!options.dryRun) run("schtasks.exe", ["/Delete", "/F", "/TN", "agens-ui"]);
      note("background engine task was not present");
      return;
    }
    if (options.dryRun) {
      plan("stop and delete the agens-ui scheduled task");
      if (existsSync(launcher)) plan(`remove ${launcher}`);
      if (existsSync(startup)) plan(`remove ${startup}`);
      return;
    }
    run("schtasks.exe", ["/End", "/TN", "agens-ui"]);
    run("schtasks.exe", ["/Delete", "/F", "/TN", "agens-ui"]);
    removeFile(launcher, "background engine launcher");
    removeFile(startup, "startup folder engine launcher");
  }
}

// ---------------------------------------------------------------------------
// desktop app and shortcuts
// ---------------------------------------------------------------------------

function removeDesktopApp() {
  if (IS_LINUX) {
    const applications = join(HOME, ".local", "share", "applications");
    removeFile(join(applications, "agens.desktop"), "application entry", "Name=agens");
    removeFile(join(userDesktop(), "agens.desktop"), "desktop shortcut", "Name=agens");
    removeFile(join(HOME, ".local", "share", "icons", "hicolor", "256x256", "apps", "agens.png"), "app icon");
    removeFile(join(HOME, ".local", "share", "icons", "hicolor", "512x512", "apps", "agens.png"), "large app icon");
    removeFile(join(HOME, ".local", "share", "pixmaps", "agens.png"), "app icon fallback");
    removeFile(join(HOME, ".local", "bin", "agens-ui"), "desktop launcher", "agens.mjs");
    if (!options.dryRun) run("update-desktop-database", [applications]);
    return;
  }
  if (IS_MAC) {
    const app = join(HOME, "Applications", "agens.app");
    const alias = join(userDesktop(), "agens.app");
    if (existsSync(alias) && lstatSync(alias).isSymbolicLink()) {
      try {
        if (readlinkSync(alias).includes("agens.app")) removeFile(alias, "desktop alias");
      } catch {
        note("desktop alias was left alone");
      }
    }
    if (!existsSync(app)) {
      note("application bundle was not present");
      return;
    }
    const plist = join(app, "Contents", "Info.plist");
    const ours = existsSync(plist) && readFileSync(plist, "utf8").includes("dev.agens.runtime");
    if (!ours) {
      note("~/Applications/agens.app was left alone (not created by agens)");
      return;
    }
    const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    if (!options.dryRun && existsSync(lsregister)) run(lsregister, ["-u", app]);
    removeDirectory(app, "application bundle");
    return;
  }
  if (IS_WINDOWS) {
    const programs = windowsFolder("Programs", join(process.env.APPDATA ?? localAppData(), "Microsoft", "Windows", "Start Menu", "Programs"));
    removeFile(join(programs, "agens.lnk"), "Start Menu shortcut");
    removeFile(join(userDesktop(), "agens.lnk"), "desktop shortcut");
    removeFile(join(localAppData(), "agens", "bin", "agens-ui.cmd"), "desktop launcher");
    removeEmptyDirectory(join(localAppData(), "agens", "bin"));
    removeEmptyDirectory(join(localAppData(), "agens"));
  }
}

// ---------------------------------------------------------------------------
// CLI, PATH, shell startup
// ---------------------------------------------------------------------------

function removeCli(home) {
  const npm = which("npm");
  if (!npm) {
    note("npm was not found; skipped the global link");
  } else if (options.dryRun) {
    plan("remove the global agens npm link");
  } else {
    const unlinked = run(npm, ["unlink", "-g", "agens", "--no-audit", "--no-fund"], 120_000);
    if (unlinked.ok) ok("global agens npm link");
    else note("global agens npm link was not present");
  }

  if (IS_WINDOWS) {
    removeFile(join(localAppData(), "agens", "bin", "agens.cmd"), "CLI wrapper");
    if (!options.dryRun) cleanWindowsEnvironment(home);
    removeEmptyDirectory(join(localAppData(), "agens", "bin"));
    removeEmptyDirectory(join(localAppData(), "agens"));
    return;
  }

  removeFile(join(HOME, ".local", "bin", "agens"), "CLI wrapper", "agens.mjs");
  cleanShellRc();
}

function cleanShellRc() {
  const files = [".bashrc", ".zshrc", ".profile"].map((name) => join(HOME, name));
  let found = false;
  for (const rc of files) {
    if (!existsSync(rc)) continue;
    const text = readFileSync(rc, "utf8");
    if (!text.includes("# agens:")) continue;
    found = true;
    if (options.dryRun) {
      plan(`remove the agens PATH and registry blocks from ${rc}`);
      continue;
    }
    try {
      const cleaned = stripAgensBlocks(text);
      writeFileSync(rc, cleaned.endsWith("\n") ? cleaned : `${cleaned}\n`);
      ok(`agens blocks from ${rc}`);
    } catch (error) {
      warn(`could not rewrite ${rc}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!found) note("no shell startup file had an agens block");
}

function cleanWindowsEnvironment(home) {
  const wrapper = join(localAppData(), "agens", "bin");
  const current = run("powershell.exe", ["-NoProfile", "-Command", "[Environment]::GetEnvironmentVariable('Path','User')"], 15_000).stdout.trim();
  const parts = current.split(";").map((value) => value.trim()).filter(Boolean);
  const next = parts.filter((value) => value.toLowerCase() !== wrapper.toLowerCase());
  if (next.length !== parts.length) {
    run("powershell.exe", [
      "-NoProfile",
      "-Command",
      `[Environment]::SetEnvironmentVariable('Path', '${next.join(";").replace(/'/g, "''")}', 'User')`,
    ], 15_000);
    ok("agens wrapper directory from the user Path");
  }
  const registry = run("powershell.exe", ["-NoProfile", "-Command", "[Environment]::GetEnvironmentVariable('AGENS_REGISTRY_FILE','User')"], 15_000).stdout.trim();
  if (registry && resolve(registry).toLowerCase() === resolve(join(home, ".agens-registry.json")).toLowerCase()) {
    run("powershell.exe", [
      "-NoProfile",
      "-Command",
      "[Environment]::SetEnvironmentVariable('AGENS_REGISTRY_FILE', $null, 'User')",
    ], 15_000);
    ok("AGENS_REGISTRY_FILE from the user environment");
  } else if (registry) {
    note("AGENS_REGISTRY_FILE was left alone (not the installer's path)");
  }
}

// ---------------------------------------------------------------------------
// MCP servers and skills
// ---------------------------------------------------------------------------

function agentTable() {
  return [
    { id: "claude", label: "Claude Code", file: join(HOME, ".claude.json"), root: "mcpServers", style: "json", skills: join(HOME, ".claude", "skills") },
    { id: "codex", label: "Codex CLI", file: join(HOME, ".codex", "config.toml"), style: "toml", skills: join(HOME, ".codex", "skills") },
    { id: "opencode", label: "OpenCode", file: join(HOME, ".config", "opencode", "opencode.json"), root: "mcp", style: "json", skills: join(HOME, ".config", "opencode", "skills") },
    { id: "gemini", label: "Gemini CLI", file: join(HOME, ".gemini", "settings.json"), root: "mcpServers", style: "json", skills: join(HOME, ".gemini", "skills") },
    { id: "cursor", label: "Cursor", file: join(HOME, ".cursor", "mcp.json"), root: "mcpServers", style: "json", skills: join(HOME, ".cursor", "skills") },
    { id: "windsurf", label: "Windsurf", file: join(HOME, ".codeium", "windsurf", "mcp_config.json"), root: "mcpServers", style: "json", skills: "" },
    { id: "copilot", label: "GitHub Copilot CLI", file: join(HOME, ".copilot", "mcp-config.json"), root: "mcpServers", style: "json", skills: "" },
    { id: "zed", label: "Zed", file: join(HOME, ".config", "zed", "settings.json"), root: "context_servers", style: "json", skills: "" },
  ];
}

function removeJsonEntry(file, root, name) {
  if (!existsSync(file)) return "absent";
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return "failed: not a JSON object";
  const bucket = doc[root];
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return "absent";
  if (!(name in bucket)) return "absent";
  if (options.dryRun) return "planned";
  delete bucket[name];
  try {
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    return "removed";
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function removeTomlEntry(file) {
  if (!existsSync(file)) return "absent";
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!/^\s*\[mcp_servers\.agens\]\s*$/m.test(text)) return "absent";
  if (options.dryRun) return "planned";
  const lines = text.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    if (/^\s*\[mcp_servers\.agens\]\s*$/.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && /^\s*\[/.test(line)) skipping = false;
    if (!skipping) kept.push(line);
  }
  try {
    const cleaned = kept.join("\n").replace(/\n{3,}/g, "\n\n");
    writeFileSync(file, cleaned.endsWith("\n") ? cleaned : `${cleaned}\n`);
    return "removed";
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function removeAgensSkill(directory, label) {
  if (!existsSync(directory)) return false;
  const skill = join(directory, "SKILL.md");
  let ours = false;
  try {
    ours = existsSync(skill) && readFileSync(skill, "utf8").includes("name: agens");
  } catch {
    ours = false;
  }
  if (!ours) {
    note(`${label} was left alone (not the agens skill)`);
    return false;
  }
  return removeDirectory(directory, label);
}

function removeMcpEntries() {
  for (const agent of agentTable()) {
    const claude = agent.id === "claude" ? which("claude") : "";
    if (agent.id === "claude" && !options.dryRun && claude) {
      run(claude, ["mcp", "remove", "agens", "--scope", "user"], 30_000);
    }
    const mcp = agent.style === "toml" ? removeTomlEntry(agent.file) : removeJsonEntry(agent.file, agent.root, "agens");
    if (mcp === "planned") {
      plan(`${agent.label}: remove the agens MCP server`);
    } else if (mcp === "removed") {
      ok(`${agent.label}: agens MCP server`);
    } else if (mcp === "absent") {
      note(`${agent.label}: no agens MCP server`);
    } else {
      warn(`${agent.label}: ${mcp}`);
    }
    if (agent.skills) {
      removeAgensSkill(join(agent.skills, "agens"), `${agent.label}: agens skill`);
    }
  }
}

function removeAppState(home) {
  if (IS_LINUX) {
    removeDirectory(join(HOME, ".cache", "agens"), "Electron cache");
    const config = join(process.env.XDG_CONFIG_HOME?.trim() || join(HOME, ".config"), "agens");
    const insideConfig = relative(resolve(config), resolve(home));
    if (!insideConfig.startsWith("..") && !isAbsolute(insideConfig)) {
      note("data directory is inside the app config directory; skipped the cache sweep");
      return;
    }
    if (!existsSync(config)) {
      note("app cache directory was not present");
      return;
    }
    let entries = [];
    try {
      entries = readdirSync(config);
    } catch {
      // Leave an unreadable directory alone.
    }
    for (const entry of entries) {
      if (entry === "location.json") continue;
      const target = join(config, entry);
      if (options.dryRun) plan(`remove app cache/state (${target})`);
      else {
        try {
          rmSync(target, { recursive: true, force: true });
          ok(`app cache/state (${target})`);
        } catch (error) {
          warn(`could not remove ${target}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return;
  }
  if (IS_MAC) {
    removeDirectory(join(HOME, "Library", "Application Support", "agens"), "Electron app state");
    removeDirectory(join(HOME, "Library", "Caches", "agens"), "Electron cache");
    removeDirectory(join(HOME, "Library", "Logs", "agens"), "Electron logs");
    return;
  }
  if (IS_WINDOWS) {
    removeDirectory(join(process.env.APPDATA?.trim() || join(HOME, "AppData", "Roaming"), "agens"), "Electron app state");
    removeDirectory(join(localAppData(), "agens"), "app data");
  }
}

// ---------------------------------------------------------------------------
// caches, runtime, logs
// ---------------------------------------------------------------------------

function removeRuntimeAndCaches(home) {
  const resolved = resolve(home);
  const unsafe = resolved === resolve(HOME)
    || resolved === resolve("/")
    || (IS_WINDOWS && /^[A-Za-z]:[\\/]?$/.test(resolved));
  if (unsafe) {
    note(`refusing to delete caches from ${home}: pass --home with the agens data directory`);
  } else {
    removeDirectory(join(home, "cache"), "cache");
    removeDirectory(join(home, "runtime"), "runtime state");
    removeDirectory(join(home, "logs"), "logs");
    removeFile(join(home, "sessions.json"), "session state");
    const skills = join(home, "skills");
    removeAgensSkill(join(skills, "agens"), "reference skill copy");
    removeEmptyDirectory(skills);
  }
  removeAppState(home);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function main() {
  parseArgs(process.argv.slice(2));
  const home = resolveHome();

  say(`agens uninstaller — ${hostPlatform()} (${process.arch})`);
  process.stdout.write(`   data directory: ${home}\n`);
  if (options.dryRun) process.stdout.write(`   ${dim("dry run: nothing will be changed")}\n`);

  say("1/6  Background engine");
  removeService();

  say("2/6  Desktop app and shortcuts");
  removeDesktopApp();

  say("3/6  CLI and PATH");
  removeCli(home);

  say("4/6  MCP servers and skills");
  removeMcpEntries();

  say("5/6  Caches and runtime state");
  removeRuntimeAndCaches(home);

  say("6/6  Summary");
  if (options.dryRun) {
    process.stdout.write(`\n${bold("Dry run complete — nothing was changed.")}\n`);
    process.stdout.write(`Would remove ${planned} item(s).\n`);
  } else {
    process.stdout.write(`\n${bold("agens was uninstalled.")}\n`);
    process.stdout.write(`Removed ${removed} item(s).\n`);
  }
  if (failures.length) process.stdout.write(`Could not remove: ${failures.length}. See the warnings above.\n`);
  process.stdout.write(`\n${bold("Kept")}\n`);
  process.stdout.write(`  environments and workspaces: ${join(home, "envs")}\n`);
  process.stdout.write(`  projects: ${join(home, "projects")}\n`);
  process.stdout.write(`  catalog, config, MCP credentials, marketplace: ${home}\n`);
  process.stdout.write(`  recorded data location: ${bootstrapFile()}\n`);
  process.stdout.write(`\n${bold("Not touched")}\n`);
  process.stdout.write("  Docker containers, images, and volumes\n");
  process.stdout.write("  Node, Docker, Git, and other software\n");
  if (existsSync(join(CHECKOUT, "package.json"))) process.stdout.write(`  source checkout: ${CHECKOUT}\n`);
  process.stdout.write("\nRe-run with --dry-run to preview. To remove your kept data, delete the directory above yourself.\n");
  if (failures.length) process.exitCode = 1;
}

main();
