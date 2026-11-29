#!/usr/bin/env tsx
/**
 * Unit test for the staged project core: schema parsing, scaffold, deliverables,
 * stage promotion, keys, context, mount plan, and final delivery.
 *
 * No Docker and no network. Run with `npm run test:project`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { agensPaths } from "../src/config.js";
import {
  answerStageQuestions,
  appendProjectNote,
  approveStageReview,
  canCompleteCurrent,
  checkDeliverables,
  completeStage,
  copyPreviousDeliverable,
  deliverProject,
  findStagedWorkflow,
  interruptStageReview,
  loadProjectState,
  projectContext,
  projectMountPlan,
  projectStatusText,
  readProjectNotes,
  readStagedWorkflow,
  rejectStageAnswers,
  releaseStageKey,
  removeProjectData,
  requestStageKey,
  scaffoldProject,
  setNextNote,
  verifyFileChecks,
  openRestrictedResource,
} from "../src/runtime/projects.js";
import { failRun, finishRun, listRuns, provenanceForDelivery, recordMeasurement, recordNotRun, runSummary, startRun } from "../src/runtime/runs.js";

let failed = 0;
const check = (ok: boolean, message: string) => {
  process.stdout.write(`  ${ok ? "ok —" : "FAILED"} ${message}\n`);
  if (!ok) failed += 1;
};

const home = mkdtempSync(join(tmpdir(), "agens-project-test-"));
const envDir = join(home, "env");
const workflowDir = join(envDir, "workflows", "demo");
const paths = agensPaths(join(home, "agens"));

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

write(join(workflowDir, "MAIN.md"), `---
name: demo
title: Demo staged workflow
project:
  files:
    - project.yaml
stages:
  - id: 01-intake
    title: Intake
    workflow: stages/01-intake/STAGE.md
    deliverables:
      - PLAN.md
      - PROBLEM.md
  - id: 02-data
    title: Data
    workflow: stages/02-data/STAGE.md
    deliverables:
      - PLAN.md
      - DATA-CARD.md
  - id: 99-final
    title: Final
    workflow: stages/99-final/STAGE.md
    final: true
    deliverables:
      - MODEL-CARD.md
---
# Demo workflow
`);
write(join(workflowDir, "stages", "01-intake", "STAGE.md"), "# Intake stage\nWrite PLAN.md and PROBLEM.md.\n\n\n[Stage questions](QUESTIONS.md)\n");
write(join(workflowDir, "stages", "01-intake", "QUESTIONS.md"), "# Stage questions\n\n## Q1. What changed?\nDescription: Optional.\n\n## Q2. What proves it?\n");
write(join(workflowDir, "stages", "02-data", "STAGE.md"), "# Data stage\nWrite PLAN.md and DATA-CARD.md.\n\n\n[Stage questions](QUESTIONS.md)\n");
write(join(workflowDir, "stages", "02-data", "QUESTIONS.md"), "# Stage questions\n\n## Q1. What changed?\nDescription: Optional.\n\n## Q2. What proves it?\n");
write(join(workflowDir, "stages", "99-final", "STAGE.md"), "# Final stage\nWrite MODEL-CARD.md.\n\n\n[Stage questions](QUESTIONS.md)\n");
write(join(workflowDir, "stages", "99-final", "QUESTIONS.md"), "# Stage questions\n\n## Q1. What changed?\nDescription: Optional.\n\n## Q2. What proves it?\n");
write(join(workflowDir, "project.yaml"), "name: demo\n");
write(join(envDir, "assets", "SENIOR-PRACTICE.md"), "# Practice\n");
write(join(workflowDir, "PHASE-GUIDE.md"), "# Phase guide\n");

const ref = { name: "demo", root: "workflows/demo", main: "workflows/demo/MAIN.md", files: [] };
const workflow = readStagedWorkflow(envDir, ref);
assert.ok(workflow, "workflow parses");
assert.equal(workflow!.stages.length, 3);
check(workflow!.stages[2]!.final === true, "final stage parsed");
check(findStagedWorkflow(envDir, [ref])?.name === "demo", "staged workflow is discovered");

const badWorkflow = join(home, "bad-workflow");
write(join(badWorkflow, "MAIN.md"), `---\nname: bad\nstages:\n  - id: 01\n    title: Bad\n    workflow: stages/01/STAGE.md\n    deliverables: [PLAN.md]\n---\n# Bad\n`);
write(join(badWorkflow, "stages/01/STAGE.md"), "# Bad stage without questions\n");
assert.throws(() => readStagedWorkflow(home, { name: "bad", root: "bad-workflow", main: "bad-workflow/MAIN.md", files: [] }), /questions/i);
write(join(badWorkflow, "stages/01/QUESTIONS.md"), "# Bad\n\n## Q1. One?\n\n## Q1. Duplicate?\n");
assert.throws(() => readStagedWorkflow(home, { name: "bad", root: "bad-workflow", main: "bad-workflow/MAIN.md", files: [] }), /Duplicate/i);

const state = scaffoldProject({ paths, env: "test", slug: "demo", title: "Demo project", workflow: workflow! });
const root = join(paths.home, "projects", "test", "demo");
const stateFile = join(paths.home, "projects", "test", ".state", "demo", "project.json");

function answerAndApprove(stageId: string): boolean {
  const stage = state.stages.find((entry) => entry.id === stageId);
  const questions = stage?.review?.questions ?? stage?.questions ?? [];
  const answers = questions.map((question) => ({ questionId: question.id, text: `Answer for ${question.id}` }));
  const answered = answerStageQuestions(paths, state, stageId, answers);
  check(answered.ok, `answers submitted for ${stageId}`);
  if (!answered.ok) return false;
  check(Boolean(answered.qaPath && existsSync(answered.qaPath)), `STAGE-QA.md written for ${stageId}`);
  const approved = approveStageReview(paths, state, stageId, { mode: "human" });
  check(approved.ok, `stage ${stageId} approved by reviewer`);
  return approved.ok;
}
check(existsSync(stateFile), "state file exists outside the project");
check(existsSync(join(root, "WORKFLOW-MAIN.md")), "main workflow copied");
check(existsSync(join(root, "workflows", "stages", "01-intake", "STAGE.md")), "stage workflow copied");
check(existsSync(join(root, "stages", "01-intake", "deliverables")), "deliverable folder exists");
check(existsSync(join(root, "project", "project.yaml")), "template project file copied into writable project/");
check(existsSync(join(root, "shared")), "shared folder exists");
const initialNotes = readProjectNotes(state);
check(initialNotes.process.includes("project scaffolded"), "PROCESS.md is created by agens");
check(initialNotes.next.includes("Current stage: 01-intake"), "NEXT.md names the current stage");
check(projectContext(state).includes("## Project notes"), "project context points to the notes");
appendProjectNote(state, "unit test decision");
check(readProjectNotes(state).process.includes("unit test decision"), "agent can append a process note");
setNextNote(state, "- Current stage: 01-intake\n- Next action: unit test next action\n- Blockers: none");
check(readProjectNotes(state).next.includes("unit test next action"), "agent can replace the next action");
check(state.currentStage === "01-intake", "first stage active");
check(state.status === "active", "project active");

const stage1Root = join(root, "stages", "01-intake");
let checks = checkDeliverables(stage1Root, [
  { path: "PLAN.md" },
  { path: "PROBLEM.md" },
]);
check(checks.every((entry) => !entry.present), "missing deliverables are detected");

let completion = completeStage(paths, state, "01-intake");
check(!completion.ok, "completion is refused while deliverables are missing");
check(completion.missing.length === 2, "missing list has both deliverables");

write(join(stage1Root, "deliverables", "PLAN.md"), "# Plan\nline one\nline two\n");
write(join(stage1Root, "deliverables", "PROBLEM.md"), "# Problem\n");
write(join(stage1Root, "deliverables", "EXTRA.md"), "# Extra file must be allowed\n");
completion = completeStage(paths, state, "01-intake");
check(completion.needsAnswers === true, "deliverables pass and agens asks the stage questions");
check(completion.state.currentStage === "01-intake", "stage is not promoted before answers");
check((completion.questions ?? []).length === 2, "all stage questions are returned");
check(!existsSync(join(stage1Root, "deliverables", "STAGE-QA.md")), "STAGE-QA.md is not written before answers");
answerAndApprove("01-intake");
check(state.currentStage === "02-data", "approval promotes to the next stage");
check(readProjectNotes(state).process.includes("promoted to 02-data"), "stage approval is appended to PROCESS.md");
check(state.stages[0]!.status === "completed", "previous stage completed");
check(state.stages[0]!.deliverables.some((entry) => entry.path === "EXTRA.md") === false, "extra files are ignored by validation");

let context = projectContext(completion.state);
check(context.includes("Project workflow (always active)"), "main workflow is in context");
check(context.includes("Data stage"), "new stage workflow is in context");
check(!context.includes("Intake stage"), "previous stage workflow is not in context");
check(context.includes("Next stage in project"), "future stage lock message is present");

const mountPlan = projectMountPlan(paths, completion.state);
const currentMount = mountPlan.mounts.find((mount) => mount.target === "/workspace/stages/02-data/deliverables");
const previousMount = mountPlan.mounts.find((mount) => mount.target === "/workspace/stages/01-intake/deliverables");
const futureMount = mountPlan.mounts.find((mount) => mount.target === "/workspace/stages/99-final");
check(Boolean(currentMount) && !currentMount!.readonly, "current stage is writable");
check(Boolean(previousMount) && previousMount!.readonly === true, "previous stage is read-only");
check(Boolean(futureMount) && futureMount!.readonly === true, "future stage is masked read-only");
check(existsSync(join(futureMount!.source, "ACCESS.md")), "future stage mask contains ACCESS.md");
check(!mountPlan.mounts.some((mount) => mount.source === root), "project root is not mounted whole");
const assetsMount = mountPlan.mounts.find((mount) => mount.target === "/workspace/assets");
check(Boolean(assetsMount) && assetsMount!.readonly === true, "environment assets are mounted read-only");
check(existsSync(join(paths.home, "projects", "test", ".state", "demo", "visible", "PHASE-GUIDE.md")), "top-level workflow reference files are visible");
const rootPlan = projectMountPlan(paths, completion.state, { allowRoot: true });
check(!rootPlan.mounts.some((mount) => mount.target === "/etc/shadow"), "allowRoot disables OS masks");

const keyResult = requestStageKey(paths, completion.state, "01-intake");
check(keyResult.ok && Boolean(keyResult.key), "previous stage key is issued");
check(!canCompleteCurrent(keyResult.state).ok, "current completion is blocked while a key is held");

const keyedPlan = projectMountPlan(paths, keyResult.state);
const keyedMount = keyedPlan.mounts.find((mount) => mount.target === "/workspace/stages/01-intake/deliverables");
check(Boolean(keyedMount) && keyedMount!.readonly !== true, "key unlocks the previous stage folders");

write(join(stage1Root, "deliverables", "PLAN.md"), "# Plan\nline one\nchanged line\nchanged again\n");
write(join(stage1Root, "deliverables", "ADDED.md"), "# Added\n");
const released = releaseStageKey(paths, keyResult.state, "01-intake", keyResult.key!);
check(released.ok, "key releases");
check(released.warnings.some((warning) => warning.includes("PLAN.md") && warning.includes(":")), "release returns a file:line warning");
check(released.warnings.some((warning) => warning.includes("ADDED.md: added")), "release reports added deliverables");
check(canCompleteCurrent(released.state).ok, "current completion is open after release");
const relocked = projectMountPlan(paths, released.state).mounts.find((mount) => mount.target === "/workspace/stages/01-intake/deliverables");
check(Boolean(relocked) && relocked!.readonly === true, "stage re-locks after release");

const copiedDefault = copyPreviousDeliverable(released.state, "01-intake", "PLAN.md");
check(copiedDefault.ok, "previous deliverable copies without a key");
check(copiedDefault.destination === "stages/02-data/artifacts/previous/01-intake/PLAN.md", "default copy goes to artifacts/previous");
check(existsSync(join(root, "stages", "02-data", "artifacts", "previous", "01-intake", "PLAN.md")), "copied file exists");
const copiedToDeliverable = copyPreviousDeliverable(released.state, "01-intake", "PLAN.md", "deliverables/PLAN-REF.md");
check(copiedToDeliverable.ok, "previous deliverable can be copied into current deliverables");
check(existsSync(join(root, "stages", "02-data", "deliverables", "PLAN-REF.md")), "copy into current deliverables exists");
const copiedCurrent = copyPreviousDeliverable(released.state, "02-data", "PLAN.md");
check(!copiedCurrent.ok, "current stage is not a copy source");
const copiedFuture = copyPreviousDeliverable(released.state, "99-final", "README.md");
check(!copiedFuture.ok, "future stage is not a copy source");

write(join(root, "stages", "02-data", "deliverables", "PLAN.md"), "# Plan\n");
write(join(root, "stages", "02-data", "deliverables", "DATA-CARD.md"), "---\nname: demo\n---\n");
completion = completeStage(paths, state, "02-data");
check(completion.needsAnswers === true, "second stage asks questions after deliverables pass");
check(state.currentStage === "02-data", "second stage not promoted before review");
const interrupted = interruptStageReview(paths, state, "02-data", "Need more evidence");
check(interrupted.ok && interrupted.review?.state === "interrupted", "interrupt freezes promotion");
check(state.currentStage === "02-data", "interrupt keeps the same stage active");
check(existsSync(join(root, "stages", "02-data", "deliverables", "PLAN.md")), "interrupt preserves work");
completion = completeStage(paths, state, "02-data");
check(completion.needsAnswers === true, "after interrupt, completion asks the questions again");
const answered = answerStageQuestions(paths, state, "02-data", (completion.questions ?? []).map((question) => ({ questionId: question.id, text: `Answer ${question.id}` })));
check(answered.ok, "answers after interrupt are accepted");
const rejected = rejectStageAnswers(paths, state, "02-data", "Answers are not specific enough");
check(rejected.ok && rejected.message === "User rejected your delivered questions for stage 02-data.", "rejection message is exact");
completion = completeStage(paths, state, "02-data");
check(completion.needsAnswers === true, "after rejection, completion asks the questions again");
answerAndApprove("02-data");
check(state.currentStage === "99-final", "second stage approval promotes to final");

write(join(root, "stages", "99-final", "deliverables", "MODEL-CARD.md"), "# Model card\n");
write(join(root, "stages", "99-final", "deliverables", "EXTRA.txt"), "allowed\n");
const finalCompletion = completeStage(paths, state, "99-final");
check(finalCompletion.needsAnswers === true, "final stage asks questions before delivery");
answerAndApprove("99-final");
check(state.status === "completed", "final approval completes the project");
const delivered = deliverProject(paths, state, join(home, "delivery"));
check(delivered.ok, "final delivery succeeds");
check(existsSync(join(home, "delivery", "final", "MODEL-CARD.md")), "final deliverables copied");
check(existsSync(join(home, "delivery", "final", "STAGE-QA.md")), "final STAGE-QA.md copied");
check(existsSync(join(home, "delivery", "stages", "01-intake", "STAGE-QA.md")), "stage STAGE-QA.md copied");
check(existsSync(join(home, "delivery", "stages", "01-intake", "PLAN.md")), "stage deliverables copied");
check(existsSync(join(home, "delivery", "final", "EXTRA.txt")), "extra deliverable files are copied");
check(existsSync(join(home, "delivery", "delivery.json")), "delivery manifest written");
check(existsSync(join(home, "delivery", "PROCESS.md")), "PROCESS.md is delivered");
check(existsSync(join(home, "delivery", "NEXT.md")), "NEXT.md is delivered");
check(loadProjectState(paths, "test", "demo")?.status === "completed", "project marked completed");
check(projectStatusText(delivered.state).includes("Delivery:"), "status text includes delivery path");

const run = startRun(paths, state, { name: "unit-run", protocol: "unit-protocol", task: "test", unit: "s" });
check(run.status === "running", "run starts in running state");
recordMeasurement(paths, state, run.id, { name: "score", value: 0.75, protocol: "unit-protocol", split: "val" });
const finished = finishRun(paths, state, run.id, { exitCode: 0 });
check(finished.status === "completed" && finished.measurements.length === 1, "run finishes with a measurement");
const failedRun = startRun(paths, state, { name: "failed-run", protocol: "unit-protocol" });
check(failRun(paths, state, failedRun.id, "boom").status === "failed", "failed run is recorded");
const notRun = recordNotRun(paths, state, { name: "skipped-run", protocol: "unit-protocol", reason: "budget", claim: "extra comparison" });
check(notRun.status === "not_run" && notRun.notRunReason === "budget", "not-run record stores the reason");
check(listRuns(paths, state).length === 3, "run list includes completed, failed, and not-run");
check(runSummary(paths, state).protocols.includes("unit-protocol"), "run summary groups by protocol");
check(Array.isArray((provenanceForDelivery(paths, state) as { runs: unknown[] }).runs), "delivery provenance includes runs");

state.stages[0]!.verify = [{ type: "file", path: "WORKFLOW-MAIN.md" }];
check(verifyFileChecks(state, "01-intake").every((entry) => entry.ok), "file validator passes for an existing file");
state.stages[0]!.verify = [{ type: "file", path: "missing-file.txt" }];
check(verifyFileChecks(state, "01-intake").some((entry) => !entry.ok), "file validator fails for a missing file");
state.stages[0]!.verify = [];

state.restricted = [{ id: "holdout" }];
state.openedResources = [];
check(openRestrictedResource(paths, state, "holdout").ok, "restricted resource opens once");
check(!openRestrictedResource(paths, state, "holdout").ok, "restricted resource cannot open twice");




removeProjectData(paths, "test", "demo", true);
rmSync(home, { recursive: true, force: true });
process.stdout.write(`\n${failed ? `${failed} check(s) failed` : "all checks passed"}\n`);
process.exit(failed ? 1 : 0);
