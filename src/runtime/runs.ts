import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import type { AgensPaths } from "../config.js";
import { slugify, randomId } from "../util/ids.js";
import { projectStateDir, stageTiming, type ProjectState } from "./projects.js";

export type RunStatus = "running" | "completed" | "failed" | "not_run";

export interface RunMeasurement {
  name: string;
  value: number;
  unit?: string;
  protocol: string;
  protocolVersion?: string;
  split?: string;
  task?: string;
  at: number;
  metadata?: Record<string, unknown>;
}

export interface RunProvenance {
  env: string;
  projectRoot: string;
  workflowHash?: string;
  inputManifestHash?: string;
  dependencyLockHash?: string;
  cwd?: string;
  command?: string;
  image?: string;
  exitCode?: number;
  host?: string;
  cpu?: string;
  memory?: string;
  diskFree?: string;
}

export interface RunRecord {
  id: string;
  project: string;
  stage: string;
  name: string;
  status: RunStatus;
  protocol: string;
  protocolVersion?: string;
  task?: string;
  unit?: string;
  command?: string;
  seed?: string;
  repeat?: number;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  error?: string;
  notRunReason?: string;
  measurements: RunMeasurement[];
  provenance: RunProvenance;
}

export interface StartRunInput {
  id?: string;
  name: string;
  protocol: string;
  protocolVersion?: string;
  task?: string;
  unit?: string;
  command?: string;
  cwd?: string;
  image?: string;
  seed?: string;
  repeat?: number;
  resources?: { cpu?: string; memory?: string; diskFree?: string };
}

function hashFile(file: string): string | undefined {
  try {
    if (!existsSync(file)) return undefined;
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return undefined;
  }
}

function firstExisting(root: string, names: string[]): string | undefined {
  return names.map((name) => join(root, name)).find((file) => existsSync(file));
}

export function runsDir(paths: AgensPaths, state: ProjectState): string {
  return join(projectStateDir(paths, state.env, state.slug), "runs");
}

export function loadRun(paths: AgensPaths, state: ProjectState, id: string): RunRecord {
  const file = join(runsDir(paths, state), `${slugify(id)}.json`);
  if (!existsSync(file)) throw new Error(`Unknown run: ${id}`);
  return JSON.parse(readFileSync(file, "utf8")) as RunRecord;
}

function saveRun(paths: AgensPaths, state: ProjectState, run: RunRecord): void {
  const directory = runsDir(paths, state);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, `${run.id}.json`), `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600 });
}

export function startRun(paths: AgensPaths, state: ProjectState, input: StartRunInput): RunRecord {
  if (!input.name.trim()) throw new Error("run name is required");
  if (!input.protocol.trim()) throw new Error("run protocol is required");
  const id = slugify(input.id ?? input.name) || randomId("run");
  const existing = join(runsDir(paths, state), `${id}.json`);
  if (existsSync(existing)) throw new Error(`Run already exists: ${id}`);
  const manifest = firstExisting(state.root, ["checksums.sha256", "data/manifest.sha256", "data/processed/manifest.json"]);
  const dependency = firstExisting(state.root, ["uv.lock", "poetry.lock", "package-lock.json", "requirements.txt"]);
  const run: RunRecord = {
    id,
    project: state.slug,
    stage: state.currentStage,
    name: input.name,
    status: "running",
    protocol: input.protocol,
    ...(input.protocolVersion ? { protocolVersion: input.protocolVersion } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(input.unit ? { unit: input.unit } : {}),
    ...(input.command ? { command: input.command } : {}),
    ...(input.seed ? { seed: input.seed } : {}),
    ...(input.repeat !== undefined ? { repeat: input.repeat } : {}),
    startedAt: Date.now(),
    measurements: [],
    provenance: {
      env: state.env,
      projectRoot: state.root,
      workflowHash: hashFile(join(state.root, "WORKFLOW-MAIN.md")),
      ...(manifest ? { inputManifestHash: hashFile(manifest) } : {}),
      ...(dependency ? { dependencyLockHash: hashFile(dependency) } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.command ? { command: input.command } : {}),
      ...(input.image ? { image: input.image } : {}),
      ...(input.resources?.cpu ? { cpu: input.resources.cpu } : {}),
      ...(input.resources?.memory ? { memory: input.resources.memory } : {}),
      ...(input.resources?.diskFree ? { diskFree: input.resources.diskFree } : {}),
      host: hostname(),
    },
  };
  saveRun(paths, state, run);
  return run;
}

export function recordMeasurement(
  paths: AgensPaths,
  state: ProjectState,
  id: string,
  measurement: Omit<RunMeasurement, "at" | "protocol"> & { protocol?: string },
): RunRecord {
  const run = loadRun(paths, state, id);
  if (run.status !== "running") throw new Error(`Run ${id} is ${run.status}; measurements can only be appended while running`);
  if (!measurement.name.trim()) throw new Error("measurement.name is required");
  if (typeof measurement.value !== "number" || !Number.isFinite(measurement.value)) {
    throw new Error("measurement.value must be a finite number");
  }
  const protocol = measurement.protocol ?? run.protocol;
  if (!protocol) throw new Error("measurement.protocol is required");
  run.measurements.push({
    ...measurement,
    protocol,
    protocolVersion: measurement.protocolVersion ?? run.protocolVersion,
    at: Date.now(),
  });
  saveRun(paths, state, run);
  return run;
}

export function finishRun(
  paths: AgensPaths,
  state: ProjectState,
  id: string,
  options: { exitCode?: number; noMeasurementReason?: string } = {},
): RunRecord {
  const run = loadRun(paths, state, id);
  if (run.status !== "running") throw new Error(`Run ${id} is already ${run.status}`);
  if (!run.measurements.length && !options.noMeasurementReason?.trim()) {
    throw new Error("A run with no measurements needs an explicit noMeasurementReason");
  }
  run.status = "completed";
  run.endedAt = Date.now();
  run.exitCode = options.exitCode ?? 0;
  run.provenance.exitCode = run.exitCode;
  saveRun(paths, state, run);
  return run;
}

export function failRun(paths: AgensPaths, state: ProjectState, id: string, error: string): RunRecord {
  const run = loadRun(paths, state, id);
  if (run.status !== "running") throw new Error(`Run ${id} is already ${run.status}`);
  if (!error.trim()) throw new Error("An error message is required");
  run.status = "failed";
  run.endedAt = Date.now();
  run.error = error.trim();
  saveRun(paths, state, run);
  return run;
}

export function recordNotRun(
  paths: AgensPaths,
  state: ProjectState,
  input: StartRunInput & { reason: string; claim?: string },
): RunRecord {
  if (!input.name.trim()) throw new Error("run name is required");
  if (!input.protocol.trim()) throw new Error("run protocol is required");
  if (!input.reason.trim()) throw new Error("A reason is required for a not-run record");
  const id = slugify(input.id ?? input.name) || randomId("run");
  const existing = join(runsDir(paths, state), `${id}.json`);
  if (existsSync(existing)) throw new Error(`Run already exists: ${id}`);
  const run: RunRecord = {
    id,
    project: state.slug,
    stage: state.currentStage,
    name: input.name,
    status: "not_run",
    protocol: input.protocol,
    ...(input.protocolVersion ? { protocolVersion: input.protocolVersion } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(input.unit ? { unit: input.unit } : {}),
    startedAt: Date.now(),
    endedAt: Date.now(),
    notRunReason: input.reason.trim(),
    measurements: [],
    provenance: {
      env: state.env,
      projectRoot: state.root,
      workflowHash: hashFile(join(state.root, "WORKFLOW-MAIN.md")),
      host: hostname(),
    },
  };
  if (input.claim?.trim()) run.provenance.command = `claim: ${input.claim.trim()}`;
  saveRun(paths, state, run);
  return run;
}

export function listRuns(paths: AgensPaths, state: ProjectState, stage?: string): RunRecord[] {
  const directory = runsDir(paths, state);
  if (!existsSync(directory)) return [];
  const runs: RunRecord[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const run = JSON.parse(readFileSync(join(directory, entry.name), "utf8")) as RunRecord;
      if (!stage || run.stage === stage) runs.push(run);
    } catch {
      // Ignore a partially written run; the next status reports the readable ones.
    }
  }
  return runs.sort((left, right) => right.startedAt - left.startedAt);
}

export interface RunSummary {
  total: number;
  running: number;
  completed: number;
  failed: number;
  notRun: number;
  protocols: string[];
  latest: Array<{
    id: string;
    name: string;
    status: RunStatus;
    stage: string;
    protocol: string;
    measurements: number;
  }>;
}

export function runSummary(paths: AgensPaths, state: ProjectState): RunSummary {
  const runs = listRuns(paths, state);
  const protocols = [...new Set(runs.flatMap((run) => run.measurements.map((entry) => entry.protocol)))].sort();
  return {
    total: runs.length,
    running: runs.filter((run) => run.status === "running").length,
    completed: runs.filter((run) => run.status === "completed").length,
    failed: runs.filter((run) => run.status === "failed").length,
    notRun: runs.filter((run) => run.status === "not_run").length,
    protocols,
    latest: runs.slice(0, 5).map((run) => ({
      id: run.id,
      name: run.name,
      status: run.status,
      stage: run.stage,
      protocol: run.protocol,
      measurements: run.measurements.length,
    })),
  };
}

export function provenanceForDelivery(paths: AgensPaths, state: ProjectState): Record<string, unknown> {
  const runs = listRuns(paths, state);
  return {
    project: state.slug,
    title: state.title,
    env: state.env,
    workflow: state.workflow,
    workflowHash: hashFile(join(state.root, "WORKFLOW-MAIN.md")),
    generatedAt: Date.now(),
    stages: state.stages.map((stage) => ({
      id: stage.id,
      status: stage.status,
      startedAt: stage.startedAt,
      completedAt: stage.completedAt,
      approvedAt: stage.approvedAt,
      timing: stageTiming(stage),
      review: stage.review
        ? {
            state: stage.review.state,
            decision: stage.review.decision,
            reviewer: stage.review.reviewer,
            submittedAt: stage.review.submittedAt,
            reviewedAt: stage.review.reviewedAt,
          }
        : null,
    })),
    loops: (state.loops ?? []).map((loop) => ({
      id: loop.id,
      start: loop.start,
      end: loop.end,
      source: loop.source,
      status: loop.status,
      iteration: loop.iteration,
      maxIterations: loop.maxIterations,
      iterations: loop.iterations.map((iteration) => ({
        id: iteration.id,
        iteration: iteration.iteration,
        startedAt: iteration.startedAt,
        endedAt: iteration.endedAt,
        status: iteration.status,
        archiveRoot: iteration.archiveRoot,
      })),
    })),
    runs: runs.map((run) => ({
      id: run.id,
      name: run.name,
      stage: run.stage,
      status: run.status,
      protocol: run.protocol,
      protocolVersion: run.protocolVersion,
      task: run.task,
      unit: run.unit,
      seed: run.seed,
      repeat: run.repeat,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      measurements: run.measurements,
      provenance: run.provenance,
    })),
  };
}
