import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import type { CloudGpuConfig, Manifest } from "../types.js";
import { shellQuote } from "../util/command.js";
import { randomId, slugify } from "../util/ids.js";
import type { GpuServiceClient } from "./client.js";
import type { GpuRegistry } from "./registry.js";
import { remotePackagePlan } from "./packages.js";
import {
  filterArchiveFiles,
  mergeArchiveManifest,
  parseRemoteArchiveHashes,
  parseRemoteArchiveListing,
  planArchive,
  readArchiveIgnore,
  type ArchiveManifest,
  type LocalArchiveFile,
} from "./archive.js";
import { rankOffers } from "./ranking.js";
import { installRunner, jobsDir, runnerCommand } from "./runner.js";
import type { SshManager } from "./ssh.js";
import { collectWorkspace, syncWorkspace, type SyncResult } from "./sync.js";
import {
  GpuProviderError,
  type GpuDescribe,
  type GpuInstance,
  type GpuConnection,
  type GpuInstanceRecord,
  type GpuJobRecord,
  type GpuOffer,
  type GpuOfferQuery,
  type GpuProvisionState,
} from "./types.js";

// Vast's SSH launch mode relies on the image's sshd and /etc/vast_boot.d
// scripts. Plain images (python:slim, official pytorch/pytorch) do not have
// them; use the Vast derivative, which is also more likely to be cached.
export const DEFAULT_CUDA_IMAGE = "vastai/pytorch:2.5.1-cuda-12.4.1-py312-22.04";
// No provision deadline by default. A cold Vast image pull plus the first
// PyTorch/Ultralytics bootstrap can take longer than any fixed cap. Provider
// status transitions and the SSH retry limits still bound the operation.
const DEFAULT_PROVISION_TIMEOUT_MS = Number.POSITIVE_INFINITY;
const DEFAULT_PROVISION_STALL_MS = 30 * 60_000;
const DEFAULT_ARCHIVE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_ARCHIVE_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_POLL_MS = 10_000;

export interface GpuManagerOptions {
  env: string;
  project?: string;
  /** Host path used for synchronization. Never shown to the agent. */
  localRoot: string;
  /** Container-visible project root shown to the agent. */
  containerRoot?: string;
  /** Remote workspace root. Default /workspace. */
  remoteRoot?: string;
  /** agens home, used for user-visible archives. */
  home: string;
  /** Maximum bytes per archive. Larger snapshots are recorded but skipped. */
  maxArchiveBytes?: number;
  /** Bound on the pre-termination archive. A timeout leaves a partial archive and still releases the instance. */
  archiveTimeoutMs?: number;
  /** Optional progress sink for the CLI, UI, and capped live tests. */
  onProgress?: (event: GpuProgressEvent) => void;
  manifest: Manifest;
  config: CloudGpuConfig;
  /** A client, or a lazy factory so read-only tools work without credentials. */
  client: GpuServiceClient | (() => Promise<GpuServiceClient>);
  registry: GpuRegistry;
  ssh: SshManager;
  now?: () => number;
  pollIntervalMs?: number;
  provisionTimeoutMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isActive(record: GpuInstanceRecord): boolean {
  return record.status !== "destroyed" && record.status !== "error";
}

export interface GpuProgressEvent {
  phase: string;
  at: number;
  detail?: string;
}

export interface GpuArchiveResult {
  instanceId: string;
  path: string;
  state: "complete" | "partial" | "failed";
  jobs: number;
  added: number;
  changed: number;
  unchanged: number;
  ignored: number;
  bytes: number;
  skipped: string[];
  errors: string[];
  workspacePath?: string;
  manifestPath?: string;
}


function readArchiveManifest(file: string): ArchiveManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ArchiveManifest>;
    if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== "object") return null;
    return {
      version: 1,
      root: typeof parsed.root === "string" ? parsed.root : "",
      generatedAt: typeof parsed.generatedAt === "number" ? parsed.generatedAt : 0,
      files: parsed.files,
    };
  } catch {
    return null;
  }
}

function writeArchiveManifest(file: string, manifest: ArchiveManifest): void {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

export class GpuManager {
  private readonly options: GpuManagerOptions;
  private readonly now: () => number;
  private readonly provisionTasks = new Map<string, Promise<void>>();

  constructor(options: GpuManagerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  get config(): CloudGpuConfig {
    return this.options.config;
  }

  private get remoteRoot(): string {
    return this.options.remoteRoot ?? "/workspace";
  }

  private progress(phase: string, detail?: string): void {
    try {
      this.options.onProgress?.({ phase, at: this.now(), ...(detail ? { detail } : {}) });
    } catch {
      // Progress reporting must never break the operation.
    }
  }

  private async gateway(): Promise<GpuServiceClient> {
    const client = this.options.client;
    return typeof client === "function" ? client() : client;
  }

  private image(): string {
    const config = this.options.config;
    if (config.image === "inherit") return this.options.manifest.spec.image;
    return config.image ?? config.provider.defaultImage ?? DEFAULT_CUDA_IMAGE;
  }

  private offerQuery(overrides: { gpuName?: string; maxHourlyPrice?: number; limit?: number } = {}): GpuOfferQuery {
    const { config } = this.options;
    return {
      gpuName: overrides.gpuName ? [overrides.gpuName] : config.resources.gpuName,
      numGpus: config.resources.numGpus,
      ...(config.resources.minVramGb ? { minVramGb: config.resources.minVramGb } : {}),
      ...(config.resources.minCuda ? { minCuda: config.resources.minCuda } : {}),
      ...(config.resources.minReliability !== undefined ? { minReliability: config.resources.minReliability } : {}),
      verified: config.resources.verified,
      ...(config.resources.minInetDownMbps ? { minInetDownMbps: config.resources.minInetDownMbps } : {}),
      ...(config.resources.minDiskGb ? { minDiskGb: config.resources.minDiskGb } : {}),
      maxHourlyPrice: overrides.maxHourlyPrice ?? config.budget.maxHourlyPrice,
      // Fetch a broad candidate set; the ranking, not the provider order, picks
      // the winner. 50 is within Vast's limit and keeps the request small.
      limit: Math.max(50, overrides.limit ?? 0),
      runtype: config.provider.runtype,
    };
  }

  async offers(overrides: { gpuName?: string; maxHourlyPrice?: number; limit?: number } = {}): Promise<GpuOffer[]> {
    const offers = await (await this.gateway()).searchOffers(this.offerQuery(overrides));
    return rankOffers(offers, { maxHourlyPrice: overrides.maxHourlyPrice ?? this.options.config.budget.maxHourlyPrice });
  }

  async provision(args: { offerId?: string; gpuName?: string; image?: string; diskGb?: number; force?: boolean; deadline?: number } = {}): Promise<GpuInstanceRecord> {
    // Reconcile first so a provider instance that stopped unexpectedly is
    // released and cannot be reused or silently billed.
    await this.reconcile();
    const existing = this.options.registry.list(this.options.env).find(isActive);
    if (existing && !args.force) {
      const current = await this.status(existing.id).catch(() => this.decorate(existing));
      if (["provisioning", "loading", "running"].includes(current.status)) {
        if (current.status === "provisioning" || current.status === "loading"
          || (current.provisionState !== undefined && current.provisionState !== "ready" && current.provisionState !== "failed")) {
          this.ensureProvisioning(current);
        }
        return current;
      }
      throw new GpuProviderError(
        `The existing GPU instance is ${current.status}. Call gpu.terminate before provisioning another.`,
        { code: "instance_unhealthy", status: 409 },
      );
    }
    const unresolved = this.options.registry.list(this.options.env).find((record) => record.status === "error" && record.providerId);
    if (unresolved && !args.force) {
      throw new GpuProviderError(
        `A previous GPU instance is in error state (${unresolved.id}). Call gpu.status or gpu.terminate before provisioning another.`,
        { code: "instance_error", status: 409 },
      );
    }

    const key = this.options.ssh.ensureKey();
    try {
      await (await this.gateway()).registerSshKey(key.publicKey);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      // Vast returns an error when the key is already registered. That is fine.
      if (!/exist|duplicate|already/i.test(message)) throw cause;
    }

    let offer: GpuOffer | undefined;
    if (args.offerId) {
      const offers = await this.offers({ limit: 100 });
      offer = offers.find((entry) => entry.id === args.offerId);
      if (!offer) {
        // Never provision an offer whose price is unknown: that would bypass the
        // template's max_hourly_price guard.
        throw new GpuProviderError(
          `Offer ${args.offerId} is no longer in the current search results. Call gpu.offers again and choose a current id.`,
          { code: "offer_unavailable", status: 409, retryable: true },
        );
      }
    } else {
      const offers = await this.offers();
      offer = offers[0];
    }
    if (!offer) {
      throw new GpuProviderError("No GPU offers match the template constraints.", { code: "no_offers", status: 409, retryable: true });
    }
    const maxPrice = this.options.config.budget.maxHourlyPrice;
    if (maxPrice !== null && offer.hourlyUsd > maxPrice) {
      throw new GpuProviderError(
        `The cheapest matching offer is $${offer.hourlyUsd.toFixed(2)}/hr, above the template limit of $${maxPrice.toFixed(2)}/hr.`,
        { code: "budget_exceeded", status: 409 },
      );
    }

    const deadline = args.deadline ?? this.now() + (this.options.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS);
    const image = args.image ?? this.image();
    const token = randomId("gputoken");
    const label = `${this.options.config.provider.labelPrefix}=1;env=${this.options.env};project=${this.options.project ? slugify(this.options.project) : "-"};token=${token}`;
    this.progress("create", `offer ${offer.id} at $${offer.hourlyUsd.toFixed(3)}/hr`);
    const created = await (await this.gateway()).createInstance({
      offerId: offer.id,
      image,
      diskGb: args.diskGb ?? this.options.config.provider.diskGb,
      runtype: this.options.config.provider.runtype,
      label,
      onstart: "mkdir -p /root/.agens && touch /root/.agens/ready",
      cancelUnavail: this.options.config.provider.cancelUnavail,
      clientToken: token,
    });

    const timestamp = this.now();
    const record: GpuInstanceRecord = {
      id: randomId("gpu"),
      env: this.options.env,
      ...(this.options.project ? { project: this.options.project } : {}),
      provider: this.options.config.provider.name,
      providerId: created.id,
      label,
      status: "provisioning",
      provisionState: "requested",
      provisionStartedAt: timestamp,
      provisionUpdatedAt: timestamp,
      providerStatus: created.status,
      image,
      ...(offer.gpuName ? { gpuName: offer.gpuName } : {}),
      ...(offer.numGpus ? { numGpus: offer.numGpus } : {}),
      ...(offer.vramGb ? { vramGb: offer.vramGb } : {}),
      ...(offer.hourlyUsd ? { hourlyUsd: offer.hourlyUsd } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      lastActivityAt: timestamp,
      maxCostUsd: this.options.config.budget.maxCostUsd,
      accruedUsd: 0,
    };
    this.options.registry.add(record);
    this.options.registry.event("gpu.provision.requested", {
      providerId: created.id,
      offerId: offer.id,
      image,
      score: offer.score,
      scoreParts: offer.scoreParts,
    }, record.id);

    // The provider accepted the request. The rest (waiting for boot, SSH,
    // package bootstrap, runner install) continues in the background so the
    // agent gets an immediate answer and can poll gpu.status.
    this.startProvisioning(record.id, created.id, deadline);
    return this.options.registry.get(record.id) ?? record;
  }

  private startProvisioning(recordId: string, providerId: string, deadline: number): void {
    if (this.provisionTasks.has(recordId)) return;
    const task = this.runProvisioning(recordId, providerId, deadline)
      .catch(() => undefined)
      .finally(() => this.provisionTasks.delete(recordId));
    this.provisionTasks.set(recordId, task);
  }

  private ensureProvisioning(record: GpuInstanceRecord): void {
    if (record.status === "destroyed" || record.status === "error") return;
    if (record.provisionState === "ready" || record.provisionState === "failed") return;
    if (this.provisionTasks.has(record.id)) return;
    this.startProvisioning(record.id, record.providerId, this.provisionDeadline(record));
  }

  private provisionDeadline(record: GpuInstanceRecord): number {
    const timeout = this.options.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS;
    if (!Number.isFinite(timeout)) return Number.POSITIVE_INFINITY;
    return (record.provisionStartedAt ?? this.now()) + timeout;
  }

  private setProvisionState(recordId: string, state: GpuProvisionState, detail?: string): GpuInstanceRecord | undefined {
    const record = this.options.registry.get(recordId);
    if (!record) return undefined;
    const updated = this.options.registry.update(recordId, {
      provisionState: state,
      provisionUpdatedAt: this.now(),
      ...(state === "ready" || state === "failed" ? {} : { provisionError: undefined }),
    });
    this.options.registry.event("gpu.provision.phase", { phase: state, ...(detail ? { detail } : {}) }, recordId);
    return updated;
  }

  private async runProvisioning(recordId: string, providerId: string, deadline: number): Promise<void> {
    const initial = this.options.registry.get(recordId);
    if (!initial || initial.status === "destroyed") return;
    try {
      this.setProvisionState(recordId, "waiting", `provider instance ${providerId}`);
      this.progress("waiting", `provider instance ${providerId}`);
      const running = await this.waitForRunning(providerId, deadline);
      const candidates = this.connectionCandidates(running);
      if (!candidates.length) {
        throw new GpuProviderError("The instance is running but has no SSH endpoint.", { code: "ssh_missing", status: 502 });
      }
      let connection: GpuConnection | undefined;
      let probe: Awaited<ReturnType<SshManager["exec"]>> | undefined;
      let lastSshError = "";
      const probeCommand = `mkdir -p ${shellQuote(`${this.remoteRoot}/.agens/jobs`)} ${shellQuote(`${this.remoteRoot}/.agens/workspaces`)} && (nvidia-smi --query-gpu=name,memory.total --format=csv,noheader || true)`;
      for (const candidate of candidates) {
        this.setProvisionState(recordId, "ssh", `${candidate.host}:${candidate.port}`);
        this.progress("ssh", `${candidate.host}:${candidate.port}`);
        this.options.registry.event("gpu.ssh.connecting", {
          host: candidate.host,
          port: candidate.port,
          runtype: this.options.config.provider.runtype,
        }, recordId);
        try {
          const attempt = await this.retrySsh(
            () => this.options.ssh.exec(candidate, probeCommand, { timeoutMs: 60_000 }),
            20,
            5_000,
            deadline,
          );
          if (attempt.code === 0) {
            connection = candidate;
            probe = attempt;
            break;
          }
          lastSshError = attempt.stderr.trim() || `exit ${attempt.code}`;
        } catch (cause) {
          lastSshError = cause instanceof Error ? cause.message : String(cause);
        }
      }
      if (!connection || !probe) {
        throw new GpuProviderError(
          `SSH failed on ${candidates.length} endpoint(s). Last error: ${lastSshError || "none"}.`,
          { code: "ssh_setup_failed", status: 502, retryable: true },
        );
      }
      const bootstrap = remotePackagePlan(this.options.config, this.remoteRoot);
      if (!bootstrap.empty) {
        this.setProvisionState(recordId, "bootstrap", `${bootstrap.packages.length} package(s)`);
        this.progress("bootstrap", `${bootstrap.packages.length} package(s)`);
        this.options.registry.event("gpu.bootstrap.started", {
          packages: bootstrap.packages.length,
          setup: this.options.config.setup.map((step) => step.name),
        }, recordId);
        const remaining = Math.max(30_000, deadline - this.now());
        const installed = await this.retrySsh(() => this.options.ssh.exec(connection, bootstrap.script, {
          pinnedHostKey: probe.hostFingerprint,
          // A stopped instance must not hold the provision call for 30 minutes.
          // The install itself normally takes 2-10 minutes on a warm image.
          timeoutMs: Math.min(15 * 60_000, remaining),
        }), 2, 5_000, deadline);
        if (installed.code !== 0) {
          const stderrTail = installed.stderr.trim().slice(-2000);
          const stdoutTail = installed.stdout.trim().slice(-1500);
          throw new GpuProviderError(
            `Remote GPU bootstrap failed (exit ${installed.code}).\nSTDERR:\n${stderrTail || "(empty)"}\nSTDOUT TAIL:\n${stdoutTail || "(empty)"}`,
            { code: "bootstrap_failed", status: 502, retryable: true },
          );
        }
        this.options.registry.event("gpu.bootstrap.finished", { packages: bootstrap.packages.length }, recordId);
      }
      this.setProvisionState(recordId, "runner", "installing persistent runner");
      this.progress("runner", "installing persistent runner");
      await this.retrySsh(() => installRunner(this.options.ssh, connection, this.remoteRoot, probe.hostFingerprint), 3, 5_000, deadline);
      const current = this.options.registry.get(recordId);
      if (!current || current.status === "destroyed") return;
      this.options.registry.update(recordId, {
        status: "running",
        provisionState: "ready",
        provisionError: undefined,
        providerStatus: running.status,
        connection,
        hostKey: probe.hostFingerprint,
        venvPath: bootstrap.venvPath,
        gpuName: running.gpuName ?? current.gpuName,
        numGpus: running.numGpus ?? current.numGpus,
        vramGb: running.vramGb ?? current.vramGb,
        hourlyUsd: running.hourlyUsd ?? current.hourlyUsd,
        lastActivityAt: this.now(),
        idleDeadlineAt: this.options.config.budget.keepAlive
          ? undefined
          : this.now() + this.options.config.budget.idleTimeoutMinutes * 60_000,
      });
      this.progress("ready", "instance is reachable");
      this.options.registry.event("gpu.instance.running", {
        providerId,
        gpu: probe.stdout.trim() || undefined,
        connection: `${connection.user}@${connection.host}:${connection.port}`,
      }, recordId);
    } catch (cause) {
      const current = this.options.registry.get(recordId);
      if (!current || current.status === "destroyed") return;
      const message = cause instanceof Error ? cause.message : String(cause);
      try {
        await (await this.gateway()).destroyInstance(providerId);
      } catch {
        // The provider may already have released it.
      }
      this.options.registry.update(recordId, {
        status: "error",
        provisionState: "failed",
        provisionError: message,
        connection: undefined,
        idleDeadlineAt: undefined,
        error: message,
      });
      this.options.registry.event("gpu.provision.failed", { providerId, error: message }, recordId);
    }
  }

  /** Vast can report running before sshd is reachable; retry transient SSH failures. */
  private async retrySsh<T>(action: () => Promise<T>, attempts = 60, delayMs = 5_000, deadline?: number): Promise<T> {
    let last: unknown;
    let lastMessage = "";
    let tried = 0;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (deadline !== undefined && this.now() >= deadline) {
        throw new GpuProviderError(
          `Provisioning deadline reached after ${tried} SSH attempt(s). Last error: ${lastMessage || "none"}.`,
          { code: "provision_deadline", status: 504, retryable: true },
        );
      }
      try {
        return await action();
      } catch (cause) {
        last = cause;
        tried += 1;
        lastMessage = cause instanceof Error ? cause.message : String(cause);
        const code = cause instanceof GpuProviderError ? cause.code : "";
        if (!["ssh_failed", "ssh_timeout"].includes(code) || attempt === attempts) throw cause;
        this.options.registry.event("gpu.ssh.retry", {
          attempt,
          error: cause instanceof Error ? cause.message : String(cause),
        });
        await sleep(delayMs);
      }
    }
    throw last;
  }

  private async waitForRunning(providerId: string, deadline: number): Promise<GpuInstance> {
    let last: GpuInstance | undefined;
    let lastStatus = "";
    let lastChangeAt = this.now();
    while (this.now() < deadline) {
      last = await (await this.gateway()).getInstance(providerId);
      if (last.status !== lastStatus) {
        lastStatus = last.status;
        lastChangeAt = this.now();
      }
      if (last.status === "running" && this.connectionForInstance(last)) return last;
      if (["stopped", "exited", "offline", "unknown", "error", "destroyed"].includes(last.status)) {
        throw new GpuProviderError(
          `The provider reported ${last.status} while provisioning. The instance was released.`,
          { code: "provision_failed", status: 502, retryable: true },
        );
      }
      // No fixed provision deadline, but a provider that never changes state
      // must not hold the process forever.
      if (this.now() - lastChangeAt >= DEFAULT_PROVISION_STALL_MS) {
        throw new GpuProviderError(
          `Provisioning stalled at ${lastStatus || "unknown"} for ${Math.round(DEFAULT_PROVISION_STALL_MS / 60_000)} minutes. The instance was released.`,
          { code: "provision_stalled", status: 504, retryable: true },
        );
      }
      await sleep(this.options.pollIntervalMs ?? DEFAULT_POLL_MS);
    }
    throw new GpuProviderError(
      `Timed out waiting for the instance to become reachable${last ? ` (last status: ${last.status})` : ""}. The instance was released.`,
      { code: "provision_timeout", status: 504, retryable: true },
    );
  }

  private activeRecord(id?: string): GpuInstanceRecord {
    const record = id ? this.options.registry.get(id) : this.options.registry.list(this.options.env).find(isActive);
    if (!record) {
      throw new GpuProviderError(id ? `No GPU instance matches "${id}".` : "No GPU instance is provisioned for this environment.", {
        code: "not_found",
        status: 404,
      });
    }
    return record;
  }

  private decorate(record: GpuInstanceRecord): GpuInstanceRecord & { shutdownInSeconds: number | null; budgetRemainingUsd: number | null } {
    const shutdownInSeconds = record.idleDeadlineAt && record.status === "running"
      ? Math.max(0, Math.round((record.idleDeadlineAt - this.now()) / 1000))
      : null;
    const budgetRemainingUsd = record.maxCostUsd !== null && record.maxCostUsd !== undefined
      ? Math.max(0, record.maxCostUsd - record.accruedUsd)
      : null;
    return { ...record, shutdownInSeconds, budgetRemainingUsd };
  }

  /**
   * Reconcile durable records with the provider. An instance that stopped
   * unexpectedly is released and marked destroyed, so it cannot be reused or
   * silently billed. Transient provider errors stay retryable.
   */
  async reconcile(): Promise<GpuInstanceRecord[]> {
    const records = this.options.registry.list(this.options.env).filter((record) => record.status !== "destroyed");
    for (const record of records) {
      try {
        const gateway = await this.gateway();
        const instance = await gateway.getInstance(record.providerId);
        if (["stopped", "exited", "offline", "unknown", "error"].includes(instance.status)) {
          // Keep the provider instance and its disk for recovery. Mark the
          // record error so provisioning cannot create a duplicate biller.
          this.options.registry.update(record.id, {
            status: "error",
            provisionState: "failed",
            provisionError: `provider reported ${instance.status}; instance retained for recovery`,
            connection: undefined,
            idleDeadlineAt: undefined,
            error: `provider reported ${instance.status}; instance retained for recovery`,
          });
          this.options.registry.event("gpu.reconcile.unhealthy", { providerId: record.providerId, status: instance.status }, record.id);
        } else {
          await this.status(record.id).catch(() => undefined);
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (/not found|404|does not exist/i.test(message)) {
          this.options.registry.update(record.id, {
            status: "destroyed",
            connection: undefined,
            idleDeadlineAt: undefined,
            error: "provider instance not found",
          });
        } else {
          this.options.registry.update(record.id, { error: `reconcile failed: ${message}` });
        }
      }
    }
    return this.options.registry.list(this.options.env);
  }

  async status(id?: string): Promise<GpuInstanceRecord & { shutdownInSeconds: number | null; budgetRemainingUsd: number | null }> {
    const record = this.activeRecord(id);
    if (record.status === "destroyed") return this.decorate(record);
    if (record.status === "error" && record.provisionState === "failed") return this.decorate(record);

    let instance: GpuInstance;
    try {
      instance = await (await this.gateway()).getInstance(record.providerId);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.options.registry.event("gpu.status.failed", { error: message }, record.id);
      return this.decorate(this.options.registry.update(record.id, { error: message }) ?? record);
    }

    // A status poll can overlap the background provision task. Re-read the
    // durable record immediately before writing so a stale poll cannot move a
    // ready instance back to provisioning.
    const latest = this.options.registry.get(record.id) ?? record;
    if (latest.status === "error" && latest.provisionState === "failed") return this.decorate(latest);
    const preparing = latest.provisionState !== "ready"
      && latest.provisionState !== "failed"
      && (latest.provisionState !== undefined || ["provisioning", "loading"].includes(latest.status));
    const elapsedHours = Math.max(0, this.now() - latest.createdAt) / 3_600_000;
    const hourly = instance.hourlyUsd ?? latest.hourlyUsd ?? 0;
    const accruedUsd = Number((hourly * elapsedHours).toFixed(4));
    const patch: Partial<GpuInstanceRecord> = {
      accruedUsd,
      providerStatus: instance.status,
      ...(instance.gpuName ? { gpuName: instance.gpuName } : {}),
      ...(instance.numGpus ? { numGpus: instance.numGpus } : {}),
      ...(instance.vramGb ? { vramGb: instance.vramGb } : {}),
      ...(instance.hourlyUsd ? { hourlyUsd: instance.hourlyUsd } : {}),
    };

    if (preparing) {
      patch.status = "provisioning";
      if (["stopped", "exited", "offline", "unknown", "error", "destroyed"].includes(instance.status)) {
        const message = `provider reported ${instance.status} while provisioning`;
        patch.status = "error";
        patch.provisionState = "failed";
        patch.provisionError = message;
        patch.error = message;
        patch.connection = undefined;
        patch.idleDeadlineAt = undefined;
      }
      const updated = this.options.registry.update(record.id, patch) ?? latest;
      if (updated.status !== "error") this.ensureProvisioning(updated);
      return this.decorate(updated);
    }

    patch.status = instance.status;
    if (!latest.connection && this.connectionForInstance(instance)) {
      patch.connection = this.connectionForInstance(instance);
    }
    if (instance.status === "running" && !latest.idleDeadlineAt && !this.options.config.budget.keepAlive) {
      patch.idleDeadlineAt = this.now() + this.options.config.budget.idleTimeoutMinutes * 60_000;
    }
    if (["stopped", "exited", "offline", "unknown", "error", "destroyed"].includes(instance.status)) {
      patch.connection = undefined;
      patch.idleDeadlineAt = undefined;
      if (instance.status !== "destroyed") patch.error = `provider reported ${instance.status}`;
    } else if (instance.status === "running") {
      patch.error = undefined;
    }
    const updated = this.options.registry.update(record.id, patch) ?? record;
    return this.decorate(updated);
  }

  async list(refresh = false): Promise<Array<GpuInstanceRecord & { shutdownInSeconds: number | null; budgetRemainingUsd: number | null }>> {
    if (!refresh) return this.options.registry.list(this.options.env).map((record) => this.decorate(record));
    await this.reconcile();
    return this.options.registry.list(this.options.env).map((record) => this.decorate(record));
  }

  /**
   * Incrementally snapshot the venv inventory, job logs/snapshots, and remote
   * workspace. Only files that are new or changed since the previous archive
   * are transferred. A partial copy remains usable if the instance dies.
   */
  async archiveInstance(record: GpuInstanceRecord, options: { deadline?: number } = {}): Promise<GpuArchiveResult> {
    const root = join(this.options.home, "gpu", "archive", this.options.env, record.id);
    const workspacePath = join(root, "workspace");
    const manifestPath = join(root, "workspace-manifest.json");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
    const errors: string[] = [];
    const skipped: string[] = [];
    const jobs = this.options.registry.listJobs(this.options.env, record.id);
    let bytes = 0;
    let added = 0;
    let changed = 0;
    let unchanged = 0;
    let ignored = 0;
    const connection = record.connection;
    const expired = (): boolean => options.deadline !== undefined && this.now() >= options.deadline;

    const finish = (state: "complete" | "partial" | "failed"): GpuArchiveResult => {
      const result: GpuArchiveResult = {
        instanceId: record.id,
        path: root,
        state,
        jobs: jobs.length,
        added,
        changed,
        unchanged,
        ignored,
        bytes,
        skipped,
        errors,
        workspacePath,
        manifestPath,
      };
      writeFileSync(join(root, "archive.json"), `${JSON.stringify({ ...result, env: this.options.env, project: this.options.project, capturedAt: Date.now() }, null, 2)}\n`, { mode: 0o600 });
      this.options.registry.update(record.id, {
        archivePath: root,
        archiveState: state,
        archiveAt: this.now(),
        archiveErrors: errors,
        archiveAdded: added,
        archiveChanged: changed,
        archiveUnchanged: unchanged,
        archiveIgnored: ignored,
      });
      this.options.registry.event("gpu.archive", { path: root, state, jobs: jobs.length, added, changed, unchanged, ignored, bytes, errors }, record.id);
      return result;
    };

    if (!connection) {
      errors.push("instance has no SSH connection");
      return finish("failed");
    }

    // Venv inventory is small and changes; overwrite it.
    const venv = record.venvPath ?? `${this.remoteRoot}/.agens/venv`;
    const venvPython = `${venv}/bin/python`;
    try {
      const inventory = await this.options.ssh.exec(connection, [
        'echo "## pip freeze"',
        `if [ -x ${shellQuote(venvPython)} ]; then ${shellQuote(venvPython)} -m pip freeze 2>/dev/null || true; fi`,
        'echo "## pip list --format=json"',
        `if [ -x ${shellQuote(venvPython)} ]; then ${shellQuote(venvPython)} -m pip list --format=json 2>/dev/null || true; fi`,
        'echo "## python"',
        `${shellQuote(venvPython)} --version 2>&1 || true`,
        'echo "## uv"',
        "command -v uv >/dev/null 2>&1 && uv --version || true",
        'echo "## gpu"',
        "nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>/dev/null || true",
      ].join("\n"), { pinnedHostKey: record.hostKey, timeoutMs: 60_000 });
      writeFileSync(join(root, "venv-packages.txt"), inventory.stdout, { mode: 0o600 });
    } catch (cause) {
      errors.push(`venv inventory: ${cause instanceof Error ? cause.message : String(cause)}`);
    }

    for (const job of jobs) {
      const jobRoot = join(root, "jobs", job.id);
      mkdirSync(jobRoot, { recursive: true, mode: 0o700 });
      writeFileSync(join(jobRoot, "job.json"), `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 });
      if (expired()) {
        errors.push(`archive deadline reached before job ${job.id}`);
        break;
      }
      const finished = ["succeeded", "failed", "cancelled", "timed_out"].includes(job.status);
      const localTar = join(jobRoot, "workspace.tar.gz");
      if (finished && existsSync(localTar)) {
        skipped.push(`job ${job.id}: snapshot already archived`);
        this.options.registry.updateJob(job.id, { archivePath: jobRoot });
        continue;
      }
      try {
        const logs = await this.options.ssh.exec(
          connection,
          runnerCommand(this.remoteRoot, `logs --job-id ${shellQuote(job.id)} --stream both --tail 0`),
          { pinnedHostKey: record.hostKey, timeoutMs: 60_000 },
        );
        const parsed = JSON.parse(logs.stdout.trim() || "{}") as { logs?: { stdout?: string; stderr?: string } };
        writeFileSync(join(jobRoot, "stdout.log"), parsed.logs?.stdout ?? "", { mode: 0o600 });
        writeFileSync(join(jobRoot, "stderr.log"), parsed.logs?.stderr ?? "", { mode: 0o600 });
      } catch (cause) {
        errors.push(`job ${job.id} logs: ${cause instanceof Error ? cause.message : String(cause)}`);
      }

      const jobSrc = `${jobsDir(this.remoteRoot)}/${job.id}/src`;
      const remoteTar = `${jobsDir(this.remoteRoot)}/${job.id}/archive.tar.gz`;
      try {
        const measured = await this.options.ssh.exec(
          connection,
          `du -sb ${shellQuote(jobSrc)} 2>/dev/null | cut -f1`,
          { pinnedHostKey: record.hostKey, timeoutMs: 60_000 },
        );
        const jobBytes = Number(measured.stdout.trim() || 0);
        if (jobBytes > (this.options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES)) {
          skipped.push(`job ${job.id}: ${jobBytes} bytes exceeds the archive limit`);
          writeFileSync(join(jobRoot, "ARCHIVE-SKIPPED.md"), `The job workspace was ${jobBytes} bytes, above the archive limit.\n`, { mode: 0o600 });
        } else {
          const archived = await this.options.ssh.exec(
            connection,
            `tar -czf ${shellQuote(remoteTar)} -C ${shellQuote(jobSrc)} .`,
            { pinnedHostKey: record.hostKey, timeoutMs: 10 * 60_000 },
          );
          if (archived.code !== 0) throw new Error(archived.stderr.trim() || `tar exit ${archived.code}`);
          await this.options.ssh.download(connection, remoteTar, localTar, { pinnedHostKey: record.hostKey, timeoutMs: 10 * 60_000 });
          bytes += statSync(localTar).size;
          await this.options.ssh.exec(connection, `rm -f ${shellQuote(remoteTar)}`, { pinnedHostKey: record.hostKey, timeoutMs: 60_000 });
        }
      } catch (cause) {
        errors.push(`job ${job.id} snapshot: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      this.options.registry.updateJob(job.id, { archivePath: jobRoot });
    }

    // Workspace: list remote files, compare with the previous manifest, and
    // transfer only new/changed files as one small tarball.
    try {
      if (expired()) throw new Error("archive deadline reached before workspace");
      const listing = await this.options.ssh.exec(
        connection,
        `cd ${shellQuote(this.remoteRoot)} && find . -path ./.agens -prune -o -type f -printf '%P\\t%s\\t%T@\\n' 2>/dev/null`,
        { pinnedHostKey: record.hostKey, timeoutMs: 60_000 },
      );
      let remote = parseRemoteArchiveListing(listing.stdout);
      if (!remote.length && listing.code !== 0) {
        const fallback = await this.options.ssh.exec(
          connection,
          `cd ${shellQuote(this.remoteRoot)} && find . -path ./.agens -prune -o -type f -exec stat -c '%n\\t%s\\t%Y' {} + 2>/dev/null`,
          { pinnedHostKey: record.hostKey, timeoutMs: 60_000 },
        );
        remote = parseRemoteArchiveListing(fallback.stdout);
      }
      if (remote.length) {
        try {
          const hashed = await this.options.ssh.exec(
            connection,
            `cd ${shellQuote(this.remoteRoot)} && find . -path ./.agens -prune -o -type f -exec sha256sum {} + 2>/dev/null`,
            { pinnedHostKey: record.hostKey, timeoutMs: 10 * 60_000 },
          );
          const hashes = parseRemoteArchiveHashes(hashed.stdout);
          if (hashes.size) {
            remote = remote.map((file) => {
              const sha256 = hashes.get(file.path);
              return sha256 ? { ...file, sha256 } : file;
            });
          } else {
            errors.push("workspace hashes: sha256sum returned no hashes; files without hashes are downloaded");
          }
        } catch (cause) {
          errors.push(`workspace hashes: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      const filtered = filterArchiveFiles(remote, readArchiveIgnore(this.options.localRoot));
      remote = filtered.files;
      ignored = filtered.ignored.length;
      if (ignored) skipped.push(`workspace ignore: ${ignored} file(s) excluded by .agensignore/.ignore`);
      const previous = readArchiveManifest(manifestPath);
      let localFiles: Map<string, LocalArchiveFile> | undefined;
      try {
        localFiles = new Map(collectWorkspace(this.options.localRoot, true).map((entry) => [entry.path, { size: entry.size, sha256: entry.sha256 }]));
      } catch {
        localFiles = undefined;
      }
      const plan = planArchive(remote, previous, localFiles ? { localFiles } : {});
      added = plan.added.length;
      changed = plan.changed.length;
      unchanged = plan.unchanged;
      if (plan.entries.length) {
        if (plan.bytes > (this.options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES)) {
          skipped.push(`workspace incremental: ${plan.bytes} bytes exceeds the archive limit`);
          writeFileSync(join(root, "WORKSPACE-ARCHIVE-SKIPPED.md"), `The changed workspace files were ${plan.bytes} bytes, above the archive limit.\n`, { mode: 0o600 });
        } else {
          const listPath = `/tmp/agens-archive-${record.id}-files.txt`;
          const remoteTar = `/tmp/agens-archive-${record.id}.tar.gz`;
          await this.options.ssh.writeFile(
            connection,
            listPath,
            `${plan.entries.map((entry) => entry.path).join("\n")}\n`,
            { pinnedHostKey: record.hostKey, timeoutMs: 60_000 },
          );
          const archived = await this.options.ssh.exec(
            connection,
            `tar -czf ${shellQuote(remoteTar)} -C ${shellQuote(this.remoteRoot)} -T ${shellQuote(listPath)}`,
            { pinnedHostKey: record.hostKey, timeoutMs: 10 * 60_000 },
          );
          if (archived.code !== 0) throw new Error(archived.stderr.trim() || `tar exit ${archived.code}`);
          const localTar = join(root, `workspace-incremental-${Date.now()}.tar.gz`);
          await this.options.ssh.download(connection, remoteTar, localTar, { pinnedHostKey: record.hostKey, timeoutMs: 10 * 60_000 });
          bytes += statSync(localTar).size;
          execFileSync("tar", ["-xzf", localTar, "-C", workspacePath]);
          rmSync(localTar, { force: true });
          await this.options.ssh.exec(connection, `rm -f ${shellQuote(remoteTar)} ${shellQuote(listPath)}`, { pinnedHostKey: record.hostKey, timeoutMs: 60_000 });
          writeArchiveManifest(manifestPath, mergeArchiveManifest(previous, remote, this.remoteRoot));
        }
      } else {
        writeArchiveManifest(manifestPath, mergeArchiveManifest(previous, remote, this.remoteRoot));
      }
    } catch (cause) {
      errors.push(`workspace incremental: ${cause instanceof Error ? cause.message : String(cause)}`);
    }

    return finish(errors.length ? "partial" : "complete");
  }

  async terminate(args: { instanceId?: string; all?: boolean; archive?: boolean; archiveTimeoutMs?: number } = {}): Promise<GpuInstanceRecord[]> {
    const records = args.instanceId
      ? [this.terminableRecord(args.instanceId)]
      : this.options.registry.list(this.options.env).filter((record) => record.status !== "destroyed");
    if (!records.length) return [];

    const terminated: GpuInstanceRecord[] = [];
    for (const record of records) {
      let archiveState: "complete" | "partial" | "failed" | undefined;
      let archiveErrors: string[] = [];
      if (args.archive !== false) {
        const timeout = Math.max(1, args.archiveTimeoutMs ?? this.options.archiveTimeoutMs ?? DEFAULT_ARCHIVE_TIMEOUT_MS);
        const deadline = this.now() + timeout;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeout);
        });
        try {
          this.progress("archive", record.id);
          const result = await Promise.race([this.archiveInstance(record, { deadline }), timedOut]);
          if (result) {
            archiveState = result.state;
            archiveErrors = result.errors;
          } else {
            archiveState = "partial";
            archiveErrors = [`archive timed out after ${timeout} ms`];
            this.options.registry.event("gpu.archive.timeout", { timeout }, record.id);
          }
        } catch (cause) {
          archiveState = "failed";
          archiveErrors = [cause instanceof Error ? cause.message : String(cause)];
          this.options.registry.event("gpu.archive.failed", { error: archiveErrors[0] }, record.id);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      let destroyError: string | undefined;
      try {
        await (await this.gateway()).destroyInstance(record.providerId);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (!/not found|404|does not exist/i.test(message)) destroyError = message;
        this.options.registry.event("gpu.terminate.failed", { error: message }, record.id);
      }

      const updated = this.options.registry.update(record.id, {
        status: destroyError ? "error" : "destroyed",
        connection: undefined,
        idleDeadlineAt: undefined,
        ...(archiveState ? { archiveState, archiveAt: this.now(), archiveErrors } : {}),
        ...(destroyError ? { error: `terminate failed: ${destroyError}` } : { error: undefined }),
      }) ?? record;
      this.options.registry.event("gpu.instance.destroyed", { providerId: record.providerId, archiveState, destroyError }, record.id);
      terminated.push(updated);
    }
    return terminated;
  }

  private terminableRecord(id: string): GpuInstanceRecord {
    const record = this.options.registry.get(id);
    if (!record) {
      throw new GpuProviderError(`No GPU instance matches "${id}".`, { code: "not_found", status: 404 });
    }
    return record;
  }

  async touch(id?: string): Promise<void> {
    const record = this.activeRecord(id);
    if (record.status !== "running") return;
    this.options.registry.update(record.id, {
      lastActivityAt: this.now(),
      idleDeadlineAt: this.options.config.budget.keepAlive
        ? undefined
        : this.now() + this.options.config.budget.idleTimeoutMinutes * 60_000,
    });
  }

  private connectionForInstance(instance: GpuInstance): GpuConnection | undefined {
    const direct = instance.directConnection;
    if (direct && (this.options.config.provider.runtype === "ssh_direct" || this.options.config.provider.runtype === "jupyter_direct")) {
      return direct;
    }
    return instance.connection ?? direct;
  }

  private connectionCandidates(instance: GpuInstance): GpuConnection[] {
    const direct = instance.directConnection;
    const proxy = instance.connection;
    const ordered = this.options.config.provider.runtype === "ssh_direct" || this.options.config.provider.runtype === "jupyter_direct"
      ? [direct, proxy]
      : [proxy, direct];
    const seen = new Set<string>();
    return ordered.filter((entry): entry is GpuConnection => {
      if (!entry) return false;
      const key = `${entry.host}:${entry.port}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private connectionFor(record: GpuInstanceRecord): GpuConnection {
    if (record.provisionState && record.provisionState !== "ready") {
      throw new GpuProviderError(
        `GPU instance ${record.id} is still ${record.provisionState}. Use gpu.status ${record.id} and retry when provisionState is ready.`,
        { code: "provisioning", status: 409, retryable: true },
      );
    }
    if (record.status !== "running" || !record.connection) {
      throw new GpuProviderError(`GPU instance ${record.id} is ${record.status}, not running.`, { code: "instance_not_running", status: 409 });
    }
    return record.connection;
  }

  private resolveJob(id?: string): GpuJobRecord {
    const jobs = this.options.registry.listJobs(this.options.env);
    const job = id
      ? this.options.registry.getJob(id)
      : jobs.find((entry) => ["queued", "syncing", "running"].includes(entry.status)) ?? jobs[0];
    if (!job) {
      throw new GpuProviderError(id ? `No GPU job matches "${id}".` : "No GPU job has been started for this environment.", { code: "not_found", status: 404 });
    }
    return job;
  }

  /** All cloud-gpu env values go over SSH stdin; nothing is written to the instance. */
  private jobSecrets(): string {
    const values: Record<string, string> = {};
    for (const [name, entry] of Object.entries(this.options.config.env)) {
      // Prefer the agens host environment, then the installed environment's
      // .env/manifest. This keeps GPU jobs aligned with the local HF/Kaggle
      // credentials without putting secrets in the template.
      const value = entry.fromEnv
        ? process.env[entry.fromEnv] ?? this.options.manifest.spec.env[entry.fromEnv]
        : entry.value;
      if (value !== undefined && value !== "") values[name] = value;
    }
    return JSON.stringify(values);
  }

  async sync(args: { includeData?: boolean; dryRun?: boolean } = {}): Promise<SyncResult> {
    this.progress("sync", args.dryRun ? "dry run" : "uploading changes");
    const record = this.activeRecord();
    const connection = this.connectionFor(record);
    const result = await syncWorkspace({
      localRoot: this.options.localRoot,
      remoteRoot: this.remoteRoot,
      connection,
      ssh: this.options.ssh,
      pinnedHostKey: record.hostKey,
      includeData: args.includeData === true,
      dryRun: args.dryRun === true,
    });
    if (!args.dryRun) {
      this.options.registry.event("gpu.sync", {
        added: result.added.length,
        changed: result.changed.length,
        deleted: result.deleted.length,
        bytes: result.bytes,
      }, record.id);
      await this.touch(record.id);
    }
    return result;
  }

  async files(args: { path?: string } = {}): Promise<Array<{ path: string; size: number }>> {
    const record = this.activeRecord();
    const connection = this.connectionFor(record);
    const requested = (args.path ?? "").trim().replace(/^\.\/+/, "");
    if (requested.startsWith("/") || requested.split("/").includes("..")) {
      throw new GpuProviderError("path must stay inside the workspace.", { code: "invalid_path", status: 400 });
    }
    const result = await this.options.ssh.exec(
      connection,
      `cd ${shellQuote(this.remoteRoot)} && find . -path './.agens' -prune -o -type f -printf '%P\\t%s\\n' 2>/dev/null | sort | head -1000`,
      { pinnedHostKey: record.hostKey },
    );
    if (result.code !== 0) {
      throw new GpuProviderError(`Could not list the workspace: ${result.stderr.trim() || `exit ${result.code}`}`, { code: "ssh_failed", status: 502 });
    }
    const files = result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [path, size] = line.split("\t");
        return { path: path ?? "", size: Number(size ?? 0) };
      })
      .filter((entry) => entry.path && (!requested || entry.path === requested || entry.path.startsWith(`${requested}/`)));
    await this.touch(record.id);
    return files;
  }

  async startJob(args: { entrypoint: string; argv?: string[]; includeData?: boolean; maxRuntimeMinutes?: number }): Promise<GpuJobRecord> {
    const record = this.activeRecord();
    const connection = this.connectionFor(record);
    const active = this.options.registry.listJobs(this.options.env, record.id)
      .find((job) => ["queued", "syncing", "running"].includes(job.status));
    if (active) {
      throw new GpuProviderError(`This workspace already has an active job: ${active.id} (${active.status}).`, { code: "job_active", status: 409 });
    }
    const entrypoint = args.entrypoint.trim();
    if (!entrypoint || entrypoint.startsWith("/") || entrypoint.split(/[\\/]/).includes("..")) {
      throw new GpuProviderError("entrypoint must be a relative path inside the workspace.", { code: "invalid_entrypoint", status: 400 });
    }
    const argv = (args.argv ?? []).map(String);
    const jobId = randomId("gpujob");
    const jobDir = `${jobsDir(this.remoteRoot)}/${jobId}`;
    const snapshotDir = `${jobDir}/src`;

    this.options.registry.event("gpu.job.syncing", { jobId, entrypoint }, record.id);
    this.progress("snapshot", jobId);
    const sync = await this.sync({ includeData: args.includeData === true });

    const copy = await this.options.ssh.exec(
      connection,
      `mkdir -p ${shellQuote(snapshotDir)} && tar -C ${shellQuote(this.remoteRoot)} --exclude=.agens -cf - . | tar -C ${shellQuote(snapshotDir)} -xf -`,
      { pinnedHostKey: record.hostKey, timeoutMs: 10 * 60_000 },
    );
    if (copy.code !== 0) {
      throw new GpuProviderError(`Could not create the job snapshot: ${copy.stderr.trim() || `exit ${copy.code}`}`, { code: "snapshot_failed", status: 502 });
    }

    const snapshotHash = createHash("sha256").update(JSON.stringify(sync.manifest.files)).digest("hex");
    const request = {
      id: jobId,
      workspace: snapshotDir,
      entrypoint,
      argv,
      cwd: ".",
      max_runtime_minutes: args.maxRuntimeMinutes ?? this.options.config.budget.maxRuntimeMinutes,
      venv: record.venvPath ?? `${this.remoteRoot}/.agens/venv`,
      created_at: Date.now(),
    };
    await this.options.ssh.writeFile(
      connection,
      `${jobDir}/request.json`,
      `${JSON.stringify(request, null, 2)}\n`,
      { pinnedHostKey: record.hostKey },
    );

    const submit = await this.options.ssh.execWithInput(
      connection,
      runnerCommand(this.remoteRoot, `submit --job-id ${shellQuote(jobId)} --env-stdin`),
      this.jobSecrets(),
      { pinnedHostKey: record.hostKey, timeoutMs: 120_000 },
    );
    if (submit.code !== 0) {
      throw new GpuProviderError(`The GPU runner rejected the job: ${submit.stderr.trim() || submit.stdout.trim() || `exit ${submit.code}`}`, { code: "job_submit_failed", status: 502 });
    }
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(submit.stdout.trim() || "{}") as Record<string, unknown>;
    } catch {
      throw new GpuProviderError(`The GPU runner returned an invalid response: ${submit.stdout.slice(0, 300)}`, { code: "job_submit_failed", status: 502 });
    }
    if (parsed.ok === false) {
      throw new GpuProviderError(`The GPU runner rejected the job: ${String(parsed.error ?? "unknown error")}`, { code: "job_submit_failed", status: 502 });
    }

    const job: GpuJobRecord = {
      id: jobId,
      env: this.options.env,
      instanceId: record.id,
      providerId: record.providerId,
      entrypoint,
      argv,
      snapshotHash,
      status: "running",
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
      createdAt: Date.now(),
      ...(typeof parsed.started_at === "number" ? { startedAt: parsed.started_at } : {}),
    };
    this.options.registry.addJob(job);
    this.progress("job", jobId);
    this.options.registry.event("gpu.job.started", { jobId, entrypoint, snapshotHash }, record.id);
    await this.touch(record.id);
    return job;
  }

  async jobStatus(id?: string): Promise<GpuJobRecord> {
    const job = this.resolveJob(id);
    const record = this.options.registry.get(job.instanceId);
    if (!record?.connection) {
      if (["queued", "syncing", "running"].includes(job.status)) {
        return this.options.registry.updateJob(job.id, { status: "lost", finishedAt: Date.now() }) ?? job;
      }
      return job;
    }
    const result = await this.options.ssh.exec(
      record.connection,
      runnerCommand(this.remoteRoot, `status --job-id ${shellQuote(job.id)}`),
      { pinnedHostKey: record.hostKey },
    );
    if (result.code !== 0) {
      throw new GpuProviderError(`Could not read the job status: ${result.stderr.trim() || `exit ${result.code}`}`, { code: "ssh_failed", status: 502 });
    }
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(result.stdout.trim() || "{}") as Record<string, unknown>;
    } catch {
      throw new GpuProviderError(`The GPU runner returned an invalid status: ${result.stdout.slice(0, 300)}`, { code: "job_status_failed", status: 502 });
    }
    const state = typeof parsed.state === "string" ? parsed.state as GpuJobRecord["status"] : job.status;
    const updated = this.options.registry.updateJob(job.id, {
      status: state,
      ...(typeof parsed.exit_code === "number" ? { exitCode: parsed.exit_code } : {}),
      ...(typeof parsed.finished_at === "number" ? { finishedAt: parsed.finished_at } : {}),
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
    }) ?? job;
    if (["succeeded", "failed", "cancelled", "timed_out", "lost"].includes(updated.status)) {
      this.options.registry.event("gpu.job.finished", { jobId: job.id, status: updated.status, exitCode: updated.exitCode }, record.id);
      await this.touch(record.id);
    }
    return updated;
  }

  async jobLogs(
    id: string | undefined,
    args: { stream?: "stdout" | "stderr" | "both"; tail?: number } = {},
  ): Promise<{ job: GpuJobRecord; logs: { stdout?: string; stderr?: string } }> {
    const job = this.resolveJob(id);
    const record = this.options.registry.get(job.instanceId);
    if (!record?.connection) {
      throw new GpuProviderError("The GPU instance is not running, so its logs are no longer reachable.", { code: "instance_not_running", status: 409 });
    }
    const stream = args.stream === "stdout" || args.stream === "stderr" ? args.stream : "both";
    const tail = Math.max(0, Math.min(5000, Math.round(args.tail ?? 200)));
    const result = await this.options.ssh.exec(
      record.connection,
      runnerCommand(this.remoteRoot, `logs --job-id ${shellQuote(job.id)} --stream ${stream} --tail ${tail}`),
      { pinnedHostKey: record.hostKey },
    );
    if (result.code !== 0) {
      throw new GpuProviderError(`Could not read the job logs: ${result.stderr.trim() || `exit ${result.code}`}`, { code: "ssh_failed", status: 502 });
    }
    let parsed: { logs?: { stdout?: string; stderr?: string } } = {};
    try {
      parsed = JSON.parse(result.stdout.trim() || "{}") as { logs?: { stdout?: string; stderr?: string } };
    } catch {
      throw new GpuProviderError(`The GPU runner returned invalid logs: ${result.stdout.slice(0, 300)}`, { code: "job_logs_failed", status: 502 });
    }
    await this.touch(record.id);
    return { job, logs: parsed.logs ?? {} };
  }

  async cancelJob(id?: string): Promise<GpuJobRecord> {
    const job = this.resolveJob(id);
    const record = this.options.registry.get(job.instanceId);
    if (record?.connection) {
      const result = await this.options.ssh.exec(
        record.connection,
        runnerCommand(this.remoteRoot, `cancel --job-id ${shellQuote(job.id)}`),
        { pinnedHostKey: record.hostKey },
      );
      if (result.code !== 0) {
        throw new GpuProviderError(`Could not cancel the job: ${result.stderr.trim() || `exit ${result.code}`}`, { code: "job_cancel_failed", status: 502 });
      }
    }
    const updated = this.options.registry.updateJob(job.id, { status: "cancelled", finishedAt: Date.now() }) ?? job;
    this.options.registry.event("gpu.job.cancelled", { jobId: job.id }, job.instanceId);
    return updated;
  }

  async fetch(args: { jobId: string; paths: string[]; dest?: string }): Promise<{ jobId: string; dest: string; files: string[] }> {
    this.progress("fetch", args.jobId);
    const job = this.options.registry.getJob(args.jobId);
    if (!job) throw new GpuProviderError(`No GPU job matches "${args.jobId}".`, { code: "not_found", status: 404 });
    const record = this.options.registry.get(job.instanceId);
    if (!record?.connection) {
      throw new GpuProviderError("The GPU instance is not running, so its artifacts are no longer reachable.", { code: "instance_not_running", status: 409 });
    }
    if (!args.paths.length) throw new GpuProviderError("paths must name at least one file.", { code: "invalid_path", status: 400 });
    const destination = (args.dest ?? `artifacts/gpu/${job.id}`).trim();
    if (destination.startsWith("/") || destination.split("/").includes("..")) {
      throw new GpuProviderError("dest must be a relative path inside the project.", { code: "invalid_path", status: 400 });
    }
    const root = resolve(this.options.localRoot);
    const base = resolve(root, destination);
    if (base !== root && !base.startsWith(root + sep)) {
      throw new GpuProviderError("dest escapes the project.", { code: "invalid_path", status: 400 });
    }
    const files: string[] = [];
    for (const path of args.paths) {
      const clean = path.trim();
      if (!clean || clean.startsWith("/") || clean.split("/").includes("..")) {
        throw new GpuProviderError(`Invalid artifact path: ${path}`, { code: "invalid_path", status: 400 });
      }
      const remote = `${jobsDir(this.remoteRoot)}/${job.id}/src/${clean}`;
      const local = join(base, clean);
      mkdirSync(dirname(local), { recursive: true, mode: 0o700 });
      await this.options.ssh.download(record.connection, remote, local, { pinnedHostKey: record.hostKey });
      files.push(clean);
    }
    await this.touch(record.id);
    return { jobId: job.id, dest: destination, files };
  }

  describe(): GpuDescribe {
    const { config, manifest } = this.options;
    return {
      env: this.options.env,
      ...(this.options.project ? { project: this.options.project } : {}),
      provider: config.provider.name,
      image: this.image(),
      remoteRoot: this.remoteRoot,
      localRoot: this.options.containerRoot ?? this.remoteRoot,
      venvPath: `${this.remoteRoot}/.agens/venv`,
      pythonPath: `${this.remoteRoot}/.agens/venv/bin/python`,
      gpuName: config.resources.gpuName,
      numGpus: config.resources.numGpus,
      ...(config.resources.minVramGb ? { minVramGb: config.resources.minVramGb } : {}),
      ...(config.resources.minCuda ? { minCuda: config.resources.minCuda } : {}),
      ...(config.packages.pythonVersion ? { pythonVersion: config.packages.pythonVersion } : {}),
      manager: config.packages.manager,
      packages: {
        system: config.packages.system,
        shared: config.packages.python.shared,
        local: config.packages.python.local.packages,
        remote: config.packages.python.remote.packages,
        systemSitePackages: config.packages.systemSitePackages,
      },
      setup: config.setup.map((step) => step.name),
      environment: Object.entries(config.env).map(([name, entry]) => ({
        name,
        secret: entry.secret,
        ...(entry.description ? { description: entry.description } : {}),
        source: entry.fromEnv ? "host" as const : "value" as const,
      })),
      budget: config.budget,
      monolithic: config.monolithic,
    };
  }
}
