#!/usr/bin/env node
// Uninstaller checks in a temporary HOME: it removes registrations and caches,
// keeps environment data, leaves other MCP servers alone, and never calls
// Docker. A dry run must change nothing.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const uninstaller = join(root, "scripts", "uninstall", "uninstall.mjs");
const work = mkdtempSync(join(tmpdir(), "agens-uninstaller-test-"));
let failures = 0;

function check(name, condition, detail = "") {
  if (condition) {
    process.stdout.write(`  ok — ${name}\n`);
  } else {
    failures += 1;
    process.stdout.write(`  FAIL — ${name}${detail ? `: ${detail}` : ""}\n`);
  }
}

function write(file, content, mode) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, mode ? { mode } : undefined);
}

function setup(base) {
  const home = join(base, "home");
  const data = join(base, "data");
  const bin = join(base, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(bin, { recursive: true });

  // Fake commands: npm and systemctl record calls; docker must never be called.
  write(join(bin, "npm"), '#!/bin/sh\ntouch "$HOME/npm-called"\nexit 0\n', 0o755);
  write(join(bin, "systemctl"), '#!/bin/sh\ntouch "$HOME/systemctl-called"\nexit 0\n', 0o755);
  write(join(bin, "docker"), '#!/bin/sh\ntouch "$HOME/docker-called"\nexit 1\n', 0o755);

  write(join(home, ".local", "bin", "agens"), `#!/bin/sh\nexec "/usr/bin/node" "${root}/bin/agens.mjs" "$@"\n`, 0o755);
  write(join(home, ".local", "bin", "agens-ui"), `#!/bin/sh\nexec "/usr/bin/node" "${root}/bin/agens.mjs" "ui" "$@"\n`, 0o755);
  write(join(home, ".local", "share", "applications", "agens.desktop"), "[Desktop Entry]\nName=agens\nExec=/tmp/agens-ui\n");
  write(join(home, "Desktop", "agens.desktop"), "[Desktop Entry]\nName=agens\nExec=/tmp/agens-ui\n");
  write(join(home, ".local", "share", "icons", "hicolor", "256x256", "apps", "agens.png"), "png");
  write(join(home, ".config", "systemd", "user", "agens-ui.service"), "[Unit]\nDescription=agens\n");
  write(join(home, ".config", "agens", "location.json"), '{"version":1,"home":"/tmp/agens-data","updatedAt":1}\n');
  write(join(home, ".config", "agens", "Cache", "x"), "cache");
  write(join(home, ".cache", "agens", "x"), "cache");

  write(join(home, ".bashrc"), [
    "export KEEP=1",
    "# agens: added by installer",
    'export PATH="/tmp/agens-bin:$PATH"',
    "# agens: registry",
    'export AGENS_REGISTRY_FILE="/tmp/agens-data/.agens-registry.json"',
    "export AFTER=1",
    "",
  ].join("\n"));

  write(join(home, ".config", "opencode", "opencode.json"), `${JSON.stringify({
    theme: "dark",
    mcp: {
      agens: { type: "local", command: ["agens", "mcp"], enabled: true },
      other: { type: "local", command: ["other", "mcp"], enabled: true },
    },
  }, null, 2)}\n`);
  write(join(home, ".codex", "config.toml"), [
    "[mcp_servers.agens]",
    'command = "agens"',
    "",
    "[mcp_servers.other]",
    'command = "other"',
    "",
  ].join("\n"));
  write(join(home, ".claude.json"), `${JSON.stringify({
    keep: true,
    mcpServers: {
      agens: { command: "agens", args: ["mcp"] },
      other: { command: "other", args: ["mcp"] },
    },
  }, null, 2)}\n`);

  write(join(home, ".claude", "skills", "agens", "SKILL.md"), "---\nname: agens\n---\n");
  write(join(home, ".config", "opencode", "skills", "agens", "SKILL.md"), "---\nname: agens\n---\n");
  write(join(home, ".config", "opencode", "skills", "other", "SKILL.md"), "---\nname: other\n---\n");

  write(join(data, "envs", "myenv", "workspace", "keep.txt"), "persistent data");
  write(join(data, "projects", "myenv", ".state", "demo.json"), '{"stage":"build"}\n');
  write(join(data, "catalog.json"), '{"version":1,"environments":{"myenv":{}}}\n');
  write(join(data, "config.json"), '{"idleTimeoutMinutes":30}\n');
  write(join(data, "mcps.json"), '{"servers":{}}\n');
  write(join(data, ".agens-registry.json"), '{"version":1,"environments":[]}\n');
  write(join(data, "sessions.json"), '{"version":1,"sessions":{}}\n');
  write(join(data, "cache", "updates", "x.json"), "{}");
  write(join(data, "runtime", "ui-manager.json"), '{"version":1,"port":7788}\n');
  write(join(data, "logs", "activity", "x.jsonl"), "{}\n");
  write(join(data, "skills", "agens", "SKILL.md"), "---\nname: agens\n---\n");
  write(join(data, "skills", "other", "SKILL.md"), "---\nname: other\n---\n");

  return { home, data, bin };
}

function runUninstaller(fixture, args) {
  return spawnSync(process.execPath, [uninstaller, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      HOME: fixture.home,
      XDG_CONFIG_HOME: join(fixture.home, ".config"),
      AGENS_HOME: fixture.data,
      SHELL: "/bin/bash",
      PATH: `${fixture.bin}:${process.env.PATH}`,
    },
  });
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

process.stdout.write("uninstaller test\n");

// 1. dry run changes nothing and never calls npm or Docker.
{
  const fixture = setup(join(work, "dry"));
  const run = runUninstaller(fixture, ["--dry-run"]);
  check("dry run exits 0", run.status === 0, run.stderr || run.stdout);
  check("dry run reports the plan", /Dry run complete/.test(run.stdout));
  check("dry run keeps the service unit", existsSync(join(fixture.home, ".config", "systemd", "user", "agens-ui.service")));
  check("dry run keeps the MCP entry", "agens" in readJson(join(fixture.home, ".config", "opencode", "opencode.json")).mcp);
  check("dry run keeps caches", existsSync(join(fixture.data, "cache", "updates", "x.json")));
  check("dry run keeps Electron cache", existsSync(join(fixture.home, ".config", "agens", "Cache")));
  check("dry run does not call npm", !existsSync(join(fixture.home, "npm-called")));
  check("dry run does not call Docker", !existsSync(join(fixture.home, "docker-called")));
}

// 2. a real run removes registrations and caches, keeps user data.
{
  const fixture = setup(join(work, "real"));
  const run = runUninstaller(fixture, []);
  check("uninstall exits 0", run.status === 0, run.stderr || run.stdout);
  check("npm link removal was attempted", existsSync(join(fixture.home, "npm-called")));
  check("Docker was never called", !existsSync(join(fixture.home, "docker-called")));

  check("CLI wrapper removed", !existsSync(join(fixture.home, ".local", "bin", "agens")));
  check("desktop launcher removed", !existsSync(join(fixture.home, ".local", "bin", "agens-ui")));
  check("application entry removed", !existsSync(join(fixture.home, ".local", "share", "applications", "agens.desktop")));
  check("desktop shortcut removed", !existsSync(join(fixture.home, "Desktop", "agens.desktop")));
  check("app icon removed", !existsSync(join(fixture.home, ".local", "share", "icons", "hicolor", "256x256", "apps", "agens.png")));
  check("service unit removed", !existsSync(join(fixture.home, ".config", "systemd", "user", "agens-ui.service")));
  check("Electron cache removed", !existsSync(join(fixture.home, ".config", "agens", "Cache")) && !existsSync(join(fixture.home, ".cache", "agens")));
  check("recorded data location kept", existsSync(join(fixture.home, ".config", "agens", "location.json")));

  const bashrc = readFileSync(join(fixture.home, ".bashrc"), "utf8");
  check("PATH block removed", !bashrc.includes("# agens:"));
  check("unrelated shell lines kept", bashrc.includes("export KEEP=1") && bashrc.includes("export AFTER=1"));

  const opencode = readJson(join(fixture.home, ".config", "opencode", "opencode.json"));
  check("OpenCode agens server removed", !("agens" in opencode.mcp));
  check("OpenCode other server kept", "other" in opencode.mcp);
  check("OpenCode settings kept", opencode.theme === "dark");

  const codex = readFileSync(join(fixture.home, ".codex", "config.toml"), "utf8");
  check("Codex agens server removed", !codex.includes("[mcp_servers.agens]"));
  check("Codex other server kept", codex.includes("[mcp_servers.other]"));

  const claude = readJson(join(fixture.home, ".claude.json"));
  check("Claude agens server removed", !("agens" in claude.mcpServers));
  check("Claude other server kept", "other" in claude.mcpServers);
  check("Claude settings kept", claude.keep === true);

  check("Claude agens skill removed", !existsSync(join(fixture.home, ".claude", "skills", "agens")));
  check("OpenCode agens skill removed", !existsSync(join(fixture.home, ".config", "opencode", "skills", "agens")));
  check("other agent skill kept", existsSync(join(fixture.home, ".config", "opencode", "skills", "other", "SKILL.md")));

  check("cache removed", !existsSync(join(fixture.data, "cache")));
  check("runtime removed", !existsSync(join(fixture.data, "runtime")));
  check("logs removed", !existsSync(join(fixture.data, "logs")));
  check("session state removed", !existsSync(join(fixture.data, "sessions.json")));
  check("reference skill removed", !existsSync(join(fixture.data, "skills", "agens")));
  check("other home skill kept", existsSync(join(fixture.data, "skills", "other", "SKILL.md")));

  check("environment workspace kept", existsSync(join(fixture.data, "envs", "myenv", "workspace", "keep.txt")));
  check("project state kept", existsSync(join(fixture.data, "projects", "myenv", ".state", "demo.json")));
  check("catalog kept", existsSync(join(fixture.data, "catalog.json")));
  check("config kept", existsSync(join(fixture.data, "config.json")));
  check("MCP credentials kept", existsSync(join(fixture.data, "mcps.json")));
  check("marketplace index kept", existsSync(join(fixture.data, ".agens-registry.json")));

  check("report says Docker was not touched", /Docker containers, images, and volumes/.test(run.stdout));
  check("report says data was kept", /Kept/.test(run.stdout));
}

// 3. a second run is safe and keeps the data.
{
  const fixture = setup(join(work, "twice"));
  runUninstaller(fixture, []);
  const second = runUninstaller(fixture, []);
  check("second run exits 0", second.status === 0, second.stderr || second.stdout);
  check("second run keeps the workspace", existsSync(join(fixture.data, "envs", "myenv", "workspace", "keep.txt")));
  check("second run still does not call Docker", !existsSync(join(fixture.home, "docker-called")));
}

// 3b. a wrong --home pointing at the user home must not delete arbitrary folders.
{
  const fixture = setup(join(work, "guard"));
  write(join(fixture.home, "logs", "keep.txt"), "do not delete");
  const run = spawnSync(process.execPath, [uninstaller, "--home", fixture.home], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      HOME: fixture.home,
      XDG_CONFIG_HOME: join(fixture.home, ".config"),
      AGENS_HOME: fixture.data,
      SHELL: "/bin/bash",
      PATH: `${fixture.bin}:${process.env.PATH}`,
    },
  });
  check("wrong home exits 0", run.status === 0, run.stderr || run.stdout);
  check("wrong home keeps unrelated files", existsSync(join(fixture.home, "logs", "keep.txt")));
  check("wrong home warns about the cache sweep", /refusing to delete caches/.test(run.stdout));
}

// 4. scripts parse.
{
  const checked = spawnSync("bash", ["-n", join(root, "scripts", "uninstall", "uninstall.sh")], { encoding: "utf8" });
  check("uninstall.sh parses", checked.status === 0, checked.stderr);
  const parsed = spawnSync(process.execPath, ["--check", uninstaller], { encoding: "utf8" });
  check("uninstall.mjs parses", parsed.status === 0, parsed.stderr);
  const help = spawnSync(process.execPath, [uninstaller, "--help"], { encoding: "utf8" });
  check("uninstaller help works", help.status === 0 && /Kept:/.test(help.stdout));
}

rmSync(work, { recursive: true, force: true });
if (failures) {
  process.stdout.write(`\n${failures} uninstaller check(s) failed\n`);
  process.exit(1);
}
process.stdout.write("\nall uninstaller checks passed\n");
