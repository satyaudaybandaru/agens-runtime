import { existsSync } from "node:fs";

import { agensPaths, ensureHome, readJson, writeJson, type AgensPaths } from "../config.js";
import type { InstalledEnvironment, SessionRecord } from "../types.js";

export interface CatalogFile {
  version: 1;
  environments: Record<string, InstalledEnvironment>;
}

export interface SessionsFile {
  version: 1;
  sessions: Record<string, SessionRecord>;
}

export class Store {
  readonly paths: AgensPaths;

  constructor(paths: AgensPaths = ensureHome(agensPaths())) {
    this.paths = paths;
    ensureHome(paths);
  }

  catalog(): CatalogFile {
    const raw = readJson<CatalogFile>(this.paths.catalog, { version: 1, environments: {} });
    return {
      version: 1,
      environments: raw.environments && typeof raw.environments === "object" ? raw.environments : {},
    };
  }

  saveCatalog(catalog: CatalogFile): void {
    writeJson(this.paths.catalog, { version: 1, environments: catalog.environments });
  }

  sessions(): SessionsFile {
    const raw = readJson<SessionsFile>(this.paths.sessions, { version: 1, sessions: {} });
    return {
      version: 1,
      sessions: raw.sessions && typeof raw.sessions === "object" ? raw.sessions : {},
    };
  }

  saveSessions(sessions: SessionsFile): void {
    writeJson(this.paths.sessions, { version: 1, sessions: sessions.sessions });
  }

  hasEnvDirectory(name: string): boolean {
    return existsSync(`${this.paths.envs}/${name}`);
  }
}
