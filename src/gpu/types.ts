/** Provider-agnostic GPU execution types. Provider code lives in providers/. */

export type GpuProviderName = "vastai" | "fake" | (string & {});

export type GpuRuntype = "ssh_direct" | "ssh" | "jupyter_direct";

export type GpuInstanceStatus =
  | "provisioning"
  | "loading"
  | "running"
  | "stopped"
  | "exited"
  | "offline"
  | "unknown"
  | "destroyed"
  | "error";

export interface GpuConnection {
  host: string;
  port: number;
  user: string;
}

export interface GpuOffer {
  id: string;
  provider: string;
  gpuName: string;
  numGpus: number;
  vramGb?: number;
  hourlyUsd: number;
  reliability?: number;
  inetDownMbps?: number;
  diskGb?: number;
  geolocation?: string;
  cudaMaxGood?: number;
  /** Set by rankOffers. */
  score?: number;
  scoreParts?: { download: number; reliability: number; price: number };
}

export interface GpuOfferQuery {
  gpuName?: string[];
  numGpus?: number;
  minVramGb?: number;
  minCuda?: string;
  minReliability?: number;
  verified?: boolean;
  minInetDownMbps?: number;
  minDiskGb?: number;
  maxHourlyPrice?: number | null;
  limit?: number;
  runtype?: GpuRuntype;
}

export interface GpuInstance {
  /** Provider instance id. */
  id: string;
  provider: string;
  status: GpuInstanceStatus;
  connection?: GpuConnection;
  /** Direct SSH endpoint (public IP:22) when the provider exposes one. */
  directConnection?: GpuConnection;
  gpuName?: string;
  numGpus?: number;
  vramGb?: number;
  hourlyUsd?: number;
  label?: string;
  image?: string;
  createdAt?: number;
}

export interface GpuCreateRequest {
  offerId: string;
  image: string;
  diskGb: number;
  runtype: GpuRuntype;
  label: string;
  onstart?: string;
  env?: Record<string, string>;
  cancelUnavail?: boolean;
  clientToken?: string;
}

export interface GpuSshKey {
  id?: string;
  fingerprint?: string;
}

export interface GpuProvider {
  readonly name: string;
  searchOffers(query: GpuOfferQuery): Promise<GpuOffer[]>;
  createInstance(request: GpuCreateRequest): Promise<GpuInstance>;
  getInstance(id: string): Promise<GpuInstance>;
  listInstances(label?: string): Promise<GpuInstance[]>;
  destroyInstance(id: string): Promise<void>;
  registerSshKey(publicKey: string): Promise<GpuSshKey>;
}

export class GpuProviderError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;

  constructor(message: string, options: { code?: string; status?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = "GpuProviderError";
    this.code = options.code ?? "provider_error";
    this.status = options.status ?? 502;
    this.retryable = options.retryable ?? false;
  }
}

export type GpuProvisionState =
  | "requested"
  | "waiting"
  | "ssh"
  | "bootstrap"
  | "runner"
  | "ready"
  | "failed";

export interface GpuInstanceRecord {
  /** Internal agens id. Agents never see the provider id unless they ask for it. */
  id: string;
  env: string;
  project?: string;
  provider: string;
  providerId: string;
  label: string;
  status: GpuInstanceStatus;
  /** agens-side readiness. `status` can be running before this reaches ready. */
  provisionState?: GpuProvisionState;
  provisionError?: string;
  provisionStartedAt?: number;
  provisionUpdatedAt?: number;
  /** Last status reported by the provider while agens prepares the instance. */
  providerStatus?: GpuInstanceStatus;
  image: string;
  gpuName?: string;
  numGpus?: number;
  vramGb?: number;
  hourlyUsd?: number;
  connection?: GpuConnection;
  hostKey?: string;
  /** Per-instance uv virtual environment used by every job. */
  venvPath?: string;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  idleDeadlineAt?: number;
  maxCostUsd?: number | null;
  accruedUsd: number;
  /** Local user-visible archive created before termination. Never exposed to the agent. */
  archivePath?: string;
  /** Incremental archive state after termination. */
  archiveState?: "complete" | "partial" | "failed";
  archiveAt?: number;
  archiveErrors?: string[];
  archiveAdded?: number;
  archiveChanged?: number;
  archiveUnchanged?: number;
  archiveIgnored?: number;
  error?: string;
}

export type GpuJobStatus =
  | "queued"
  | "syncing"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "lost";

export interface GpuJobRecord {
  id: string;
  env: string;
  instanceId: string;
  providerId: string;
  entrypoint: string;
  argv: string[];
  snapshotHash: string;
  status: GpuJobStatus;
  pid?: number;
  exitCode?: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  requestKey?: string;
  /** Local user-visible archive for this job. Never exposed to the agent. */
  archivePath?: string;
}

export interface GpuDescribe {
  env: string;
  project?: string;
  provider: string;
  image: string;
  remoteRoot: string;
  localRoot: string;
  venvPath: string;
  pythonPath: string;
  gpuName: string[];
  numGpus: number;
  minVramGb?: number;
  minCuda?: string;
  pythonVersion?: string;
  manager: "uv" | "pip";
  packages: {
    system: string[];
    shared: string[];
    local: string[];
    remote: string[];
    systemSitePackages: boolean;
  };
  setup: string[];
  environment: Array<{ name: string; secret: boolean; description?: string; source: "value" | "host" }>;
  budget: {
    maxHourlyPrice: number | null;
    maxRuntimeMinutes: number | null;
    maxCostUsd: number | null;
    idleTimeoutMinutes: number;
    keepAlive: boolean;
  };
  monolithic: boolean;
}
