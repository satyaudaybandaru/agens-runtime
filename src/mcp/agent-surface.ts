import { cloudGpuSummary } from "../manifest.js";
import { homeDirectory } from "../platform.js";
import { agentScripts } from "../template-scripts.js";
import type { InstalledWorkflowRef, Manifest, SessionRecord, SkillRef, WorkflowRef } from "../types.js";
import { resolve } from "node:path";

/**
 * The agent never receives a filesystem path from agens: skills and workflows are
 * addressed by name, and a session is a state machine plus an id. Host paths and
 * container identities stay on the human side (CLI, HTTP API, UI), where they are
 * needed to debug.
 */

export interface AgentSkill {
  name: string;
  title: string;
  description?: string;
}

export interface AgentWorkflow {
  name: string;
  title?: string;
  description?: string;
  /** The file name of the main workflow, without any directory part. */
  main: string;
  /** Secondary files, relative to the workflow root. */
  files: string[];
}

const NAME = /[^a-z0-9._-]+/g;

function slug(value: string): string {
  const clean = value.toLowerCase().replace(NAME, "-").replace(/^-+|-+$/g, "");
  return clean || "item";
}

/** `skills/vendor/pptx/SKILL.md` → `pptx`; `skills/notes.md` → `notes`. */
export function skillName(path: string): string {
  const parts = path.replaceAll("\\", "/").split("/").filter(Boolean);
  const file = parts.pop() ?? "skill";
  const stem = file.replace(/\.(md|markdown)$/i, "");
  if (/^skill$/i.test(stem) && parts.length) return slug(parts.pop() as string);
  return slug(stem);
}

/** `workflows/build-lecture/MAIN.md` → `build-lecture`; `ship.md` → `ship`. */
export function workflowName(path: string): string {
  const parts = path.replaceAll("\\", "/").split("/").filter(Boolean);
  const file = parts.pop() ?? "workflow";
  const stem = file.replace(/\.(md|markdown)$/i, "");
  if (/^(main|readme|index)$/i.test(stem) && parts.length) return slug(parts.pop() as string);
  return slug(stem);
}

function uniqueName(base: string, used: Map<string, number>): string {
  const count = (used.get(base) ?? 0) + 1;
  used.set(base, count);
  return count === 1 ? base : `${base}-${count}`;
}

/** The manifest's skills, each with the stable name an agent uses to read it. */
export function namedSkills(manifest: Manifest): Array<{ name: string; skill: SkillRef }> {
  const used = new Map<string, number>();
  return manifest.spec.skills.map((skill) => ({ name: uniqueName(skillName(skill.path), used), skill }));
}

/** The manifest's workflows, each with the stable name an agent uses to read it. */
export function namedWorkflows(manifest: Manifest, installed?: InstalledWorkflowRef[] | null): Array<{ name: string; workflow: InstalledWorkflowRef | WorkflowRef }> {
  const used = new Map<string, number>();
  const source: Array<InstalledWorkflowRef | WorkflowRef> = installed?.length ? installed : manifest.spec.workflows;
  return source.map((workflow) => ({ name: uniqueName(slug(workflow.name), used), workflow }));
}

export function findSkill(manifest: Manifest, name: string): { name: string; skill: SkillRef } | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  return namedSkills(manifest).find((entry) => entry.name === wanted) ?? null;
}

export function findWorkflow(manifest: Manifest, installed: InstalledWorkflowRef[] | null | undefined, name: string): { name: string; workflow: InstalledWorkflowRef | WorkflowRef } | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  return namedWorkflows(manifest, installed).find((entry) => entry.name === wanted) ?? null;
}

/** The public half of a skill header. */
export function agentSkills(manifest: Manifest, header: (skill: SkillRef) => { title: string; description?: string }): AgentSkill[] {
  return namedSkills(manifest).map(({ name, skill }) => {
    const meta = header(skill);
    return { name, title: meta.title, ...(meta.description ? { description: meta.description } : {}) };
  });
}

export function agentWorkflowsRefs(manifest: Manifest, installed?: InstalledWorkflowRef[] | null): AgentWorkflow[] {
  return namedWorkflows(manifest, installed).map(({ name, workflow }) => {
    const installedRef = "root" in workflow ? workflow : null;
    const plain = workflow as WorkflowRef;
    const files = installedRef?.files?.length ? installedRef.files : [];
    return {
      name,
      ...(workflow.title ? { title: workflow.title } : {}),
      ...(workflow.description ? { description: workflow.description } : {}),
      main: basenameOf(installedRef?.main ?? plain.main ?? plain.source ?? workflow.name),
      files: files.filter((file) => `${installedRef?.root ?? ""}/${file}`.replaceAll("\\", "/").replace(/^\/+/, "") !== (installedRef?.main ?? "").replaceAll("\\", "/")).map(basenameOf),
    };
  });
}

function basenameOf(path: string): string {
  const parts = path.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.pop() ?? path;
}

/** Expand `~` for a host path, without exposing the home directory in replies. */
export function hostPath(value: string): string {
  const text = value.trim();
  if (!text) throw new Error("A host path is required.");
  if (text === "~") return homeDirectory();
  if (text.startsWith("~/") || text.startsWith("~\\")) return resolve(homeDirectory(), text.slice(2));
  return resolve(text);
}

/** A session as the agent may see it: no container, volume, host path, or viewer URL. */
export function agentSession(session: SessionRecord) {
  return {
    id: session.id,
    env: session.env,
    state: session.state,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    agentName: session.agentName ?? null,
    agentNotice: session.agentNotice ?? null,
    notices: (session.notices ?? []).filter((notice) => !notice.readAt),
    project: session.project ?? null,
    projectStage: session.projectStage ?? null,
    viewer: Boolean(session.viewerUrl),
    collaboration: session.collaboration?.active
      ? {
          active: true,
          since: session.collaboration.since,
          shareActivity: session.collaboration.shareActivity !== false,
          ...(session.collaboration.notice ? { notice: session.collaboration.notice } : {}),
        }
      : { active: false },
  };
}

/** A manifest with the path-bearing skill and workflow entries replaced by names. */
export function agentManifest(manifest: Manifest, installed?: InstalledWorkflowRef[] | null) {
  const { skills, workflows, scripts, envNonDisclosure, envFile: _envFile, cloudGpu, ...spec } = manifest.spec;
  const hidden = new Set(Object.keys(envNonDisclosure ?? {}));
  const env = Object.fromEntries(Object.entries(manifest.spec.env).filter(([key]) => !hidden.has(key)));
  // sourceDir and the env-file path are host paths. Non-disclosure values are
  // removed from the agent view; disclosed values and descriptions stay.
  const { sourceDir: _sourceDir, ...safe } = manifest;
  // Remote GPU secrets never reach the agent view. Names and descriptions do.
  const gpuView = cloudGpu
    ? {
        ...cloudGpu,
        env: Object.fromEntries(Object.entries(cloudGpu.env).map(([name, entry]) => [name, {
          ...(entry.secret ? {} : entry.value !== undefined ? { value: entry.value } : {}),
          ...(entry.fromEnv ? { fromEnv: entry.fromEnv } : {}),
          secret: entry.secret,
          ...(entry.description ? { description: entry.description } : {}),
        }])),
      }
    : undefined;
  return {
    ...safe,
    ...(gpuView ? { gpu: { available: cloudGpu?.enabled === true, summary: cloudGpuSummary(manifest), tools: ["gpu.provision", "gpu.offers", "gpu.status", "gpu.describe", "gpu.sync", "gpu.files", "gpu.job.start", "gpu.job.status", "gpu.job.logs", "gpu.job.cancel", "gpu.fetch", "gpu.terminate"] } } : { gpu: { available: false } }),
    spec: {
      ...spec,
      ...(gpuView ? { cloudGpu: gpuView } : {}),
      env,
      skills: agentSkills(manifest, (skill) => ({ title: skill.title ?? skillName(skill.path), ...(skill.description ? { description: skill.description } : {}) })),
      workflows: agentWorkflowsRefs(manifest, installed),
      scripts: agentScripts(scripts, manifest.spec.workspace.path),
    },
  };
}
