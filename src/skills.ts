import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import type { Manifest, SkillRef } from "./types.js";
import { commandExists, runCommand } from "./util/command.js";

export const SKILLS_PACKAGE = process.env.AGENS_SKILLS_PACKAGE?.trim() || "skills@1.7.6";

export interface SkillSyncResult {
  installed: string[];
  repaired: string[];
  skipped: string[];
  errors: Array<{ skill: string; error: string }>;
}

interface NpxSkillResult {
  name?: string;
  path?: string;
  source?: string;
  status?: string;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function safeTarget(envDir: string, skill: SkillRef): string {
  const target = resolve(envDir, skill.path);
  const inside = relative(envDir, target);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(`Skill path escapes the environment directory: ${skill.path}`);
  }
  return target;
}

function isDirectFile(source: string, skill: SkillRef): boolean {
  if (skill.installer === "file") return true;
  if (skill.installer === "npx") return false;
  return /\.md(?:[?#].*)?$/i.test(source) && /^https?:/i.test(source);
}

async function downloadFile(source: string, target: string, expectedSha256?: string): Promise<number> {
  let response: Response;
  try {
    response = await fetch(source, {
      redirect: "follow",
      headers: { "user-agent": "agens" },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new Error(`Timed out downloading ${source}`);
    throw error;
  }
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText} for ${source}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (expectedSha256) {
    const actual = createHash("sha256").update(buffer).digest("hex");
    if (actual !== expectedSha256.toLowerCase()) {
      throw new Error(`sha256 mismatch for ${source}: expected ${expectedSha256}, got ${actual}`);
    }
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, buffer, { mode: 0o600 });
  try {
    renameSync(temporary, target);
  } catch {
    rmSync(target, { force: true });
    renameSync(temporary, target);
  }
  return buffer.length;
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

/** The skills CLI draws a table on stderr; flatten it into readable log lines. */
function cleanSkillCliLine(value: string): string {
  return stripAnsi(value)
    .replace(/[│┃┌┐└┘├┤┬┴┼─━╭╮╰╯╔╗╚╝║═]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseNpxJson(stdout: string): NpxSkillResult[] {
  const clean = stripAnsi(stdout);
  const start = clean.indexOf("[");
  const end = clean.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(clean.slice(start, end + 1)) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is NpxSkillResult => Boolean(entry) && typeof entry === "object") : [];
  } catch {
    return [];
  }
}

async function installWithNpx(envDir: string, skill: SkillRef, log: (line: string) => void = () => undefined): Promise<void> {
  if (!skill.source) throw new Error(`Skill ${skill.path} has no source`);
  if (!(await commandExists("npx"))) {
    throw new Error("npx is required to install repository or npm skills. Install Node.js/npm and retry.");
  }
  const source = skill.source.replace(/^npm:/, "");
  let forwardedLines = 0;
  const result = await runCommand(
    "npx",
    ["--yes", SKILLS_PACKAGE, "add", source, "--copy", "-y", "--json"],
    {
      cwd: envDir,
      // Optional vendor skills must not hold an install hostage; required skills
      // still get the longer budget for large packages.
      timeoutMs: skill.optional ? 3 * 60_000 : 10 * 60_000,
      env: {
        ...process.env,
        CI: "1",
        NO_COLOR: "1",
        TERM: "dumb",
        npm_config_audit: "false",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
      },
      maxOutputBytes: 8 * 1024 * 1024,
      onLine: (line, stream) => {
        if (stream !== "stderr") return;
        const text = cleanSkillCliLine(line);
        if (!text || /^[·•\-_=]{2,}$/.test(text)) return;
        // The CLI prints its whole copied-skill table for collection sources.
        // Keep dependency warnings/errors, not every table row and destination.
        if (/^(copy\b|overwrites?:)/i.test(text)) return;
        if (/^(?:~|\/).*\/\.agents\/skills\//.test(text)) return;
        if (forwardedLines >= 12) return;
        forwardedLines += 1;
        log(`npx · ${text.length > 240 ? `${text.slice(0, 239)}…` : text}`);
      },
    },
  );
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-4000);
    throw new Error(`npx skills failed for ${source}: ${detail || `exit ${result.code}`}`);
  }

  const wanted = skill.skill ?? skill.title ?? skill.path.split("/").filter(Boolean).at(-2) ?? "skill";
  const results = parseNpxJson(result.stdout);
  if (results.length) log(`resolved ${results.length} skill${results.length === 1 ? "" : "s"} in the source`);
  const selected = results.find((entry) => entry.name === wanted)
    ?? results.find((entry) => entry.path?.includes(`/${wanted}/`))
    ?? (results.length === 1 ? results[0] : undefined);

  let installedPath = selected?.path;
  if (!installedPath) {
    const fallback = resolve(envDir, ".agents", "skills", wanted);
    if (existsSync(fallback)) installedPath = fallback;
  }
  if (!installedPath) {
    throw new Error(
      `npx skills installed ${source}, but the skill "${wanted}" was not found in its output. ` +
      `If this source contains multiple skills, set "skill" in the template.`,
    );
  }

  const absolute = resolve(installedPath);
  const inside = relative(envDir, absolute);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(`npx skills returned a path outside the environment: ${installedPath}`);
  }

  const targetFile = safeTarget(envDir, skill);
  const targetDirectory = targetFile.toLowerCase().endsWith(".md") ? dirname(targetFile) : targetFile;
  const stats = statSync(absolute);
  if (stats.isDirectory()) {
    rmSync(targetDirectory, { recursive: true, force: true });
    mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
    cpSync(absolute, targetDirectory, { recursive: true, force: true });
  } else {
    mkdirSync(dirname(targetFile), { recursive: true, mode: 0o700 });
    cpSync(absolute, targetFile, { force: true });
  }
}

export async function ensureSkills(
  manifest: Manifest,
  envDir: string,
  options: { force?: boolean; log?: (line: string) => void; skipOptional?: boolean } = {},
): Promise<SkillSyncResult> {
  const result: SkillSyncResult = { installed: [], repaired: [], skipped: [], errors: [] };
  const log = options.log ?? (() => undefined);

  for (const skill of manifest.spec.skills) {
    let target: string;
    try {
      target = safeTarget(envDir, skill);
    } catch (error) {
      result.errors.push({ skill: skill.path, error: error instanceof Error ? error.message : String(error) });
      continue;
    }

    const present = existsSync(target) && statSync(target).size > 0;
    if (present && !options.force) {
      if (!skill.sha256) {
        result.skipped.push(skill.path);
        continue;
      }
      try {
        if (sha256File(target) === skill.sha256.toLowerCase()) {
          result.skipped.push(skill.path);
          continue;
        }
      } catch {
        // Treat an unreadable file as missing and repair it.
      }
      if (skill.optional && options.skipOptional) {
        log(`Optional skill ${skill.title ?? skill.path} is outdated; keeping the installed copy for a fast start.`);
        result.skipped.push(skill.path);
        continue;
      }
      result.repaired.push(skill.path);
    } else if (present) {
      result.repaired.push(skill.path);
    }

    if (!skill.source) {
      if (!present && !skill.optional) {
        result.errors.push({ skill: skill.path, error: "Skill file is missing and the template has no source" });
      }
      continue;
    }

    const title = skill.title ?? skill.path;
    if (skill.optional && options.skipOptional) {
      if (!present) {
        log(`Optional skill ${title} is missing; skipping it for a fast start.`);
        result.skipped.push(skill.path);
      }
      continue;
    }
    const started = Date.now();
    try {
      log(`${present ? "Repairing" : "Installing"} skill ${title}…`);
      log(`  source · ${skill.source}${skill.skill ? ` · skill ${skill.skill}` : ""}`);
      const bytes = isDirectFile(skill.source, skill)
        ? await downloadFile(skill.source, target, skill.sha256)
        : await installWithNpx(envDir, skill, (line) => log(`  ${line}`)).then(() => 0);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      log(`  ${present ? "Repaired" : "Installed"} ${title} in ${seconds}s${bytes ? ` · ${formatBytes(bytes)}` : ""}.`);
      result.installed.push(skill.path);
    } catch (error) {
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      const message = error instanceof Error ? error.message : String(error);
      if (skill.optional) {
        log(`Optional skill ${title} failed after ${seconds}s: ${message}`);
        result.skipped.push(skill.path);
      } else {
        log(`Skill ${title} failed after ${seconds}s: ${message}`);
        result.errors.push({ skill: skill.path, error: message });
      }
    }
  }

  return result;
}

export function missingSkills(manifest: Manifest, envDir: string): string[] {
  return manifest.spec.skills
    .filter((skill) => {
      const target = resolve(envDir, skill.path);
      const inside = relative(envDir, target);
      return inside.startsWith("..") || isAbsolute(inside) || !existsSync(target);
    })
    .map((skill) => skill.path);
}

function markdownFrontmatter(file: string): { name?: string; title?: string; description?: string } {
  try {
    const text = readFileSync(file, "utf8");
    if (!text.startsWith("---")) return {};
    const end = text.indexOf("\n---", 3);
    if (end < 0) return {};
    const parsed = parseYaml(text.slice(3, end));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    return {
      name: typeof record.name === "string" ? record.name : undefined,
      title: typeof record.title === "string" ? record.title : undefined,
      description: typeof record.description === "string" ? record.description : undefined,
    };
  } catch {
    return {};
  }
}

export function skillHeader(envDir: string, skill: SkillRef): { path: string; title: string; description?: string } {
  const file = resolve(envDir, skill.path);
  const meta = existsSync(file) ? markdownFrontmatter(file) : {};
  const description = skill.description ?? meta.description;
  return {
    path: skill.path,
    title: skill.title ?? meta.title ?? meta.name ?? skill.path.split("/").filter(Boolean).at(-2) ?? skill.path,
    ...(description ? { description } : {}),
  };
}
