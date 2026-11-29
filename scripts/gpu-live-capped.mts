#!/usr/bin/env tsx
/**
 * Capped live GPU test. Hard limit: 5 minutes wall clock.
 *
 * Uses a small Python image so image loading does not dominate the window.
 * Proves provision -> SSH -> venv -> sync -> job -> logs -> fetch -> archive ->
 * terminate. It does not prove CUDA; the ml-lab template keeps the CUDA image.
 *
 *   AGENS_GPU_LIVE=1 npm run test:gpu-capped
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
  process.stdout.write("gpu-capped: set AGENS_GPU_LIVE=1 to run against the real provider\n");
  process.exit(0);
}

const HARD_CAP_MS = 5 * 60_000;
const started = Date.now();
const deadline = started + HARD_CAP_MS - 20_000;
const marks: Array<{ phase: string; at: number; detail?: string }> = [];
let phase = "init";
let instanceId: string | undefined;
let jobId: string | undefined;
let finished = false;

const mark = (next: string, detail?: string) => {
  phase = next;
  marks.push({ phase: next, at: Date.now(), ...(detail ? { detail } : {}) });
  process.stdout.write(`[+${((Date.now() - started) / 1000).toFixed(2)}s] ${next}${detail ? `: ${detail}` : ""}\n`);
};

const root = mkdtempSync(join(tmpdir(), "agens-gpu-capped-"));
const project = join(root, "project");
mkdirSync(project, { recursive: true });
writeFileSync(join(project, "train.py"), `import json, os, sys
print("hello from gpu job", flush=True)
print("VIRTUAL_ENV", os.environ.get("VIRTUAL_ENV"), flush=True)
print("cwd", os.getcwd(), flush=True)
print("argv", sys.argv[1:], flush=True)
with open("out.json", "w") as handle:
    json.dump({"ok": True, "venv": os.environ.get("VIRTUAL_ENV"), "cwd": os.getcwd(), "argv": sys.argv[1:]}, handle)
print("wrote out.json", flush=True)
`);

const manifest = normalizeManifest({
  apiVersion: "agens.dev/v1",
  kind: "Environment",
  metadata: { name: "gpu-capped", version: "1.0.0", title: "GPU Capped", description: "capped live test", tags: ["gpu"] },
  spec: {
    image: "python:3.12-slim",
    desktop: false,
    runtime: { cua: false },
    "cloud-gpu": {
      monolithic: false,
      image: "python:3.12-slim",
      provider: {
        name: "vastai",
        runtype: "ssh_direct",
        disk_gb: 10,
        cancel_unavail: true,
      },
      budget: {
        max_hourly_price: 0.5,
        max_runtime_minutes: 3,
        max_cost_usd: 0.25,
        idle_timeout_minutes: 10,
        keep_alive: false,
      },
      resources: {
        gpu_name: ["RTX 3090", "RTX 4090"],
        num_gpus: 1,
        min_vram_gb: 24,
        verified: true,
        min_inet_down_mbps: 200,
      },
      packages: {
        manager: "uv",
        system_site_packages: false,
        system: [],
        python: {
          shared: [],
          local: { packages: [] },
          remote: { packages: [] },
        },
      },
      setup: [
        { name: "hello", run: "python -c \"print('setup ok')\"", timeout_minutes: 1 },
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
  env: "gpu-capped",
  project: "capped",
  home: paths.home,
  localRoot: project,
  containerRoot: "/workspace/project",
  remoteRoot: "/workspace/project",
  manifest,
  config,
  client: () => gpuClient(paths.home, config),
  registry,
  ssh,
  provisionTimeoutMs: HARD_CAP_MS - 30_000,
  pollIntervalMs: 5_000,
  onProgress: (event) => mark(event.phase, event.detail),
});

const cleanup = async (archive: boolean) => {
  try {
    await manager.terminate({ all: true, archive });
  } catch {
    // Best effort. The provision failure path also destroys the instance.
  }
};

const hardStop = setTimeout(() => {
  if (finished) return;
  process.stderr.write(`\n[+${((Date.now() - started) / 1000).toFixed(2)}s] HARD CAP at phase ${phase}\n`);
  void cleanup(false).finally(() => {
    finished = true;
    process.exit(124);
  });
}, HARD_CAP_MS);

try {
  mark("start");
  const record = await manager.provision({ deadline });
  instanceId = record.id;
  mark("provisioned", `${record.id} ${record.gpuName ?? "?"}`);

  const sync = await manager.sync();
  mark("synced", `${sync.added.length} added, ${sync.bytes} bytes`);

  const files = await manager.files();
  mark("files", files.map((file) => file.path).join(", "));

  const job = await manager.startJob({ entrypoint: "train.py", argv: ["--capped"] });
  jobId = job.id;
  mark("job-started", job.id);

  let status = job;
  while (!["succeeded", "failed", "cancelled", "timed_out", "lost"].includes(status.status)) {
    if (Date.now() > deadline) throw new Error(`job did not finish before the deadline (${status.status})`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    status = await manager.jobStatus(job.id);
    mark("job-status", status.status);
  }
  const logs = await manager.jobLogs(job.id, { tail: 100 });
  mark("logs", `stdout ${(logs.logs.stdout ?? "").length} bytes`);
  process.stdout.write(`--- stdout ---\n${logs.logs.stdout ?? ""}\n--- stderr ---\n${logs.logs.stderr ?? ""}\n`);
  if (status.status !== "succeeded") throw new Error(`job ended as ${status.status}`);

  const fetched = await manager.fetch({ jobId: job.id, paths: ["out.json"] });
  const output = JSON.parse(readFileSync(join(project, fetched.dest, "out.json"), "utf8")) as { ok: boolean; venv: string; cwd: string };
  mark("fetched", `${fetched.dest}/out.json`);
  if (!output.ok || !output.venv) throw new Error("the job did not run inside the session venv");
  process.stdout.write(`venv: ${output.venv}\ncwd: ${output.cwd}\n`);

  const terminated = await manager.terminate({ all: true });
  instanceId = undefined;
  mark("terminated", `${terminated.length} instance(s)`);

  const archiveRoot = join(paths.home, "gpu", "archive", "gpu-capped", record.id);
  for (const name of ["venv-packages.txt", "archive.json", "workspace.tar.gz", join("jobs", job.id, "workspace.tar.gz"), join("jobs", job.id, "stdout.log")]) {
    const file = join(archiveRoot, name);
    if (!existsSync(file)) throw new Error(`archive is missing ${name}`);
    process.stdout.write(`  archived ${name} (${statSync(file).size} bytes)\n`);
  }
  mark("archived", archiveRoot);
  finished = true;
  clearTimeout(hardStop);
  process.stdout.write(`\nPASS in ${((Date.now() - started) / 1000).toFixed(2)}s\n`);
} catch (cause) {
  process.stderr.write(`\nFAIL at phase ${phase}: ${cause instanceof Error ? cause.message : String(cause)}\n`);
  process.exitCode = 1;
} finally {
  if (instanceId) await cleanup(false);
  await closeGpuGateways();
  rmSync(root, { recursive: true, force: true });
  clearTimeout(hardStop);
  process.stdout.write(`\nphase timings:\n${marks.map((entry) => `  +${((entry.at - started) / 1000).toFixed(2)}s  ${entry.phase}${entry.detail ? `: ${entry.detail}` : ""}`).join("\n")}\n`);
  process.stdout.write(`total: ${((Date.now() - started) / 1000).toFixed(2)}s\n`);
}
