#!/usr/bin/env tsx
/**
 * Unit test for the .env template file: descriptions, disclosure policy,
 * legacy spec.env compatibility, agent redaction, and project context.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { agensPaths } from "../src/config.js";
import { disclosedEnvVariables, disclosureEnvBlock, mergeEnvFileText, parseEnvFile } from "../src/env-file.js";
import { readManifest } from "../src/manifest.js";
import { agentManifest } from "../src/mcp/agent-surface.js";
import { projectContext, readStagedWorkflow, removeProjectData, scaffoldProject } from "../src/runtime/projects.js";

let failed = 0;
const check = (ok: boolean, message: string) => {
  process.stdout.write(`  ${ok ? "ok —" : "FAILED"} ${message}\n`);
  if (!ok) failed += 1;
};

const home = mkdtempSync(join(tmpdir(), "agens-env-file-test-"));
const envDir = join(home, "env-file-test");
const workflowDir = join(envDir, "workflows", "demo");

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

write(join(envDir, "environment.agens"), `apiVersion: agens.dev/v1
kind: Environment
metadata:
  name: env-file-test
  version: 1.0.0
  title: Env file test
spec:
  image: debian:12-slim
  desktop: false
  envFile: .env
  env:
    LEGACY: visible
  references:
    - name: General web search
      description: Start broad with the exact error text.
    - name: Papers with Code
      url: https://paperswithcode.com/
      description: SOTA tables and linked code.
  container:
    command: ["sleep", "infinity"]
`);
write(join(envDir, ".env"), `disclosure:
  DATASET_ROOT:
    value: /workspace/shared/datasets
    description: Put datasets here.
  FLAG: true
nonDisclosure:
  PRIVATE_CACHE:
    value: /tmp/private
    description: Hidden path.
`);

const manifest = readManifest(envDir);
check(manifest.spec.envFile === ".env", "envFile path is recorded");
check(manifest.spec.env.DATASET_ROOT === "/workspace/shared/datasets", "disclosure value is injected");
check(manifest.spec.env.FLAG === "true", "scalar disclosure value is normalized");
check(manifest.spec.env.PRIVATE_CACHE === "/tmp/private", "non-disclosure value is injected");
check(manifest.spec.env.LEGACY === "visible", "legacy spec.env still reaches the container");
check(manifest.spec.envDisclosure?.FLAG?.value === "true", "disclosure metadata is kept");
check(manifest.spec.envNonDisclosure?.PRIVATE_CACHE?.description === "Hidden path.", "non-disclosure description is kept");
check(manifest.spec.envNonDisclosure?.LEGACY === undefined, "legacy spec.env is not reclassified as hidden");
check(manifest.spec.references?.length === 2, "references are parsed");
check(manifest.spec.references?.[1]?.url === "https://paperswithcode.com/", "reference URL is kept");

const disclosed = disclosedEnvVariables(manifest);
check(disclosed.map((entry) => entry.name).join(",") === "DATASET_ROOT,FLAG", "disclosed variables are sorted");
const block = disclosureEnvBlock(manifest);
check(block.includes("DATASET_ROOT=/workspace/shared/datasets"), "disclosure block shows the value");
check(block.includes("Put datasets here."), "disclosure block shows the description");
check(!block.includes("PRIVATE_CACHE"), "non-disclosure variables are absent from the block");

const agent = agentManifest(manifest);
check(agent.spec.env.DATASET_ROOT === "/workspace/shared/datasets", "agent view keeps disclosed variables");
check(agent.spec.env.FLAG === "true", "agent view keeps scalar disclosed variables");
check(agent.spec.env.LEGACY === "visible", "agent view keeps legacy variables");
check(agent.spec.env.PRIVATE_CACHE === undefined, "agent view removes non-disclosure values");
check(agent.spec.envNonDisclosure === undefined, "agent view removes the non-disclosure map");
check(agent.spec.envFile === undefined, "agent view removes the host env-file path");
check(agent.spec.envDisclosure?.DATASET_ROOT?.description === "Put datasets here.", "agent view keeps disclosure descriptions");
check(agent.spec.references?.length === 2, "agent view keeps references");

const dotenv = parseEnvFile(`# [disclosure]
# @description Data path.
DATA=/data

# [non-disclosure]
SECRET=hidden
`);
check(dotenv.disclosure.DATA?.value === "/data", "dotenv disclosure assignment parses");
check(dotenv.disclosure.DATA?.description === "Data path.", "dotenv description parses");
check(dotenv.nonDisclosure.SECRET?.value === "hidden", "dotenv non-disclosure assignment parses");

write(join(workflowDir, "MAIN.md"), `---
name: demo
stages:
  - id: 01-final
    title: Final
    workflow: stages/01-final/STAGE.md
    final: true
    deliverables:
      - README.md
---
# Demo
`);
write(join(workflowDir, "stages", "01-final", "STAGE.md"), "# Final\nWrite README.md.\n\n[Stage questions](QUESTIONS.md)\n");
write(join(workflowDir, "stages", "01-final", "QUESTIONS.md"), "# Questions\n\n## Q1. Done?\nDescription: Optional.\n");

const workflow = readStagedWorkflow(envDir, { name: "demo", root: "workflows/demo", main: "workflows/demo/MAIN.md", files: [] });
assert.ok(workflow, "workflow parses");
const paths = agensPaths(join(home, "agens"));
const state = scaffoldProject({
  paths,
  env: "test",
  slug: "env-project",
  workflow: workflow!,
  envDisclosure: disclosed,
  references: manifest.spec.references,
});
const context = projectContext(state);
check(context.includes("## Environment variables disclosed to you"), "project context has a disclosure section");
check(context.includes("DATASET_ROOT=/workspace/shared/datasets"), "project context includes disclosed values");
check(context.includes("Put datasets here."), "project context includes disclosure descriptions");
check(!context.includes("PRIVATE_CACHE"), "project context omits non-disclosure variables");
check(context.includes("## References"), "project context has a references section");
check(context.includes("https://paperswithcode.com/"), "project context includes reference URLs");
check(context.includes("Start broad with the exact error text."), "project context includes reference descriptions");

const mergedEnv = mergeEnvFileText(
  `nonDisclosure:\n  HF_TOKEN:\n    value: ""\n  KEEP:\n    value: "template"\n`,
  `nonDisclosure:\n  HF_TOKEN:\n    value: "secret"\n  KEEP:\n    value: "old"\n`,
);
const mergedConfig = parseEnvFile(mergedEnv);
check(mergedConfig.nonDisclosure.HF_TOKEN?.value === "secret", "merge preserves an installed credential when the template is empty");
check(mergedConfig.nonDisclosure.KEEP?.value === "template", "merge keeps a non-empty template value");

removeProjectData(paths, "test", "env-project", true);
rmSync(home, { recursive: true, force: true });
process.stdout.write(`\n${failed ? `${failed} check(s) failed` : "all checks passed"}\n`);
process.exit(failed ? 1 : 0);
