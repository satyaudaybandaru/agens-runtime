import type { ToolDefinition, ToolResult } from "../types.js";
import type { GpuManager } from "./manager.js";
import { GpuProviderError, type GpuInstanceRecord, type GpuJobRecord } from "./types.js";

const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });
const error = (value: string): ToolResult => ({ content: [{ type: "text", text: value }], isError: true });

function duration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "disabled";
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes ? `${minutes}m ${rest}s` : `${rest}s`;
}

function gpuLabel(record: GpuInstanceRecord): string {
  if (!record.gpuName) return "GPU details pending";
  const count = record.numGpus && record.numGpus > 1 ? `${record.numGpus}x ` : "";
  return `${count}${record.gpuName}${record.vramGb ? ` (${record.vramGb} GB)` : ""}`;
}

/** Agent-safe view: never exposes SSH credentials, provider ids, or host paths. */
function recordView(record: GpuInstanceRecord & { shutdownInSeconds?: number | null; budgetRemainingUsd?: number | null }) {
  return {
    id: record.id,
    status: record.status,
    provisionState: record.provisionState ?? null,
    provisionError: record.provisionError ?? null,
    providerStatus: record.providerStatus ?? null,
    gpu: gpuLabel(record),
    image: record.image,
    hourlyUsd: record.hourlyUsd ?? null,
    accruedUsd: record.accruedUsd,
    budgetRemainingUsd: record.budgetRemainingUsd ?? null,
    shutdownInSeconds: record.shutdownInSeconds ?? null,
    archiveState: record.archiveState ?? null,
    archiveAdded: record.archiveAdded ?? null,
    archiveChanged: record.archiveChanged ?? null,
    archiveUnchanged: record.archiveUnchanged ?? null,
    archiveIgnored: record.archiveIgnored ?? null,
    createdAt: record.createdAt,
    ...(record.error ? { error: record.error } : {}),
  };
}

function jobView(job: GpuJobRecord) {
  return {
    id: job.id,
    instanceId: job.instanceId,
    status: job.status,
    entrypoint: job.entrypoint,
    argv: job.argv,
    snapshotHash: job.snapshotHash,
    pid: job.pid ?? null,
    exitCode: job.exitCode ?? null,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
  };
}

function jobText(job: GpuJobRecord): string {
  const lines = [
    `${job.id} — ${job.status}`,
    `Entrypoint: ${job.entrypoint}${job.argv.length ? ` ${job.argv.join(" ")}` : ""}`,
    `Instance: ${job.instanceId}`,
    job.pid !== undefined ? `PID: ${job.pid}` : "",
    job.exitCode !== undefined ? `Exit code: ${job.exitCode}` : "",
    job.startedAt ? `Started: ${new Date(job.startedAt).toISOString()}` : "",
    job.finishedAt ? `Finished: ${new Date(job.finishedAt).toISOString()}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

function recordText(record: GpuInstanceRecord & { shutdownInSeconds?: number | null; budgetRemainingUsd?: number | null }): string {
  const lines = [
    `${record.id} — ${record.status}`,
    record.provisionState ? `Provisioning: ${record.provisionState}${record.provisionError ? ` — ${record.provisionError}` : ""}` : "",
    record.providerStatus && record.providerStatus !== record.status ? `Provider status: ${record.providerStatus}` : "",
    `GPU: ${gpuLabel(record)}`,
    `Image: ${record.image}`,
    record.hourlyUsd ? `Price: $${record.hourlyUsd.toFixed(2)}/hr; accrued $${record.accruedUsd.toFixed(4)}${record.budgetRemainingUsd !== null && record.budgetRemainingUsd !== undefined ? `; $${record.budgetRemainingUsd.toFixed(2)} budget remaining` : ""}` : "",
    `Idle shutdown: ${duration(record.shutdownInSeconds)}`,
    record.archiveState ? `Archive: ${record.archiveState}${record.archiveAdded !== undefined ? ` (+${record.archiveAdded} new, ~${record.archiveChanged ?? 0} changed${record.archiveIgnored ? `, ${record.archiveIgnored} ignored` : ""})` : ""}` : "",
    record.error ? `Error: ${record.error}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

export const GPU_TOOLS: ToolDefinition[] = [
  {
    name: "gpu.offers",
    description: "Search remote GPU offers and prices without provisioning anything. Use this before gpu.provision when the hardware class or cost matters.",
    inputSchema: {
      type: "object",
      properties: {
        gpuName: { type: "string", description: "Override the template GPU name for this search, for example RTX 4090." },
        maxHourlyPrice: { type: "number", description: "Only return offers at or below this USD/hour price." },
        limit: { type: "number", description: "Maximum offers to return. Default 10." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.provision",
    description: "Request a remote GPU for this environment, or return the existing instance. Returns immediately after the provider accepts or rejects the request; use gpu.status to follow waiting, SSH, bootstrap, runner, and ready phases. Do not sync, start a job, or expect logs until provisionState is ready. Billing starts at this call and continues until gpu.terminate or the idle watchdog releases it.",
    inputSchema: {
      type: "object",
      properties: {
        offerId: { type: "string", description: "A specific offer id from gpu.offers. Omit to use the cheapest matching offer." },
        gpuName: { type: "string", description: "Override the template GPU name for this provision." },
        image: { type: "string", description: "Override the template or provider image." },
        diskGb: { type: "number", description: "Override the template disk size in GB." },
        force: { type: "boolean", description: "Provision another instance even if this environment already owns an active one." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.list",
    description: "List GPU instances owned by this environment. Pass refresh: true to query the provider for current states.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "Query the provider instead of using the durable registry only." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.status",
    description: "Show the GPU instance, provisioning phase (requested, waiting, ssh, bootstrap, runner, ready, failed), provider status, hardware, accrued cost, remaining budget, idle shutdown countdown, and readiness. Omit instanceId for the active instance.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: { type: "string", description: "Internal GPU id. Omit for the active instance." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.describe",
    description: "Describe the remote execution contract: image, GPU constraints, Python version, packages, setup steps, environment variable names, budget, and paths. Read this before writing a remote entrypoint.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "gpu.terminate",
    description: "Terminate one GPU instance, or every instance owned by this environment. Before release, copies only remote files whose SHA-256 is not already present locally; project-root .agensignore or .ignore patterns are excluded. Job metadata and logs stay in the durable registry.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: { type: "string", description: "Internal GPU id. Omit with all: true to release everything in this environment." },
        all: { type: "boolean", description: "Terminate every active GPU instance owned by this environment." },
        archive: { type: "boolean", description: "Copy only new/changed files to the local archive before release. Default true; set false for an immediate release." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.sync",
    description: "Synchronize the local project into the remote GPU workspace. Only new and changed files are uploaded; deletions are limited to files agens previously synced. Data and checkpoints are excluded unless includeData is true. This is a synchronous transfer with a fixed two-minute SSH timeout, not a bulk upload path: do not use includeData for a large dataset or checkpoint; fetch or generate that data on the remote, or narrow the payload. Use dryRun first to see the size. gpu.job.start performs its own sync and snapshot before running.",
    inputSchema: {
      type: "object",
      properties: {
        includeData: { type: "boolean", description: "Include data/, models/, checkpoints/, runs/, and large model files. Default false." },
        dryRun: { type: "boolean", description: "Report the diff without transferring anything." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.files",
    description: "List files in the remote GPU workspace, relative to the synced project root. This is the live workspace, not an immutable job snapshot. Use before gpu.job.start to confirm the entrypoint is present.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional subdirectory relative to the workspace root." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.job.start",
    description: "Sync the workspace, create an immutable job snapshot, and start the entrypoint through the persistent runner. One workspace has one active job; call gpu.job.status first and cancel or wait before starting another. The job runs inside its snapshot working directory, not at the local project path: use relative output paths (for example runs/... or artifacts/...) so results stay in the snapshot and gpu.fetch can retrieve them. The job continues if the SSH connection drops. Use gpu.job.status and gpu.job.logs to monitor it.",
    inputSchema: {
      type: "object",
      properties: {
        entrypoint: { type: "string", description: "Relative path inside the workspace, for example scripts/train.py." },
        argv: { type: "array", items: { type: "string" }, description: "Arguments passed to the entrypoint." },
        includeData: { type: "boolean", description: "Include data/, models/, checkpoints/, runs/, and large model files in the snapshot. Default false." },
        maxRuntimeMinutes: { type: "number", description: "Override the template's per-job runtime cap." },
      },
      required: ["entrypoint"],
      additionalProperties: false,
    },
  },
  {
    name: "gpu.job.status",
    description: "Read one GPU job, or the active job when jobId is omitted. Reconciles the remote runner state with the durable registry.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Internal job id. Omit for the active or most recent job." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.job.logs",
    description: "Read stdout/stderr from a GPU job. Defaults to the last 200 lines of both streams. Logs are only reachable while the GPU instance is running; fetch logs and result files before gpu.terminate.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Internal job id. Omit for the active or most recent job." },
        stream: { type: "string", enum: ["stdout", "stderr", "both"], description: "Default both." },
        tail: { type: "number", description: "Lines to return from the end. 0 returns the full log." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.job.cancel",
    description: "Cancel a GPU job's process group. The instance stays running for another job.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Internal job id. Omit for the active job." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gpu.fetch",
    description: "Download selected files from an immutable job snapshot into the local project, under artifacts/gpu/<jobId> by default. Paths must be exact files present in the snapshot; verify them against the job logs or the script's own output. gpu.files shows the live workspace, not the snapshot. A job writes into its snapshot working directory, so outputs written to absolute paths such as /workspace/project/... are outside the snapshot and cannot be fetched. Directories are not supported. Fetch before gpu.terminate.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Internal job id." },
        paths: { type: "array", items: { type: "string" }, description: "Relative file paths inside the job workspace." },
        dest: { type: "string", description: "Relative destination directory inside the project. Default artifacts/gpu/<jobId>." },
      },
      required: ["jobId", "paths"],
      additionalProperties: false,
    },
  },
];

export async function callGpuTool(manager: GpuManager, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    if (name === "gpu.offers") {
      const offers = await manager.offers({
        ...(typeof args.gpuName === "string" ? { gpuName: args.gpuName } : {}),
        ...(typeof args.maxHourlyPrice === "number" ? { maxHourlyPrice: args.maxHourlyPrice } : {}),
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
      });
      if (!offers.length) return text("No GPU offers match those constraints. Relax the GPU name, price, or template resource filters.");
      const limit = typeof args.limit === "number" ? Math.max(1, Math.min(50, Math.round(args.limit))) : 10;
      const display = offers.slice(0, limit);
      const lines = display.map((offer) => [
        `${offer.id} — ${offer.numGpus > 1 ? `${offer.numGpus}x ` : ""}${offer.gpuName}${offer.vramGb ? ` (${offer.vramGb} GB)` : ""}`,
        `  $${offer.hourlyUsd.toFixed(3)}/hr${offer.reliability !== undefined ? `; reliability ${(offer.reliability * 100).toFixed(1)}%` : ""}${offer.inetDownMbps ? `; ${offer.inetDownMbps} Mbps down` : ""}${offer.diskGb ? `; ${offer.diskGb} GB disk` : ""}${offer.geolocation ? `; ${offer.geolocation}` : ""}`,
        offer.score !== undefined ? `  score ${offer.score.toFixed(3)} (download ${offer.scoreParts?.download.toFixed(3)}, reliability ${offer.scoreParts?.reliability.toFixed(3)}, price ${offer.scoreParts?.price.toFixed(3)})` : "",
      ].filter(Boolean).join("\n"));
      return {
        content: [{ type: "text", text: lines.join("\n\n") }],
        structuredContent: { offers: display, ranked: offers.length },
      };
    }

    if (name === "gpu.provision") {
      const record = await manager.provision({
        ...(typeof args.offerId === "string" ? { offerId: args.offerId } : {}),
        ...(typeof args.gpuName === "string" ? { gpuName: args.gpuName } : {}),
        ...(typeof args.image === "string" ? { image: args.image } : {}),
        ...(typeof args.diskGb === "number" ? { diskGb: args.diskGb } : {}),
        ...(args.force === true ? { force: true } : {}),
      });
      const view = recordView(record);
      const pending = record.provisionState !== undefined
        && record.provisionState !== "ready"
        && record.provisionState !== "failed";
      const message = pending
        ? `Provisioning request accepted for ${record.id} (${record.provisionState}). Billing starts now. Use gpu.status ${record.id} to monitor; wait for provisionState=ready before syncing or starting a job.`
        : `${recordText(record)}\n\nRemote workspace: /workspace. Use gpu.describe for the installed contract and gpu.status to monitor.`;
      return {
        content: [{ type: "text", text: message }],
        structuredContent: { instance: view },
      };
    }

    if (name === "gpu.list") {
      const records = await manager.list(args.refresh === true);
      if (!records.length) return text("No GPU instances are owned by this environment. Call gpu.provision to create one.");
      return {
        content: [{ type: "text", text: records.map((record) => recordText(record)).join("\n\n") }],
        structuredContent: { instances: records.map(recordView) },
      };
    }

    if (name === "gpu.status") {
      const record = await manager.status(typeof args.instanceId === "string" ? args.instanceId : undefined);
      return {
        content: [{ type: "text", text: recordText(record) }],
        structuredContent: { instance: recordView(record) },
      };
    }

    if (name === "gpu.describe") {
      const description = manager.describe();
      return {
        content: [{ type: "text", text: JSON.stringify(description, null, 2) }],
        structuredContent: { gpu: description },
      };
    }

    if (name === "gpu.sync") {
      const result = await manager.sync({
        ...(args.includeData === true ? { includeData: true } : {}),
        ...(args.dryRun === true ? { dryRun: true } : {}),
      });
      const prefix = args.dryRun === true ? "Dry run" : "Sync complete";
      return {
        content: [{
          type: "text",
          text: `${prefix}: ${result.added.length} added, ${result.changed.length} changed, ${result.deleted.length} deleted, ${result.unchanged} unchanged, ${(result.bytes / 1024 / 1024).toFixed(2)} MB.`,
        }],
        structuredContent: {
          added: result.added,
          changed: result.changed,
          deleted: result.deleted,
          unchanged: result.unchanged,
          bytes: result.bytes,
          manifestFiles: Object.keys(result.manifest.files).length,
        },
      };
    }

    if (name === "gpu.files") {
      const files = await manager.files({ ...(typeof args.path === "string" ? { path: args.path } : {}) });
      return {
        content: [{
          type: "text",
          text: files.length
            ? files.map((file) => `${file.path} (${(file.size / 1024).toFixed(1)} KB)`).join("\n")
            : "No files match. Run gpu.sync first.",
        }],
        structuredContent: { files },
      };
    }

    if (name === "gpu.job.start") {
      const entrypoint = typeof args.entrypoint === "string" ? args.entrypoint : "";
      if (!entrypoint) return error("gpu.job.start requires entrypoint.");
      const job = await manager.startJob({
        entrypoint,
        ...(Array.isArray(args.argv) ? { argv: args.argv.filter((value): value is string => typeof value === "string") } : {}),
        ...(args.includeData === true ? { includeData: true } : {}),
        ...(typeof args.maxRuntimeMinutes === "number" ? { maxRuntimeMinutes: args.maxRuntimeMinutes } : {}),
      });
      return {
        content: [{ type: "text", text: `Started ${jobText(job)}\n\nUse gpu.job.status and gpu.job.logs to monitor it.` }],
        structuredContent: { job: jobView(job) },
      };
    }

    if (name === "gpu.job.status") {
      const job = await manager.jobStatus(typeof args.jobId === "string" ? args.jobId : undefined);
      return {
        content: [{ type: "text", text: jobText(job) }],
        structuredContent: { job: jobView(job) },
      };
    }

    if (name === "gpu.job.logs") {
      const result = await manager.jobLogs(
        typeof args.jobId === "string" ? args.jobId : undefined,
        {
          ...(args.stream === "stdout" || args.stream === "stderr" || args.stream === "both" ? { stream: args.stream } : {}),
          ...(typeof args.tail === "number" ? { tail: args.tail } : {}),
        },
      );
      const sections = [
        result.logs.stdout ? `## stdout\n${result.logs.stdout}` : "",
        result.logs.stderr ? `## stderr\n${result.logs.stderr}` : "",
      ].filter(Boolean);
      return {
        content: [{ type: "text", text: `${jobText(result.job)}\n\n${sections.join("\n\n") || "(no output yet)"}` }],
        structuredContent: { job: jobView(result.job), logs: result.logs },
      };
    }

    if (name === "gpu.job.cancel") {
      const job = await manager.cancelJob(typeof args.jobId === "string" ? args.jobId : undefined);
      return {
        content: [{ type: "text", text: `Cancelled ${job.id}. The GPU instance is still running.` }],
        structuredContent: { job: jobView(job) },
      };
    }

    if (name === "gpu.fetch") {
      const jobId = typeof args.jobId === "string" ? args.jobId : "";
      const paths = Array.isArray(args.paths) ? args.paths.filter((value): value is string => typeof value === "string") : [];
      if (!jobId || !paths.length) return error("gpu.fetch requires jobId and paths.");
      const result = await manager.fetch({
        jobId,
        paths,
        ...(typeof args.dest === "string" ? { dest: args.dest } : {}),
      });
      return {
        content: [{ type: "text", text: `Fetched ${result.files.length} file(s) from ${result.jobId} to ${result.dest}.` }],
        structuredContent: result,
      };
    }

    if (name === "gpu.terminate") {
      const terminated = await manager.terminate({
        ...(typeof args.instanceId === "string" ? { instanceId: args.instanceId } : {}),
        ...(args.all === true ? { all: true } : {}),
        ...(typeof args.archive === "boolean" ? { archive: args.archive } : {}),
      });
      if (!terminated.length) return text("No active GPU instances to terminate.");
      const complete = terminated.filter((record) => record.archiveState === "complete").length;
      const partial = terminated.filter((record) => record.archiveState === "partial").length;
      const failed = terminated.filter((record) => record.archiveState === "failed").length;
      const ignored = terminated.reduce((total, record) => total + (record.archiveIgnored ?? 0), 0);
      return {
        content: [{ type: "text", text: `Terminated ${terminated.length} GPU instance(s): ${terminated.map((record) => record.id).join(", ")}. Archive: ${complete} complete, ${partial} partial, ${failed} failed${ignored ? `, ${ignored} path(s) ignored` : ""}.` }],
        structuredContent: { terminated: terminated.map(recordView), archived: complete, partial, failed, ignored },
      };
    }

    return error(`Unknown GPU tool: ${name}`);
  } catch (cause) {
    if (cause instanceof GpuProviderError) {
      return {
        content: [{ type: "text", text: `${cause.message}${cause.retryable ? " Retry may succeed." : ""}` }],
        isError: true,
        structuredContent: { error: { code: cause.code, message: cause.message, retryable: cause.retryable } },
      };
    }
    return error(cause instanceof Error ? cause.message : String(cause));
  }
}
