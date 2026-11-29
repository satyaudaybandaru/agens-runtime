import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function desktopDirectory() {
  const fallback = join(homedir(), "Desktop");
  try {
    const file = join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "user-dirs.dirs");
    const text = readFileSync(file, "utf8");
    const match = /^XDG_DESKTOP_DIR="(.+)"$/m.exec(text);
    if (!match) return fallback;
    return match[1].replace(/^\$HOME/, homedir()).replace(/^\$\{HOME\}/, homedir());
  } catch {
    return fallback;
  }
}

function run(command, args) {
  spawnSync(command, args, { stdio: "ignore", windowsHide: true, timeout: 20_000 });
}

export function registerApp(context) {
  const { repo, dryRun, plan, log, shortcut } = context;
  const launcher = context.uiLauncher || join(homedir(), ".local", "bin", "agens-ui");
  const iconSource = join(repo, "electron", "icon.png");
  const iconDirectory = join(homedir(), ".local", "share", "icons", "hicolor", "256x256", "apps");
  const largeIconDirectory = join(homedir(), ".local", "share", "icons", "hicolor", "512x512", "apps");
  const pixmapDirectory = join(homedir(), ".local", "share", "pixmaps");
  const iconPath = join(iconDirectory, "agens.png");
  const largeIconPath = join(largeIconDirectory, "agens.png");
  const pixmapPath = join(pixmapDirectory, "agens.png");
  const applications = join(homedir(), ".local", "share", "applications");
  const desktopFile = join(applications, "agens.desktop");
  const desktopShortcut = join(desktopDirectory(), "agens.desktop");
  const shortcuts = [];

  if (dryRun) {
    plan(`install the app icon at ${iconPath}`);
    plan(`register the application entry at ${desktopFile}`);
    if (shortcut) plan(`create a desktop shortcut at ${desktopShortcut}`);
    return { appPath: desktopFile, iconPath, shortcuts: shortcut ? [desktopShortcut] : [] };
  }

  for (const directory of [iconDirectory, largeIconDirectory, pixmapDirectory]) mkdirSync(directory, { recursive: true });
  if (existsSync(iconSource)) {
    for (const target of [iconPath, largeIconPath, pixmapPath]) copyFileSync(iconSource, target);
    log(`app icon ${iconPath}`);
  } else {
    log(`app icon source was missing (${iconSource})`);
  }
  mkdirSync(applications, { recursive: true });

  const entry = [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=agens",
    "GenericName=Runtime Environments",
    "Comment=Run and manage containerized environments for AI agents",
    `Exec="${launcher}"`,
    `Icon=${iconPath}`,
    "Terminal=false",
    "Categories=Development;",
    "StartupNotify=true",
    "StartupWMClass=agens",
    "",
  ].join("\n");
  writeFileSync(desktopFile, entry);
  chmodSync(desktopFile, 0o755);
  log(`application entry ${desktopFile}`);
  shortcuts.push(desktopFile);

  if (shortcut) {
    const directory = dirname(desktopShortcut);
    mkdirSync(directory, { recursive: true });
    writeFileSync(desktopShortcut, entry);
    chmodSync(desktopShortcut, 0o755);
    log(`desktop shortcut ${desktopShortcut}`);
    shortcuts.push(desktopShortcut);
    run("gio", ["set", desktopShortcut, "metadata::trusted", "true"]);
  }

  run("gtk-update-icon-cache", ["-f", "-t", join(homedir(), ".local", "share", "icons", "hicolor")]);
  run("update-desktop-database", [applications]);
  return { appPath: desktopFile, iconPath, shortcuts };
}
