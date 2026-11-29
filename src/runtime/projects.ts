import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { parse as parseYaml } from "yaml";

import type { AgensPaths } from "../config.js";
import type { AgentScript, DisclosedEnvVar, InstalledWorkflowRef, ReferenceSpec } from "../types.js";
import { homeDirectory } from "../platform.js";
import { formatReferences } from "../references.js";
import { scriptsBlock, scriptMounts } from "../template-scripts.js";
import { randomId, slugify } from "../util/ids.js";

export const NEXT_STAGE_MESSAGE = "Next stage in project should be used after completing the previous stages.";

export interface DeliverableSpec {
  /** Path relative to the stage's deliverables/ directory. */
  path: string;
  optional?: boolean;
}

export interface VerifySpec {
  type: "file" | "hash" | "command";
  path?: string;
  sha256?: string;
  command?: string[];
  optional?: boolean;
}

export interface StageSpec {
  id: string;
  title: string;
  /** Stage workflow file, relative to the workflow root. */
  workflow: string;
  /** Stage questions file, relative to the workflow root. */
  questions?: string;
  /** Parsed question list, filled by readStagedWorkflow. */
  questionList?: StageQuestion[];
  verify?: VerifySpec[];
  deliverables: DeliverableSpec[];
  final?: boolean;
}

export interface StageQuestion {
  id: string;
  text: string;
  description?: string;
}

export interface StageAnswer {
  questionId: string;
  text: string;
  at: number;
}

export type StageReviewState =
  | "none"
  | "questions_pending"
  | "user_review"
  | "interrupted"
  | "approved"
  | "rejected";

export interface ReviewHistoryEvent {
  at: number;
  actor: "agent" | "user" | "evaluator_agent" | "agens";
  action: string;
  detail?: string;
}

export interface StageReview {
  state: StageReviewState;
  questions: StageQuestion[];
  answers: StageAnswer[];
  submittedAt?: number;
  reviewedAt?: number;
  reviewer?: { mode: "human" | "evaluator_agent"; id?: string };
  decision?: "approved" | "interrupted" | "rejected";
  history: ReviewHistoryEvent[];
}


export interface RestrictedResource {
  id: string;
  description?: string;
}

export interface ProjectBudget {
  wallMinutes?: number;
  diskFreeGb?: number;
}

export interface LoopCondition {
  id: string;
  text: string;
  action?: string;
}

export interface LoopSpec {
  id: string;
  title?: string;
  start: string;
  end: string;
  maxIterations: number;
  conditions: LoopCondition[];
}

export interface LoopIteration {
  id: string;
  iteration: number;
  startedAt: number;
  endedAt?: number;
  status: "active" | "archived" | "completed";
  archiveRoot?: string;
  summaryPath?: string;
  whatWorkedPath?: string;
  whatNotWorkedPath?: string;
}

export interface LoopState {
  id: string;
  title?: string;
  start: string;
  end: string;
  maxIterations: number;
  conditions: LoopCondition[];
  source: "template" | "agent";
  status: "active" | "completed" | "abandoned";
  /** Current/next iteration; starts at 1. */
  iteration: number;
  iterations: LoopIteration[];
  createdAt: number;
  updatedAt: number;
}

export interface LoopGate {
  stage: string;
  loopIds: string[];
  /** Loops already archived at this gate; they reset when the gate clears. */
  pendingLoopIds?: string[];
  createdAt: number;
}

export interface StagedWorkflow {
  name: string;
  title?: string;
  /** Absolute workflow root inside the installed environment. */
  root: string;
  /** Absolute main workflow file. */
  main: string;
  stages: StageSpec[];
  restricted?: RestrictedResource[];
  budget?: ProjectBudget;
  loops?: LoopSpec[];
  projectFiles?: string[];
}

export type DeliverableState = {
  path: string;
  optional: boolean;
  present: boolean;
  bytes: number;
  sha256?: string;
  error?: string;
};

export type StageStatus = "pending" | "active" | "completed";

export interface StageState {
  id: string;
  title: string;
  /** Stage workflow path relative to the workflow root. */
  workflow: string;
  status: StageStatus;
  startedAt?: number;
  completedAt?: number;
  approvedAt?: number;
  /** Auto-issued key while the stage is temporarily writable after completion. */
  key?: string;
  keyIssuedAt?: number;
  deliverables: DeliverableState[];
  questions: StageQuestion[];
  review: StageReview;
  verify: VerifySpec[];
}

export interface OpenedResource {
  id: string;
  at: number;
  by: "agent" | "user";
}

export interface GpuAvailability {
  available: boolean;
  summary: string;
  tools: string[];
}

export interface ProjectState {
  version: 1;
  env: string;
  slug: string;
  title: string;
  /** Host project directory. */
  root: string;
  workflow: string;
  workflowRoot: string;
  main: string;
  currentStage: string;
  status: "active" | "completed";
  stages: StageState[];
  restricted?: RestrictedResource[];
  openedResources?: OpenedResource[];
  budget?: ProjectBudget;
  loops?: LoopState[];
  loopGate?: LoopGate;
  /** Environment variables explicitly disclosed to the agent. */
  envDisclosure?: DisclosedEnvVar[];
  /** Always-on references injected with the main workflow. */
  references?: ReferenceSpec[];
  /** Template scripts mounted into the persistent session workspace. */
  scripts?: AgentScript[];
  /** Remote GPU availability, injected with the main workflow. */
  gpu?: GpuAvailability;
  createdAt: number;
  updatedAt: number;
  deliveryPath?: string;
}

export interface ProjectScaffoldOptions {
  paths: AgensPaths;
  env: string;
  slug: string;
  title?: string;
  workflow: StagedWorkflow;
  envDisclosure?: DisclosedEnvVar[];
  references?: ReferenceSpec[];
  scripts?: AgentScript[];
  gpu?: GpuAvailability;
}

export interface DeliverableCheckResult {
  ok: boolean;
  missing: DeliverableState[];
  checks: DeliverableState[];
}

export interface StageCompletionResult extends DeliverableCheckResult {
  state: ProjectState;
  nextStage?: string;
  final: boolean;
  error?: string;
  needsAnswers?: boolean;
  awaitingUser?: boolean;
  questions?: StageQuestion[];
  review?: StageReview;
}

export interface StageAnswerResult {
  ok: boolean;
  error?: string;
  missing?: string[];
  state: ProjectState;
  review?: StageReview;
  qaPath?: string;
}

export interface StageReviewActionResult {
  ok: boolean;
  error?: string;
  state: ProjectState;
  review?: StageReview;
  nextStage?: string;
  final?: boolean;
  message?: string;
  loopGate?: LoopGate;
}

export interface StageKeyReleaseResult {
  ok: boolean;
  error?: string;
  warnings: string[];
  state: ProjectState;
}

export interface CopyDeliverableResult {
  ok: boolean;
  error?: string;
  source?: string;
  destination?: string;
  files: number;
  bytes: number;
  state: ProjectState;
}

export interface VerifyCheck {
  type: "file" | "hash" | "command" | "resource";
  target: string;
  ok: boolean;
  detail?: string;
  sha256?: string;
}

export function verifyFileChecks(state: ProjectState, stageId: string): VerifyCheck[] {
  const stage = state.stages.find((entry) => entry.id === stageId);
  if (!stage) return [];
  const checks: VerifyCheck[] = [];
  for (const spec of stage.verify) {
    if (spec.type === "command") continue;
    const target = spec.path ?? "";
    const file = resolve(state.root, target);
    if (!isInside(state.root, file)) {
      checks.push({ type: spec.type, target, ok: false, detail: "path escapes the project" });
      continue;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      checks.push({ type: spec.type, target, ok: false, detail: "missing" });
      continue;
    }
    if (statSync(file).size === 0) {
      checks.push({ type: spec.type, target, ok: false, detail: "empty" });
      continue;
    }
    const sha256 = hashFile(file);
    if (spec.type === "hash" && spec.sha256 && spec.sha256.toLowerCase() !== sha256) {
      checks.push({ type: "hash", target, ok: false, detail: "sha256 mismatch", sha256 });
      continue;
    }
    checks.push({ type: spec.type, target, ok: true, sha256 });
  }
  return checks;
}

export interface DeliveryResult {
  ok: boolean;
  destination: string;
  files: number;
  bytes: number;
  error?: string;
  state: ProjectState;
}

interface Frontmatter {
  [key: string]: unknown;
}

function isInside(base: string, target: string): boolean {
  const value = relative(base, target);
  return value === "" || (!value.startsWith("..") && !isAbsolute(value));
}

function safeRelative(value: string, label: string): string {
  const cleaned = value.trim().replaceAll("\\", "/").replace(/^\.\/+/, "");
  if (!cleaned || isAbsolute(cleaned)) throw new Error(`${label} must be a relative path: ${value}`);
  const normalized = cleaned.split("/").filter((part) => part && part !== ".").join("/");
  if (!normalized || normalized.split("/").includes("..")) throw new Error(`${label} must stay inside its folder: ${value}`);
  return normalized;
}

function frontmatter(text: string): Frontmatter {
  if (!text.startsWith("---")) return {};
  const end = text.indexOf("\n---", 3);
  if (end < 0) return {};
  try {
    const parsed = parseYaml(text.slice(3, end));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Frontmatter) : {};
  } catch {
    return {};
  }
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function normalizeDeliverable(value: unknown): DeliverableSpec | null {
  if (typeof value === "string" && value.trim()) {
    return { path: safeRelative(value, "deliverable") };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const path = stringValue(record.path) ?? stringValue(record.file) ?? stringValue(record.name);
  if (!path) return null;
  return {
    path: safeRelative(path, "deliverable"),
    optional: record.optional === true,
  };
}

function normalizeDeliverables(value: unknown): DeliverableSpec[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeDeliverable).filter((entry): entry is DeliverableSpec => entry !== null);
}

function normalizeVerify(value: unknown): VerifySpec[] {
  if (!Array.isArray(value)) return [];
  const out: VerifySpec[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      out.push({ type: "file", path: safeRelative(entry, "verify file") });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const optional = record.optional === true;
    if (typeof record.file === "string") {
      out.push({ type: "file", path: safeRelative(record.file, "verify file"), optional });
    } else if (typeof record.hash === "string") {
      out.push({ type: "hash", path: safeRelative(record.hash, "verify hash"), sha256: stringValue(record.sha256), optional });
    } else if (Array.isArray(record.command) && record.command.every((part) => typeof part === "string")) {
      out.push({ type: "command", command: record.command as string[], optional });
    }
  }
  return out;
}

function normalizeStage(value: unknown): StageSpec | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const title = stringValue(record.title) ?? stringValue(record.name) ?? stringValue(record.id);
  const rawId = stringValue(record.id) ?? title;
  const workflow = stringValue(record.workflow) ?? stringValue(record.file) ?? stringValue(record.main);
  if (!rawId || !workflow) return null;
  const id = slugify(rawId);
  if (!id) return null;
  return {
    id,
    title: title ?? id,
    workflow: safeRelative(workflow, "stage workflow"),
    ...(stringValue(record.questions) ? { questions: safeRelative(stringValue(record.questions)!, "stage questions") } : {}),
    ...(Array.isArray(record.verify) ? { verify: normalizeVerify(record.verify) } : {}),
    deliverables: normalizeDeliverables(record.deliverables),
    final: record.final === true,
  };
}

function parseQuestionsFile(file: string): StageQuestion[] {
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`Stage questions file does not exist: ${file}`);
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const questions: StageQuestion[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^##\s+(Q?[\w-]+)\.\s+(.+?)\s*$/.exec(lines[index] ?? "");
    if (!match) continue;
    const id = match[1]!;
    const text = match[2]!.trim();
    if (!id || !text) continue;
    if (seen.has(id)) throw new Error(`Duplicate stage question id "${id}" in ${file}`);
    seen.add(id);
    let description: string | undefined;
    const next = (lines[index + 1] ?? "").trim();
    const descriptionMatch = /^(?:Description|Why)\s*:\s*(.+)$/i.exec(next);
    if (descriptionMatch) description = descriptionMatch[1]!.trim();
    questions.push({ id, text, ...(description ? { description } : {}) });
  }
  if (!questions.length) throw new Error(`Stage questions file has no "## Q1. ..." entries: ${file}`);
  return questions;
}

function lastMarkdownLink(text: string): string | undefined {
  const matches = [...text.matchAll(/\]\(([^)]+\.md)\)/gi)];
  return matches.at(-1)?.[1];
}

function resolveQuestionsFile(root: string, stageWorkflow: string, declared?: string): { file: string; relative: string } {
  const workflowDir = dirname(stageWorkflow);
  const candidates: string[] = [];
  if (declared) {
    candidates.push(resolve(root, workflowDir, declared));
    candidates.push(resolve(root, declared));
  }
  const stageText = readFileSync(resolve(root, stageWorkflow), "utf8");
  const link = lastMarkdownLink(stageText);
  if (link && !/^https?:/i.test(link)) {
    candidates.push(resolve(root, workflowDir, link));
    candidates.push(resolve(root, link));
  }
  candidates.push(resolve(root, workflowDir, "QUESTIONS.md"));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const rel = relative(root, candidate).split(sep).join("/");
      if (!rel.startsWith("..") && !isAbsolute(rel)) return { file: candidate, relative: rel };
    }
  }
  throw new Error(`Stage workflow ${stageWorkflow} must point to a questions file (last link or QUESTIONS.md next to it)`);
}

function normalizeRestricted(value: unknown): RestrictedResource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RestrictedResource[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) out.push({ id: slugify(entry) });
    else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      const id = stringValue(record.id);
      if (id) out.push({ id: slugify(id), ...(stringValue(record.description) ? { description: stringValue(record.description)! } : {}) });
    }
  }
  return out.length ? out : undefined;
}

function normalizeBudget(value: unknown): ProjectBudget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const wallMinutes = typeof record.wallMinutes === "number" ? record.wallMinutes : typeof record.wall_minutes === "number" ? record.wall_minutes : undefined;
  const diskFreeGb = typeof record.diskFreeGb === "number" ? record.diskFreeGb : typeof record.disk_free_gb === "number" ? record.disk_free_gb : undefined;
  return wallMinutes !== undefined || diskFreeGb !== undefined ? { ...(wallMinutes !== undefined ? { wallMinutes } : {}), ...(diskFreeGb !== undefined ? { diskFreeGb } : {}) } : undefined;
}

function normalizeLoopCondition(value: unknown, index: number): LoopCondition | null {
  if (typeof value === "string" && value.trim()) {
    return { id: `condition-${index + 1}`, text: value.trim() };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = stringValue(record.text) ?? stringValue(record.condition) ?? stringValue(record.description);
  if (!text) return null;
  return {
    id: slugify(stringValue(record.id) ?? `condition-${index + 1}`) || `condition-${index + 1}`,
    text,
    ...(stringValue(record.action) ? { action: stringValue(record.action)! } : {}),
  };
}

function normalizeLoops(value: unknown): LoopSpec[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: LoopSpec[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const start = stringValue(record.start) ?? stringValue(record.startStage) ?? stringValue(record.start_stage);
    const end = stringValue(record.end) ?? stringValue(record.endStage) ?? stringValue(record.end_stage);
    if (!start || !end) continue;
    const id = slugify(stringValue(record.id) ?? `${start}-to-${end}`) || `${start}-to-${end}`;
    if (seen.has(id)) throw new Error(`Duplicate loop id: ${id}`);
    seen.add(id);
    const maxRaw = typeof record.maxIterations === "number" ? record.maxIterations : typeof record.max_iterations === "number" ? record.max_iterations : 3;
    const maxIterations = Math.min(Math.max(Math.floor(maxRaw), 1), 10);
    const conditions = Array.isArray(record.conditions)
      ? record.conditions.map((condition, index) => normalizeLoopCondition(condition, index)).filter((condition): condition is LoopCondition => condition !== null)
      : [];
    out.push({
      id,
      ...(stringValue(record.title) ? { title: stringValue(record.title)! } : {}),
      start: slugify(start) || start,
      end: slugify(end) || end,
      maxIterations,
      conditions,
    });
  }
  return out.length ? out : undefined;
}

function normalizeProjectFiles(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    try {
      out.push(safeRelative(entry, "project file"));
    } catch {
      // Ignore unsafe entries; the checker can report them separately.
    }
  }
  return out.length ? out : undefined;
}

export function readStagedWorkflow(envDir: string, ref: InstalledWorkflowRef): StagedWorkflow | null {
  const root = resolve(envDir, ref.root);
  const main = resolve(envDir, ref.main);
  if (!isInside(root, main) || !existsSync(main)) return null;
  const meta = frontmatter(readFileSync(main, "utf8"));
  if (!Array.isArray(meta.stages)) return null;
  const stages = meta.stages.map(normalizeStage).filter((entry): entry is StageSpec => entry !== null);
  if (!stages.length) throw new Error(`Workflow "${ref.name}" declares stages but none are valid`);
  const seen = new Set<string>();
  for (const stage of stages) {
    if (seen.has(stage.id)) throw new Error(`Workflow "${ref.name}" has a duplicate stage id: ${stage.id}`);
    seen.add(stage.id);
    const workflow = resolve(root, stage.workflow);
    if (!isInside(root, workflow) || !existsSync(workflow) || !statSync(workflow).isFile()) {
      throw new Error(`Stage "${stage.id}" workflow does not exist: ${stage.workflow}`);
    }
    if (!stage.deliverables.length) {
      throw new Error(`Stage "${stage.id}" must declare at least one deliverable`);
    }
    const questions = resolveQuestionsFile(root, stage.workflow, stage.questions);
    stage.questions = questions.relative;
    stage.questionList = parseQuestionsFile(questions.file);
  }
  const finals = stages.filter((stage) => stage.final);
  if (finals.length !== 1) throw new Error(`Workflow "${ref.name}" must declare exactly one final stage`);
  if (stages.at(-1)?.id !== finals[0]!.id) throw new Error(`The final stage must be last in workflow "${ref.name}"`);
  const loops = normalizeLoops(meta.loops ?? (meta as any).loop);
  if (loops) {
    const index = new Map(stages.map((stage, position) => [stage.id, position]));
    const loopIds = new Set<string>();
    for (const loop of loops) {
      if (loopIds.has(loop.id)) throw new Error(`Duplicate loop id: ${loop.id}`);
      loopIds.add(loop.id);
      const start = index.get(loop.start);
      const end = index.get(loop.end);
      if (start === undefined) throw new Error(`Loop "${loop.id}" start stage does not exist: ${loop.start}`);
      if (end === undefined) throw new Error(`Loop "${loop.id}" end stage does not exist: ${loop.end}`);
      if (start >= end) throw new Error(`Loop "${loop.id}" start must be before end`);
      if (stages[end]?.final) throw new Error(`Loop "${loop.id}" cannot end at the final stage`);
    }
  }
  const projectFiles = normalizeProjectFiles((meta.project as any)?.files);
  return {
    name: ref.name,
    title: ref.title,
    root,
    main,
    stages,
    ...(Array.isArray((meta.project as any)?.restricted) ? { restricted: normalizeRestricted((meta.project as any).restricted) } : {}),
    ...(normalizeBudget((meta.project as any)?.budget) ? { budget: normalizeBudget((meta.project as any)?.budget) } : {}),
    ...(loops ? { loops } : {}),
    ...(projectFiles ? { projectFiles } : {}),
  };
}

export function findStagedWorkflow(envDir: string, workflows: InstalledWorkflowRef[]): StagedWorkflow | null {
  const found: StagedWorkflow[] = [];
  for (const ref of workflows) {
    const staged = readStagedWorkflow(envDir, ref);
    if (staged) found.push(staged);
  }
  if (found.length > 1) {
    throw new Error(`More than one staged workflow is installed: ${found.map((entry) => entry.name).join(", ")}`);
  }
  return found[0] ?? null;
}

function projectRoot(paths: AgensPaths, env: string, slug: string): string {
  return join(paths.home, "projects", slugify(env), slugify(slug));
}

function stateDir(paths: AgensPaths, env: string, slug: string): string {
  return join(paths.home, "projects", slugify(env), ".state", slugify(slug));
}

export function projectStatePath(paths: AgensPaths, env: string, slug: string): string {
  return join(stateDir(paths, env, slug), "project.json");
}

export function projectStateDir(paths: AgensPaths, env: string, slug: string): string {
  return stateDir(paths, env, slug);
}

export function recordContext(paths: AgensPaths, state: ProjectState, source: string, text: string): void {
  try {
    const file = join(projectStateDir(paths, state.env, state.slug), "context.jsonl");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const event = {
      at: Date.now(),
      source,
      stage: state.currentStage,
      chars: text.length,
      sha256: createHash("sha256").update(text).digest("hex").slice(0, 16),
    };
    writeFileSync(file, `${JSON.stringify(event)}\n`, { flag: "a", mode: 0o600 });
  } catch {
    // Context ledger is advisory; a read-only state directory must not break a tool.
  }
}

export function loadProjectState(paths: AgensPaths, env: string, slug: string): ProjectState | null {
  const file = projectStatePath(paths, env, slug);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ProjectState;
  } catch {
    return null;
  }
}

/** All staged projects for one environment, newest first. */
export function listProjectStates(paths: AgensPaths, env: string): ProjectState[] {
  const root = join(paths.home, "projects", slugify(env), ".state");
  if (!existsSync(root)) return [];
  const states: ProjectState[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const state = loadProjectState(paths, env, entry.name);
    if (state) states.push(state);
  }
  return states.sort((left, right) => right.updatedAt - left.updatedAt);
}

export function saveProjectState(paths: AgensPaths, state: ProjectState): void {
  const file = projectStatePath(paths, state.env, state.slug);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(temporary, file);
  } catch {
    rmSync(file, { force: true });
    renameSync(temporary, file);
  }
}

/** Remove agens-owned project state and, optionally, the host project folder. */
export function removeProjectData(paths: AgensPaths, env: string, slug: string, deleteProject = false): void {
  const stateRoot = stateDir(paths, env, slug);
  if (existsSync(stateRoot)) {
    chmodTree(stateRoot, 0o755, 0o644);
    try {
      rmSync(stateRoot, { recursive: true, force: true });
    } catch {
      // Root-owned entries from allowRoot may need a manual cleanup.
    }
  }
  if (!deleteProject) return;
  const root = projectRoot(paths, env, slug);
  if (existsSync(root)) {
    chmodTree(root, 0o755, 0o644);
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Leave the project files for the user rather than failing the env removal.
    }
  }
}

function writeAccessFile(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "ACCESS.md"), `# Stage locked\n\n${NEXT_STAGE_MESSAGE}\n`, { mode: 0o444 });
}

export function lockedStageDir(paths: AgensPaths, env: string, slug: string, stageId: string): string {
  return join(stateDir(paths, env, slug), "locked", stageId);
}

export function lockedWorkflowDir(paths: AgensPaths, env: string, slug: string, stageId: string): string {
  return join(stateDir(paths, env, slug), "locked-workflows", stageId);
}

function visibleDir(paths: AgensPaths, state: ProjectState): string {
  return join(stateDir(paths, state.env, state.slug), "visible");
}

/**
 * The project root is never mounted. A tiny read-only "visible" tree supplies
 * the main workflow and empty target directories; the container then mounts
 * only the allowlisted stage folders into those targets.
 */
function chmodTree(root: string, directoryMode: number, fileMode: number): void {
  if (!existsSync(root)) return;
  const walk = (current: string): void => {
    let stats;
    try {
      stats = statSync(current);
    } catch {
      return;
    }
    try {
      chmodSync(current, stats.isDirectory() ? directoryMode : fileMode);
    } catch {
      // Root-owned files created through allowRoot can be left for the user.
    }
    if (stats.isDirectory()) {
      for (const entry of readdirSync(current)) walk(join(current, entry));
    }
  };
  walk(root);
}

export function ensureVisibleProject(paths: AgensPaths, state: ProjectState): string {
  const root = visibleDir(paths, state);
  if (existsSync(root)) chmodTree(root, 0o755, 0o644);
  mkdirSync(join(root, "stages"), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "workflows"), { recursive: true, mode: 0o700 });
  // Nested writable mounts need their target directories to exist inside the
  // read-only /workspace bind before Docker mounts over them.
  mkdirSync(join(root, "shared"), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "project"), { recursive: true, mode: 0o700 });
  const main = join(root, "WORKFLOW-MAIN.md");
  if (existsSync(main)) chmodSync(main, 0o644);
  copyFileSync(join(state.root, "WORKFLOW-MAIN.md"), main);
  chmodSync(main, 0o444);
  for (const stage of state.stages) {
    mkdirSync(join(root, "stages", stage.id), { recursive: true, mode: 0o700 });
    for (const directory of ["deliverables", "artifacts", "logs"]) {
      mkdirSync(join(root, "stages", stage.id, directory), { recursive: true, mode: 0o700 });
    }
    const workflowDir = dirname(stage.workflow);
    if (workflowDir && workflowDir !== ".") {
      mkdirSync(join(root, "workflows", ...workflowDir.split("/")), { recursive: true, mode: 0o700 });
    }
  }
  const shared = join(state.root, "workflows", "shared");
  if (existsSync(shared)) {
    mkdirSync(join(root, "workflows", "shared"), { recursive: true, mode: 0o700 });
  }
  const envAssets = join(dirname(dirname(state.workflowRoot)), "assets");
  if (existsSync(envAssets)) {
    mkdirSync(join(root, "assets"), { recursive: true, mode: 0o700 });
  }
  // Top-level workflow reference files (phase guides, checklist, layout) are
  // not stage-scoped. Copy them to the visible root so the agent can read them
  // without exposing a previous or future stage workflow.
  const workflowRefs = join(state.root, "workflows");
  if (existsSync(workflowRefs)) {
    for (const entry of readdirSync(workflowRefs, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === "MAIN.md" || entry.name === "WORKFLOW-MAIN.md" || !entry.name.endsWith(".md")) continue;
      const target = join(root, entry.name);
      copyFileSync(join(workflowRefs, entry.name), target);
      chmodSync(target, 0o444);
    }
  }
  // Docker must be able to create mount points inside the visible tree, so the
  // bind itself stays read-write. The tree is sealed read-only for the agent.
  chmodTree(root, 0o555, 0o444);
  return root;
}

export interface ProjectMount {
  source: string;
  target: string;
  readonly?: boolean;
}

export interface ProjectMountPlan {
  mounts: ProjectMount[];
  workdir: string;
}

function maskRoot(paths: AgensPaths, state: ProjectState): string {
  return join(stateDir(paths, state.env, state.slug), "masks");
}

function ensureMask(paths: AgensPaths, state: ProjectState, kind: "dir" | "file", name: string): string {
  const root = maskRoot(paths, state);
  const target = join(root, name);
  if (kind === "dir") {
    mkdirSync(target, { recursive: true, mode: 0o700 });
  } else {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (!existsSync(target)) writeFileSync(target, "", { mode: 0o600 });
  }
  return target;
}

const OS_MASKS: Array<{ kind: "dir" | "file"; path: string; name: string }> = [
  { kind: "dir", path: "/root", name: "root" },
  { kind: "dir", path: "/home", name: "home" },
  { kind: "dir", path: "/mnt", name: "mnt" },
  { kind: "dir", path: "/media", name: "media" },
  { kind: "dir", path: "/srv", name: "srv" },
  { kind: "dir", path: "/opt", name: "opt" },
  { kind: "dir", path: "/etc/sudoers.d", name: "etc-sudoers-d" },
  { kind: "dir", path: "/etc/ssl/private", name: "etc-ssl-private" },
  { kind: "file", path: "/etc/shadow", name: "etc-shadow" },
  { kind: "file", path: "/etc/gshadow", name: "etc-gshadow" },
  { kind: "file", path: "/etc/sudoers", name: "etc-sudoers" },
];

export function projectMountPlan(
  paths: AgensPaths,
  state: ProjectState,
  options: { allowRoot?: boolean; scriptSourceDir?: string } = {},
): ProjectMountPlan {
  const visible = ensureVisibleProject(paths, state);
  const currentIndex = state.stages.findIndex((stage) => stage.id === state.currentStage);
  const current = state.stages[currentIndex];
  if (!current) throw new Error(`Project ${state.slug} has no current stage`);
  // The visible tree is a agens-owned copy, never the project root. All mount
  // targets are pre-created, so Docker does not need to write inside it.
  const mounts: ProjectMount[] = [{ source: visible, target: "/workspace", readonly: true }];
  for (const name of ["shared", "project"] as const) {
    const directory = join(state.root, name);
    mkdirSync(directory, { recursive: true, mode: 0o777 });
    try { chmodSync(directory, 0o777); } catch { /* best effort on non-POSIX hosts */ }
    mounts.push({ source: directory, target: `/workspace/${name}` });
  }
  if (options.scriptSourceDir && state.scripts?.length) {
    const scriptMountList = scriptMounts(options.scriptSourceDir, "/workspace", state.scripts);
    const parentMounts = new Map<string, string>();
    chmodTree(visible, 0o755, 0o644);
    try {
      for (const mount of scriptMountList) {
        const prefix = "/workspace/";
        const relativeTarget = mount.target.startsWith(prefix) ? mount.target.slice(prefix.length) : "";
        if (relativeTarget) {
          const parts = relativeTarget.split("/");
          if (parts.length > 1) {
            const parent = parts[0]!;
            const parentSource = join(options.scriptSourceDir, parent);
            if (!parentMounts.has(`/workspace/${parent}`) && existsSync(parentSource)) {
              parentMounts.set(`/workspace/${parent}`, parentSource);
            }
          }
          const target = join(visible, ...relativeTarget.split("/"));
          mkdirSync(dirname(target), { recursive: true, mode: 0o777 });
          try {
            chmodSync(dirname(target), 0o777);
          } catch {
            // Best effort on platforms that do not model POSIX permissions.
          }
          if (!existsSync(target)) {
            try {
              writeFileSync(target, "", { mode: 0o666 });
            } catch {
              // Docker will create the mount target if it is still missing.
            }
          }
        }
      }
    } finally {
      chmodTree(visible, 0o555, 0o444);
    }
    for (const [target, source] of parentMounts) {
      mounts.push({ source, target });
    }
    mounts.push(...scriptMountList);
  }

  for (const [index, stage] of state.stages.entries()) {
    const stageRoot = join(state.root, "stages", stage.id);
    if (index === currentIndex) {
      for (const directory of ["deliverables", "artifacts", "logs"]) {
        mounts.push({
          source: join(stageRoot, directory),
          target: `/workspace/stages/${stage.id}/${directory}`,
        });
      }
      const workflowDir = join(state.root, "workflows", ...dirname(stage.workflow).split("/"));
      if (existsSync(workflowDir)) {
        mounts.push({
          source: workflowDir,
          target: `/workspace/workflows/${dirname(stage.workflow)}`,
          readonly: true,
        });
      }
      continue;
    }
    if (index < currentIndex) {
      const finalStage = currentIndex === state.stages.length - 1;
      const directories = finalStage ? ["deliverables"] : ["deliverables", "artifacts", "logs"];
      for (const directory of directories) {
        mounts.push({
          source: join(stageRoot, directory),
          target: `/workspace/stages/${stage.id}/${directory}`,
          readonly: !stage.key,
        });
      }
      if (stage.key) {
        // A key unlocks the file folders, never the stage workflow.
        for (const directory of ["artifacts", "logs"]) {
          if (!mounts.some((mount) => mount.target === `/workspace/stages/${stage.id}/${directory}`)) {
            mounts.push({
              source: join(stageRoot, directory),
              target: `/workspace/stages/${stage.id}/${directory}`,
            });
          }
        }
      }
      continue;
    }
    // Future stage: only the locked ACCESS.md directory is visible.
    mounts.push({
      source: lockedStageDir(paths, state.env, state.slug, stage.id),
      target: `/workspace/stages/${stage.id}`,
      readonly: true,
    });
  }

  const shared = join(state.root, "workflows", "shared");
  if (existsSync(shared)) {
    mounts.push({ source: shared, target: "/workspace/workflows/shared", readonly: true });
  }
  const envAssets = join(dirname(dirname(state.workflowRoot)), "assets");
  if (existsSync(envAssets)) {
    mounts.push({ source: envAssets, target: "/workspace/assets", readonly: true });
  }
  if (!options.allowRoot) {
    for (const mask of OS_MASKS) {
      mounts.push({
        source: ensureMask(paths, state, mask.kind, mask.name),
        target: mask.path,
        readonly: true,
      });
    }
  }
  return { mounts, workdir: `/workspace/stages/${current.id}` };
}

function projectNotesPaths(state: ProjectState): { directory: string; process: string; next: string } {
  const directory = join(state.root, "project");
  return { directory, process: join(directory, "PROCESS.md"), next: join(directory, "NEXT.md") };
}

function defaultProcessNote(state: ProjectState): string {
  const stage = state.stages.find((entry) => entry.id === state.currentStage);
  return `# Process log

agens appends stage transitions and loop events here. Add decisions, failures, evidence paths, and blockers with \`project.notes\`.

- ${new Date().toISOString()} project scaffolded; workflow ${state.workflow}; current stage ${state.currentStage}${stage ? ` (${stage.title})` : ""}.
`;
}

function defaultNextNote(state: ProjectState): string {
  const stage = state.stages.find((entry) => entry.id === state.currentStage);
  return `# Next

- Updated: ${new Date().toISOString()}
- Current stage: ${state.currentStage}${stage ? ` — ${stage.title}` : ""}
- Next action: read the stage workflow and complete the deliverables.
- Blockers: none recorded.
`;
}

export function ensureProjectNotes(state: ProjectState): { directory: string; process: string; next: string } {
  const paths = projectNotesPaths(state);
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  if (!existsSync(paths.process)) writeFileSync(paths.process, defaultProcessNote(state), { mode: 0o600 });
  if (!existsSync(paths.next)) writeFileSync(paths.next, defaultNextNote(state), { mode: 0o600 });
  return paths;
}

export function readProjectNotes(state: ProjectState): { process: string; next: string; directory: string } {
  const paths = ensureProjectNotes(state);
  return {
    directory: paths.directory,
    process: readFileSync(paths.process, "utf8"),
    next: readFileSync(paths.next, "utf8"),
  };
}

export function appendProjectNote(state: ProjectState, text: string, file: "process" | "next" = "process"): { process: string; next: string; directory: string } {
  const paths = ensureProjectNotes(state);
  const clean = text.trim();
  if (clean) {
    const target = file === "next" ? paths.next : paths.process;
    appendFileSync(target, `- ${new Date().toISOString()} ${clean.replace(/\n/g, "\n  ")}\n`, { mode: 0o600 });
  }
  return readProjectNotes(state);
}

export function setNextNote(state: ProjectState, text: string): { process: string; next: string; directory: string } {
  const paths = ensureProjectNotes(state);
  writeFileSync(paths.next, `# Next\n\n- Updated: ${new Date().toISOString()}\n${text.trim()}\n`, { mode: 0o600 });
  return readProjectNotes(state);
}

function setNextForStage(state: ProjectState, action: string): void {
  const stage = state.stages.find((entry) => entry.id === state.currentStage);
  setNextNote(state, [
    `- Current stage: ${state.currentStage}${stage ? ` — ${stage.title}` : ""}`,
    `- Next action: ${action}`,
    "- Blockers: none recorded.",
  ].join("\n"));
}

export function scaffoldProject(options: ProjectScaffoldOptions): ProjectState {
  const { paths, env, workflow } = options;
  const slug = slugify(options.slug);
  if (!slug) throw new Error("project slug is required");
  const existing = loadProjectState(paths, env, slug);
  if (existing) return existing;

  const root = projectRoot(paths, env, slug);
  if (existsSync(root)) {
    throw new Error(`Project folder already exists without agens state: ${root}. Choose another project name or remove it.`);
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const sharedRoot = join(root, "shared");
  const writableProjectRoot = join(root, "project");
  for (const directory of [sharedRoot, writableProjectRoot, join(sharedRoot, "tools"), join(sharedRoot, "tools", "bin"), join(sharedRoot, "cache"), join(sharedRoot, "tmp")]) {
    mkdirSync(directory, { recursive: true, mode: 0o777 });
    try { chmodSync(directory, 0o777); } catch { /* best effort on non-POSIX hosts */ }
  }

  // Template-declared project files live in a writable project/ folder; the
  // visible workspace root stays read-only.
  for (const file of workflow.projectFiles ?? []) {
    const source = join(workflow.root, file);
    if (!existsSync(source) || !statSync(source).isFile()) continue;
    const target = join(writableProjectRoot, file);
    mkdirSync(dirname(target), { recursive: true, mode: 0o777 });
    copyFileSync(source, target);
  }

  // Ship the optional project helpers in the durable shared tree so they
  // survive stage transitions and are on PATH inside the project container.
  const helperDir = join(workflow.root, "..", "..", "assets", "tools");
  if (existsSync(helperDir) && statSync(helperDir).isDirectory()) {
    for (const entry of readdirSync(helperDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".py")) continue;
      const script = join(sharedRoot, "tools", entry.name);
      copyFileSync(join(helperDir, entry.name), script);
      chmodSync(script, 0o755);
    }
    const launcher = join(sharedRoot, "tools", "bin", "ml-lab");
    if (existsSync(join(sharedRoot, "tools", "ml_lab.py"))) {
      writeFileSync(launcher, "#!/bin/sh\nexec python3 /workspace/shared/tools/ml_lab.py \"$@\"\n", { mode: 0o755 });
      chmodSync(launcher, 0o755);
    }
  }

  // The main workflow stays at the project root for the whole project.
  copyFileSync(workflow.main, join(root, "WORKFLOW-MAIN.md"));
  chmodSync(join(root, "WORKFLOW-MAIN.md"), 0o444);

  // Keep the complete workflow tree for linked reference files. Stage folders
  // that are not current are masked at the container mount layer.
  const sourceRoot = workflow.root;
  const workflowCopy = join(root, "workflows");
  cpSync(sourceRoot, workflowCopy, {
    recursive: true,
    filter: (entry) => !["node_modules", ".git"].includes(basename(entry)),
  });

  const now = Date.now();
  const stages: StageState[] = workflow.stages.map((stage, index) => {
    const stageRoot = join(root, "stages", stage.id);
    for (const directory of ["deliverables", "artifacts", "logs"]) {
      mkdirSync(join(stageRoot, directory), { recursive: true, mode: 0o700 });
    }
    writeAccessFile(lockedStageDir(paths, env, slug, stage.id));
    writeAccessFile(lockedWorkflowDir(paths, env, slug, stage.id));
    return {
      id: stage.id,
      title: stage.title,
      workflow: stage.workflow,
      status: index === 0 ? "active" : "pending",
      ...(index === 0 ? { startedAt: now } : {}),
      deliverables: checkDeliverables(stageRoot, stage.deliverables),
      questions: stage.questionList ?? [],
      review: {
        state: "none",
        questions: stage.questionList ?? [],
        answers: [],
        history: [],
      },
      verify: stage.verify ?? [],
    };
  });

  const state: ProjectState = {
    version: 1,
    env,
    slug,
    title: options.title ?? slug,
    root,
    workflow: workflow.name,
    workflowRoot: workflow.root,
    main: workflow.main,
    currentStage: stages[0]!.id,
    status: "active",
    stages,
    ...(workflow.restricted ? { restricted: workflow.restricted } : {}),
    openedResources: [],
    ...(workflow.budget ? { budget: workflow.budget } : {}),
    ...(options.envDisclosure?.length ? { envDisclosure: options.envDisclosure } : {}),
    ...(options.references?.length ? { references: options.references } : {}),
    ...(options.scripts?.length ? { scripts: options.scripts } : {}),
    ...(options.gpu ? { gpu: options.gpu } : {}),
    ...(workflow.loops?.length
      ? {
          loops: workflow.loops.map((loop) => ({
            ...loop,
            source: "template" as const,
            status: "active" as const,
            iteration: 1,
            iterations: [],
            createdAt: now,
            updatedAt: now,
          })),
        }
      : {}),
    createdAt: now,
    updatedAt: now,
  };
  ensureProjectNotes(state);
  setNextForStage(state, "Read WORKFLOW-MAIN.md and the current stage workflow, then complete the deliverables.");
  saveProjectState(paths, state);
  return state;
}

function targetFor(stageRoot: string, deliverable: DeliverableSpec): string {
  return join(stageRoot, "deliverables", ...deliverable.path.split("/"));
}

function hashFile(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function directoryHasFiles(directory: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = directoryHasFiles(full);
      files += nested.files;
      bytes += nested.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += statSync(full).size;
    }
  }
  return { files, bytes };
}

export function checkDeliverables(stageRoot: string, specs: DeliverableSpec[]): DeliverableState[] {
  return specs.map((spec) => {
    const target = targetFor(stageRoot, spec);
    const base: DeliverableState = {
      path: spec.path,
      optional: spec.optional === true,
      present: false,
      bytes: 0,
    };
    if (!existsSync(target)) return base;
    try {
      const stats = lstatSync(target);
      if (stats.isSymbolicLink()) {
        return { ...base, present: true, error: "symbolic links are not allowed in deliverables" };
      }
      if (stats.isDirectory()) {
        const measured = directoryHasFiles(target);
        return { ...base, present: measured.files > 0, bytes: measured.bytes };
      }
      if (!stats.isFile()) return base;
      const bytes = stats.size;
      if (!bytes) return { ...base, present: false, bytes: 0 };
      const sha256 = hashFile(target);
      if (spec.path.toLowerCase().endsWith(".json")) {
        try {
          JSON.parse(readFileSync(target, "utf8"));
        } catch (error) {
          return { ...base, present: true, bytes, sha256, error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
        }
      } else if (/\.ya?ml$/i.test(spec.path)) {
        try {
          parseYaml(readFileSync(target, "utf8"));
        } catch (error) {
          return { ...base, present: true, bytes, sha256, error: `invalid YAML: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
      return { ...base, present: true, bytes, sha256 };
    } catch (error) {
      return { ...base, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

function stageById(state: ProjectState, stageId: string): StageState {
  const stage = state.stages.find((entry) => entry.id === stageId);
  if (!stage) throw new Error(`Unknown stage: ${stageId}`);
  return stage;
}

export function refreshProject(state: ProjectState): ProjectState {
  const workflow = state.workflowRoot;
  // Deliverable checks are recomputed from disk; extra files are intentionally ignored.
  for (const stage of state.stages) {
    const stageRoot = join(state.root, "stages", stage.id);
    const spec = stageSpecFor(state, stage.id);
    if (spec) {
      stage.deliverables = checkDeliverables(stageRoot, spec.deliverables);
      if (!stage.verify?.length) stage.verify = spec.verify ?? [];
      if (!stage.questions?.length) {
        try {
          const questions = resolveQuestionsFile(state.root, `workflows/${spec.workflow}`, spec.questions);
          stage.questions = parseQuestionsFile(questions.file);
        } catch {
          // A legacy stage may not have questions yet; completion will explain it.
        }
      }
    }
    if (!stage.review) {
      stage.review = {
        state: stage.status === "completed" ? "approved" : "none",
        questions: stage.questions ?? [],
        answers: [],
        history: [],
      };
    } else if (!stage.review.questions?.length) {
      stage.review.questions = stage.questions ?? [];
    }
  }
  state.updatedAt = Date.now();
  return state;
}

/**
 * The workflow source is not kept in agens state, so the stage entries are
 * re-read from the copied main workflow. The project copies the stage workflow,
 * which also carries its deliverable and question list.
 */
function stageSpecFor(state: ProjectState, stageId: string): StageSpec | null {
  try {
    const main = readFileSync(join(state.root, "WORKFLOW-MAIN.md"), "utf8");
    const meta = frontmatter(main);
    if (!Array.isArray(meta.stages)) return null;
    return meta.stages
      .map(normalizeStage)
      .filter((entry): entry is StageSpec => entry !== null)
      .find((entry) => entry.id === stageId) ?? null;
  } catch {
    return null;
  }
}

function deliverableSpecsFor(_workflowRoot: string, state: ProjectState, stageId: string): DeliverableSpec[] | null {
  return stageSpecFor(state, stageId)?.deliverables ?? null;
}

export function completeStage(paths: AgensPaths, state: ProjectState, stageId: string): StageCompletionResult {
  if (state.status === "completed") {
    return { ok: false, missing: [], checks: [], state, final: true, error: `Project ${state.slug} is already complete` };
  }
  const stage = stageById(state, stageId);
  if (state.currentStage !== stageId) {
    return { ok: false, missing: [], checks: stage.deliverables, state, final: false, error: `Stage ${stageId} is not the current stage` };
  }
  if (stage.status !== "active") {
    return { ok: false, missing: [], checks: stage.deliverables, state, final: false, error: `Stage ${stageId} is ${stage.status}, not active` };
  }
  const stageRoot = join(state.root, "stages", stage.id);
  const specs = deliverableSpecsFor(state.workflowRoot, state, stage.id);
  if (!specs) {
    return {
      ok: false,
      missing: [],
      checks: stage.deliverables,
      state,
      final: stage.id === state.stages.at(-1)?.id,
      error: "Cannot read the stage deliverable list from WORKFLOW-MAIN.md; restore the workflow before completing.",
    };
  }
  const checks = checkDeliverables(stageRoot, specs);
  stage.deliverables = checks;
  const missing = checks.filter((entry) => !entry.optional && (!entry.present || entry.error));
  if (missing.length) {
    state.updatedAt = Date.now();
    saveProjectState(paths, state);
    return { ok: false, missing, checks, state, final: stage.id === state.stages.at(-1)?.id };
  }

  if (stage.verify.length || state.budget?.diskFreeGb !== undefined) {
    const verifyFile = join(stageRoot, "deliverables", "VERIFY.json");
    if (!existsSync(verifyFile)) {
      return {
        ok: false,
        missing: [],
        checks,
        state,
        final: stage.id === state.stages.at(-1)?.id,
        error: `Stage ${stage.id} has declarative validators. Run project.verify before stage.complete.`,
      };
    }
    try {
      const report = JSON.parse(readFileSync(verifyFile, "utf8")) as { ok?: boolean; checks?: Array<{ ok?: boolean; target?: string; detail?: string }> };
      if (report.ok !== true) {
        const failed = (report.checks ?? []).filter((entry) => entry.ok !== true);
        return {
          ok: false,
          missing: [],
          checks,
          state,
          final: stage.id === state.stages.at(-1)?.id,
          error: `Stage validators failed: ${failed.map((entry) => `${entry.target ?? "check"}${entry.detail ? ` (${entry.detail})` : ""}`).join(", ")}`,
        };
      }
    } catch {
      return {
        ok: false,
        missing: [],
        checks,
        state,
        final: stage.id === state.stages.at(-1)?.id,
        error: `VERIFY.json is not valid JSON; run project.verify again.`,
      };
    }
  }

  const questions = stage.questions?.length ? stage.questions : stage.review?.questions ?? [];
  if (!questions.length) {
    return {
      ok: false,
      missing: [],
      checks,
      state,
      final: stage.id === state.stages.at(-1)?.id,
      error: `Stage ${stage.id} has no completion questions. Add QUESTIONS.md next to the stage workflow and point to it from the last line of STAGE.md.`,
    };
  }
  if (!stage.review) {
    stage.review = { state: "none", questions, answers: [], history: [] };
  }
  stage.review.questions = questions;

  if (stage.review.state === "user_review") {
    return {
      ok: false,
      missing: [],
      checks,
      state,
      final: stage.id === state.stages.at(-1)?.id,
      awaitingUser: true,
      review: stage.review,
      questions,
    };
  }
  if (stage.review.state === "questions_pending") {
    return {
      ok: false,
      missing: [],
      checks,
      state,
      final: stage.id === state.stages.at(-1)?.id,
      needsAnswers: true,
      review: stage.review,
      questions,
    };
  }
  if (stage.review.state === "approved") {
    return {
      ok: false,
      missing: [],
      checks,
      state,
      final: stage.id === state.stages.at(-1)?.id,
      error: `Stage ${stage.id} is already approved.`,
    };
  }

  // A fresh completion, or a retry after interrupt/rejection: ask the questions.
  stage.review.state = "questions_pending";
  stage.review.answers = [];
  stage.review.submittedAt = undefined;
  stage.review.reviewedAt = undefined;
  stage.review.reviewer = undefined;
  stage.review.decision = undefined;
  stage.review.history.push({
    at: Date.now(),
    actor: "agens",
    action: "questions_requested",
    detail: `${questions.length} question(s)`,
  });
  appendProjectNote(state, `Stage ${stage.id} deliverables passed; ${questions.length} question(s) returned.`);
  setNextForStage(state, "Answer the stage questions with answer_stage_questions.");
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return {
    ok: false,
    missing: [],
    checks,
    state,
    final: stage.id === state.stages.at(-1)?.id,
    needsAnswers: true,
    review: stage.review,
    questions,
  };
}

function activeLoopsEndingAt(state: ProjectState, stageId: string): LoopState[] {
  return (state.loops ?? []).filter((loop) => loop.status === "active" && loop.end === stageId);
}

function promoteStage(paths: AgensPaths, state: ProjectState, stage: StageState): { nextStage?: string; final: boolean; loopGate?: LoopGate } {
  snapshotStage(paths, state, stage);
  stage.status = "completed";
  stage.completedAt = Date.now();
  stage.key = undefined;
  stage.keyIssuedAt = undefined;
  const ending = activeLoopsEndingAt(state, stage.id);
  if (ending.length) {
    state.loopGate = { stage: stage.id, loopIds: ending.map((loop) => loop.id), createdAt: Date.now() };
    state.currentStage = stage.id;
    state.status = "active";
    appendProjectNote(state, `Stage ${stage.id} approved; loop gate at ${stage.id} (${state.loopGate.loopIds.join(", ")}).`);
    setNextForStage(state, "Write the three iteration files, then resolve every loop at the gate with loop_over or loop_exit.");
    state.updatedAt = Date.now();
    saveProjectState(paths, state);
    return { final: false, loopGate: state.loopGate };
  }
  const index = state.stages.findIndex((entry) => entry.id === stage.id);
  const next = state.stages[index + 1];
  if (next) {
    next.status = "active";
    next.startedAt = next.startedAt ?? Date.now();
    state.currentStage = next.id;
    appendProjectNote(state, `Stage ${stage.id} approved; promoted to ${next.id}.`);
    setNextForStage(state, "Read the new stage workflow and complete its deliverables.");
  } else {
    state.status = "completed";
    state.currentStage = stage.id;
    appendProjectNote(state, `Stage ${stage.id} approved; project complete.`);
    setNextForStage(state, "Project complete. Prepare final delivery and presentation.");
  }
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return { nextStage: next?.id, final: stage.id === state.stages.at(-1)?.id };
}

function loopById(state: ProjectState, loopId: string): LoopState | undefined {
  return (state.loops ?? []).find((loop) => loop.id === loopId);
}

function loopIterationRoot(paths: AgensPaths, state: ProjectState, loopId: string, iteration: number): string {
  return join(stateDir(paths, state.env, state.slug), "iterations", loopId, `${loopId}-iter${iteration}`);
}

function loopIterationFiles(state: ProjectState, loop: LoopState): string {
  return join(state.root, "stages", loop.end, "artifacts", "iter");
}

function loopFileNames(): string[] {
  return ["ITERATION-SUMMARY.md", "ITERATION-WHAT-WORKED.md", "ITERATION-WHAT-NOT-WORKED.md"];
}

function copyDirectory(source: string, destination: string): void {
  if (!existsSync(source)) return;
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  cpSync(source, destination, {
    recursive: true,
    filter: (entry) => !lstatSync(entry).isSymbolicLink(),
  });
}

function clearDirectory(directory: string): void {
  if (!existsSync(directory)) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return;
  }
  for (const entry of readdirSync(directory)) {
    rmSync(join(directory, entry), { recursive: true, force: true });
  }
}

function loopVisibleRange(loop: LoopState): { min: number; max: number } {
  const max = loop.iterations.length;
  if (!max) return { min: 0, max: 0 };
  return { min: Math.max(1, max - 1), max };
}

function readLoopReviewFiles(state: ProjectState, loop: LoopState, iteration?: number): Record<string, string> {
  const wanted = iteration ?? loop.iteration;
  const current = loopIterationFiles(state, loop);
  const source = wanted === loop.iteration && loopFileNames().every((name) => existsSync(join(current, name)))
    ? current
    : (() => {
        const archived = loop.iterations.find((entry) => entry.iteration === wanted);
        return archived?.archiveRoot ? join(archived.archiveRoot, "prev_iter_files") : null;
      })();
  if (!source || !existsSync(source)) throw new Error(`No iteration files for ${loop.id} iteration ${wanted}`);
  const out: Record<string, string> = {};
  for (const name of loopFileNames()) {
    const file = join(source, name);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`Missing ${name} for ${loop.id} iteration ${wanted}`);
    out[name] = readFileSync(file, "utf8");
  }
  return out;
}

export interface LoopActionResult {
  ok: boolean;
  state: ProjectState;
  loop?: LoopState;
  loopGate?: LoopGate;
  nextStage?: string;
  final?: boolean;
  archiveRoot?: string;
  files?: Record<string, string>;
  error?: string;
  message?: string;
}

function resetLoopStages(paths: AgensPaths, state: ProjectState, starts: string[], endStage: string): void {
  const indexes = starts
    .map((id) => state.stages.findIndex((stage) => stage.id === id))
    .filter((index) => index >= 0);
  const endIndex = state.stages.findIndex((stage) => stage.id === endStage);
  const startIndex = Math.min(...indexes);
  const now = Date.now();
  for (let index = startIndex; index <= endIndex; index += 1) {
    const stage = state.stages[index]!;
    const stageRoot = join(state.root, "stages", stage.id);
    for (const directory of ["deliverables", "artifacts", "logs"]) {
      clearDirectory(join(stageRoot, directory));
    }
    stage.status = index === startIndex ? "active" : "pending";
    stage.startedAt = index === startIndex ? now : undefined;
    stage.completedAt = undefined;
    stage.approvedAt = undefined;
    stage.key = undefined;
    stage.keyIssuedAt = undefined;
    const specs = deliverableSpecsFor(state.workflowRoot, state, stage.id) ?? [];
    stage.deliverables = checkDeliverables(stageRoot, specs);
    stage.review = {
      state: "none",
      questions: stage.questions ?? [],
      answers: [],
      history: [{ at: now, actor: "agens", action: "loop_reset", detail: `reset to ${state.stages[startIndex]!.id}` }],
    };
  }
  state.currentStage = state.stages[startIndex]!.id;
  state.status = "active";
}

export function loopOver(paths: AgensPaths, state: ProjectState, loopId: string): LoopActionResult {
  const loop = loopById(state, loopId);
  if (!loop) return { ok: false, state, error: `Unknown loop: ${loopId}` };
  const gate = state.loopGate;
  if (!gate || gate.stage !== loop.end || !gate.loopIds.includes(loop.id)) {
    return { ok: false, state, error: `Loop ${loopId} is not at the current loop gate` };
  }
  if (loop.iteration >= loop.maxIterations) {
    return { ok: false, state, error: `Loop ${loopId} has reached maxIterations=${loop.maxIterations}. Use loop_exit or create_loop with a new id.` };
  }
  const current = loopIterationFiles(state, loop);
  for (const name of loopFileNames()) {
    const file = join(current, name);
    if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0 || lstatSync(file).isSymbolicLink()) {
      return {
        ok: false,
        state,
        error: `Before looping, write the three non-empty iteration files in /workspace/${relative(state.root, current)}: ${loopFileNames().join(", ")}`,
      };
    }
  }
  const archiveRoot = loopIterationRoot(paths, state, loop.id, loop.iteration);
  mkdirSync(join(archiveRoot, "prev_iter_files"), { recursive: true, mode: 0o700 });
  const startIndex = state.stages.findIndex((entry) => entry.id === loop.start);
  const endIndex = state.stages.findIndex((entry) => entry.id === loop.end);
  for (let index = startIndex; index <= endIndex; index += 1) {
    const stage = state.stages[index]!;
    const archivedStage = join(archiveRoot, "stages", stage.id);
    copyDirectory(join(state.root, "stages", stage.id), archivedStage);
    mkdirSync(archivedStage, { recursive: true, mode: 0o700 });
    writeFileSync(join(archivedStage, "stage-state.json"), `${JSON.stringify(stage, null, 2)}\n`, { mode: 0o600 });
  }
  for (const name of loopFileNames()) {
    copyFileSync(join(current, name), join(archiveRoot, "prev_iter_files", name));
  }
  const startedAt = loop.iterations.at(-1)?.endedAt ?? loop.createdAt;
  writeFileSync(join(archiveRoot, "iteration.json"), `${JSON.stringify({
    loop: loop.id,
    iteration: loop.iteration,
    startedAt,
    endedAt: Date.now(),
    conditions: loop.conditions,
    files: loopFileNames(),
  }, null, 2)}\n`, { mode: 0o600 });
  const iterationRecord: LoopIteration = {
    id: `${loop.id}-iter${loop.iteration}`,
    iteration: loop.iteration,
    startedAt,
    endedAt: Date.now(),
    status: "archived",
    archiveRoot,
    summaryPath: join(archiveRoot, "prev_iter_files", "ITERATION-SUMMARY.md"),
    whatWorkedPath: join(archiveRoot, "prev_iter_files", "ITERATION-WHAT-WORKED.md"),
    whatNotWorkedPath: join(archiveRoot, "prev_iter_files", "ITERATION-WHAT-NOT-WORKED.md"),
  };
  loop.iterations.push(iterationRecord);
  loop.iteration += 1;
  loop.updatedAt = Date.now();
  gate.loopIds = gate.loopIds.filter((id) => id !== loop.id);
  gate.pendingLoopIds = [...new Set([...(gate.pendingLoopIds ?? []), loop.id])];
  if (gate.loopIds.length) {
    appendProjectNote(state, `Loop ${loop.id} iteration ${iterationRecord.iteration} archived; other loops still gate ${gate.stage}: ${gate.loopIds.join(", ")}.`);
    setNextForStage(state, "Resolve the remaining loops with loop_over or loop_exit.");
    state.updatedAt = Date.now();
    saveProjectState(paths, state);
    return {
      ok: true,
      state,
      loop,
      loopGate: gate,
      archiveRoot,
      message: `Archived ${loop.id} iteration ${iterationRecord.iteration} to ${archiveRoot}. Other loops still gate ${gate.stage}: ${gate.loopIds.join(", ")}. Resolve them with loop_over or loop_exit.`,
    };
  }
  const pending = (gate.pendingLoopIds ?? [])
    .map((id) => loopById(state, id)?.start)
    .filter((id): id is string => Boolean(id));
  resetLoopStages(paths, state, pending.length ? pending : [loop.start], gate.stage);
  state.loopGate = undefined;
  appendProjectNote(state, `Loop ${loop.id} iteration ${iterationRecord.iteration} archived; reset to ${state.currentStage}; starting iteration ${loop.iteration}.`);
  setNextForStage(state, "Read the loop-start stage workflow and begin the next iteration.");
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return {
    ok: true,
    state,
    loop,
    archiveRoot,
    message: `Archived ${loop.id} iteration ${iterationRecord.iteration} to ${archiveRoot}. Starting iteration ${loop.iteration} at ${state.currentStage}.`,
  };
}

function promoteAfterLoopGate(paths: AgensPaths, state: ProjectState, gate: LoopGate): { nextStage?: string; final: boolean } {
  const index = state.stages.findIndex((stage) => stage.id === gate.stage);
  const next = state.stages[index + 1];
  if (next) {
    next.status = "active";
    next.startedAt = next.startedAt ?? Date.now();
    state.currentStage = next.id;
    state.status = "active";
  } else {
    state.currentStage = gate.stage;
    state.status = "completed";
  }
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return { nextStage: next?.id, final: state.status === "completed" };
}

export function loopExit(paths: AgensPaths, state: ProjectState, loopId: string): LoopActionResult {
  const loop = loopById(state, loopId);
  if (!loop) return { ok: false, state, error: `Unknown loop: ${loopId}` };
  const gate = state.loopGate;
  if (!gate || gate.stage !== loop.end || !gate.loopIds.includes(loop.id)) {
    return { ok: false, state, error: `Loop ${loopId} is not at the current loop gate` };
  }
  loop.status = "completed";
  loop.updatedAt = Date.now();
  gate.loopIds = gate.loopIds.filter((id) => id !== loop.id);
  if (gate.loopIds.length) {
    appendProjectNote(state, `Loop ${loop.id} closed; other loops still gate ${gate.stage}: ${gate.loopIds.join(", ")}.`);
    setNextForStage(state, "Resolve the remaining loops with loop_over or loop_exit.");
    state.updatedAt = Date.now();
    saveProjectState(paths, state);
    return { ok: true, state, loop, loopGate: gate, message: `Closed loop ${loop.id}. Other loops still gate ${gate.stage}: ${gate.loopIds.join(", ")}.` };
  }
  state.loopGate = undefined;
  const pending = (gate.pendingLoopIds ?? [])
    .map((id) => loopById(state, id)?.start)
    .filter((id): id is string => Boolean(id));
  if (pending.length) {
    resetLoopStages(paths, state, pending, gate.stage);
    appendProjectNote(state, `Loop ${loop.id} closed; reset to ${state.currentStage} for the next iteration.`);
    setNextForStage(state, "Read the loop-start stage workflow and begin the next iteration.");
    state.updatedAt = Date.now();
    saveProjectState(paths, state);
    return { ok: true, state, loop, message: `Closed loop ${loop.id}. Starting the next iteration at ${state.currentStage}.` };
  }
  const promoted = promoteAfterLoopGate(paths, state, gate);
  appendProjectNote(state, `Loop ${loop.id} closed; ${promoted.nextStage ? `promoted to ${promoted.nextStage}` : "project complete"}.`);
  setNextForStage(state, promoted.nextStage ? "Read the new stage workflow and complete its deliverables." : "Project complete. Prepare final delivery and presentation.");
  saveProjectState(paths, state);
  return { ok: true, state, loop, nextStage: promoted.nextStage, final: promoted.final, message: `Closed loop ${loop.id}.` };
}

export function createLoop(paths: AgensPaths, state: ProjectState, input: Record<string, unknown>): LoopActionResult {
  const spec = normalizeLoops([input])?.[0];
  if (!spec) return { ok: false, state, error: "create_loop requires start and end stage ids" };
  const start = state.stages.findIndex((stage) => stage.id === spec.start);
  const end = state.stages.findIndex((stage) => stage.id === spec.end);
  const current = state.stages.findIndex((stage) => stage.id === state.currentStage);
  if (start < 0) return { ok: false, state, error: `Unknown start stage: ${spec.start}` };
  if (end < 0) return { ok: false, state, error: `Unknown end stage: ${spec.end}` };
  if (start >= end) return { ok: false, state, error: "Loop start must be before end" };
  if (state.stages[end]?.id === state.stages.at(-1)?.id) return { ok: false, state, error: "A loop cannot end at the final stage" };
  if (current > end) return { ok: false, state, error: "The loop end stage is already in the past" };
  if (state.stages[end]?.status === "completed" && state.loopGate?.stage !== spec.end) {
    return { ok: false, state, error: "The loop end stage is already completed. Create a loop that ends at a future stage, or resolve the current gate." };
  }
  if ((state.loops ?? []).some((loop) => loop.id === spec.id)) return { ok: false, state, error: `Loop id already exists: ${spec.id}` };
  const loop: LoopState = {
    ...spec,
    source: "agent",
    status: "active",
    iteration: 1,
    iterations: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  state.loops = [...(state.loops ?? []), loop];
  if (state.loopGate?.stage === loop.end && state.currentStage === loop.end) {
    state.loopGate.loopIds = [...new Set([...state.loopGate.loopIds, loop.id])];
  }
  appendProjectNote(state, `Loop ${loop.id} created by agent: ${loop.start} -> ${loop.end}; max ${loop.maxIterations} iteration(s).`);
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return { ok: true, state, loop, loopGate: state.loopGate, message: `Created loop ${loop.id}: ${loop.start} -> ${loop.end}.` };
}

export function loopFiles(state: ProjectState, loopId: string, iteration?: number): LoopActionResult {
  const loop = loopById(state, loopId);
  if (!loop) return { ok: false, state, error: `Unknown loop: ${loopId}` };
  const pending = state.loopGate?.pendingLoopIds?.includes(loop.id) === true;
  const range = loopVisibleRange(loop);
  if (iteration !== undefined && iteration !== loop.iteration && range.max > 0 && (iteration < range.min || iteration > range.max)) {
    return {
      ok: false,
      state,
      loop,
      error: `Iteration ${iteration} is not exposed. Only the latest ${range.max - range.min + 1} archived iteration(s) are visible (${range.min}-${range.max}).`,
    };
  }
  const wanted = iteration ?? (pending ? loop.iterations.at(-1)?.iteration : undefined);
  try {
    const files = readLoopReviewFiles(state, loop, wanted);
    return { ok: true, state, loop, files };
  } catch (cause) {
    return { ok: false, state, loop, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

function walkFiles(root: string, limit = 500): string[] {
  const out: string[] = [];
  const walk = (directory: string): void => {
    if (out.length >= limit || !existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (out.length >= limit) break;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const withGlob = escaped
    .replaceAll("**", "\u0000")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]")
    .replaceAll("\u0000", ".*");
  return new RegExp(`^${withGlob}$`);
}

export function previousIterData(
  state: ProjectState,
  loopId: string,
  iteration: number,
  stage: string,
  action: string,
  args: { path?: string; pattern?: string; limit?: number } = {},
): LoopActionResult {
  const loop = loopById(state, loopId);
  if (!loop) return { ok: false, state, error: `Unknown loop: ${loopId}` };
  const range = loopVisibleRange(loop);
  if (!range.max) return { ok: false, state, error: `Loop ${loopId} has no archived iterations` };
  if (iteration < range.min || iteration > range.max) {
    return {
      ok: false,
      state,
      error: `Iteration ${iteration} is not exposed. Only the latest ${range.max - range.min + 1} archived iteration(s) are visible (${range.min}-${range.max}); older iterations remain archived on disk.`,
    };
  }
  const archived = loop.iterations.find((entry) => entry.iteration === iteration);
  if (!archived?.archiveRoot) return { ok: false, state, error: `Iteration ${iteration} has no archive` };
  const start = state.stages.findIndex((entry) => entry.id === loop.start);
  const end = state.stages.findIndex((entry) => entry.id === loop.end);
  const stageIndex = state.stages.findIndex((entry) => entry.id === stage);
  const isPrevFiles = stage === "prev_iter_files" || stage === "__iter__";
  if (!isPrevFiles && (stageIndex < start || stageIndex > end)) {
    return { ok: false, state, error: `Stage ${stage} is not in loop ${loopId}` };
  }
  const base = isPrevFiles ? join(archived.archiveRoot, "prev_iter_files") : join(archived.archiveRoot, "stages", stage);
  if (!existsSync(base)) return { ok: false, state, error: `Archived stage data not found for ${stage}` };
  const limit = Math.min(Math.max(args.limit ?? 200, 1), 1000);
  if (action === "list") {
    const files = walkFiles(base, limit).map((file) => ({
      path: relative(base, file).split(sep).join("/"),
      bytes: statSync(file).size,
    }));
    return { ok: true, state, loop, files: { files: JSON.stringify(files, null, 2) } };
  }
  if (action === "read") {
    const raw = String(args.path ?? "");
    const file = resolve(base, raw);
    if (!isInside(base, file) || !existsSync(file) || !statSync(file).isFile()) {
      return { ok: false, state, error: `File not found: ${raw}` };
    }
    const text = readFileSync(file, "utf8");
    return { ok: true, state, loop, files: { [raw]: text.slice(0, 100_000) } };
  }
  if (action === "glob") {
    const pattern = String(args.pattern ?? "*");
    const matcher = globToRegExp(pattern);
    const files = walkFiles(base, limit)
      .map((file) => relative(base, file).split(sep).join("/"))
      .filter((path) => matcher.test(path));
    return { ok: true, state, loop, files: { files: files.join("\n") } };
  }
  if (action === "grep") {
    const pattern = String(args.pattern ?? "");
    if (!pattern) return { ok: false, state, error: "grep requires pattern" };
    let matcher: RegExp;
    try {
      matcher = new RegExp(pattern, "i");
    } catch (cause) {
      return { ok: false, state, error: `Invalid grep pattern: ${cause instanceof Error ? cause.message : String(cause)}` };
    }
    const matches: string[] = [];
    for (const file of walkFiles(base, limit)) {
      const text = readFileSync(file, "utf8");
      text.split(/\r?\n/).forEach((line, index) => {
        if (matches.length < limit && matcher.test(line)) {
          matches.push(`${relative(base, file).split(sep).join("/")}:${index + 1}: ${line.slice(0, 300)}`);
        }
      });
      if (matches.length >= limit) break;
    }
    return { ok: true, state, loop, files: { matches: matches.join("\n") } };
  }
  return { ok: false, state, error: `Unknown previous_iter_data action: ${action}` };
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeStageQa(paths: AgensPaths, state: ProjectState, stage: StageState): string {
  const review = stage.review;
  const target = join(state.root, "stages", stage.id, "deliverables", "STAGE-QA.md");
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const answerMap = new Map(review.answers.map((answer) => [answer.questionId, answer.text]));
  const questionsHash = hashText(JSON.stringify(review.questions));
  const answersHash = hashText(JSON.stringify(review.answers));
  const lines = [
    `# Stage ${stage.id} — Completion review`,
    "",
    `- Project: ${state.title} (${state.slug})`,
    `- Stage: ${stage.id}`,
    `- Submitted: ${review.submittedAt ? new Date(review.submittedAt).toISOString() : "not submitted"}`,
    `- Reviewer: ${review.reviewer?.mode ?? "pending"}`,
    `- Decision: ${review.decision ?? review.state}`,
    `- Questions hash: ${questionsHash}`,
    `- Answers hash: ${answersHash}`,
    "",
  ];
  for (const question of review.questions) {
    lines.push(`## ${question.id}. ${question.text}`);
    if (question.description) lines.push(`_${question.description}_`, "");
    lines.push(answerMap.get(question.id) ?? "_(not answered)_", "");
  }
  lines.push("## Review history");
  for (const event of review.history) {
    lines.push(`- ${new Date(event.at).toISOString()} ${event.actor}: ${event.action}${event.detail ? ` — ${event.detail}` : ""}`);
  }
  lines.push("");
  writeFileSync(target, lines.join("\n"), { mode: 0o644 });
  return target;
}

export function answerStageQuestions(
  paths: AgensPaths,
  state: ProjectState,
  stageId: string,
  input: Array<{ questionId: string; text: string }>,
): StageAnswerResult {
  const stage = state.stages.find((entry) => entry.id === stageId);
  if (!stage) return { ok: false, error: `Unknown stage: ${stageId}`, state };
  if (state.currentStage !== stageId) return { ok: false, error: `Stage ${stageId} is not the current stage`, state };
  if (!stage.review || stage.review.state !== "questions_pending") {
    return {
      ok: false,
      error: `answer_stage_questions only works during stage evaluation, after stage.complete has passed the deliverables and before the stage is promoted. Stage ${stageId} is currently ${stage.review?.state ?? "not started"}. Call stage.complete first; do not use this tool for general answers.`,
      state,
    };
  }
  const questions = stage.review.questions.length ? stage.review.questions : stage.questions;
  const byId = new Map<string, string>();
  const missing: string[] = [];
  const unknown: string[] = [];
  for (const answer of input) {
    if (byId.has(answer.questionId)) return { ok: false, error: `Duplicate answer for ${answer.questionId}`, state };
    if (!questions.some((question) => question.id === answer.questionId)) unknown.push(answer.questionId);
    if (!answer.text.trim()) missing.push(answer.questionId);
    byId.set(answer.questionId, answer.text.trim());
  }
  for (const question of questions) {
    if (!byId.has(question.id) || !byId.get(question.id)?.trim()) missing.push(question.id);
  }
  if (unknown.length) return { ok: false, error: `Unknown question id(s): ${[...new Set(unknown)].join(", ")}`, state };
  if (missing.length) return { ok: false, error: `Missing answer(s): ${[...new Set(missing)].join(", ")}`, missing: [...new Set(missing)], state };

  stage.review.answers = questions.map((question) => ({
    questionId: question.id,
    text: byId.get(question.id)!,
    at: Date.now(),
  }));
  stage.review.state = "user_review";
  stage.review.submittedAt = Date.now();
  stage.review.reviewedAt = undefined;
  stage.review.reviewer = undefined;
  stage.review.decision = undefined;
  stage.review.history.push({
    at: Date.now(),
    actor: "agent",
    action: "answers_submitted",
    detail: `${stage.review.answers.length} answer(s)`,
  });
  appendProjectNote(state, `Stage ${stage.id} answers submitted; awaiting reviewer approval.`);
  setNextForStage(state, "Wait for reviewer approval; do not approve your own stage.");
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  const qaPath = writeStageQa(paths, state, stage);
  saveProjectState(paths, state);
  return { ok: true, state, review: stage.review, qaPath };
}

export function approveStageReview(
  paths: AgensPaths,
  state: ProjectState,
  stageId: string,
  reviewer: { mode: "human" | "evaluator_agent"; id?: string },
): StageReviewActionResult {
  const stage = state.stages.find((entry) => entry.id === stageId);
  if (!stage) return { ok: false, error: `Unknown stage: ${stageId}`, state };
  if (state.currentStage !== stageId) return { ok: false, error: `Stage ${stageId} is not the current stage`, state };
  if (!stage.review || stage.review.state !== "user_review") {
    return { ok: false, error: `Stage ${stageId} is not awaiting review`, state };
  }
  const specs = deliverableSpecsFor(state.workflowRoot, state, stage.id);
  if (!specs) return { ok: false, error: "Cannot read the stage deliverables", state };
  const checks = checkDeliverables(join(state.root, "stages", stage.id), specs);
  stage.deliverables = checks;
  const missing = checks.filter((entry) => !entry.optional && (!entry.present || entry.error));
  if (missing.length) {
    return { ok: false, error: `Deliverables changed before approval: ${missing.map((entry) => entry.path).join(", ")}`, state };
  }
  if (!stage.review.answers.length) return { ok: false, error: "No stage answers submitted", state };
  stage.review.state = "approved";
  stage.review.decision = "approved";
  stage.review.reviewedAt = Date.now();
  stage.approvedAt = stage.review.reviewedAt;
  stage.review.reviewer = reviewer;
  stage.review.history.push({
    at: Date.now(),
    actor: reviewer.mode === "evaluator_agent" ? "evaluator_agent" : "user",
    action: "approved",
  });
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  writeStageQa(paths, state, stage);
  const promoted = promoteStage(paths, state, stage);
  return {
    ok: true,
    state,
    review: stage.review,
    nextStage: promoted.nextStage,
    final: promoted.final,
    ...(promoted.loopGate ? { loopGate: promoted.loopGate } : {}),
  };
}

export function interruptStageReview(
  paths: AgensPaths,
  state: ProjectState,
  stageId: string,
  message?: string,
): StageReviewActionResult {
  const stage = state.stages.find((entry) => entry.id === stageId);
  if (!stage) return { ok: false, error: `Unknown stage: ${stageId}`, state };
  if (state.currentStage !== stageId) return { ok: false, error: `Stage ${stageId} is not the current stage`, state };
  if (!stage.review || !["user_review", "questions_pending"].includes(stage.review.state)) {
    return { ok: false, error: `Stage ${stageId} is not awaiting review`, state };
  }
  stage.review.state = "interrupted";
  stage.review.decision = "interrupted";
  stage.review.reviewedAt = Date.now();
  stage.review.reviewer = { mode: "human" };
  stage.review.history.push({
    at: Date.now(),
    actor: "user",
    action: "interrupted",
    ...(message ? { detail: message } : {}),
  });
  appendProjectNote(state, `Stage ${stageId} interrupted by reviewer${message ? `: ${message}` : ""}.`);
  setNextForStage(state, "Address the reviewer feedback, then call stage.complete again.");
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  writeStageQa(paths, state, stage);
  return {
    ok: true,
    state,
    review: stage.review,
    message: message ?? `User interrupted stage ${stageId}. Work is preserved; the stage stays active.`,
  };
}

export function rejectStageAnswers(
  paths: AgensPaths,
  state: ProjectState,
  stageId: string,
  message?: string,
): StageReviewActionResult {
  const stage = state.stages.find((entry) => entry.id === stageId);
  if (!stage) return { ok: false, error: `Unknown stage: ${stageId}`, state };
  if (state.currentStage !== stageId) return { ok: false, error: `Stage ${stageId} is not the current stage`, state };
  if (!stage.review || !["user_review", "questions_pending"].includes(stage.review.state)) {
    return { ok: false, error: `Stage ${stageId} is not awaiting review`, state };
  }
  stage.review.state = "rejected";
  stage.review.decision = "rejected";
  stage.review.reviewedAt = Date.now();
  stage.review.reviewer = { mode: "human" };
  stage.review.history.push({
    at: Date.now(),
    actor: "user",
    action: "answers_rejected",
    ...(message ? { detail: message } : {}),
  });
  appendProjectNote(state, `Stage ${stageId} answers rejected by reviewer${message ? `: ${message}` : ""}.`);
  setNextForStage(state, "Revise the answers and resubmit them with answer_stage_questions.");
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  writeStageQa(paths, state, stage);
  return {
    ok: true,
    state,
    review: stage.review,
    message: `User rejected your delivered questions for stage ${stageId}.`,
  };
}

export function talkToStage(
  paths: AgensPaths,
  state: ProjectState,
  stageId: string,
  message: string,
): StageReviewActionResult {
  const stage = state.stages.find((entry) => entry.id === stageId);
  if (!stage) return { ok: false, error: `Unknown stage: ${stageId}`, state };
  if (!message.trim()) return { ok: false, error: "Message is required", state };
  if (!stage.review) return { ok: false, error: `Stage ${stageId} has no review`, state };
  stage.review.history.push({ at: Date.now(), actor: "user", action: "talk", detail: message.trim() });
  appendProjectNote(state, `Reviewer message on stage ${stageId}: ${message.trim()}`);
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return { ok: true, state, review: stage.review, message: message.trim() };
}

function snapshotStage(paths: AgensPaths, state: ProjectState, stage: StageState): void {
  const source = join(state.root, "stages", stage.id, "deliverables");
  const destination = join(stateDir(paths, state.env, state.slug), "snapshots", stage.id);
  if (!existsSync(source)) return;
  cpSync(source, destination, { recursive: true, filter: (entry) => !lstatSync(entry).isSymbolicLink() });
}

function lineRange(before: string, after: string): string {
  const left = before.split(/\r?\n/);
  const right = after.split(/\r?\n/);
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start += 1;
  let endLeft = left.length - 1;
  let endRight = right.length - 1;
  while (endLeft >= start && endRight >= start && left[endLeft] === right[endRight]) {
    endLeft -= 1;
    endRight -= 1;
  }
  const from = start + 1;
  const to = Math.max(endLeft + 1, from);
  return `${from}-${to}`;
}

function snapshotWarnings(paths: AgensPaths, state: ProjectState, stage: StageState): string[] {
  const snapshot = join(stateDir(paths, state.env, state.slug), "snapshots", stage.id);
  const current = join(state.root, "stages", stage.id, "deliverables");
  if (!existsSync(snapshot)) return [];
  const warnings: string[] = [];
  const known = new Set<string>();
  const walk = (directory: string, prefix = ""): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, relativePath);
        continue;
      }
      if (!entry.isFile()) continue;
      known.add(relativePath);
      const now = join(current, ...relativePath.split("/"));
      if (!existsSync(now)) {
        warnings.push(`stages/${stage.id}/deliverables/${relativePath}: missing`);
        continue;
      }
      const before = readFileSync(full);
      const after = readFileSync(now);
      if (before.equals(after)) continue;
      let location = "";
      try {
        location = `:${lineRange(before.toString("utf8"), after.toString("utf8"))}`;
      } catch {
        location = "";
      }
      warnings.push(`stages/${stage.id}/deliverables/${relativePath}${location}`);
    }
  };
  walk(snapshot);
  const walkAdded = (directory: string, prefix = ""): void => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walkAdded(full, relativePath);
        continue;
      }
      if (entry.isFile() && !known.has(relativePath)) {
        warnings.push(`stages/${stage.id}/deliverables/${relativePath}: added`);
      }
    }
  };
  walkAdded(current);
  return warnings;
}

export function openRestrictedResource(
  paths: AgensPaths,
  state: ProjectState,
  id: string,
  by: "agent" | "user" = "agent",
): { ok: boolean; error?: string; state: ProjectState; opened?: OpenedResource } {
  const clean = slugify(id);
  const resource = state.restricted?.find((entry) => entry.id === clean);
  if (!resource) return { ok: false, error: `Unknown restricted resource: ${id}`, state };
  state.openedResources = state.openedResources ?? [];
  const already = state.openedResources.find((entry) => entry.id === clean);
  if (already) {
    return { ok: false, error: `Restricted resource ${clean} was already opened at ${new Date(already.at).toISOString()} by ${already.by}`, state };
  }
  const opened: OpenedResource = { id: clean, at: Date.now(), by };
  state.openedResources.push(opened);
  appendProjectNote(state, `Restricted resource ${clean} opened by ${by}.`);
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return { ok: true, state, opened };
}

export function requestStageKey(paths: AgensPaths, state: ProjectState, stageId: string): { ok: boolean; key?: string; error?: string; state: ProjectState } {
  const index = state.stages.findIndex((entry) => entry.id === stageId);
  const current = state.stages.findIndex((entry) => entry.id === state.currentStage);
  if (index < 0) return { ok: false, error: `Unknown stage: ${stageId}`, state };
  if (index >= current) return { ok: false, error: `Only previous stages can be unlocked: ${stageId}`, state };
  const stage = state.stages[index]!;
  if (stage.status !== "completed") return { ok: false, error: `Stage is not completed: ${stageId}`, state };
  if (!stage.key) {
    stage.key = randomId("stagekey");
    stage.keyIssuedAt = Date.now();
    appendProjectNote(state, `Stage ${stageId} key issued; current-stage completion is blocked until release.`);
    state.updatedAt = Date.now();
    saveProjectState(paths, state);
  }
  return { ok: true, key: stage.key, state };
}

export function releaseStageKey(
  paths: AgensPaths,
  state: ProjectState,
  stageId: string,
  key: string,
): StageKeyReleaseResult {
  const stage = state.stages.find((entry) => entry.id === stageId);
  if (!stage) return { ok: false, error: `Unknown stage: ${stageId}`, warnings: [], state };
  if (!stage.key || stage.key !== key) {
    return { ok: false, error: `The stage key is not valid for ${stageId}`, warnings: [], state };
  }
  const warnings = snapshotWarnings(paths, state, stage);
  stage.key = undefined;
  stage.keyIssuedAt = undefined;
  const stageRoot = join(state.root, "stages", stage.id);
  const specs = deliverableSpecsFor(state.workflowRoot, state, stage.id);
  if (specs) stage.deliverables = checkDeliverables(stageRoot, specs);
  appendProjectNote(state, `Stage ${stageId} key released${warnings.length ? `; ${warnings.length} warning(s)` : ""}.`);
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return { ok: true, warnings, state };
}

export function heldStageKeys(state: ProjectState): Array<{ stage: string; key: string }> {
  return state.stages.filter((stage) => stage.key).map((stage) => ({ stage: stage.id, key: stage.key! }));
}

function measureTarget(target: string): { files: number; bytes: number } {
  const stats = statSync(target);
  if (stats.isDirectory()) return directoryHasFiles(target);
  return { files: 1, bytes: stats.size };
}

/**
 * Copy one previous-stage deliverable into the current stage without a key.
 * The source stays read-only; the destination must be inside the current stage's
 * deliverables/, artifacts/, or logs/ folders.
 */
export function copyPreviousDeliverable(
  state: ProjectState,
  fromStage: string,
  relativePath: string,
  to?: string,
  overwrite = false,
): CopyDeliverableResult {
  const currentIndex = state.stages.findIndex((stage) => stage.id === state.currentStage);
  const fromIndex = state.stages.findIndex((stage) => stage.id === fromStage);
  if (fromIndex < 0) return { ok: false, error: `Unknown stage: ${fromStage}`, files: 0, bytes: 0, state };
  if (fromIndex >= currentIndex) {
    return { ok: false, error: `Only previous stage deliverables can be copied: ${fromStage}`, files: 0, bytes: 0, state };
  }
  const sourceRoot = join(state.root, "stages", fromStage, "deliverables");
  const safePath = safeRelative(relativePath, "deliverable path");
  const source = join(sourceRoot, ...safePath.split("/"));
  if (!isInside(sourceRoot, source)) {
    return { ok: false, error: `Deliverable path escapes ${fromStage}: ${relativePath}`, files: 0, bytes: 0, state };
  }
  if (!existsSync(source)) {
    return { ok: false, error: `No such deliverable in ${fromStage}: ${relativePath}`, files: 0, bytes: 0, state };
  }
  if (lstatSync(source).isSymbolicLink()) {
    return { ok: false, error: `Symbolic links are not allowed in deliverables: ${relativePath}`, files: 0, bytes: 0, state };
  }
  const currentRoot = join(state.root, "stages", state.currentStage);
  let destination: string;
  if (to?.trim()) {
    const safeTo = safeRelative(to, "destination");
    const first = safeTo.split("/")[0];
    if (!["deliverables", "artifacts", "logs"].includes(first)) {
      return { ok: false, error: `Destination must be under deliverables/, artifacts/, or logs/: ${to}`, files: 0, bytes: 0, state };
    }
    destination = join(currentRoot, ...safeTo.split("/"));
  } else {
    destination = join(currentRoot, "artifacts", "previous", fromStage, ...safePath.split("/"));
  }
  if (!isInside(currentRoot, destination)) {
    return { ok: false, error: `Destination escapes the current stage: ${to ?? relativePath}`, files: 0, bytes: 0, state };
  }
  if (existsSync(destination)) {
    if (!overwrite) {
      return { ok: false, error: `Destination already exists: ${destination}. Pass overwrite: true to replace it.`, files: 0, bytes: 0, state };
    }
    rmSync(destination, { recursive: true, force: true });
  }
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  cpSync(source, destination, { recursive: true, filter: (entry) => !lstatSync(entry).isSymbolicLink() });
  const measured = measureTarget(destination);
  state.updatedAt = Date.now();
  // The caller persists the state; this function only touches the current stage.
  return {
    ok: true,
    source: `stages/${fromStage}/deliverables/${safePath}`,
    destination: `stages/${state.currentStage}/${relative(currentRoot, destination).split(sep).join("/")}`,
    files: measured.files,
    bytes: measured.bytes,
    state,
  };
}

export function canCompleteCurrent(state: ProjectState): { ok: boolean; reason?: string } {
  const held = heldStageKeys(state);
  if (held.length) {
    return {
      ok: false,
      reason: `Release the stage key for ${held.map((entry) => entry.stage).join(", ")} before completing ${state.currentStage}.`,
    };
  }
  return { ok: true };
}

export function deliverProject(
  paths: AgensPaths,
  state: ProjectState,
  destination?: string,
): DeliveryResult {
  const finalStage = state.stages.at(-1);
  if (!finalStage) return { ok: false, destination: destination ?? "", files: 0, bytes: 0, error: "Project has no stages", state };
  if (finalStage.status !== "completed") {
    return {
      ok: false,
      destination: destination ?? "",
      files: 0,
      bytes: 0,
      error: `Complete the final stage (${finalStage.id}) before delivering`,
      state,
    };
  }
  const finalRoot = join(state.root, "stages", finalStage.id);
  const specs = deliverableSpecsFor(state.workflowRoot, state, finalStage.id);
  if (!specs) {
    return { ok: false, destination: destination ?? "", files: 0, bytes: 0, error: "Cannot read the final deliverable list from WORKFLOW-MAIN.md", state };
  }
  const checks = checkDeliverables(finalRoot, specs);
  const missing = checks.filter((entry) => !entry.optional && (!entry.present || entry.error));
  if (missing.length) {
    return {
      ok: false,
      destination: destination ?? "",
      files: 0,
      bytes: 0,
      error: `Final deliverables are missing: ${missing.map((entry) => entry.path).join(", ")}`,
      state,
    };
  }
  const base = destination?.trim()
    ? resolve(destination)
    : join(homeDirectory(), "Desktop", `${state.slug}-delivery`);
  const target = existsSync(base) ? `${base}-${new Date().toISOString().replace(/[:.]/g, "-")}` : base;
  mkdirSync(target, { recursive: true, mode: 0o700 });
  let files = 0;
  let bytes = 0;
  const copied: Array<{ stage: string; from: string; to: string }> = [];
  for (const stage of state.stages) {
    if (stage.status === "completed" && stage.review?.state === "approved") {
      const qa = join(state.root, "stages", stage.id, "deliverables", "STAGE-QA.md");
      if (!existsSync(qa)) writeStageQa(paths, state, stage);
    }
  }
  for (const stage of state.stages) {
    const source = join(state.root, "stages", stage.id, "deliverables");
    if (!existsSync(source)) continue;
    const destinationRoot = stage.id === finalStage.id ? join(target, "final") : join(target, "stages", stage.id);
    cpSync(source, destinationRoot, { recursive: true, filter: (entry) => !lstatSync(entry).isSymbolicLink() });
    const measured = directoryHasFiles(destinationRoot);
    files += measured.files;
    bytes += measured.bytes;
    copied.push({ stage: stage.id, from: source, to: destinationRoot });
  }
  copyFileSync(join(state.root, "WORKFLOW-MAIN.md"), join(target, "WORKFLOW-MAIN.md"));
  appendProjectNote(state, `Project delivered to ${target}.`);
  setNextForStage(state, "Project delivered. Keep the notes and pack as evidence.");
  const notes = readProjectNotes(state);
  writeFileSync(join(target, "PROCESS.md"), notes.process, { mode: 0o600 });
  writeFileSync(join(target, "NEXT.md"), notes.next, { mode: 0o600 });
  const iterations = join(stateDir(paths, state.env, state.slug), "iterations");
  if (existsSync(iterations)) {
    const destinationRoot = join(target, "iterations");
    cpSync(iterations, destinationRoot, { recursive: true, filter: (entry) => !lstatSync(entry).isSymbolicLink() });
    const measured = directoryHasFiles(destinationRoot);
    files += measured.files;
    bytes += measured.bytes;
  }
  writeFileSync(
    join(target, "delivery.json"),
    `${JSON.stringify({
      project: state.slug,
      title: state.title,
      deliveredAt: Date.now(),
      stages: copied,
      loops: (state.loops ?? []).map((loop) => ({
        id: loop.id,
        start: loop.start,
        end: loop.end,
        source: loop.source,
        status: loop.status,
        iteration: loop.iteration,
        maxIterations: loop.maxIterations,
        iterations: loop.iterations.map((iteration) => ({ id: iteration.id, iteration: iteration.iteration, status: iteration.status })),
      })),
      files,
      bytes,
    }, null, 2)}\n`,
    { mode: 0o600 },
  );
  state.deliveryPath = target;
  state.status = "completed";
  state.updatedAt = Date.now();
  saveProjectState(paths, state);
  return { ok: true, destination: target, files, bytes, state };
}

export function stageTiming(stage: StageState): Record<string, number | undefined> {
  const started = stage.startedAt;
  const submitted = stage.review?.submittedAt;
  const approved = stage.approvedAt ?? (stage.review?.decision === "approved" ? stage.review.reviewedAt : undefined);
  const completed = stage.completedAt;
  const end = approved ?? completed ?? submitted ?? Date.now();
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    ...(started ? { startedAt: started } : {}),
    ...(submitted ? { submittedAt: submitted } : {}),
    ...(approved ? { approvedAt: approved } : {}),
    ...(completed ? { completedAt: completed } : {}),
    ...(started ? { agentWorkMinutes: round(((submitted ?? completed ?? end) - started) / 60_000) } : {}),
    ...(submitted && approved ? { reviewWaitMinutes: round((approved - submitted) / 60_000) } : {}),
    ...(started ? { totalMinutes: round((end - started) / 60_000) } : {}),
  };
}

function loopContextLines(state: ProjectState): string[] {
  const loops = state.loops ?? [];
  if (!loops.length) return [];
  const lines: string[] = ["## Loops", ""];
  for (const loop of loops) {
    const range = loopVisibleRange(loop);
    lines.push(`- ${loop.id}: ${loop.start} -> ${loop.end}; iteration ${loop.iteration}/${loop.maxIterations}; ${loop.status}; source ${loop.source}`);
    if (loop.conditions.length) {
      for (const condition of loop.conditions) {
        lines.push(`  - ${condition.id}: ${condition.text}${condition.action ? ` — ${condition.action}` : ""}`);
      }
    }
    if (loop.iteration > 1) {
      lines.push(`  - Iteration files: loop_files returns the current files or the latest archived iteration.`);
      lines.push(`  - Previous iteration data: only the latest ${range.max - range.min + 1} archived iteration(s) are visible (${range.min}-${range.max}) via previous_iter_data. Older iterations remain archived.`);
    }
    if (loop.start === state.currentStage) lines.push(`  - This stage starts loop ${loop.id}; it ends at ${loop.end}.`);
    if (loop.end === state.currentStage) lines.push(`  - This stage ends loop ${loop.id}; after approval you must loop or exit.`);
  }
  lines.push("");
  if (state.loopGate) {
    lines.push(`## LOOP GATE — ${state.loopGate.stage}`, "");
    if (state.loopGate.pendingLoopIds?.length) {
      lines.push(`Archived this gate: ${state.loopGate.pendingLoopIds.join(", ")}. Resolve the remaining loops to reset the stage range.`, "");
    }
    for (const loopId of state.loopGate.loopIds) {
      const loop = loopById(state, loopId);
      if (!loop) continue;
      lines.push(`Loop: ${loop.id} (iteration ${loop.iteration}/${loop.maxIterations})`);
      if (loop.conditions.length) {
        lines.push("Conditions:");
        loop.conditions.forEach((condition, index) => {
          lines.push(`${index + 1}. ${condition.id} — ${condition.text}`);
          if (condition.action) lines.push(`   Action: ${condition.action}`);
        });
      }
      lines.push(`- loop_over({ loopId: "${loop.id}" }) to archive this iteration and return to ${loop.start}.`);
      lines.push(`- loop_exit({ loopId: "${loop.id}" }) to close this loop and continue.`);
      lines.push(`- create_loop({ start, end, ... }) to add another loop.`);
      lines.push("");
    }
    const endStage = state.stages.find((stage) => stage.id === state.loopGate?.stage);
    const iterDir = endStage ? join(state.root, "stages", endStage.id, "artifacts", "iter") : null;
    if (iterDir) {
      lines.push("Before loop_over, write these three files:");
      for (const name of loopFileNames()) lines.push(`- /workspace/${relative(state.root, join(iterDir, name))}`);
      lines.push("");
    }
  }
  return lines;
}

export function projectContext(state: ProjectState): string {
  const current = state.stages.find((entry) => entry.id === state.currentStage);
  const lines: string[] = [
    `# Project: ${state.title} (${state.slug})`,
    `Status: ${state.status}; current stage: ${state.currentStage}`,
    "",
    ...loopContextLines(state),
    "## Workspace",
    "- `/workspace` is read-only.",
    "- `/workspace/shared` is writable and persists across stage transitions. Use it for tools, caches, and durable artifacts.",
    "- `/workspace/project` is writable and persists. Use it for project-level files such as `project.yaml` and `README.md`.",
    "- `/tmp` is ephemeral and is wiped when the project container is recreated. Never keep a venv, dataset, or model there.",
    "",
    ...(state.envDisclosure?.length
      ? [
          "## Environment variables disclosed to you",
          "",
          ...state.envDisclosure.map((entry) => `- ${entry.name}=${entry.value}${entry.description ? ` — ${entry.description}` : ""}`),
          "",
        ]
      : []),
    ...(state.references?.length
      ? [
          "## References",
          "",
          ...formatReferences(state.references),
          "",
        ]
      : []),
    ...(state.scripts?.length ? [scriptsBlock(state.scripts)] : []),
    "## Project notes",
    "- `PROCESS.md` and `NEXT.md` live in `/workspace/project` and are maintained by agens.",
    "- Read them at any time with `project.notes({ action: \"read\" })`.",
    "- Append a decision, failure, evidence path, or blocker with `project.notes({ action: \"append\", file: \"process\", text: \"...\" })`.",
    "- Replace the next action with `project.notes({ action: \"set_next\", text: \"...\" })`.",
    "",
    "### Next",
    readProjectNotes(state).next.trim(),
    "",
    ...(state.gpu?.available
      ? [
          "## GPU",
          `GPU Available: ${state.gpu.summary}.`,
          "Use the gpu.* tools to provision and run remote jobs. The GPU is not provisioned until gpu.provision is called.",
          ...(state.gpu.tools.length ? [`Tools: ${state.gpu.tools.join(", ")}`] : []),
          "",
        ]
      : []),
    "## Project workflow (always active)",
    readProjectFile(state, "WORKFLOW-MAIN.md") ?? "(missing WORKFLOW-MAIN.md)",
    "",
    "## Stages",
    ...state.stages.map((stage) => {
      const locked = stage.status === "pending" ? ` — locked: ${NEXT_STAGE_MESSAGE}` : "";
      return `- ${stage.id}: ${stage.status}${stage.key ? ` (key held: ${stage.key.slice(0, 10)}…)` : ""}${locked}`;
    }),
    "",
  ];
  if (current) {
    lines.push("## Current stage workflow");
    lines.push(readProjectFile(state, `workflows/${current.workflow}`) ?? "(missing stage workflow)");
    lines.push("");
    lines.push("## Current deliverables");
    for (const entry of current.deliverables) {
      lines.push(`- ${entry.present ? "[x]" : "[ ]"} deliverables/${entry.path}${entry.error ? ` (${entry.error})` : ""}${entry.optional ? " (optional)" : ""}`);
    }
    lines.push("");
    if (current.review && current.review.state !== "none") {
      lines.push("## Stage review");
      lines.push(`State: ${current.review.state}`);
      if (current.review.state === "questions_pending") {
        lines.push("Answer the stage questions with `answer_stage_questions`; do not call `stage.complete` again to skip them.");
        for (const question of current.review.questions) {
          lines.push(`- ${question.id}: ${question.text}`);
        }
      } else if (current.review.state === "user_review") {
        lines.push("The answers are awaiting reviewer approval. The worker agent cannot approve the stage.");
      } else if (current.review.state === "interrupted" || current.review.state === "rejected") {
        lines.push("The reviewer returned this stage. Address the feedback, then call `stage.complete` again and answer the questions.");
      }
      lines.push("");
    }
  }
  const held = heldStageKeys(state);
  if (held.length) {
    lines.push("## Unlocked previous stages");
    for (const entry of held) {
      const stage = state.stages.find((candidate) => candidate.id === entry.stage)!;
      lines.push(`- ${stage.id}: key held; files are writable. The stage workflow is not reloaded.`);
      const workflowDir = resolve(state.root, "workflows", dirname(stage.workflow));
      if (existsSync(workflowDir)) {
        lines.push(`  - workflow files: ${readdirSync(workflowDir).filter((name) => name.endsWith(".md")).join(", ") || "none"}`);
      }
    }
    lines.push("");
  }
  if (state.stages.some((stage) => stage.status === "completed")) {
    lines.push("## Copying previous deliverables");
    lines.push("Previous stage deliverables are read-only. Copy one into the current stage without a key with `project.copy_deliverable({ from, path, to? })`. The default destination is `artifacts/previous/<stage>/`.");
    lines.push("");
  }
  if (current?.id === state.stages.at(-1)?.id) {
    lines.push("## Final deliverables");
    lines.push("All previous stage deliverables are readable. Other stage files require a stage key.");
    for (const stage of state.stages.slice(0, -1)) {
      lines.push(`- ${stage.id}: stages/${stage.id}/deliverables/`);
    }
    lines.push("");
  }
  return lines.join("\n").slice(0, 48_000);
}

function readProjectFile(state: ProjectState, relativePath: string): string | null {
  const file = resolve(state.root, relativePath);
  if (!isInside(state.root, file) || !existsSync(file) || !statSync(file).isFile()) return null;
  const text = readFileSync(file, "utf8");
  return text.length > 24_000 ? `${text.slice(0, 24_000)}\n\n[Workflow truncated; read the full file on demand.]` : text;
}

export function projectSummary(state: ProjectState): Record<string, unknown> {
  return {
    slug: state.slug,
    title: state.title,
    root: state.root,
    workflow: state.workflow,
    status: state.status,
    currentStage: state.currentStage,
    deliveryPath: state.deliveryPath,
    updatedAt: state.updatedAt,
    gates: state.stages.map((stage) => ({
      id: stage.id,
      status: stage.status,
      review: stage.review?.state ?? "none",
      approved: stage.review?.decision === "approved",
    })),
    restricted: state.restricted ?? [],
    openedResources: state.openedResources ?? [],
    budget: state.budget ?? null,
    loops: state.loops ?? [],
    loopGate: state.loopGate ?? null,
    visibleIterations: Object.fromEntries((state.loops ?? []).map((loop) => [loop.id, loopVisibleRange(loop)])),
    stages: state.stages.map((stage) => ({
      id: stage.id,
      title: stage.title,
      status: stage.status,
      keyHeld: Boolean(stage.key),
      startedAt: stage.startedAt,
      completedAt: stage.completedAt,
      approvedAt: stage.approvedAt,
      timing: stageTiming(stage),
      deliverables: stage.deliverables,
      questions: stage.questions,
      review: stage.review,
    })),
  };
}

export function projectStatusText(state: ProjectState): string {
  const lines = [
    `Project: ${state.title} (${state.slug})`,
    `Root: ${state.root}`,
    `Status: ${state.status}`,
    `Current stage: ${state.currentStage}`,
    "",
    "Stages:",
  ];
  for (const stage of state.stages) {
    const key = stage.key ? `, key ${stage.key.slice(0, 10)}…` : "";
    lines.push(`- ${stage.id}: ${stage.status}${key}`);
    for (const entry of stage.deliverables) {
      lines.push(`    ${entry.present ? "[x]" : "[ ]"} deliverables/${entry.path}${entry.error ? ` (${entry.error})` : ""}${entry.optional ? " (optional)" : ""}`);
    }
    if (stage.review && stage.review.state !== "none") {
      lines.push(`    review: ${stage.review.state} (${stage.review.answers.length}/${stage.review.questions.length} answered)`);
    }
    const timing = stageTiming(stage);
    if (timing.totalMinutes !== undefined) lines.push(`    time: ${timing.totalMinutes} min total${timing.reviewWaitMinutes !== undefined ? `, ${timing.reviewWaitMinutes} min review wait` : ""}`);
  }
  if (state.loops?.length) {
    lines.push("", "Loops:");
    for (const loop of state.loops) {
      const range = loopVisibleRange(loop);
      lines.push(`- ${loop.id}: ${loop.start} -> ${loop.end}; iteration ${loop.iteration}/${loop.maxIterations}; ${loop.status}; source ${loop.source}`);
      for (const condition of loop.conditions) {
        lines.push(`  condition ${condition.id}: ${condition.text}${condition.action ? ` -> ${condition.action}` : ""}`);
      }
      if (loop.iteration > 1) lines.push(`  visible previous iterations: ${range.min}-${range.max}`);
    }
  }
  if (state.loopGate) {
    lines.push("", `LOOP GATE: ${state.loopGate.stage} (${state.loopGate.loopIds.join(", ")})`);
    if (state.loopGate.pendingLoopIds?.length) lines.push(`  archived at this gate: ${state.loopGate.pendingLoopIds.join(", ")}`);
  }
  if (state.deliveryPath) lines.push("", `Delivery: ${state.deliveryPath}`);
  if (state.restricted?.length) {
    const opened = new Set((state.openedResources ?? []).map((entry) => entry.id));
    lines.push("", "Restricted resources:");
    for (const resource of state.restricted) lines.push(`- ${resource.id}: ${opened.has(resource.id) ? "opened" : "available"}`);
  }
  if (state.budget) {
    lines.push("", `Budget: ${state.budget.wallMinutes ? `${state.budget.wallMinutes} min` : "wall n/a"}${state.budget.diskFreeGb !== undefined ? `, disk >= ${state.budget.diskFreeGb} GiB` : ""}`);
  }
  return lines.join("\n");
}

export function projectSlugFrom(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) throw new Error("project is required; pass a project name when starting or attaching to this environment");
  const slug = slugify(raw);
  if (!slug) throw new Error(`Invalid project name: ${raw}`);
  return slug;
}

export function isPathInsideProject(projectRoot: string, requested: string): boolean {
  const target = resolve(projectRoot, requested);
  return isInside(projectRoot, target);
}
