import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function run(command, args) {
  return spawnSync(command, args, { encoding: "utf8", timeout: 30_000, windowsHide: true });
}

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function makeIcon(repo, resources, dryRun, plan) {
  const source = join(repo, "electron", "icon.png");
  const target = join(resources, "agens.icns");
  if (!existsSync(source)) return false;
  if (dryRun) {
    plan(`generate the app icon at ${target}`);
    return true;
  }
  if (!existsSync("/usr/bin/sips") || !existsSync("/usr/bin/iconutil")) return false;
  const iconset = join(resources, "agens.iconset");
  rmSync(iconset, { recursive: true, force: true });
  mkdirSync(iconset, { recursive: true });
  const sizes = [
    [16, "icon_16x16.png"],
    [32, "icon_16x16@2x.png"],
    [32, "icon_32x32.png"],
    [64, "icon_32x32@2x.png"],
    [128, "icon_128x128.png"],
    [256, "icon_128x128@2x.png"],
    [256, "icon_256x256.png"],
    [512, "icon_256x256@2x.png"],
    [512, "icon_512x512.png"],
    [1024, "icon_512x512@2x.png"],
  ];
  for (const [size, name] of sizes) {
    const resized = run("/usr/bin/sips", ["-z", String(size), String(size), source, "--out", join(iconset, name)]);
    if (resized.status !== 0) return false;
  }
  const converted = run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", target]);
  rmSync(iconset, { recursive: true, force: true });
  return converted.status === 0;
}

export function registerApp(context) {
  const { repo, dryRun, plan, log, shortcut } = context;
  const appPath = join(homedir(), "Applications", "agens.app");
  const contents = join(appPath, "Contents");
  const macos = join(contents, "MacOS");
  const resources = join(contents, "Resources");
  const executable = join(macos, "agens");
  const desktopLink = join(homedir(), "Desktop", "agens.app");
  const shortcuts = [appPath];

  if (dryRun) {
    plan(`create the app bundle at ${appPath}`);
    if (shortcut) plan(`create a desktop alias at ${desktopLink}`);
    return { appPath, shortcuts: shortcut ? [appPath, desktopLink] : shortcuts };
  }

  rmSync(appPath, { recursive: true, force: true });
  mkdirSync(macos, { recursive: true });
  mkdirSync(resources, { recursive: true });

  const launcher = `#!/bin/sh\nexec "${context.nodePath}" "${context.entry}" ui "$@"\n`;
  writeFileSync(executable, launcher);
  chmodSync(executable, 0o755);

  const version = (() => {
    try {
      return JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version ?? "0.1.0";
    } catch {
      return "0.1.0";
    }
  })();

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>agens</string>
  <key>CFBundleDisplayName</key><string>agens</string>
  <key>CFBundleIdentifier</key><string>dev.agens.runtime</string>
  <key>CFBundleVersion</key><string>${xmlEscape(version)}</string>
  <key>CFBundleShortVersionString</key><string>${xmlEscape(version)}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>agens</string>
  <key>CFBundleIconFile</key><string>agens</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
  writeFileSync(join(contents, "Info.plist"), plist);
  makeIcon(repo, resources, dryRun, plan);
  log(`app bundle ${appPath}`);

  const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
  if (existsSync(lsregister)) run(lsregister, ["-f", appPath]);

  if (shortcut && !existsSync(desktopLink)) {
    try {
      symlinkSync(appPath, desktopLink);
      log(`desktop alias ${desktopLink}`);
      shortcuts.push(desktopLink);
    } catch {
      // A desktop folder that does not exist or an existing file is fine.
    }
  }

  return { appPath, shortcuts };
}
