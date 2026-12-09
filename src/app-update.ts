import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";

import { readJson, writeJson, type AgensPaths } from "./config.js";
import { packageRoot } from "./platform.js";
import { cloneRepository, remoteCommitOf } from "./remote.js";
import { commandExists, runCommand } from "./util/command.js";

/** Official source of the agens application itself. */
export const APP_UPDATE_REPO = "https://github.com/satyaudaybandaru/agens-runtime.git";

/** How long a checked commit stays usable before the UI asks again. */
export const APP_UPDATE_TTL_MS = 10 * 60 * 1000;

/** A full, unmistakably fake commit used by `--fake available` previews. */
const FAKE_COMMIT = "9f3c2a1e8b7d6c5f4a3b2c1d0e9f8a7b6c5d4e3f";

export interface AppBuildInfo {
  version: string;
  commit?: string;
  shortCommit?: string;
  branch?: string;
  builtAt?: number;
  repoUrl: string;
  /** The checkout this build runs from, or the folder a fresh install would use. */
  directory: string;
  /** True when the build commit was stamped by the build, not guessed from git. */
  stamped: boolean;
}

export interface AppUpdateCheck {
  checkedAt: number;
  available: boolean;
  checkable: boolean;
  currentVersion: string;
  currentCommit?: string;
  remoteCommit?: string;
  remoteVersion?: string;
  note?: string;
  error?: string;
  /** Set by `--fake` so every surface can say that nothing was contacted. */
  fake?: boolean;
}

export interface AppUpdateSettings {
  repoUrl: string;
  ref?: string;
  directory: string;
}

export interface AppUpdateJobLine {
  at: number;
  message: string;
}

export type AppUpdateJobPhase = "preparing" | "pulling" | "installing" | "done" | "error";

export interface AppUpdateJob {
  id: string;
  phase: AppUpdateJobPhase;
  message: string;
  startedAt: number;
  updatedAt: number;
  fromCommit?: string;
  toCommit?: string;
  fromVersion: string;
  toVersion: string;
  requiresRestart: boolean;
  fake: boolean;
  lines: AppUpdateJobLine[];
  error?: string;
  /** The update needs agens closed and `agens app-update` run from a terminal. */
  manual?: boolean;
}

export interface AppUpdateStatus {
  current: AppBuildInfo;
  check: AppUpdateCheck | null;
  dismissed: boolean;
  dismissedCommit?: string;
  settings: AppUpdateSettings;
  activeJob?: AppUpdateJob | null;
}

interface AppUpdateFile {
  version: 1;
  settings?: Partial<AppUpdateSettings>;
  lastCheck?: AppUpdateCheck;
  dismissedCommit?: string;
  lastApplied?: { at: number; commit: string; version: string };
}

function stateFile(paths: AgensPaths): string {
  return join(paths.home, "runtime", "app-update.json");
}

function readState(paths: AgensPaths): AppUpdateFile {
  const raw = readJson<Partial<AppUpdateFile>>(stateFile(paths), {});
  return {
    version: 1,
    ...(raw.settings && typeof raw.settings === "object" ? { settings: raw.settings } : {}),
    ...(raw.lastCheck && typeof raw.lastCheck === "object" ? { lastCheck: raw.lastCheck } : {}),
    ...(typeof raw.dismissedCommit === "string" && raw.dismissedCommit ? { dismissedCommit: raw.dismissedCommit } : {}),
    ...(raw.lastApplied && typeof raw.lastApplied === "object" ? { lastApplied: raw.lastApplied } : {}),
  };
}

function saveState(paths: AgensPaths, state: AppUpdateFile): void {
  mkdirSync(dirname(stateFile(paths)), { recursive: true, mode: 0o700 });
  writeJson(stateFile(paths), state);
}

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function gitHead(directory: string): string | undefined {
  try {
    return execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function gitBranch(directory: string): string | undefined {
  try {
    const branch = execFileSync("git", ["-C", directory, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
    return branch && branch !== "HEAD" ? branch : undefined;
  } catch {
    return undefined;
  }
}

function normalizeRepoUrl(value: string | undefined): string {
  if (!value?.trim()) return APP_UPDATE_REPO;
  return value.trim().replace(/^git\+/, "").replace(/^github:/, "https://github.com/");
}

/** The checkout the running process belongs to, when this is a source install. */
function detectedCheckout(): string | undefined {
  const root = packageRoot();
  return existsSync(join(root, ".git")) ? root : undefined;
}

/**
 * Where an update should land. A source checkout keeps updating itself. A
 * copied/installed build without `.git` falls back to `~/agens`, which is the
 * same place `scripts/install/install.mjs --repo` clones to.
 */
export function defaultInstallDirectory(): string {
  return detectedCheckout() ?? join(homedir(), "agens");
}

function installedDirectory(paths: AgensPaths, state = readState(paths)): string {
  const explicit = process.env.AGENS_APP_DIR?.trim();
  if (explicit) return resolve(explicit);
  if (state.settings?.directory?.trim()) return resolve(state.settings.directory);
  return defaultInstallDirectory();
}

function installedRepo(paths: AgensPaths, state = readState(paths)): string {
  return normalizeRepoUrl(process.env.AGENS_UPDATE_REPO || state.settings?.repoUrl || readBuildInfo().repoUrl);
}

function installedRef(paths: AgensPaths, state = readState(paths)): string | undefined {
  const value = process.env.AGENS_UPDATE_REF?.trim() || state.settings?.ref?.trim();
  return value || undefined;
}

let cachedBuildInfo: AppBuildInfo | undefined;

/** Reads the commit stamped into this build, with a git fallback for dev runs. */
export function readBuildInfo(): AppBuildInfo {
  if (cachedBuildInfo) return cachedBuildInfo;
  const root = packageRoot();
  const stamped = readJsonFile<{
    version?: string;
    commit?: string;
    branch?: string;
    builtAt?: number;
    repoUrl?: string;
  }>(join(root, "build-info.json"), {});
  const pkg = readJsonFile<{ version?: string; repository?: { url?: string } }>(join(root, "package.json"), {});
  const directory = (() => {
    const explicit = process.env.AGENS_APP_DIR?.trim();
    return explicit ? resolve(explicit) : defaultInstallDirectory();
  })();
  const envCommit = process.env.AGENS_APP_UPDATE_COMMIT?.trim() || process.env.AGENS_BUILD_COMMIT?.trim();
  const checkoutCommit = !stamped.commit && existsSync(join(directory, ".git")) ? gitHead(directory) : undefined;
  const commit = envCommit || stamped.commit || checkoutCommit;
  const branch = process.env.AGENS_BUILD_BRANCH?.trim() || stamped.branch
    || (existsSync(join(directory, ".git")) ? gitBranch(directory) : undefined);
  cachedBuildInfo = {
    version: stamped.version || pkg.version || "0.0.0",
    ...(commit ? { commit } : {}),
    ...(commit ? { shortCommit: commit.slice(0, 10) } : {}),
    ...(branch ? { branch } : {}),
    ...(stamped.builtAt ? { builtAt: stamped.builtAt } : {}),
    repoUrl: normalizeRepoUrl(process.env.AGENS_UPDATE_REPO || stamped.repoUrl || pkg.repository?.url),
    directory,
    stamped: Boolean(stamped.commit || envCommit),
  };
  return cachedBuildInfo;
}

function normalizeFake(value: string | undefined | boolean): "available" | "current" | undefined {
  if (value === true) return "available";
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "available" || text === "yes" || text === "1") return "available";
  if (text === "current" || text === "up-to-date" || text === "none") return "current";
  return undefined;
}

export function fakeMode(value?: string): "available" | "current" | undefined {
  return normalizeFake(value) ?? normalizeFake(process.env.AGENS_APP_UPDATE_FAKE);
}

function fakeCheck(current: AppBuildInfo, mode: "available" | "current"): AppUpdateCheck {
  const available = mode === "available";
  return {
    checkedAt: Date.now(),
    available,
    checkable: true,
    currentVersion: current.version,
    ...(current.commit ? { currentCommit: current.commit } : {}),
    ...(available ? { remoteCommit: FAKE_COMMIT, remoteVersion: nextVersion(current.version) } : {}),
    note: available
      ? "Fake trigger: the update banner is being previewed. No repository was contacted."
      : "Fake trigger: this build is reported as current.",
    fake: true,
  };
}

function nextVersion(version: string): string | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(version);
  if (!match) return undefined;
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}${match[4] ?? ""}`;
}

export interface AppUpdateCheckOptions {
  force?: boolean;
  ttlMs?: number;
  fake?: string;
  repoUrl?: string;
  ref?: string;
  log?: (line: string) => void;
}

/** Compares the commit stamped into this build with the official repository head. */
export async function checkAppUpdate(paths: AgensPaths, options: AppUpdateCheckOptions = {}): Promise<AppUpdateCheck> {
  const current = readBuildInfo();
  const state = readState(paths);
  const now = Date.now();
  const cached = state.lastCheck;
  if (!options.force && !options.fake && cached && cached.currentCommit === current.commit && now - cached.checkedAt < (options.ttlMs ?? APP_UPDATE_TTL_MS)) {
    return cached;
  }

  let check: AppUpdateCheck;
  const fake = normalizeFake(options.fake) ?? normalizeFake(process.env.AGENS_APP_UPDATE_FAKE);
  if (fake) {
    check = fakeCheck(current, fake);
  } else {
    const repoUrl = options.repoUrl?.trim() || installedRepo(paths, state);
    const ref = options.ref?.trim() || installedRef(paths, state);
    if (!(await commandExists("git"))) {
      check = {
        checkedAt: now,
        available: false,
        checkable: false,
        currentVersion: current.version,
        ...(current.commit ? { currentCommit: current.commit } : {}),
        error: "Git is required to check for agens updates. Install Git and try again.",
      };
    } else {
      const remote = await remoteCommitOf(repoUrl, ref).catch(() => undefined);
      if (!remote) {
        check = {
          checkedAt: now,
          available: false,
          checkable: false,
          currentVersion: current.version,
          ...(current.commit ? { currentCommit: current.commit } : {}),
          error: `Could not reach ${repoUrl}. Check the network, then run \`agens app-update --check --force\`.`,
        };
      } else {
        const pendingInstall = Boolean(state.lastApplied && current.commit && state.lastApplied.commit === remote && current.commit !== remote);
        const available = Boolean(current.commit && remote !== current.commit) && !pendingInstall;
        check = {
          checkedAt: now,
          available,
          checkable: true,
          currentVersion: current.version,
          ...(current.commit ? { currentCommit: current.commit } : {}),
          remoteCommit: remote,
          ...(current.version && available ? { remoteVersion: nextVersion(current.version) } : {}),
          ...(!current.commit
            ? { note: "This build has no commit stamp. Rebuild with `npm run build` so update checks can compare commits." }
            : pendingInstall
              ? { note: `Update ${remote.slice(0, 10)} is installed. Restart agens to use it.` }
              : !available
                ? { note: `Already at the newest commit (${remote.slice(0, 10)}).` }
                : {}),
        };
      }
    }
  }

  const next: AppUpdateFile = { ...state, lastCheck: check };
  if (check.available && state.dismissedCommit && state.dismissedCommit !== check.remoteCommit) {
    delete next.dismissedCommit;
  }
  saveState(paths, next);
  options.log?.(check.available ? `Update available for agens (${check.remoteCommit?.slice(0, 10)}).` : "agens is up to date.");
  return check;
}

/** Cached status for the UI, with stale checks from an older build discarded. */
export function appUpdateStatus(paths: AgensPaths, activeJob?: AppUpdateJob | null): AppUpdateStatus {
  const current = readBuildInfo();
  const state = readState(paths);
  const pendingApplied = Boolean(state.lastApplied && state.lastCheck?.currentCommit === state.lastApplied.commit);
  const check = state.lastCheck && (state.lastCheck.currentCommit === current.commit || pendingApplied)
    ? state.lastCheck
    : null;
  return {
    current,
    check,
    dismissed: Boolean(check?.available && check.remoteCommit && state.dismissedCommit === check.remoteCommit),
    ...(state.dismissedCommit ? { dismissedCommit: state.dismissedCommit } : {}),
    settings: {
      repoUrl: installedRepo(paths, state),
      ...(installedRef(paths, state) ? { ref: installedRef(paths, state) } : {}),
      directory: installedDirectory(paths, state),
    },
    ...(activeJob ? { activeJob } : {}),
  };
}

/** Hide the banner for one remote commit; the small title-bar button remains. */
export function dismissAppUpdate(paths: AgensPaths, commit?: string): AppUpdateStatus {
  const state = readState(paths);
  const target = commit?.trim() || state.lastCheck?.remoteCommit;
  if (target) state.dismissedCommit = target;
  saveState(paths, state);
  return appUpdateStatus(paths);
}

export interface AppUpdateRunOptions {
  fake?: string;
  repoUrl?: string;
  ref?: string;
  directory?: string;
  /** Pull/clone only. Used by tests and by `--no-install`. */
  noInstall?: boolean;
  /** Installer mode. Defaults to the mode this installation appears to use. */
  mode?: "all" | "cli";
  port?: number;
  log?: (line: string) => void;
  onUpdate?: (job: AppUpdateJob) => void;
}

function createJob(current: AppBuildInfo): AppUpdateJob {
  const now = Date.now();
  return {
    id: `app-update-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    phase: "preparing",
    message: "Preparing update…",
    startedAt: now,
    updatedAt: now,
    ...(current.commit ? { fromCommit: current.commit } : {}),
    fromVersion: current.version,
    toVersion: current.version,
    requiresRestart: false,
    fake: false,
    lines: [],
  };
}

function installerMode(directory: string): "all" | "cli" {
  const requested = process.env.AGENS_APP_UPDATE_MODE?.trim().toLowerCase();
  if (requested === "all" || requested === "cli") return requested;
  const hasDesktop = existsSync(join(packageRoot(), "dist-ui", "index.html"))
    || existsSync(join(directory, "node_modules", "electron", "dist"));
  return hasDesktop ? "all" : "cli";
}

function directoryLooksLikeAgens(directory: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    return pkg?.name === "agens";
  } catch {
    return false;
  }
}

async function pullOrClone(
  directory: string,
  repoUrl: string,
  ref: string | undefined,
  note: (line: string) => void,
): Promise<void> {
  if (existsSync(directory)) {
    if (!existsSync(join(directory, ".git"))) {
      throw new Error(directoryLooksLikeAgens(directory)
        ? `${directory} is an agens folder without a git checkout. Move it aside or pass --dir with a git checkout.`
        : `${directory} exists but is not a git checkout. Move it aside, or pass --dir with an empty folder.`);
    }
    note(`Pulling the latest agens commit into ${directory}…`);
    const args = ref
      ? ["-C", directory, "pull", "--ff-only", "origin", ref]
      : ["-C", directory, "pull", "--ff-only"];
    const pull = await runCommand("git", args, {
      timeoutMs: 10 * 60_000,
      maxOutputBytes: 4 * 1024 * 1024,
      onLine: (line) => note(line),
    });
    if (pull.code !== 0) {
      throw new Error(`git pull failed in ${directory}: ${(pull.stderr || pull.stdout).trim() || `exit ${pull.code}`}`);
    }
    return;
  }

  mkdirSync(dirname(directory), { recursive: true });
  note(`Cloning ${repoUrl} into ${directory}…`);
  await cloneRepository({ cloneUrl: repoUrl, ...(ref ? { ref } : {}) }, directory);
  note(`Cloned ${basename(directory)}.`);
}

/** Pull/clone the checkout, then run its installer. Never throws; the job carries the error. */
export async function runAppUpdate(paths: AgensPaths, options: AppUpdateRunOptions = {}): Promise<AppUpdateJob> {
  const current = readBuildInfo();
  const job = createJob(current);
  const state = readState(paths);
  const fake = normalizeFake(options.fake) ?? normalizeFake(process.env.AGENS_APP_UPDATE_FAKE);
  job.fake = Boolean(fake);
  const publish = (patch: Partial<AppUpdateJob>, line?: string): void => {
    Object.assign(job, patch, { updatedAt: Date.now() });
    if (line) {
      job.lines.push({ at: Date.now(), message: line });
      if (job.lines.length > 400) job.lines.splice(0, job.lines.length - 400);
      options.log?.(line);
    }
    options.onUpdate?.(job);
  };
  const note = (line: string): void => publish({}, line);

  publish({ phase: "preparing", message: "Preparing update…" });

  if (fake === "current") {
    publish(
      { phase: "done", message: "Already up to date.", requiresRestart: false },
      "Fake trigger: this build is already current. Nothing was changed.",
    );
    return job;
  }

  if (fake === "available") {
    const directory = options.directory?.trim() || installedDirectory(paths, state);
    const repoUrl = options.repoUrl?.trim() || installedRepo(paths, state);
    const mode = options.mode ?? installerMode(directory);
    publish({ phase: "pulling", message: `Previewing a pull into ${directory}…` }, "Fake trigger: the repository is not contacted and no files are changed.");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
    publish({ phase: "installing", message: "Previewing the installer…" }, `Would pull ${repoUrl} into ${directory}.`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
    publish(
      {
        phase: "done",
        message: "Update preview complete.",
        ...(FAKE_COMMIT ? { toCommit: FAKE_COMMIT } : {}),
        toVersion: nextVersion(current.version) ?? current.version,
        requiresRestart: false,
      },
      `Would run node ${join(directory, "scripts", "install", "install.mjs")} --${mode} --no-launch.`,
    );
    return job;
  }

  try {
    if (!(await commandExists("git"))) throw new Error("Git is required to update agens. Install Git and try again.");
    const repoUrl = options.repoUrl?.trim() || installedRepo(paths, state);
    const ref = options.ref?.trim() || installedRef(paths, state);
    const directory = options.directory?.trim() ? resolve(options.directory.trim()) : installedDirectory(paths, state);

    const nextState: AppUpdateFile = {
      ...state,
      settings: { repoUrl, ...(ref ? { ref } : {}), directory },
    };
    saveState(paths, nextState);

    const lockFile = join(directory, "package-lock.json");
    const lockBefore = existsSync(lockFile) ? readFileSync(lockFile) : null;

    publish({ phase: "pulling", message: `Updating ${directory}…` }, `Repository: ${repoUrl}${ref ? ` (${ref})` : ""}`);
    await pullOrClone(directory, repoUrl, ref, note);

    const lockAfter = existsSync(lockFile) ? readFileSync(lockFile) : null;
    const canSkipDeps = Boolean(
      lockBefore
      && lockAfter
      && lockBefore.equals(lockAfter)
      && existsSync(join(directory, "node_modules")),
    );

    const newCommit = gitHead(directory);
    const newVersion = readJsonFile<{ version?: string }>(join(directory, "package.json"), {}).version || job.fromVersion;
    publish({
      phase: "installing",
      message: "Running the agens installer…",
      ...(newCommit ? { toCommit: newCommit } : {}),
      toVersion: newVersion,
    }, newCommit ? `Checkout is now ${newCommit.slice(0, 10)}.` : "Checkout updated.");

    if (options.noInstall) {
      publish({ phase: "done", message: "Checkout updated (installer skipped).", requiresRestart: true }, "Installer skipped with --no-install.");
    } else if (!canSkipDeps) {
      const message = "This update changes dependencies. Close agens completely, then run `agens app-update` in a terminal to finish it.";
      publish({ phase: "error", message: "Dependency update requires a restart.", error: message, manual: true }, message);
      return job;
    } else {
      const installer = join(directory, "scripts", "install", "install.mjs");
      if (!existsSync(installer)) {
        throw new Error(`The updated checkout has no installer at ${installer}. Run the installer from the checkout manually.`);
      }
      const mode = options.mode ?? installerMode(directory);
      const args = [
        installer,
        mode === "all" ? "--all" : "--cli",
        "--home", paths.home,
        "--port", String(options.port ?? (Number(process.env.AGENS_PORT) || 7788)),
        "--no-launch",
        ...(canSkipDeps ? ["--skip-deps"] : []),
      ];
      if (canSkipDeps) {
        note("Dependencies are unchanged; skipping npm install so the running app is not modified.");
      }
      note(`Installing: node ${args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ")}`);
      // A GUI-launched updater inherits a desktop PATH that may not include the
      // Node version manager owning process.execPath. Pass its bin directory
      // through so the installer can resolve npm/npx and their shebangs.
      const nodeBinDir = dirname(process.execPath);
      const installPath = [nodeBinDir, process.env.PATH].filter(Boolean).join(delimiter);
      const install = await runCommand(process.execPath, args, {
        timeoutMs: 45 * 60_000,
        maxOutputBytes: 8 * 1024 * 1024,
        env: { ...process.env, AGENS_HOME: paths.home, NO_COLOR: "1", PATH: installPath },
        onLine: (line) => note(line),
      });
      if (install.code !== 0) {
        const detail = (install.stderr || install.stdout).trim().split(/\r?\n/).slice(-8).join("\n");
        throw new Error(`The installer failed (exit ${install.code}).${detail ? `\n${detail}` : ""}`);
      }
      publish({ phase: "done", message: "Update installed. Restart agens to use it.", requiresRestart: true }, "Install complete.");
    }

    const doneState = readState(paths);
    const checkedAt = Date.now();
    const finalCommit = job.toCommit ?? newCommit;
    const finalVersion = job.toVersion || job.fromVersion;
    doneState.lastCheck = {
      checkedAt,
      available: false,
      checkable: true,
      currentVersion: finalVersion,
      ...(finalCommit ? { currentCommit: finalCommit, remoteCommit: finalCommit } : {}),
      remoteVersion: finalVersion,
      note: `Updated at ${new Date(checkedAt).toLocaleString()}.`,
    };
    delete doneState.dismissedCommit;
    if (finalCommit) doneState.lastApplied = { at: checkedAt, commit: finalCommit, version: finalVersion };
    saveState(paths, doneState);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    publish({ phase: "error", message: "Update failed.", error: message }, message);
  }

  options.onUpdate?.(job);
  return job;
}

/** Starts a job in the background for the API. The returned object is mutated in place. */
export function startAppUpdate(paths: AgensPaths, options: AppUpdateRunOptions = {}): AppUpdateJob {
  const current = readBuildInfo();
  const job = createJob(current);
  // Let the caller receive the object before the first publish.
  const onUpdate = options.onUpdate;
  const started = runAppUpdate(paths, {
    ...options,
    onUpdate: (next) => {
      Object.assign(job, next);
      onUpdate?.(job);
    },
  });
  void started.catch((error) => {
    job.phase = "error";
    job.error = error instanceof Error ? error.message : String(error);
    job.message = "Update failed.";
    job.updatedAt = Date.now();
    onUpdate?.(job);
  });
  return job;
}

export function describeAppUpdate(check: AppUpdateCheck | null, current: AppBuildInfo): string[] {
  const lines = [`agens ${current.version}${current.shortCommit ? ` (${current.shortCommit})` : ""}`];
  if (!check) {
    lines.push("Updates: not checked yet.");
    return lines;
  }
  if (check.error) {
    lines.push(`Updates: could not check — ${check.error}`);
    return lines;
  }
  if (check.available) {
    lines.push(`Update available: ${check.currentCommit?.slice(0, 10) ?? "unknown"} -> ${check.remoteCommit?.slice(0, 10) ?? "unknown"}${check.remoteVersion ? ` (v${check.remoteVersion})` : ""}`);
    if (check.note) lines.push(check.note);
    lines.push("Apply with: agens app-update");
  } else {
    lines.push(`Updates: up to date${check.remoteCommit ? ` (${check.remoteCommit.slice(0, 10)})` : ""}.`);
    if (check.note) lines.push(check.note);
  }
  return lines;
}
