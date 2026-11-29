import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { GpuInstanceRecord, GpuJobRecord } from "./types.js";

export interface GpuRegistryEvent {
  at: number;
  kind: string;
  instanceId?: string;
  detail?: unknown;
}

export interface GpuRegistryFile {
  version: 1;
  instances: Record<string, GpuInstanceRecord>;
  jobs: Record<string, GpuJobRecord>;
  events: GpuRegistryEvent[];
  requests: Record<string, { at: number; kind: string; result: unknown }>;
}

function empty(): GpuRegistryFile {
  return { version: 1, instances: {}, jobs: {}, events: [], requests: {} };
}

/**
 * Durable lifecycle state. agens is single-process, so an atomic JSON snapshot
 * plus an append-only event list is enough and avoids a native dependency.
 */
export class GpuRegistry {
  private readonly file: string;
  private data: GpuRegistryFile;

  constructor(file: string) {
    this.file = file;
    this.data = this.read();
  }

  private read(): GpuRegistryFile {
    if (!existsSync(this.file)) return empty();
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<GpuRegistryFile>;
      return {
        version: 1,
        instances: parsed.instances && typeof parsed.instances === "object" ? parsed.instances : {},
        jobs: parsed.jobs && typeof parsed.jobs === "object" ? parsed.jobs : {},
        events: Array.isArray(parsed.events) ? parsed.events.slice(-1000) : [],
        requests: parsed.requests && typeof parsed.requests === "object" ? parsed.requests : {},
      };
    } catch {
      return empty();
    }
  }

  reload(): void {
    this.data = this.read();
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  list(env?: string): GpuInstanceRecord[] {
    return Object.values(this.data.instances)
      .filter((record) => !env || record.env === env)
      .sort((left, right) => right.createdAt - left.createdAt);
  }

  get(id: string): GpuInstanceRecord | undefined {
    return this.data.instances[id] ?? Object.values(this.data.instances).find((record) => record.providerId === id);
  }

  add(record: GpuInstanceRecord): GpuInstanceRecord {
    this.data.instances[record.id] = record;
    this.save();
    return record;
  }

  update(id: string, patch: Partial<GpuInstanceRecord>): GpuInstanceRecord | undefined {
    const record = this.get(id);
    if (!record) return undefined;
    const next: GpuInstanceRecord = { ...record, ...patch, id: record.id, updatedAt: Date.now() };
    this.data.instances[record.id] = next;
    this.save();
    return next;
  }

  listJobs(env?: string, instanceId?: string): GpuJobRecord[] {
    return Object.values(this.data.jobs)
      .filter((job) => (!env || job.env === env) && (!instanceId || job.instanceId === instanceId))
      .sort((left, right) => right.createdAt - left.createdAt);
  }

  getJob(id: string): GpuJobRecord | undefined {
    return this.data.jobs[id];
  }

  addJob(job: GpuJobRecord): GpuJobRecord {
    this.data.jobs[job.id] = job;
    this.save();
    return job;
  }

  updateJob(id: string, patch: Partial<GpuJobRecord>): GpuJobRecord | undefined {
    const job = this.data.jobs[id];
    if (!job) return undefined;
    const next = { ...job, ...patch, id: job.id };
    this.data.jobs[id] = next;
    this.save();
    return next;
  }

  remove(id: string): void {
    const record = this.get(id);
    if (!record) return;
    delete this.data.instances[record.id];
    this.save();
  }

  event(kind: string, detail?: unknown, instanceId?: string): void {
    this.data.events = [
      ...this.data.events.slice(-999),
      { at: Date.now(), kind, ...(instanceId ? { instanceId } : {}), ...(detail === undefined ? {} : { detail }) },
    ];
    this.save();
  }

  events(instanceId?: string): GpuRegistryEvent[] {
    return instanceId ? this.data.events.filter((event) => event.instanceId === instanceId) : [...this.data.events];
  }

  request(key: string): { at: number; kind: string; result: unknown } | undefined {
    return this.data.requests[key];
  }

  putRequest(key: string, kind: string, result: unknown): void {
    this.data.requests[key] = { at: Date.now(), kind, result };
    // Keep the idempotency table bounded; a day is enough for agent retries.
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [entry, value] of Object.entries(this.data.requests)) {
      if (value.at < cutoff) delete this.data.requests[entry];
    }
    this.save();
  }
}
