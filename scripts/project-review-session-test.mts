#!/usr/bin/env tsx
/**
 * End-to-end staged review test against a real project container.
 *
 * Covers: stage.complete -> questions -> answer_stage_questions -> interrupt ->
 * retry -> approve -> promotion. Requires Docker and python:3.12-slim.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { agensPaths } from "../src/config.js";
import { removeProjectData } from "../src/runtime/projects.js";
import { SessionManager } from "../src/runtime/session.js";

const home = mkdtempSync(join(tmpdir(), "agens-review-session-"));
process.env.AGENS_HOME = home;
const envDir = join(home, "fixture");
const workflowDir = join(envDir, "workflows", "demo");

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

write(join(envDir, "environment.agens"), `apiVersion: agens.dev/v1
kind: Environment
metadata:
  name: review-test
  version: 1.0.0
  title: Review Test
  description: Review flow integration test.
  useFor: Testing stage review.
spec:
  image: python:3.12-slim
  desktop: false
  workspace:
    path: /workspace
    mode: volume
  resources:
    cpus: 1
    memory: 1g
    pids: 128
    shm: 128m
  container:
    user: "1000:1000"
    workdir: /workspace
    command: ["sleep", "infinity"]
  permissions:
    network: none
    filesystem: workspace
    clipboard: false
    devices: []
  workflows:
    - name: demo
      source: ./workflows/demo
      main: MAIN.md
`);
write(join(workflowDir, "MAIN.md"), `---
name: demo
stages:
  - id: 01-plan
    title: Plan
    workflow: stages/01-plan/STAGE.md
    verify:
      - file: WORKFLOW-MAIN.md
    deliverables: [PLAN.md]
  - id: 02-build
    title: Build
    workflow: stages/02-build/STAGE.md
    deliverables: [EVIDENCE.md]
  - id: 99-final
    title: Final
    workflow: stages/99-final/STAGE.md
    final: true
    deliverables: [README.md]
---
# Demo
`);
for (const [id, title] of [["01-plan", "Plan"], ["02-build", "Build"], ["99-final", "Final"]] as const) {
  write(join(workflowDir, "stages", id, "STAGE.md"), `# ${title}\n\n[Stage questions](QUESTIONS.md)\n`);
  write(join(workflowDir, "stages", id, "QUESTIONS.md"), `# Questions\n\n## Q1. What changed?\nDescription: Optional.\n\n## Q2. What proves it?\n`);
}

const manager = await SessionManager.create();
let sessionId = "";
const text = (result: any) => result.content.find((item: any) => item.type === "text")?.text ?? "";
const structured = (result: any) => result.structuredContent as any;

try {
  await manager.installEnvironment({ source: envDir, name: "review-test", pull: false, prepare: false });
  const started = await manager.start("review-test", { viewer: false, project: "demo", projectTitle: "Review Demo" });
  sessionId = started.session.id;
  console.log("started", sessionId, started.session.projectStage);

  const runStart = await manager.call(sessionId, "run.start", { name: "smoke-run", protocol: "smoke-protocol", unit: "s" });
  assert.ok(!runStart.isError, "run.start works");
  const runId = (runStart.structuredContent as any).run.id;
  const runRecord = await manager.call(sessionId, "run.record", { run_id: runId, name: "score", value: 1, unit: "s", split: "val" });
  assert.ok(!runRecord.isError, "run.record works");
  const runFinish = await manager.call(sessionId, "run.finish", { run_id: runId, exit_code: 0 });
  assert.ok(!runFinish.isError, "run.finish works");
  const runList = await manager.call(sessionId, "run.list", {});
  assert.ok(!runList.isError && text(runList).includes("smoke-run"), "run.list works");

  console.log(text(await manager.call(sessionId, "shell.write_file", {
    path: "stages/01-plan/deliverables/PLAN.md",
    content: "# Plan\n",
  })));

  const verified = await manager.call(sessionId, "project.verify", {});
  console.log(text(verified));
  assert.ok(!verified.isError, "validators pass");
  assert.ok(text(await manager.call(sessionId, "shell.read_file", { path: "stages/01-plan/deliverables/VERIFY.json" })).includes("WORKFLOW-MAIN.md"), "VERIFY.json written");

  const first = await manager.call(sessionId, "stage.complete", {});
  console.log(text(first));
  assert.ok(structured(first).needsAnswers, "stage.complete returns questions");
  assert.equal(structured(first).project.currentStage, "01-plan");

  const second = await manager.call(sessionId, "answer_stage_questions", {
    stage: "01-plan",
    answers: [
      { question_id: "Q1", answer: "The plan." },
      { question_id: "Q2", answer: "PLAN.md." },
    ],
  });
  console.log(text(second));
  assert.ok(!second.isError, "answers accepted");

  const outside = await manager.call(sessionId, "answer_stage_questions", {
    stage: "01-plan",
    answers: [{ question_id: "Q1", answer: "again" }],
  });
  assert.ok(outside.isError, "answer tool is rejected outside questions_pending");
  assert.match(text(outside), /only works during stage evaluation/i);

  const interrupted = await manager.projectAction(sessionId, "interrupt", { stage: "01-plan", message: "Need more detail" });
  console.log(text(interrupted));
  assert.ok(!interrupted.isError, "interrupt accepted");

  const retry = await manager.call(sessionId, "stage.complete", {});
  assert.ok(structured(retry).needsAnswers, "after interrupt, stage.complete asks again");

  const answeredAgain = await manager.call(sessionId, "answer_stage_questions", {
    stage: "01-plan",
    answers: [
      { question_id: "Q1", answer: "The revised plan." },
      { question_id: "Q2", answer: "PLAN.md and the diff." },
    ],
  });
  assert.ok(!answeredAgain.isError, "revised answers accepted");

  const approved = await manager.projectAction(sessionId, "approve", { stage: "01-plan" });
  console.log(text(approved));
  assert.ok(!approved.isError, "approval accepted");
  assert.equal(structured(approved).project.currentStage, "02-build", "approval promotes");

  console.log("review-session: ok");
} finally {
  if (sessionId) await manager.stop(sessionId).catch(() => undefined);
  await manager.close().catch(() => undefined);
  removeProjectData(agensPaths(home), "review-test", "demo", true);
  rmSync(home, { recursive: true, force: true });
}
