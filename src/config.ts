import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { homeDirectory } from "./platform.js";

export interface AgensConfig {
  version: 1;
  containerCli?: string;
  idleTimeoutMinutes?: number;
  detachGraceSeconds?: number;
  viewerHost?: string;
  defaultMemory?: string;
  defaultCpus?: number;
  defaultPids?: number;
  registryUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export interface AgensPaths {
  home: string;
  config: string;
  catalog: string;
  sessions: string;
  mcps: string;
  envs: string;
  runtime: string;
  logs: string;
  cache: string;
}

/** Fixed pointer file, so the data directory can live anywhere and still be found. */
export interface AgensBootstrap {
  version: 1;
  home: string;
  updatedAt: number;
}

function configBase(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(xdg, "agens") : join(homeDirectory(), ".config", "agens");
}

export function bootstrapFile(): string {
  return join(configBase(), "location.json");
}

/** Where agens keeps its data when nobody has chosen a location yet. */
export function defaultHome(): string {
  return join(homeDirectory(), "Documents", "agens");
}

/** The pre-relocation home, kept only so an upgrade can move or warn about it. */
export function legacyHome(): string {
  return join(homeDirectory(), ".agens");
}

export function readBootstrap(): AgensBootstrap | null {
  const saved = readJson<Partial<AgensBootstrap> | null>(bootstrapFile(), null);
  if (!saved || typeof saved.home !== "string" || !saved.home.trim()) return null;
  return { version: 1, home: saved.home, updatedAt: saved.updatedAt ?? 0 };
}

export function writeBootstrap(home: string): AgensBootstrap {
  const next: AgensBootstrap = { version: 1, home, updatedAt: Date.now() };
  mkdirSync(configBase(), { recursive: true, mode: 0o700 });
  writeJson(bootstrapFile(), next);
  return next;
}

export function agensHome(): string {
  const explicit = process.env.AGENS_HOME?.trim();
  if (explicit) return explicit;
  return readBootstrap()?.home ?? defaultHome();
}

export function agensPaths(home = agensHome()): AgensPaths {
  return {
    home,
    config: join(home, "config.json"),
    catalog: join(home, "catalog.json"),
    sessions: join(home, "sessions.json"),
    mcps: join(home, "mcps.json"),
    envs: join(home, "envs"),
    runtime: join(home, "runtime", "linux"),
    logs: join(home, "logs"),
    cache: join(home, "cache"),
  };
}

export function ensureHome(paths = agensPaths()): AgensPaths {
  for (const directory of [paths.home, paths.envs, paths.runtime, paths.logs, paths.cache]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // mkdir does not tighten an existing directory; do it explicitly, best effort.
    try {
      chmodSync(directory, 0o700);
    } catch {
      // A filesystem without POSIX modes (Windows, some network shares) is fine.
    }
  }
  return paths;
}

/**
 * Relocates the whole data directory and records the new place in the fixed
 * bootstrap file. Moving is a rename when possible, a copy then delete across
 * filesystems. Never merges into a non-empty target.
 */
export function moveHome(target: string, options: { move?: boolean } = {}): { from: string; to: string; moved: boolean } {
  const from = agensHome();
  const to = resolve(target);
  if (from === to) {
    writeBootstrap(to);
    ensureHome(agensPaths(to));
    return { from, to, moved: false };
  }
  if (existsSync(from) && (options.move ?? true)) {
    if (existsSync(to)) throw new Error(`Refusing to overwrite ${to}; choose an empty or missing folder.`);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    try {
      renameSync(from, to);
    } catch {
      cpSync(from, to, { recursive: true });
      rmSync(from, { recursive: true, force: true });
    }
  }
  writeBootstrap(to);
  ensureHome(agensPaths(to));
  return { from, to, moved: existsSync(to) && from !== to };
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(temporary, path);
  } catch {
    // Windows cannot always rename over an existing file.
    rmSync(path, { force: true });
    renameSync(temporary, path);
  }
}

export function loadConfig(paths = agensPaths()): AgensConfig {
  const now = Date.now();
  const saved = readJson<Partial<AgensConfig>>(paths.config, {});
  return {
    version: 1,
    containerCli: saved.containerCli,
    idleTimeoutMinutes: saved.idleTimeoutMinutes ?? 30,
    detachGraceSeconds: saved.detachGraceSeconds ?? 20,
    viewerHost: saved.viewerHost ?? "127.0.0.1",
    defaultMemory: saved.defaultMemory ?? "4g",
    defaultCpus: saved.defaultCpus ?? 2,
    defaultPids: saved.defaultPids ?? 512,
    registryUrl: saved.registryUrl,
    createdAt: saved.createdAt ?? now,
    updatedAt: saved.updatedAt ?? now,
  };
}

export function saveConfig(config: AgensConfig, paths = agensPaths()): void {
  const next = { ...config, version: 1 as const, updatedAt: Date.now() };
  writeJson(paths.config, next);
}

export function defaultWorkspaceVolume(envName: string): string {
  return `agens-${envName}-workspace`;
}

