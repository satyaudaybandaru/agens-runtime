#!/usr/bin/env node
// Installer checks that do not touch the real machine: a dry run must change
// nothing, a missing dependency must be reported with every other missing item,
// and the shell launcher must parse.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const installer = join(root, "scripts", "install", "install.mjs");
const launcher = join(root, "scripts", "install", "install.sh");
const work = mkdtempSync(join(tmpdir(), "agens-installer-test-"));
let failures = 0;

function check(name, condition, detail = "") {
  if (condition) {
    process.stdout.write(`  ok — ${name}\n`);
  } else {
    failures += 1;
    process.stdout.write(`  FAIL — ${name}${detail ? `: ${detail}` : ""}\n`);
  }
}

function runInstaller(args, env = {}) {
  return spawnSync(process.execPath, [installer, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...env },
  });
}

process.stdout.write("installer test\n");

// 1. dry run: full plan, no writes.
{
  const home = join(work, "dry-home");
  const run = runInstaller(["--all", "--dry-run", "--home", home, "--no-shortcuts"], {
    HOME: join(work, "dry-user"),
    XDG_CONFIG_HOME: join(work, "dry-config"),
    AGENS_HOME: "",
  });
  check("dry run exits 0", run.status === 0, run.stderr || run.stdout);
  check("dry run reports the plan", /Dry run complete/.test(run.stdout));
  check("dry run mentions the background engine", /background UI engine/.test(run.stdout));
  check("dry run changes nothing", !existsSync(home));
}

// 2. CLI-only dry run does not register the desktop app.
{
  const run = runInstaller(["--cli", "--dry-run", "--home", join(work, "cli-home")], {
    HOME: join(work, "cli-user"),
    XDG_CONFIG_HOME: join(work, "cli-config"),
    AGENS_HOME: "",
  });
  check("CLI dry run exits 0", run.status === 0, run.stderr || run.stdout);
  check("CLI dry run skips the desktop app", /CLI mode: no desktop app/.test(run.stdout));
  check("CLI dry run still plans the engine", /background UI engine/.test(run.stdout));
}

// 3. empty PATH: every missing dependency is collected, not just the first.
{
  const run = runInstaller(["--dry-run", "--home", join(work, "missing-home")], {
    PATH: join(work, "empty-path"),
    HOME: join(work, "missing-user"),
    XDG_CONFIG_HOME: join(work, "missing-config"),
  });
  check("missing dependencies exit 1", run.status === 1);
  check("npm is listed", /1\. npm/.test(run.stderr) || /npm/.test(run.stderr));
  check("Docker or Podman is listed", /Docker or Podman/.test(run.stderr));
  check("the installer says nothing was changed", /Nothing was changed/.test(run.stderr));
}

// 3b. a standalone copy (no checkout above it) also needs Git, and stops before cloning.
{
  const standalone = join(work, "standalone", "scripts", "install");
  cpSync(join(root, "scripts", "install"), standalone, { recursive: true });
  const target = join(work, "remote-user", "agens");
  const run = spawnSync(process.execPath, [join(standalone, "install.mjs"), "--dry-run", "--repo", "https://example.com/agens.git", "--into", target], {
    cwd: join(work, "standalone"),
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      PATH: join(work, "empty-path"),
      HOME: join(work, "remote-user"),
      XDG_CONFIG_HOME: join(work, "remote-config"),
    },
  });
  check("remote install exits 1 without dependencies", run.status === 1);
  check("Git is listed too", /Git/.test(run.stderr));
  check("nothing was cloned", !existsSync(target));
}

// 4. launcher and module parse.
{
  const checked = spawnSync("bash", ["-n", launcher], { encoding: "utf8" });
  check("install.sh parses", checked.status === 0, checked.stderr);
  for (const file of ["install.mjs", "platform/linux.mjs", "platform/macos.mjs", "platform/windows.mjs"]) {
    const parsed = spawnSync(process.execPath, ["--check", join(root, "scripts", "install", file)], { encoding: "utf8" });
    check(`${file} parses`, parsed.status === 0, parsed.stderr);
  }
}

rmSync(work, { recursive: true, force: true });
if (failures) {
  process.stdout.write(`\n${failures} installer check(s) failed\n`);
  process.exit(1);
}
process.stdout.write("\nall installer checks passed\n");
