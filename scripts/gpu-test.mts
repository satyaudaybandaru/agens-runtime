#!/usr/bin/env tsx
/**
 * GPU execution unit tests. No Docker, no network, no provider spend.
 * Run with `npm run test:gpu`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GpuServiceClient } from "../src/gpu/client.js";
import { GpuManager } from "../src/gpu/manager.js";
import { localPackagePlan, remotePackagePlan } from "../src/gpu/packages.js";
import { rankOffers } from "../src/gpu/ranking.js";
import { archivePathIgnored, filterArchiveFiles, mergeArchiveManifest, parseRemoteArchiveHashes, parseRemoteArchiveListing, planArchive, readArchiveIgnore, type ArchiveManifest } from "../src/gpu/archive.js";
import { collectWorkspace, planSync } from "../src/gpu/sync.js";
import { GpuRegistry } from "../src/gpu/registry.js";
import { FakeProvider } from "../src/gpu/providers/fake.js";
import { VastProvider } from "../src/gpu/providers/vast.js";
import { startGpuService } from "../src/gpu/service.js";
import { callGpuTool } from "../src/gpu/tools.js";
import type { SshManager } from "../src/gpu/ssh.js";
import { normalizeManifest } from "../src/manifest.js";
import { projectContext, type ProjectState } from "../src/runtime/projects.js";

const root = mkdtempSync(join(tmpdir(), "agens-gpu-test-"));
let passed = 0;
const check = (value: unknown, label: string) => {
  assert.ok(value, label);
  passed += 1;
  process.stdout.write(`  ok — ${label}\n`);
};

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function waitForProvision(manager: GpuManager, id: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = await manager.status(id);
    if (record.provisionState === "ready" || record.provisionState === "failed" || record.status === "error") return record;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for GPU ${id} to provision`);
}

function manifestWith(cloudGpu: Record<string, unknown>) {
  return normalizeManifest({
    apiVersion: "agens.dev/v1",
    kind: "Environment",
    metadata: { name: "gpu-test", version: "1.0.0", title: "GPU Test", description: "test", tags: ["gpu"] },
    spec: {
      image: "python:3.12-slim",
      desktop: false,
      workspace: { path: "/workspace", mode: "volume" },
      resources: { cpus: 2, memory: "2g", pids: 256, shm: "512m" },
      runtime: { cua: false },
      "cloud-gpu": cloudGpu,
    },
  }, { directory: root });
}

async function testSchema() {
  process.stdout.write("\nschema\n");
  const defaults = manifestWith({
    packages: { python: { remote: { packages: ["torch==2.5.1"] } } },
  });
  const gpu = defaults.spec.cloudGpu!;
  check(gpu.enabled === true, "cloud-gpu is enabled by default");
  check(gpu.monolithic === true, "monolithic defaults to true");
  check(gpu.budget.idleTimeoutMinutes === 10, "idle timeout defaults to 10 minutes");
  check(gpu.budget.maxCostUsd === null, "unset cost limit is null, not zero");
  check(gpu.provider.name === "vastai", "provider defaults to vastai");
  check(gpu.provider.diskGb === 64, "disk defaults to 64 GB");
  check(gpu.provider.runtype === "ssh_direct", "runtype defaults to ssh_direct");
  check(gpu.resources.numGpus === 1, "num_gpus defaults to 1");
  check(gpu.packages.manager === "uv", "package manager defaults to uv");

  const inherited = manifestWith({ monolithic: false, image: "inherit", packages: { python: { remote: { packages: ["torch"] } } } });
  check(inherited.spec.cloudGpu?.image === "inherit", "image: inherit is preserved for resolution");
  check(inherited.spec.cloudGpu?.monolithic === false, "monolithic: false is preserved");

  const absent = normalizeManifest({
    apiVersion: "agens.dev/v1",
    kind: "Environment",
    metadata: { name: "cpu-only", version: "1.0.0", title: "CPU", description: "test", tags: [] },
    spec: { image: "python:3.12-slim", desktop: false, runtime: { cua: false } },
  }, { directory: root });
  check(absent.spec.cloudGpu === undefined, "cloud-gpu remains optional");
}

async function testSyncPlan() {
  process.stdout.write("\nsync plan\n");
  const syncRoot = join(root, "sync-root");
  mkdirSync(join(syncRoot, "scripts"), { recursive: true });
  mkdirSync(join(syncRoot, "data"), { recursive: true });
  mkdirSync(join(syncRoot, ".git"), { recursive: true });
  writeFileSync(join(syncRoot, "train.py"), "print('train')\n");
  writeFileSync(join(syncRoot, "scripts", "eval.py"), "print('eval')\n");
  writeFileSync(join(syncRoot, "README.md"), "# demo\n");
  writeFileSync(join(syncRoot, "data", "big.bin"), Buffer.alloc(4096));
  writeFileSync(join(syncRoot, "model.pt"), Buffer.alloc(2048));
  writeFileSync(join(syncRoot, ".git", "config"), "secret\n");

  const lean = collectWorkspace(syncRoot, false).map((entry) => entry.path);
  check(lean.includes("train.py") && lean.includes("scripts/eval.py"), "sync includes source files");
  check(!lean.includes("data/big.bin"), "sync excludes data by default");
  check(!lean.includes("model.pt"), "sync excludes checkpoints by default");
  check(!lean.some((path) => path.startsWith(".git/")), "sync excludes .git");
  const full = collectWorkspace(syncRoot, true).map((entry) => entry.path);
  check(full.includes("data/big.bin") && full.includes("model.pt"), "includeData includes data and checkpoints");

  const local = collectWorkspace(syncRoot, false);
  const previous = {
    "train.py": { path: "train.py", size: 1, sha256: "old", mode: 0o644 },
    "old.py": { path: "old.py", size: 1, sha256: "old", mode: 0o644 },
  };
  const plan = planSync(local, previous);
  check(plan.changed.includes("train.py"), "plan marks a changed file");
  check(plan.added.includes("scripts/eval.py") && plan.added.includes("README.md"), "plan marks added files");
  check(plan.deleted.includes("old.py"), "plan marks deleted files from the previous manifest");
  check(!plan.deleted.includes("remote-output.json"), "plan never deletes files it did not sync");
  check(plan.bytes > 0, "plan reports upload bytes");
}

async function testArchivePlan() {
  process.stdout.write("\narchive plan\n");
  const remote = parseRemoteArchiveListing("a.txt\t10\t100.5\nb.txt\t20\t200\n");
  check(remote.length === 2 && remote[0]!.mtimeMs === 100500, "archive listing parses path, size, and mtime");
  const previous: ArchiveManifest = {
    version: 1,
    root: "/workspace",
    generatedAt: 1,
    files: {
      "a.txt": { path: "a.txt", size: 10, mtimeMs: 100500 },
      "old.txt": { path: "old.txt", size: 1, mtimeMs: 1 },
    },
  };
  const plan = planArchive(remote, previous);
  check(plan.added.includes("b.txt") && plan.changed.length === 0, "archive plan transfers only new files");
  check(plan.unchanged === 1 && plan.bytes === 20, "archive plan counts unchanged files and new bytes");
  const localPlan = planArchive(
    [...remote, { path: "local.txt", size: 7, mtimeMs: 300, sha256: sha("local") }, { path: "same-size.txt", size: 7, mtimeMs: 300, sha256: sha("different") }],
    previous,
    { localFiles: new Map([["local.txt", { size: 7, sha256: sha("local") }], ["same-size.txt", { size: 7, sha256: sha("local") }]]) },
  );
  check(!localPlan.added.includes("local.txt"), "archive plan skips a local file only when the hash matches");
  check(localPlan.added.includes("same-size.txt"), "archive plan downloads same-size files with a different hash");
  const hashChange = planArchive(
    [{ path: "append.txt", size: 10, mtimeMs: 100, sha256: sha("new") }],
    { version: 1, root: "/workspace", generatedAt: 1, files: { "append.txt": { path: "append.txt", size: 10, mtimeMs: 100, sha256: sha("old") } } },
  );
  check(hashChange.changed.includes("append.txt"), "archive plan detects a changed hash at the same size and mtime");
  const hashes = parseRemoteArchiveHashes(`${sha("a")}  ./a.txt\n${sha("b")} *b.txt\n`);
  check(hashes.get("a.txt") === sha("a") && hashes.get("b.txt") === sha("b"), "remote sha256sum output maps paths to hashes");
  const merged = mergeArchiveManifest(previous, remote, "/workspace");
  check(Boolean(merged.files["old.txt"] && merged.files["b.txt"]), "archive manifest preserves old entries and adds new ones");
}

async function testArchiveIgnore() {
  process.stdout.write("\narchive ignore\n");
  const ignoreRoot = join(root, "ignore-root");
  mkdirSync(ignoreRoot, { recursive: true });
  writeFileSync(join(ignoreRoot, ".agensignore"), "# local-only\nruns/\n*.pt\n!keep.pt\n/raw.bin\n");
  writeFileSync(join(ignoreRoot, ".ignore"), "cache/\n");
  const patterns = readArchiveIgnore(ignoreRoot);
  check(archivePathIgnored("runs/train/out.txt", patterns), "ignore directory pattern excludes contents");
  check(archivePathIgnored("cache/x.bin", patterns), "the .ignore alias is also read");
  check(archivePathIgnored("weights/best.pt", patterns), "ignore extension pattern excludes any depth");
  check(!archivePathIgnored("weights/keep.pt", patterns), "negated ignore pattern re-includes a path");
  check(archivePathIgnored("raw.bin", patterns), "root-anchored ignore pattern excludes a root file");
  const filtered = filterArchiveFiles([
    { path: "runs/out.txt", size: 1, mtimeMs: 1 },
    { path: "keep.pt", size: 1, mtimeMs: 1 },
    { path: "src/train.py", size: 1, mtimeMs: 1 },
  ], patterns);
  check(filtered.ignored.length === 1 && filtered.files.length === 2, "ignore filter separates excluded and included files");
}

async function testOfferRanking() {
  process.stdout.write("\noffer ranking\n");
  const offers = [
    { id: "fast", provider: "vastai", gpuName: "RTX 3090", numGpus: 1, vramGb: 24, hourlyUsd: 0.30, inetDownMbps: 1000, reliability: 0.99 },
    { id: "cheap", provider: "vastai", gpuName: "RTX 3090", numGpus: 1, vramGb: 24, hourlyUsd: 0.10, inetDownMbps: 200, reliability: 0.999 },
    { id: "mid", provider: "vastai", gpuName: "RTX 3090", numGpus: 1, vramGb: 24, hourlyUsd: 0.20, inetDownMbps: 500, reliability: 0.98 },
    { id: "missing-download", provider: "vastai", gpuName: "RTX 3090", numGpus: 1, vramGb: 24, hourlyUsd: 0.10, reliability: 0.999 },
  ];
  const ranked = rankOffers(offers);
  check(ranked[0]?.id === "fast", "download-weighted ranking picks the fastest host");
  check(ranked.find((offer) => offer.id === "cheap")!.score < ranked[0]!.score, "the cheapest host does not automatically win");
  check(ranked.find((offer) => offer.id === "missing-download")!.scoreParts.download === 0, "missing download scores zero");
  check(ranked.every((offer) => Math.abs((offer.scoreParts.download * 0.5 + offer.scoreParts.reliability * 0.25 + offer.scoreParts.price * 0.25) - offer.score) < 0.00001), "score parts match the 50/25/25 weights");
  const filtered = rankOffers(offers, { maxHourlyPrice: 0.15 });
  check(filtered.length === 2 && filtered[0]!.id === "cheap", "the price cap filters before ranking");
}

async function testProjectContext() {
  process.stdout.write("\nproject context\n");
  const state = {
    version: 1,
    env: "gpu-test",
    slug: "demo",
    title: "Demo",
    root: join(root, "project"),
    workflow: "demo",
    workflowRoot: root,
    main: join(root, "MAIN.md"),
    currentStage: "01-intake",
    status: "active",
    stages: [],
    gpu: { available: true, summary: "1x RTX 4090 via vastai; image pytorch/pytorch:test", tools: ["gpu.provision", "gpu.status"] },
    scripts: [{ name: "prepare", location: "scripts/prepare.py", path: "/workspace/scripts/prepare.py", description: "Prepare the data." }],
    createdAt: 0,
    updatedAt: 0,
  } as ProjectState;
  const context = projectContext(state);
  check(context.includes("GPU Available: 1x RTX 4090 via vastai"), "project context carries the GPU availability line");
  check(context.includes("gpu.provision"), "project context names the GPU tools");
  check(context.includes("## Template scripts (always available)"), "project context carries the template scripts section");
  check(context.includes("/workspace/scripts/prepare.py"), "project context carries the session script path");
  check(context.indexOf("## GPU") < context.indexOf("## Project workflow"), "GPU line sits next to the main workflow");
}

async function testGateway() {
  process.stdout.write("\ngateway\n");
  const provider = new FakeProvider();
  const service = await startGpuService({ provider, token: "test-token", port: 0 });
  try {
    const client = new GpuServiceClient({ baseUrl: service.url!, token: "test-token" });
    const health = await client.health();
    check(health.ok && health.provider === "fake", "gateway health reports the provider");

    const offers = await client.searchOffers({ gpuName: ["RTX 4090"], maxHourlyPrice: 1 });
    check(offers.length > 0 && offers[0]!.gpuName === "RTX 4090", "offers are returned and filtered");

    const created = await client.createInstance({
      offerId: offers[0]!.id,
      image: "pytorch/pytorch:test",
      diskGb: 64,
      runtype: "ssh_direct",
      label: "agens=1;env=gpu-test",
    });
    check(created.status === "running", "create returns a running fake instance");

    const fetched = await client.getInstance(created.id);
    check(fetched.id === created.id, "get returns the instance");
    check(fetched.connection?.host === "127.0.0.1", "get returns a connection");

    const listed = await client.listInstances("env=gpu-test");
    check(listed.length === 1, "list filters by label");

    await client.destroyInstance(created.id);
    const after = await client.getInstance(created.id);
    check(after.status === "destroyed", "destroy marks the instance destroyed");

    const bad = new GpuServiceClient({ baseUrl: service.url!, token: "wrong" });
    await assert.rejects(() => bad.listInstances(), /401|Invalid gateway token/, "the gateway rejects a bad token");
  } finally {
    await service.close();
  }
}

async function testVastAdapter() {
  process.stdout.write("\nvast adapter\n");
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const text = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ method, url: String(url), ...(text ? { body: JSON.parse(text) } : {}) });
    if (String(url).endsWith("/bundles/")) {
      return new Response(JSON.stringify({
        offers: [{ id: 42, gpu_name: "RTX 4090", num_gpus: 1, gpu_ram: 24564, dph_total: 0.42, reliability2: 0.99, inet_down: 900, disk_space: 200, geolocation: "US" }],
      }), { status: 200 });
    }
    if (method === "PUT") {
      return new Response(JSON.stringify({ success: true, new_contract: 777 }), { status: 200 });
    }
    if (method === "GET") {
      return new Response(JSON.stringify({ instances: { id: 777, actual_status: "running", ssh_host: "ssh5.vast.ai", ssh_port: 23066, public_ipaddr: "1.2.3.4", ports: { "22/tcp": [{ HostIp: "0.0.0.0", HostPort: "40192" }] }, gpu_name: "RTX 4090", num_gpus: 1, gpu_ram: 24564, dph_total: 0.42 } }), { status: 200 });
    }
    if (method === "DELETE") return new Response(JSON.stringify({ success: true }), { status: 200 });
    if (String(url).endsWith("/ssh/")) return new Response(JSON.stringify({ success: true, key: { id: 9 } }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const provider = new VastProvider({ apiKey: "test", fetchImpl });
  const offers = await provider.searchOffers({ gpuName: ["RTX 4090"], maxHourlyPrice: 1, minVramGb: 24 });
  check(offers.length === 1 && offers[0]!.vramGb === 24, "Vast offer maps gpu_ram MB to GB");
  check(offers[0]!.hourlyUsd === 0.42, "Vast offer maps dph_total");
  check(calls[0]!.body && (calls[0]!.body as Record<string, unknown>).gpu_name, "Vast search sends gpu_name filter");

  const created = await provider.createInstance({ offerId: "42", image: "pytorch/pytorch:test", diskGb: 64, runtype: "ssh_direct", label: "agens=1" });
  check(created.id === "777", "Vast create reads new_contract");
  const instance = await provider.getInstance("777");
  check(instance.status === "running" && instance.connection?.port === 23066, "Vast status maps the proxy SSH port");
  check(instance.directConnection?.host === "1.2.3.4" && instance.directConnection?.port === 40192, "Vast direct SSH uses the mapped host port for container 22");
  await provider.destroyInstance("777");
  check(calls.some((call) => call.method === "DELETE"), "Vast destroy sends DELETE");

  const key = await provider.registerSshKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest agens");
  check(key.id === "9", "Vast SSH key registration returns the key id");
}

async function testManager() {
  process.stdout.write("\nmanager\n");
  const provider = new FakeProvider();
  const service = await startGpuService({ provider, token: "manager-token", port: 0 });
  const registry = new GpuRegistry(join(root, "registry.json"));
  const clock = { t: Date.now() };
  const ssh = {
    ensureKey: () => ({ privateKey: "test", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest agens", fingerprint: "SHA256:key" }),
    exec: async () => ({ stdout: "NVIDIA GeForce RTX 4090, 24564 MiB\n", stderr: "", code: 0, hostFingerprint: "SHA256:host" }),
    writeFile: async () => "ok",
  } as unknown as SshManager;

  try {
    const manifest = manifestWith({
      monolithic: false,
      provider: { name: "fake" },
      budget: { idle_timeout_minutes: 10, max_cost_usd: 5 },
      packages: {
        python: {
          local: { index: "https://download.pytorch.org/whl/cpu", packages: ["torch==2.5.1"] },
          remote: { index: "https://download.pytorch.org/whl/cu124", packages: ["torch==2.5.1", "ultralytics==8.3.40"] },
          shared: ["numpy==2.1.3"],
        },
        system: ["git"],
      },
      env: { HF_TOKEN: { from_env: "HF_TOKEN", secret: true }, HF_HOME: "/workspace/.cache/huggingface" },
    });
    const manager = new GpuManager({
      env: "gpu-test",
      project: "demo",
      home: root,
      localRoot: join(root, "project"),
      containerRoot: "/workspace/project",
      manifest,
      config: manifest.spec.cloudGpu!,
      client: new GpuServiceClient({ baseUrl: service.url!, token: "manager-token" }),
      registry,
      ssh,
      now: () => clock.t,
      pollIntervalMs: 1,
    });

    const remotePlan = remotePackagePlan(manifest.spec.cloudGpu!, "/workspace/project");
    check(remotePlan.script.includes("venv --seed"), "remote plan creates a uv venv");
    check(remotePlan.script.includes("VIRTUAL_ENV"), "remote plan activates the venv for setup and jobs");
    check(remotePlan.venvPath === "/workspace/project/.agens/venv", "remote venv lives under the session folder");
    const torchLine = remotePlan.script.split("\n").find((line) => line.includes("torch==2.5.1")) ?? "";
    const otherLine = remotePlan.script.split("\n").find((line) => line.includes("ultralytics")) ?? "";
    check(torchLine.includes("download.pytorch.org/whl/cu124"), "remote plan installs torch from the CUDA wheel index");
    check(otherLine.length > 0 && !otherLine.includes("--index-url"), "remote plan installs non-framework packages from PyPI");
    const localPlan = localPackagePlan(manifest.spec.cloudGpu!);
    check(localPlan.script.includes("download.pytorch.org/whl/cpu"), "local plan installs torch from the CPU wheel index");
    check(!localPlan.script.includes("ultralytics"), "monolithic false keeps remote-only packages out of the local plan");

    const description = manager.describe();
    check(description.provider === "vastai" || description.provider === "fake", "describe names the provider");
    check(description.packages.remote.includes("torch==2.5.1"), "describe lists remote packages");
    check(description.environment.some((entry) => entry.name === "HF_TOKEN" && entry.secret), "describe lists secret names without values");
    check(!JSON.stringify(description).includes("hf_secret_value"), "describe never contains a secret value");
    check(description.localRoot === "/workspace/project", "describe shows the container path, not the host path");

    const offers = await manager.offers();
    check(offers.length > 0, "manager searches offers");

    const provisionResult = await callGpuTool(manager, "gpu.provision", {});
    const provisionText = provisionResult.content.map((item) => item.type === "text" ? item.text : "").join("\n");
    check(!provisionResult.isError, "gpu.provision tool accepts the request");
    check(provisionText.includes("Provisioning request accepted"), "gpu.provision returns an immediate acknowledgement");
    check(provisionText.includes("gpu.status"), "gpu.provision tells the agent how to monitor progress");
    const requested = registry.list("gpu-test")[0]!;
    check(requested.status === "provisioning", "provision returns immediately after the provider request");
    check(["requested", "waiting", "ssh", "bootstrap", "runner"].includes(requested.provisionState ?? ""), "provision reports an in-progress phase");
    check(requested.id.startsWith("gpu-"), "manager assigns an internal GPU id");
    check(registry.list("gpu-test").length === 1, "manager persists the instance in the registry");

    const record = await waitForProvision(manager, requested.id);
    check(record.status === "running", "background provisioning reaches running");
    check(record.provisionState === "ready", "background provisioning reaches ready");
    check(record.idleDeadlineAt! > clock.t, "manager sets an idle deadline");

    const reused = await manager.provision();
    check(reused.id === record.id, "provision reuses the active instance unless force is set");

    clock.t += 60 * 60 * 1000;
    const status = await manager.status();
    check(status.accruedUsd > 0.39 && status.accruedUsd < 0.41, "status accrues hourly cost");
    check(status.shutdownInSeconds !== null, "status reports the idle countdown");

    const terminated = await manager.terminate({ all: true, archive: false });
    check(terminated.length === 1 && terminated[0]!.status === "destroyed", "terminate releases the instance");
    check(registry.list("gpu-test")[0]!.status === "destroyed", "termination is durable");

    const reloaded = new GpuRegistry(join(root, "registry.json"));
    check(reloaded.list("gpu-test")[0]!.status === "destroyed", "registry survives a reload");
  } finally {
    await service.close();
  }
}

async function testRecovery() {
  process.stdout.write("\nrecovery\n");
  const provider = new FakeProvider();
  const service = await startGpuService({ provider, token: "recovery-token", port: 0 });
  const registry = new GpuRegistry(join(root, "recovery-registry.json"));
  const ssh = {
    ensureKey: () => ({ privateKey: "test", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest agens", fingerprint: "SHA256:key" }),
    exec: async () => ({ stdout: "NVIDIA GeForce RTX 4090, 24564 MiB\n", stderr: "", code: 0, hostFingerprint: "SHA256:host" }),
    writeFile: async () => "ok",
  } as unknown as SshManager;

  try {
    const manifest = manifestWith({
      monolithic: false,
      provider: { name: "fake" },
      packages: {
        python: {
          local: { index: "https://download.pytorch.org/whl/cpu", packages: ["torch==2.5.1"] },
          remote: { index: "https://download.pytorch.org/whl/cu124", packages: ["torch==2.5.1"] },
          shared: ["numpy==2.1.3"],
        },
        system: [],
      },
      env: {},
    });
    const manager = new GpuManager({
      env: "gpu-recovery",
      project: "demo",
      home: root,
      localRoot: join(root, "recovery-project"),
      containerRoot: "/workspace/project",
      manifest,
      config: manifest.spec.cloudGpu!,
      client: new GpuServiceClient({ baseUrl: service.url!, token: "recovery-token" }),
      registry,
      ssh,
      now: () => Date.now(),
      pollIntervalMs: 1,
    });

    const requested = await manager.provision();
    const record = await waitForProvision(manager, requested.id);
    provider.setStatus(record.providerId, "stopped");
    const stopped = await manager.status(record.id);
    check(stopped.status === "stopped", "status reports an unexpected stop");
    check(!stopped.connection, "unexpected stop clears the SSH connection");

    await manager.reconcile();
    check(registry.get(record.id)?.status === "error", "reconcile retains the stopped instance for recovery");
    await assert.rejects(() => manager.provision(), /error state|existing GPU instance/, "provision refuses to duplicate an unresolved instance");

    const terminated = await manager.terminate({ instanceId: record.id, archive: false });
    check(terminated[0]?.status === "destroyed", "explicit termination releases the stopped instance");

    const nextRequested = await manager.provision();
    const next = await waitForProvision(manager, nextRequested.id);
    check(next.id !== record.id && next.status === "running", "provision recovers with a fresh instance");
    await manager.terminate({ all: true, archive: false });
  } finally {
    await service.close();
  }
}

async function testProvisionFailure() {
  process.stdout.write("\nprovision failure\n");
  const provider = new FakeProvider();
  const service = await startGpuService({ provider, token: "failure-token", port: 0 });
  const registry = new GpuRegistry(join(root, "failure-registry.json"));
  const ssh = {
    ensureKey: () => ({ privateKey: "test", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest agens", fingerprint: "SHA256:key" }),
    exec: async () => ({ stdout: "", stderr: "ssh boom", code: 1, hostFingerprint: "SHA256:host" }),
    writeFile: async () => "ok",
  } as unknown as SshManager;

  try {
    const manifest = manifestWith({
      monolithic: false,
      provider: { name: "fake" },
      packages: { python: { remote: { packages: ["torch==2.5.1"] }, shared: ["numpy==2.1.3"] }, system: [] },
      env: {},
    });
    const manager = new GpuManager({
      env: "gpu-failure",
      project: "demo",
      home: root,
      localRoot: join(root, "failure-project"),
      containerRoot: "/workspace/project",
      manifest,
      config: manifest.spec.cloudGpu!,
      client: new GpuServiceClient({ baseUrl: service.url!, token: "failure-token" }),
      registry,
      ssh,
      now: () => Date.now(),
      pollIntervalMs: 1,
    });

    const requested = await manager.provision();
    check(requested.status === "provisioning", "failure test starts with an accepted request");
    const failed = await waitForProvision(manager, requested.id);
    check(failed.status === "error", "background failure marks the instance error");
    check(failed.provisionState === "failed", "background failure marks provisionState failed");
    check((failed.provisionError ?? "").includes("SSH failed"), "background failure reports the SSH error");
    const providerState = await provider.getInstance(requested.providerId);
    check(providerState.status === "destroyed", "background failure releases the provider instance");
    await manager.terminate({ instanceId: requested.id, archive: false });
  } finally {
    await service.close();
  }
}

async function testArchiveIncremental() {
  process.stdout.write("\nincremental archive\n");
  const provider = new FakeProvider();
  const service = await startGpuService({ provider, token: "archive-token", port: 0 });
  const registry = new GpuRegistry(join(root, "archive-registry.json"));
  const localProject = join(root, "archive-project");
  mkdirSync(localProject, { recursive: true });
  writeFileSync(join(localProject, "train.py"), "0123456789");
  writeFileSync(join(localProject, ".agensignore"), "ignored.log\n");
  let listing = "train.py\t10\t100\ndata/new.bin\t4\t200\nignored.log\t3\t300\n";
  let trainContent = "";
  let remoteHashes = new Map([["train.py", sha("0123456789")], ["data/new.bin", sha("new\n")], ["ignored.log", sha("log")]]);
  let downloads = 0;
  const staging = join(root, "archive-staging");
  const ssh = {
    ensureKey: () => ({ privateKey: "test", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest agens", fingerprint: "SHA256:key" }),
    exec: async (_connection: unknown, command: string) => {
      if (command.includes("sha256sum")) {
        return { stdout: [...remoteHashes].map(([path, hash]) => `${hash}  ./${path}`).join("\n") + "\n", stderr: "", code: 0, hostFingerprint: "SHA256:host" };
      }
      if (command.includes("find . -path ./.agens")) {
        return { stdout: listing, stderr: "", code: 0, hostFingerprint: "SHA256:host" };
      }
      if (command.includes("tar -czf") || command.includes("rm -f")) {
        return { stdout: "", stderr: "", code: 0, hostFingerprint: "SHA256:host" };
      }
      if (command.includes("## pip freeze")) {
        return { stdout: "numpy==2.1.3\n", stderr: "", code: 0, hostFingerprint: "SHA256:host" };
      }
      return { stdout: "NVIDIA GeForce RTX 4090, 24564 MiB\n", stderr: "", code: 0, hostFingerprint: "SHA256:host" };
    },
    writeFile: async () => "ok",
    download: async (_connection: unknown, _remotePath: string, localPath: string) => {
      downloads += 1;
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(join(staging, "data"), { recursive: true });
      if (trainContent) writeFileSync(join(staging, "train.py"), trainContent);
      if (listing.includes("data/new.bin")) writeFileSync(join(staging, "data", "new.bin"), "new\n");
      if (listing.includes("data/extra.bin")) writeFileSync(join(staging, "data", "extra.bin"), "extra\n");
      execFileSync("tar", ["-czf", localPath, "-C", staging, "."]);
      return localPath;
    },
  } as unknown as SshManager;

  try {
    const manifest = manifestWith({
      monolithic: false,
      provider: { name: "fake" },
      packages: {
        python: {
          local: { index: "https://download.pytorch.org/whl/cpu", packages: ["torch==2.5.1"] },
          remote: { index: "https://download.pytorch.org/whl/cu124", packages: ["torch==2.5.1"] },
          shared: ["numpy==2.1.3"],
        },
        system: [],
      },
      env: {},
    });
    const manager = new GpuManager({
      env: "gpu-archive",
      project: "demo",
      home: root,
      localRoot: localProject,
      containerRoot: "/workspace/project",
      manifest,
      config: manifest.spec.cloudGpu!,
      client: new GpuServiceClient({ baseUrl: service.url!, token: "archive-token" }),
      registry,
      ssh,
      now: () => Date.now(),
      pollIntervalMs: 1,
    });

    const requested = await manager.provision();
    const record = await waitForProvision(manager, requested.id);
    const first = await manager.archiveInstance(record);
    check(first.state === "complete" && first.added === 1, "first archive copies only remote-new files");
    check(first.ignored === 1, "first archive excludes paths matched by .agensignore");
    check(downloads === 1, "first archive performs one transfer");
    const archiveRoot = join(root, "gpu", "archive", "gpu-archive", record.id, "workspace");
    check(!existsSync(join(archiveRoot, "train.py")), "archive skips a file already present locally");
    check(existsSync(join(archiveRoot, "data", "new.bin")), "archive extracts nested new files");
    check(!existsSync(join(archiveRoot, "ignored.log")), "ignored remote files are not extracted locally");

    const second = await manager.archiveInstance(record);
    check(second.added === 0 && second.changed === 0 && second.unchanged === 2, "second archive sees only unchanged files");
    check(downloads === 1, "second archive transfers nothing");

    listing = "train.py\t13\t300\ndata/new.bin\t4\t200\ndata/extra.bin\t5\t400\nignored.log\t3\t300\n";
    trainContent = "new content\n";
    remoteHashes = new Map([["train.py", sha("new content\n")], ["data/new.bin", sha("new\n")], ["data/extra.bin", sha("extra\n")], ["ignored.log", sha("log")]]);
    const third = await manager.archiveInstance(record);
    check(third.changed === 1 && third.added === 1, "third archive sees one changed and one new file");
    check(downloads === 2, "third archive performs one incremental transfer");
    check(readFileSync(join(archiveRoot, "train.py"), "utf8") === "new content\n", "incremental archive updates changed files");
    check(existsSync(join(archiveRoot, "data", "extra.bin")), "incremental archive adds new files");
    await manager.terminate({ all: true, archive: false });
  } finally {
    await service.close();
  }
}

async function main() {
  try {
    await testSchema();
    await testSyncPlan();
    await testArchivePlan();
    await testArchiveIgnore();
    await testOfferRanking();
    await testProjectContext();
    await testGateway();
    await testVastAdapter();
    await testManager();
    await testRecovery();
    await testProvisionFailure();
    await testArchiveIncremental();
    process.stdout.write(`\nall ${passed} GPU checks passed\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await main();
