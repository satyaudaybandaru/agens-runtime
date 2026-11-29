#!/usr/bin/env node
// Windows-specific checks that can run on any host: the PowerShell launcher
// has the expected switches, the app icon is a real ICO, and the shortcut
// builder targets Electron with the branded icon.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "agens-windows-test-"));
let failures = 0;

function check(name, condition, detail = "") {
  if (condition) process.stdout.write(`  ok — ${name}\n`);
  else {
    failures += 1;
    process.stdout.write(`  FAIL — ${name}${detail ? `: ${detail}` : ""}\n`);
  }
}

function write(file, content, mode) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, mode ? { mode } : undefined);
}

process.stdout.write("windows installer test\n");

// 1. The PowerShell launchers contain the supported modes and no elevation path.
{
  const installPs = readFileSync(join(root, "scripts", "install", "install.ps1"), "utf8");
  const uninstallPs = readFileSync(join(root, "scripts", "uninstall", "uninstall.ps1"), "utf8");
  check("install.ps1 has -All and -Cli", /\$All/.test(installPs) && /\$Cli/.test(installPs));
  check("install.ps1 has -NoLaunch", /\$NoLaunch/.test(installPs) && /--no-launch/.test(installPs));
  check("install.ps1 calls the shared core", /install\.mjs/.test(installPs) && /@CoreArgs/.test(installPs));
  check("install.ps1 warns about elevation", /IsInRole/.test(installPs) && /Administrator/.test(installPs));
  check("uninstall.ps1 calls the shared core", /uninstall\.mjs/.test(uninstallPs) && /@CoreArgs/.test(uninstallPs));
  check("uninstall.ps1 warns about elevation", /IsInRole/.test(uninstallPs) && /Administrator/.test(uninstallPs));
}

// 2. The background engine has a no-admin Startup-folder fallback.
{
  const uiManager = readFileSync(join(root, "src", "runtime", "ui-manager.ts"), "utf8");
  check("engine falls back to the Startup folder", /Startup.*agens-ui\.vbs/.test(uiManager));
  check("Startup fallback is explicitly non-admin", /no administrator rights are required/.test(uiManager));
  check("VBS environment block uses a safe assignment", /Set env = shell\.Environment\("PROCESS"\)/.test(uiManager));
}

// 3. The Windows icon is a real ICO with a PNG payload.
{
  const ico = readFileSync(join(root, "electron", "icon.ico"));
  check("electron/icon.ico exists", ico.length > 1000);
  check("icon has an ICO header", ico.readUInt16LE(0) === 0 && ico.readUInt16LE(2) === 1 && ico.readUInt16LE(4) >= 1);
}

// 4. Shortcut generation targets Electron and the branded icon.
{
  const repo = join(work, "repo");
  const home = join(work, "home");
  const bin = join(work, "bin");
  const desktop = join(work, "Desktop");
  const programs = join(work, "Programs");
  const log = join(work, "powershell.log");
  mkdirSync(repo, { recursive: true });
  write(join(repo, "electron", "icon.ico"), "ico");
  write(join(repo, "electron", "main.mjs"), "// app");
  write(join(repo, "node_modules", "electron", "dist", "electron.exe"), "exe");
  write(join(repo, "bin", "agens.mjs"), "// cli");
  mkdirSync(desktop, { recursive: true });
  mkdirSync(programs, { recursive: true });
  write(join(bin, "powershell.exe"), `#!/bin/sh
case "$*" in
  *"GetFolderPath('Desktop')"*) echo "${desktop}" ;;
  *"GetFolderPath('Programs')"*) echo "${programs}" ;;
  *) printf '%s\\n' "$*" >> "${log}" ;;
esac
exit 0
`, 0o755);

  process.env.PATH = `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`;
  const { registerApp } = await import(pathToFileURL(join(root, "scripts", "install", "platform", "windows.mjs")).href);
  const result = registerApp({
    repo,
    home,
    nodePath: process.execPath,
    entry: join(repo, "bin", "agens.mjs"),
    uiLauncher: "",
    dryRun: false,
    log: () => undefined,
    plan: () => undefined,
    shortcut: true,
  });

  const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
  check("Start Menu shortcut planned", result.appPath === join(programs, "agens.lnk"), result.appPath);
  check("desktop shortcut planned", result.shortcuts.includes(join(desktop, "agens.lnk")));
  check("shortcut target is electron.exe", calls.includes("electron.exe"));
  check("shortcut argument is main.mjs", calls.includes("electron") && calls.includes("main.mjs"));
  check("shortcut uses the branded icon", calls.includes("icon.ico"));
}

// 5. The Windows module parses.
{
  const parsed = spawnSync(process.execPath, ["--check", join(root, "scripts", "install", "platform", "windows.mjs")], { encoding: "utf8" });
  check("platform/windows.mjs parses", parsed.status === 0, parsed.stderr);
}

rmSync(work, { recursive: true, force: true });
if (failures) {
  process.stdout.write(`\n${failures} windows check(s) failed\n`);
  process.exit(1);
}
process.stdout.write("\nall windows installer checks passed\n");
