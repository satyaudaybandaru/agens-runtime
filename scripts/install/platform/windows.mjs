import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

function powerShellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function windowsFolder(name) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", `[Environment]::GetFolderPath('${name}')`], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  return result.stdout?.trim() || "";
}

function makeShortcut(path, target, args, workingDirectory, icon) {
  const script = [
    "$ws = New-Object -ComObject WScript.Shell",
    `$s = $ws.CreateShortcut(${powerShellLiteral(path)})`,
    `$s.TargetPath = ${powerShellLiteral(target)}`,
    `$s.Arguments = ${powerShellLiteral(args)}`,
    `$s.WorkingDirectory = ${powerShellLiteral(workingDirectory)}`,
    icon ? `$s.IconLocation = ${powerShellLiteral(`${icon},0`)}` : "",
    "$s.Description = 'agens - Runtime Environments'",
    "$s.Save()",
  ].filter(Boolean).join("; ");
  return spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  }).status === 0;
}

export function registerApp(context) {
  const { repo, dryRun, plan, log, shortcut } = context;
  const electron = join(repo, "node_modules", "electron", "dist", "electron.exe");
  const appIcon = join(repo, "electron", "icon.ico");
  const icon = existsSync(appIcon) ? appIcon : existsSync(electron) ? electron : "";
  const target = existsSync(electron) ? electron : context.nodePath;
  const args = existsSync(electron)
    ? `"${join(repo, "electron", "main.mjs")}"`
    : `"${context.entry}" ui`;
  const desktop = windowsFolder("Desktop");
  const programs = windowsFolder("Programs");
  const desktopShortcut = join(desktop || context.home, "agens.lnk");
  const startMenuShortcut = join(programs || context.home, "agens.lnk");
  const shortcuts = [startMenuShortcut];

  if (dryRun) {
    plan(`create the Start Menu shortcut at ${startMenuShortcut}`);
    if (shortcut) plan(`create a desktop shortcut at ${desktopShortcut}`);
    return { appPath: startMenuShortcut, shortcuts: shortcut ? [startMenuShortcut, desktopShortcut] : shortcuts };
  }

  if (makeShortcut(startMenuShortcut, target, args, repo, icon)) {
    log(`Start Menu shortcut ${startMenuShortcut}`);
  } else {
    log(`could not create the Start Menu shortcut ${startMenuShortcut}`);
  }
  if (shortcut && makeShortcut(desktopShortcut, target, args, repo, icon)) {
    log(`desktop shortcut ${desktopShortcut}`);
    shortcuts.push(desktopShortcut);
  } else if (shortcut) {
    log(`could not create the desktop shortcut ${desktopShortcut}`);
  }
  return { appPath: startMenuShortcut, shortcuts };
}
