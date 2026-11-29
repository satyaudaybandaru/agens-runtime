#!/usr/bin/env tsx
/**
 * Read-only live Vast.ai check through agens's gateway and manager.
 * No instance is created. Requires a configured key.
 *
 *   AGENS_GPU_LIVE=1 npm run test:gpu-live
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { agensPaths } from "../src/config.js";
import { closeGpuGateways, gpuClient } from "../src/gpu/gateway.js";
import { GpuManager } from "../src/gpu/manager.js";
import { GpuRegistry } from "../src/gpu/registry.js";
import type { SshManager } from "../src/gpu/ssh.js";
import { readManifest } from "../src/manifest.js";

if (process.env.AGENS_GPU_LIVE !== "1") {
  process.stdout.write("gpu-live: set AGENS_GPU_LIVE=1 to run against the real provider\n");
  process.exit(0);
}

const repo = resolve(import.meta.dirname, "..", "..");
const manifest = readManifest(join(repo, "ml-lab"));
const config = manifest.spec.cloudGpu;
if (!config?.enabled) throw new Error("ml-lab does not enable cloud-gpu");
const paths = agensPaths();
const root = mkdtempSync(join(tmpdir(), "agens-gpu-live-"));
const ssh = {
  ensureKey: () => ({ privateKey: "", publicKey: "", fingerprint: "" }),
  exec: async () => { throw new Error("read-only check must not open SSH"); },
} as unknown as SshManager;

try {
  const manager = new GpuManager({
    env: "ml-lab-live-check",
    project: "readonly",
    home: paths.home,
    localRoot: "/workspace",
    containerRoot: "/workspace",
    manifest,
    config,
    client: () => gpuClient(paths.home, config),
    registry: new GpuRegistry(join(root, "registry.json")),
    ssh,
  });

  const description = manager.describe();
  process.stdout.write(`provider: ${description.provider}\n`);
  process.stdout.write(`image: ${description.image}\n`);
  process.stdout.write(`remote packages: ${description.packages.remote.length}\n`);
  process.stdout.write(`local packages: ${description.packages.local.length}\n`);
  process.stdout.write(`budget: ${JSON.stringify(description.budget)}\n`);

  const offers = await manager.offers({ limit: 3 });
  process.stdout.write(`offers: ${offers.length}\n`);
  for (const offer of offers) {
    process.stdout.write(`  ${offer.id} ${offer.gpuName} ${offer.vramGb ?? "?"}GB $${offer.hourlyUsd.toFixed(3)}/hr\n`);
  }

  const instances = await manager.list(true);
  process.stdout.write(`registry instances: ${instances.length}\n`);
  const terminated = await manager.terminate({ all: true });
  process.stdout.write(`terminated: ${terminated.length}\n`);
} finally {
  await closeGpuGateways();
  rmSync(root, { recursive: true, force: true });
}
