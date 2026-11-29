import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { InstalledEnvironment } from "../types.js";

export type InstallStage = "metadata" | "image" | "prepare" | "ready";

export interface InstallRequest {
  source: string;
  name?: string;
  remote?: boolean;
  template?: string;
  ref?: string;
}

export interface InstallCacheRecord {
  version: 1;
  key: string;
  request: Required<Pick<InstallRequest, "source">> & Omit<InstallRequest, "source">;
  stage: InstallStage;
  installed?: InstalledEnvironment;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

interface NormalizedRequest {
  source: string;
  name: string;
  remote: boolean;
  template: string;
  ref: string;
}

const DEFAULT_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

function normalize(request: InstallRequest): NormalizedRequest {
  const raw = request.source.trim();
  const source = raw && existsSync(raw) ? resolve(raw) : raw.replace(/[\\/]+$/, "");
  return {
    source,
    name: request.name?.trim() ?? "",
    remote: request.remote === true,
    template: request.template?.trim() ?? "",
    ref: request.ref?.trim() ?? "",
  };
}

function keyFor(normalized: NormalizedRequest): string {
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 24);
}

/**
 * A failed install keeps its copied files and pulled image layers. This store
 * records how far it got, so a retry resumes at the failed stage instead of
 * recopying the environment. The record is deleted only after a full success.
 */
export class InstallCache {
  constructor(private readonly directory: string) {}

  private ensureDirectory(): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.directory, 0o700);
    } catch {
      // Filesystems without POSIX modes still work.
    }
  }

  private fileFor(key: string): string {
    return join(this.directory, `${key}.json`);
  }

  load(request: InstallRequest): InstallCacheRecord | null {
    const key = keyFor(normalize(request));
    const file = this.fileFor(key);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as InstallCacheRecord;
      if (parsed.version !== 1 || parsed.key !== key) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  save(
    request: InstallRequest,
    update: { stage: InstallStage; installed?: InstalledEnvironment; lastError?: string },
  ): InstallCacheRecord {
    this.ensureDirectory();
    const normalized = normalize(request);
    const key = keyFor(normalized);
    const file = this.fileFor(key);
    const previous = this.load(request);
    const now = Date.now();
    const record: InstallCacheRecord = {
      version: 1,
      key,
      request: normalized,
      stage: update.stage,
      ...(update.installed ?? previous?.installed ? { installed: update.installed ?? previous?.installed } : {}),
      ...(update.lastError ? { lastError: update.lastError } : {}),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    const temporary = `${file}.${process.pid}.${now}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      // Best effort.
    }
    return record;
  }

  clear(request: InstallRequest): boolean {
    const file = this.fileFor(keyFor(normalize(request)));
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  list(): InstallCacheRecord[] {
    if (!existsSync(this.directory)) return [];
    const records: InstallCacheRecord[] = [];
    for (const entry of readdirSync(this.directory)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(this.directory, entry), "utf8")) as InstallCacheRecord;
        if (parsed.version === 1) records.push(parsed);
      } catch {
        // Ignore unreadable or half-written records.
      }
    }
    return records.sort((left, right) => right.updatedAt - left.updatedAt);
  }

  /** Drop abandoned retries. A cache lives only for a failed install. */
  prune(maxAgeMs = DEFAULT_MAX_AGE): number {
    if (!existsSync(this.directory)) return 0;
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const entry of readdirSync(this.directory)) {
      if (!entry.endsWith(".json")) continue;
      const file = join(this.directory, entry);
      try {
        if (statSync(file).mtimeMs < cutoff) {
          rmSync(file, { force: true });
          removed += 1;
        }
      } catch {
        // A competing prune already removed it.
      }
    }
    return removed;
  }
}
