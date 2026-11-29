#!/usr/bin/env tsx
/**
 * Docker integration test for the staged-project allowlist mounts.
 *
 * Proves, inside a real container:
 * - current stage is writable;
 * - previous stage is read-only;
 * - future stage exposes only ACCESS.md;
 * - previous stage workflow is absent;
 * - the project root is not mounted whole;
 * - a stage key unlocks the previous stage.
 *
 * Requires Docker and the python:3.12-slim image. Run with
 * `npm run test:project-container`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { agensPaths } from "../src/config.js";
import {
  completeStage,
  answerStageQuestions,
  approveStageReview,
  projectMountPlan,
  readStagedWorkflow,
  removeProjectData,
  requestStageKey,
  scaffoldProject,
} from "../src/runtime/projects.js";
import { stageTemplateScripts } from "../src/template-scripts.js";

const containerCli = process.env.AGENS_TEST_CONTAINER_CLI ?? "docker";
const image = process.env.AGENS_TEST_IMAGE ?? "python:3.12-slim";
const name = `agens-project-mount-${process.pid}`;
let failed = 0;
const check = (ok: boolean, message: string) => {
  process.stdout.write(`  ${ok ? "ok —" : "FAILED"} ${message}\n`);
  if (!ok) failed += 1;
};

function docker(args: string[], input?: string): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(containerCli, args, { input, encoding: "utf8", timeout: 120_000 });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function exec(command: string, user = "1000:1000"): { code: number; stdout: string; stderr: string } {
  return docker(["exec", "--user", user, name, "/bin/sh", "-lc", command]);
}

function start(plan: { mounts: Array<{ source: string; target: string; readonly?: boolean }>; workdir: string }): string {
  docker(["rm", "-f", name]);
  const args = ["run", "-d", "--name", name, "--user", "1000:1000", "--entrypoint", "/bin/sh", "-w", plan.workdir];
  for (const mount of plan.mounts) args.push("-v", `${mount.source}:${mount.target}${mount.readonly ? ":ro" : ""}`);
  args.push(image, "-c", "sleep infinity");
  const result = docker(args);
  if (result.code !== 0) throw new Error(`docker run failed: ${result.stderr}`);
  return result.stdout.trim();
}

const home = mkdtempSync(join(tmpdir(), "agens-project-container-"));
const paths = agensPaths(join(home, "agens"));
const envDir = join(home, "env");
const workflowDir = join(envDir, "workflows", "demo");

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

write(join(workflowDir, "MAIN.md"), `---
name: demo
stages:
  - id: 01-intake
    title: Intake
    workflow: stages/01-intake/STAGE.md
    deliverables: [PLAN.md]
  - id: 02-data
    title: Data
    workflow: stages/02-data/STAGE.md
    deliverables: [PLAN.md]
  - id: 99-final
    title: Final
    workflow: stages/99-final/STAGE.md
    final: true
    deliverables: [README.md]
---
# Demo
`);
write(join(workflowDir, "stages/01-intake/STAGE.md"), "# Intake stage secret workflow\n\n[Stage questions](QUESTIONS.md)\n");
write(join(workflowDir, "stages/01-intake/QUESTIONS.md"), "# Questions\n\n## Q1. What changed?\nDescription: Optional.\n\n## Q2. What proves it?\n");
write(join(workflowDir, "stages/02-data/STAGE.md"), "# Data stage\n\n[Stage questions](QUESTIONS.md)\n");
write(join(workflowDir, "stages/02-data/QUESTIONS.md"), "# Questions\n\n## Q1. What changed?\n\n## Q2. What proves it?\n");
write(join(workflowDir, "stages/99-final/STAGE.md"), "# Final stage\n\n[Stage questions](QUESTIONS.md)\n");
write(join(workflowDir, "stages/99-final/QUESTIONS.md"), "# Questions\n\n## Q1. What changed?\n\n## Q2. What proves it?\n");

const workflow = readStagedWorkflow(envDir, { name: "demo", root: "workflows/demo", main: "workflows/demo/MAIN.md", files: [] })!;
const state = scaffoldProject({ paths, env: "test", slug: "demo", workflow });
write(join(state.root, "stages/01-intake/deliverables/PLAN.md"), "# Plan\n");
write(join(state.root, "stages/01-intake/deliverables/SECRET.txt"), "previous secret\n");
write(join(state.root, "stages/99-final/deliverables/README.md"), "future secret\n");
write(join(home, "other-project-secret.txt"), "other project\n");
write(join(envDir, "scripts", "prepare.py"), "print('prepare')\n");
const staging = join(home, "script-staging");
stageTemplateScripts(envDir, staging, [{ name: "prepare", location: "scripts/prepare.py" }]);
const scriptState = {
  ...state,
  scripts: [{ name: "prepare", location: "scripts/prepare.py", path: "/workspace/scripts/prepare.py" }],
};

try {
  const scriptPlan = projectMountPlan(paths, scriptState, { scriptSourceDir: staging });
  const scriptMount = scriptPlan.mounts.find((mount) => mount.target === "/workspace/scripts/prepare.py");
  check(scriptMount?.readonly === true, "template script has read + execute access");
  start(scriptPlan);
  check(exec("test -f /workspace/scripts/prepare.py").code === 0, "template script is visible in the project");
  check(exec("printf hacked > /workspace/scripts/prepare.py").code !== 0, "template script cannot be edited");

  const stage1 = projectMountPlan(paths, state);
  start(stage1);
  check(exec("cat /workspace/WORKFLOW-MAIN.md").stdout.includes("Demo"), "main workflow is visible");
  check(exec("cat /workspace/workflows/stages/01-intake/STAGE.md").stdout.includes("Intake stage"), "current stage workflow is visible");
  check(exec("printf current > /workspace/stages/01-intake/deliverables/CURRENT.txt").code === 0, "current stage deliverables are writable");
  check(exec("cat /workspace/stages/01-intake/deliverables/CURRENT.txt").stdout.includes("current"), "current stage write persisted");
  check(exec("cat /workspace/stages/02-data/ACCESS.md").stdout.includes("Next stage in project"), "future stage shows ACCESS.md");
  check(exec("test ! -e /workspace/stages/02-data/PLAN.md").code === 0, "future stage content is hidden");
  check(exec("test ! -e /workspace/stages/99-final/README.md").code === 0, "final stage content is hidden");
  check(exec("test ! -e /workspace/workflows/stages/02-data/STAGE.md").code === 0, "future stage workflow is hidden");
  check(exec("test ! -e /workspace/../other-project-secret.txt").code === 0, "other project is not mounted");
  check(exec("test ! -e /other-project-secret.txt").code === 0, "host file is not mounted");
  check(exec("test ! -e /root/.ssh").code === 0, "root home is masked");
  check(exec("test ! -e /home/satyauday").code === 0, "user homes are masked");
  check(exec("test ! -s /etc/shadow").code === 0, "shadow file has no readable content");
  check(exec("command -v python3 >/dev/null").code === 0, "toolchain remains available");

  const completion = completeStage(paths, state, "01-intake");
  assert.ok(completion.needsAnswers, "stage 1 asks questions");
  const answered = answerStageQuestions(paths, state, "01-intake", (completion.questions ?? []).map((question) => ({ questionId: question.id, text: `Answer ${question.id}` })));
  assert.ok(answered.ok, "stage 1 answers accepted");
  const approved = approveStageReview(paths, state, "01-intake", { mode: "human" });
  assert.ok(approved.ok, "stage 1 approved");
  const stage2 = projectMountPlan(paths, approved.state);
  start(stage2);
  check(exec("cat /workspace/stages/01-intake/deliverables/PLAN.md").stdout.includes("Plan"), "previous stage deliverables are readable");
  check(exec("test ! -e /workspace/stages/01-intake/SECRET.txt").code === 0, "previous stage non-deliverable files are hidden");
  check(exec("printf blocked > /workspace/stages/01-intake/deliverables/BLOCKED.txt").code !== 0, "previous stage is read-only");
  check(exec("test ! -e /workspace/workflows/stages/01-intake/STAGE.md").code === 0, "previous stage workflow is hidden");
  check(exec("cat /workspace/workflows/stages/02-data/STAGE.md").stdout.includes("Data stage"), "new stage workflow is visible");

  const keyed = requestStageKey(paths, approved.state, "01-intake");
  assert.ok(keyed.ok && keyed.key, "stage key issued");
  const unlocked = projectMountPlan(paths, keyed.state);
  start(unlocked);
  check(exec("printf unlocked > /workspace/stages/01-intake/deliverables/UNLOCKED.txt").code === 0, "stage key unlocks previous stage");
  check(exec("test ! -e /workspace/workflows/stages/01-intake/STAGE.md").code === 0, "stage key does not load the previous workflow");
} finally {
  docker(["rm", "-f", name]);
  removeProjectData(paths, "test", "demo", true);
  rmSync(home, { recursive: true, force: true });
}

process.stdout.write(`\n${failed ? `${failed} check(s) failed` : "all checks passed"}\n`);
process.exit(failed ? 1 : 0);
