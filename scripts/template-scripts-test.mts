#!/usr/bin/env tsx
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeManifest } from "../src/manifest.js";
import { agentScripts, copyScriptsToHost, scriptMounts, scriptsBlock, stageTemplateScripts } from "../src/template-scripts.js";
import { agentManifest } from "../src/mcp/agent-surface.js";

const root = mkdtempSync(join(tmpdir(), "agens-template-scripts-"));
let passed = 0;
const check = (value: unknown, label: string) => {
  assert.ok(value, label);
  passed += 1;
  process.stdout.write(`  ok — ${label}\n`);
};

try {
  mkdirSync(join(root, "scripts", "tools"), { recursive: true });
  writeFileSync(join(root, "scripts", "prepare.py"), "print('prepare')\n");
  writeFileSync(join(root, "scripts", "tools", "run.sh"), "#!/bin/sh\necho run\n");

  const manifest = normalizeManifest({
    apiVersion: "agens.dev/v1",
    kind: "Environment",
    metadata: { name: "scripts-test", version: "1.0.0", title: "Scripts Test", description: "test", tags: [] },
    spec: {
      image: "python:3.12-slim",
      desktop: false,
      workspace: { path: "/workspace", mode: "volume" },
      resources: { cpus: 1, memory: "1g", pids: 128, shm: "128m" },
      runtime: { cua: false },
      scripts: [
        "scripts/prepare.py",
        { name: "tools", location: "scripts/tools", description: "Run the helper tools." },
      ],
    },
  }, { directory: root });

  check(manifest.spec.scripts.length === 2, "manifest normalizes script strings and objects");
  check(manifest.spec.scripts[0]?.name === "prepare", "script name is derived from the file");
  check(manifest.spec.scripts[1]?.name === "tools" && manifest.spec.scripts[1]?.description === "Run the helper tools.", "script name and description are preserved");
  const agents = agentScripts(manifest.spec.scripts, "/workspace");
  check(agents[0]?.path === "/workspace/scripts/prepare.py", "agent path uses the session workspace");
  const block = scriptsBlock(agents);
  check(block.includes("tools") && block.includes("/workspace/scripts/tools") && block.includes("Run the helper tools."), "always-on scripts block includes name, path, and usage description");
  const view = agentManifest(manifest);
  check(view.spec.scripts.length === 2 && view.spec.scripts[0]?.path === "/workspace/scripts/prepare.py", "envs_inspect manifest exposes script paths");

  const target = join(root, "project");
  mkdirSync(target, { recursive: true });
  copyScriptsToHost(root, target, manifest.spec.scripts);
  check(existsSync(join(target, "scripts", "prepare.py")), "script file is copied into the project");
  check(existsSync(join(target, "scripts", "tools", "run.sh")), "script folder is copied recursively");

  const staging = join(root, "staging");
  stageTemplateScripts(root, staging, manifest.spec.scripts);
  check(existsSync(join(staging, "scripts", "prepare.py")), "script file is staged for the environment");
  check(existsSync(join(staging, "scripts", "tools", "run.sh")), "script folder is staged recursively");
  if (process.platform !== "win32") {
    check((statSync(join(staging, "scripts", "prepare.py")).mode & 0o777) === 0o555, "staged script is executable and not writable");
  }
  const mounts = scriptMounts(staging, "/workspace", manifest.spec.scripts);
  check(mounts.length === 2 && mounts.every((mount) => mount.readonly), "script file mounts are not writable");
  check(mounts.some((mount) => mount.target === "/workspace/scripts/prepare.py"), "script file keeps its target path");
  check(mounts.some((mount) => mount.target === "/workspace/scripts/tools/run.sh"), "script folder contents keep their target paths");

  assert.throws(() => normalizeManifest({
    apiVersion: "agens.dev/v1",
    kind: "Environment",
    metadata: { name: "bad-scripts", version: "1.0.0", title: "Bad", description: "test", tags: [] },
    spec: {
      image: "python:3.12-slim",
      scripts: [{ name: "same", location: "scripts/prepare.py" }, { name: "same", location: "scripts/tools" }],
    },
  }, { directory: root }), /Duplicate template script name/);
  check(true, "duplicate script names are rejected");

  assert.throws(() => normalizeManifest({
    apiVersion: "agens.dev/v1",
    kind: "Environment",
    metadata: { name: "escape-scripts", version: "1.0.0", title: "Escape", description: "test", tags: [] },
    spec: { image: "python:3.12-slim", scripts: ["../outside.py"] },
  }, { directory: root }), /must stay inside/);
  check(true, "script locations cannot escape the template");

  process.stdout.write(`\nall ${passed} template-script checks passed\n`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
