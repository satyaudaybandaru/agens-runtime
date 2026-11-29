#!/usr/bin/env tsx
/**
 * Unit test for v2.2 loops: template parsing, loop gate, multi-loop resolution,
 * archive/reset, iteration files, visibility limits, and runtime loop creation.
 *
 * No Docker and no network. Run with `npm run test:project-loop`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { agensPaths } from "../src/config.js";
import {
  answerStageQuestions,
  approveStageReview,
  completeStage,
  createLoop,
  loadProjectState,
  loopExit,
  loopFiles,
  loopOver,
  previousIterData,
  projectContext,
  projectMountPlan,
  readStagedWorkflow,
  removeProjectData,
  scaffoldProject,
} from "../src/runtime/projects.js";

let failed = 0;
const check = (ok: boolean, message: string) => {
  process.stdout.write(`  ${ok ? "ok —" : "FAILED"} ${message}\n`);
  if (!ok) failed += 1;
};

const home = mkdtempSync(join(tmpdir(), "agens-project-loop-test-"));
const envDir = join(home, "env");
const workflowDir = join(envDir, "workflows", "loop-demo");
const paths = agensPaths(join(home, "agens"));

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const stageIds = ["01-intake", "02-data", "03-eval", "99-final"];
const deliverables: Record<string, string[]> = {
  "01-intake": ["PLAN.md"],
  "02-data": ["PLAN.md", "DATA-CARD.md"],
  "03-eval": ["EVALUATION.md"],
  "99-final": ["MODEL-CARD.md"],
};

const stageBlocks = stageIds.map((id) => {
  const files = deliverables[id]!.map((file) => `      - ${file}`).join("\n");
  return `  - id: ${id}
    title: ${id}
    workflow: stages/${id}/STAGE.md
    deliverables:
${files}${id === "99-final" ? "\n    final: true" : ""}`;
}).join("\n");

write(join(workflowDir, "MAIN.md"), `---
name: loop-demo
title: Loop demo
project:
  files:
    - project.yaml
stages:
${stageBlocks}
loops:
  - id: data-loop
    title: Data search
    start: 02-data
    end: 03-eval
    maxIterations: 4
    conditions:
      - id: data-unfit
        text: The data audit fails.
        action: Pick another dataset.
  - id: arch-loop
    title: Architecture search
    start: 01-intake
    end: 03-eval
    maxIterations: 4
---
# Loop demo workflow
`);
for (const id of stageIds) {
  write(join(workflowDir, "stages", id, "STAGE.md"), `# ${id}\nWrite the deliverables.\n\n[Stage questions](QUESTIONS.md)\n`);
  write(join(workflowDir, "stages", id, "QUESTIONS.md"), `# ${id} questions\n\n## Q1. What changed?\nDescription: Optional.\n\n## Q2. What proves it?\n`);
}
write(join(workflowDir, "project.yaml"), "name: loop-demo\n");

const ref = { name: "loop-demo", root: "workflows/loop-demo", main: "workflows/loop-demo/MAIN.md", files: [] };
const workflow = readStagedWorkflow(envDir, ref);
assert.ok(workflow, "workflow parses");
check(workflow!.loops?.length === 2, "template loops parsed");
check(workflow!.loops?.[0]?.start === "02-data" && workflow!.loops?.[0]?.end === "03-eval", "loop range parsed");
check(workflow!.projectFiles?.[0] === "project.yaml", "project files parsed");

const state = scaffoldProject({ paths, env: "test", slug: "loop-demo", title: "Loop demo", workflow: workflow! });
const root = join(paths.home, "projects", "test", "loop-demo");
const stateRoot = join(paths.home, "projects", "test", ".state", "loop-demo");
check(existsSync(join(root, "project", "project.yaml")), "template project file copied into writable project/");
check(existsSync(join(root, "shared", "tools")), "shared tools directory exists");
check(state.loops?.length === 2, "state has both loops");
check(state.loops?.[0]?.source === "template", "template loops are marked as template");

const mountPlan = projectMountPlan(paths, state);
const sharedMount = mountPlan.mounts.find((mount) => mount.target === "/workspace/shared");
const projectMount = mountPlan.mounts.find((mount) => mount.target === "/workspace/project");
check(Boolean(sharedMount) && sharedMount!.readonly !== true, "shared mount is writable");
check(Boolean(projectMount) && projectMount!.readonly !== true, "project mount is writable");

function writeStageDeliverables(stageId: string): void {
  for (const file of deliverables[stageId]!) {
    write(join(root, "stages", stageId, "deliverables", file), `# ${file}\nstage ${stageId}\n`);
  }
}

function deliver(stageId: string): void {
  writeStageDeliverables(stageId);
  const completion = completeStage(paths, state, stageId);
  check(completion.needsAnswers === true, `${stageId} asks questions`);
  const questions = completion.questions ?? [];
  const answered = answerStageQuestions(paths, state, stageId, questions.map((question) => ({ questionId: question.id, text: `Answer ${question.id}` })));
  check(answered.ok, `${stageId} answers accepted`);
  const approved = approveStageReview(paths, state, stageId, { mode: "human" });
  check(approved.ok, `${stageId} approved`);
}

function writeIterationFiles(version: string): void {
  const directory = join(root, "stages", "03-eval", "artifacts", "iter");
  write(join(directory, "ITERATION-SUMMARY.md"), `# Summary ${version}\nEvidence: metrics.json\n`);
  write(join(directory, "ITERATION-WHAT-WORKED.md"), `# Worked ${version}\n`);
  write(join(directory, "ITERATION-WHAT-NOT-WORKED.md"), `# Did not work ${version}\n`);
}

function reachGate(): void {
  for (const id of ["01-intake", "02-data", "03-eval"]) deliver(id);
}

reachGate();
check(state.currentStage === "03-eval", "stage 03 stays current at the loop gate");
check(state.stages[2]!.status === "completed", "loop end stage is completed before the gate");
check(state.loopGate?.loopIds.length === 2, "both loops are at the gate");
check(projectContext(state).includes("LOOP GATE — 03-eval"), "loop gate banner is in context");
check(projectContext(state).includes("data-unfit"), "loop conditions are in the banner");
check(Boolean(state.stages[2]!.approvedAt), "approval timestamp is recorded");

const blocked = loopOver(paths, state, "data-loop");
check(!blocked.ok && /three non-empty iteration files/i.test(blocked.error ?? ""), "loop_over refuses without iteration files");

writeIterationFiles("v1");
const files = loopFiles(state, "data-loop");
check(files.ok && files.files?.["ITERATION-SUMMARY.md"]?.includes("Summary v1"), "loop_files reads the current iteration files");

const dataLoopOver = loopOver(paths, state, "data-loop");
check(dataLoopOver.ok, "first loop archives and increments");
check(state.currentStage === "03-eval", "gate stays at the end stage while another loop is unresolved");
check(state.loopGate?.loopIds.length === 1 && state.loopGate.loopIds[0] === "arch-loop", "other loop still gates");
check(state.loops?.find((loop) => loop.id === "data-loop")?.iteration === 2, "data loop iteration incremented");

const archLoopOver = loopOver(paths, state, "arch-loop");
check(archLoopOver.ok, "second loop archives and increments");
check(state.loopGate === undefined, "gate clears after both loops are resolved");
check(state.currentStage === "01-intake", "range resets to the earliest loop start");
check(state.stages[0]!.status === "active", "reset start stage is active");
check(state.stages[1]!.status === "pending" && state.stages[2]!.status === "pending", "reset later stages are pending");

const dataArchive = join(stateRoot, "iterations", "data-loop", "data-loop-iter1");
const archArchive = join(stateRoot, "iterations", "arch-loop", "arch-loop-iter1");
check(existsSync(join(dataArchive, "prev_iter_files", "ITERATION-SUMMARY.md")), "iteration files archived");
check(existsSync(join(dataArchive, "stages", "02-data", "deliverables", "DATA-CARD.md")), "loop stage data archived");
check(readFileSync(join(dataArchive, "prev_iter_files", "ITERATION-SUMMARY.md"), "utf8").includes("Summary v1"), "archived summary keeps its content");
check(existsSync(join(archArchive, "stages", "01-intake", "deliverables", "PLAN.md")), "second loop archived its own range");

const listed = previousIterData(state, "data-loop", 1, "02-data", "list");
check(listed.ok && listed.files?.files.includes("deliverables/DATA-CARD.md"), "previous_iter_data lists archived stage files");
const read = previousIterData(state, "data-loop", 1, "02-data", "read", { path: "deliverables/PLAN.md" });
check(read.ok && read.files?.["deliverables/PLAN.md"]?.includes("stage 02-data"), "previous_iter_data reads an archived file");
const globbed = previousIterData(state, "data-loop", 1, "02-data", "glob", { pattern: "deliverables/*.md" });
check(globbed.ok && globbed.files?.files.includes("deliverables/PLAN.md"), "previous_iter_data globs archived files");
const grepped = previousIterData(state, "data-loop", 1, "02-data", "grep", { pattern: "stage 02-data" });
check(grepped.ok && grepped.files?.matches.includes("deliverables/PLAN.md"), "previous_iter_data greps archived files");
const prevFiles = previousIterData(state, "data-loop", 1, "prev_iter_files", "read", { path: "ITERATION-WHAT-NOT-WORKED.md" });
check(prevFiles.ok && prevFiles.files?.["ITERATION-WHAT-NOT-WORKED.md"]?.includes("Did not work v1"), "previous_iter_data reads prev_iter_files");

const custom = createLoop(paths, state, {
  id: "custom-loop",
  start: "01-intake",
  end: "03-eval",
  maxIterations: 2,
  conditions: [{ id: "custom-unfit", text: "Custom condition." }],
});
check(custom.ok && custom.loop?.source === "agent", "create_loop adds an agent loop");
const duplicate = createLoop(paths, state, { id: "custom-loop", start: "01-intake", end: "03-eval" });
check(!duplicate.ok, "create_loop rejects a duplicate id");
const badRange = createLoop(paths, state, { id: "bad-range", start: "03-eval", end: "02-data" });
check(!badRange.ok, "create_loop rejects a reversed range");
const finalRange = createLoop(paths, state, { id: "bad-final", start: "02-data", end: "99-final" });
check(!finalRange.ok, "create_loop rejects a final-stage end");

reachGate();
check(state.loopGate?.loopIds.length === 3, "custom loop joins the gate");
const exitCustom = loopExit(paths, state, "custom-loop");
check(exitCustom.ok && state.loopGate?.loopIds.length === 2, "loop_exit closes one loop and keeps the gate");
check(state.loops?.find((loop) => loop.id === "custom-loop")?.status === "completed", "exited loop is completed");

writeIterationFiles("v2");
check(loopOver(paths, state, "data-loop").ok, "second iteration archives");
check(loopOver(paths, state, "arch-loop").ok, "second iteration archives for the other loop");
check(state.currentStage === "01-intake", "second reset returns to the start");

reachGate();
writeIterationFiles("v3");
check(loopOver(paths, state, "data-loop").ok, "third iteration archives");
check(loopOver(paths, state, "arch-loop").ok, "third iteration archives for the other loop");

const dataLoop = state.loops?.find((loop) => loop.id === "data-loop");
check(dataLoop?.iterations.length === 3, "three archived iterations exist");
check(dataLoop?.iteration === 4, "iteration counter advanced to four");
const hidden = previousIterData(state, "data-loop", 1, "02-data", "list");
check(!hidden.ok && /not exposed/i.test(hidden.error ?? ""), "old iteration 1 is not exposed");
const visible = previousIterData(state, "data-loop", 2, "02-data", "list");
check(visible.ok, "iteration 2 is visible");
const latest = previousIterData(state, "data-loop", 3, "02-data", "list");
check(latest.ok, "iteration 3 is visible");
const hiddenFiles = loopFiles(state, "data-loop", 1);
check(!hiddenFiles.ok && /not exposed/i.test(hiddenFiles.error ?? ""), "loop_files enforces the same visibility limit");
const visibleFiles = loopFiles(state, "data-loop", 3);
check(visibleFiles.ok && visibleFiles.files?.["ITERATION-SUMMARY.md"]?.includes("Summary v3"), "loop_files reads a visible archived iteration");

const reloaded = loadProjectState(paths, "test", "loop-demo");
check(reloaded?.loops?.length === 3, "loop state is persisted");
check(reloaded?.loopGate === undefined, "gate state is persisted as cleared");

removeProjectData(paths, "test", "loop-demo", true);
rmSync(home, { recursive: true, force: true });
process.stdout.write(`\n${failed ? `${failed} check(s) failed` : "all checks passed"}\n`);
process.exit(failed ? 1 : 0);
