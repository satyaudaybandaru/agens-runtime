#!/usr/bin/env tsx
/**
 * Live GPU execution test: provision -> sync -> job -> logs -> fetch -> terminate.
 * Uses a minimal package set so the image pull and bootstrap stay short.
 *
 *   AGENS_GPU_LIVE=1 npm run test:gpu-job
 *
 * This spends real money. The template budget caps the hourly price, runtime,
 * and total instance cost. The instance is always terminated in `finally`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agensPaths } from "../src/config.js";
import { closeGpuGateways, gpuClient } from "../src/gpu/gateway.js";
import { GpuManager } from "../src/gpu/manager.js";
import { GpuRegistry } from "../src/gpu/registry.js";
import { SshManager } from "../src/gpu/ssh.js";
import { normalizeManifest } from "../src/manifest.js";

if (process.env.AGENS_GPU_LIVE !== "1") {
  process.stdout.write("gpu-job: set AGENS_GPU_LIVE=1 to run against the real provider\n");
  process.exit(0);
}

const root = mkdtempSync(join(tmpdir(), "agens-gpu-job-"));
const project = join(root, "project");
mkdirSync(project, { recursive: true });
writeFileSync(join(project, "train.py"), `import json, sys
import torch

print("torch", torch.__version__, flush=True)
print("cuda", torch.cuda.is_available(), flush=True)
device = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
print("device", device, flush=True)
tensor = torch.randn(512, 512, device="cuda" if torch.cuda.is_available() else "cpu")
value = float((tensor @ tensor).sum().item())
with open("out.json", "w") as handle:
    json.dump({"cuda": torch.cuda.is_available(), "device": device, "sum": value, "argv": sys.argv[1:]}, handle)
print("wrote out.json", flush=True)
`);

const manifest = normalizeManifest({
  apiVersion: "agens.dev/v1",
  kind: "Environment",
  metadata: { name: "gpu-live-job", version: "1.0.0", title: "GPU Live Job", description: "live test", tags: ["gpu"] },
  spec: {
    image: "python:3.12-slim",
    desktop: false,
    runtime: { cua: false },
    "cloud-gpu": {
      monolithic: false,
      provider: {
        name: "vastai",
        runtype: "ssh_direct",
        disk_gb: 30,
        default_image: "pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime",
        cancel_unavail: true,
      },
      budget: {
        max_hourly_price: 0.5,
        max_runtime_minutes: 5,
        max_cost_usd: 1.0,
        idle_timeout_minutes: 10,
        keep_alive: false,
      },
      resources: {
        gpu_name: ["RTX 3090"],
        num_gpus: 1,
        min_vram_gb: 24,
        verified: true,
        min_inet_down_mbps: 100,
      },
      packages: {
        manager: "pip",
        system_site_packages: true,
        system: [],
        python: {
          shared: [],
          local: { packages: [] },
          remote: { packages: ["numpy==2.1.3"] },
        },
      },
      setup: [
        { name: "verify-cuda", run: "python -c \"import torch; print('setup cuda', torch.cuda.is_available())\"", timeout_minutes: 5 },
      ],
      env: {},
    },
  },
}, { directory: root });

const config = manifest.spec.cloudGpu!;
const paths = agensPaths();
const registry = new GpuRegistry(join(root, "registry.json"));
const ssh = new SshManager(join(paths.home, "gpu", "ssh"));
const manager = new GpuManager({
  env: "gpu-live-job",
  project: "live-job",
  home: paths.home,
  localRoot: project,
  containerRoot: "/workspace/project",
  remoteRoot: "/workspace/project",
  manifest,
  config,
  client: () => gpuClient(paths.home, config),
  registry,
  ssh,
  provisionTimeoutMs: 15 * 60_000,
  pollIntervalMs: 10_000,
});

let instanceId: string | undefined;
const cleanup = async () => {
  try { await manager.terminate({ all: true }); } catch { /* best effort */ }
};
process.on("uncaughtException", (error) => {
  process.stderr.write(`uncaught: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  void cleanup().finally(() => process.exit(1));
});
process.on("unhandledRejection", (error) => {
  process.stderr.write(`unhandled: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  void cleanup().finally(() => process.exit(1));
});

try {
  const record = await manager.provision();
  instanceId = record.id;
  process.stdout.write(`provisioned ${record.id} ${record.gpuName ?? "?"} $${(record.hourlyUsd ?? 0).toFixed(3)}/hr\n`);

  const sync = await manager.sync();
  process.stdout.write(`sync: ${sync.added.length} added, ${sync.changed.length} changed, ${sync.bytes} bytes\n`);

  const files = await manager.files();
  process.stdout.write(`files: ${files.map((file) => file.path).join(", ")}\n`);

  const job = await manager.startJob({ entrypoint: "train.py", argv: ["--smoke"] });
  process.stdout.write(`job ${job.id} ${job.status}\n`);

  let status = job;
  const deadline = Date.now() + 5 * 60_000;
  while (!["succeeded", "failed", "cancelled", "timed_out", "lost"].includes(status.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    status = await manager.jobStatus(job.id);
    process.stdout.write(`status: ${status.status}\n`);
  }

  const logs = await manager.jobLogs(job.id, { tail: 100 });
  process.stdout.write(`--- stdout ---\n${logs.logs.stdout ?? ""}\n--- stderr ---\n${logs.logs.stderr ?? ""}\n`);
  if (status.status !== "succeeded") throw new Error(`job ended as ${status.status}`);

  const fetched = await manager.fetch({ jobId: job.id, paths: ["out.json"] });
  const output = JSON.parse(readFileSync(join(project, fetched.dest, "out.json"), "utf8")) as { cuda: boolean; device: string };
  process.stdout.write(`fetched: ${fetched.files.join(", ")} -> ${fetched.dest}\n`);
  process.stdout.write(`cuda: ${output.cuda} device: ${output.device}\n`);
  if (!output.cuda) throw new Error("the job did not see a CUDA device");

  const terminated = await manager.terminate({ all: true });
  instanceId = undefined;
  process.stdout.write(`terminated: ${terminated.length}\n`);

  const archiveRoot = join(paths.home, "gpu", "archive", "gpu-live-job", record.id);
  process.stdout.write(`archive: ${archiveRoot}\n`);
  for (const name of ["venv-packages.txt", "archive.json", "workspace.tar.gz", join("jobs", job.id, "workspace.tar.gz"), join("jobs", job.id, "stdout.log")]) {
    const file = join(archiveRoot, name);
    if (!existsSync(file)) throw new Error(`archive is missing ${name}`);
    process.stdout.write(`  archived ${name} (${statSync(file).size} bytes)\n`);
  }
} finally {
  if (instanceId) {
    const terminated = await manager.terminate({ all: true });
    process.stdout.write(`terminated: ${terminated.length}\n`);
  }
  await closeGpuGateways();
  rmSync(root, { recursive: true, force: true });
}
