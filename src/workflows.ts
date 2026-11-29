import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { parseRemoteSource } from "./remote.js";
import type { InstalledWorkflowRef, WorkflowRef } from "./types.js";
import { runCommand } from "./util/command.js";
import { slugify } from "./util/ids.js";

function inside(base: string, target: string): boolean {
  const value = relative(base, target);
  return value === "" || (!value.startsWith("..") && !isAbsolute(value));
}

function walkFiles(root: string, current = root, output: string[] = []): string[] {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    if (["node_modules", ".git", ".agents", "workspace"].includes(entry.name)) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) walkFiles(root, full, output);
    else if (entry.isFile()) output.push(relative(root, full).split(sep).join("/"));
  }
  return output;
}

function frontmatter(file: string): { name?: string; title?: string; description?: string } {
  try {
    const text = readFileSync(file, "utf8");
    if (!text.startsWith("---")) return {};
    const end = text.indexOf("\n---", 3);
    if (end < 0) return {};
    const block = text.slice(3, end).split(/\r?\n/);
    const value: { name?: string; title?: string; description?: string } = {};
    for (const line of block) {
      const match = /^(title|description|name):\s*(.+)$/i.exec(line.trim());
      if (!match) continue;
      const key = match[1]!.toLowerCase();
      const textValue = match[2]!.trim().replace(/^["']|["']$/g, "");
      if (key === "name") value.name = textValue;
      if (key === "title") value.title = textValue;
      if (key === "description") value.description = textValue;
    }
    return value;
  } catch {
    return {};
  }
}

function download(url: string, target: string): Promise<void> {
  return fetch(url, { redirect: "follow", headers: { "user-agent": "agens" } }).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const buffer = Buffer.from(await response.arrayBuffer());
    writeFileSync(target, buffer, { mode: 0o600 });
  });
}

async function cloneRepo(cloneUrl: string, ref: string | undefined, target: string): Promise<void> {
  const args = ["clone", "--depth", "1"];
  if (ref) args.push("--branch", ref);
  args.push(cloneUrl, target);
  const result = await runCommand("git", args, { timeoutMs: 10 * 60_000, maxOutputBytes: 4 * 1024 * 1024 });
  if (result.code === 0) return;
  rmSync(target, { recursive: true, force: true });
  const fallback = await runCommand("git", ["clone", "--depth", "1", cloneUrl, target], {
    timeoutMs: 10 * 60_000,
    maxOutputBytes: 4 * 1024 * 1024,
  });
  if (fallback.code !== 0) throw new Error(`git clone failed: ${fallback.stderr.trim() || result.stderr.trim()}`);
  if (!ref) return;
  const fetch = await runCommand("git", ["-C", target, "fetch", "--depth", "1", "origin", ref], {
    timeoutMs: 5 * 60_000,
    maxOutputBytes: 2 * 1024 * 1024,
  });
  if (fetch.code !== 0) throw new Error(`git fetch ${ref} failed: ${fetch.stderr.trim()}`);
  const checkout = await runCommand("git", ["-C", target, "checkout", "--detach", "FETCH_HEAD"], {
    timeoutMs: 60_000,
    maxOutputBytes: 1024 * 1024,
  });
  if (checkout.code !== 0) throw new Error(`git checkout ${ref} failed: ${checkout.stderr.trim()}`);
}

async function withSourceDirectory<T>(
  source: string,
  templateDir: string,
  fn: (directory: string) => Promise<T>,
): Promise<T> {
  const parsed = parseRemoteSource(source);
  if (parsed) {
    const repository = mkdtempSync(join(tmpdir(), "agens-workflow-"));
    try {
      await cloneRepo(parsed.cloneUrl, parsed.ref, repository);
      const selected = parsed.subpath ? resolve(repository, parsed.subpath) : repository;
      if (!existsSync(selected) || !inside(repository, selected)) {
        throw new Error(`Workflow path does not exist in the repository: ${parsed.subpath ?? "/"}`);
      }
      return await fn(selected);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  }
  if (/^https?:\/\//i.test(source)) {
    const temporary = mkdtempSync(join(tmpdir(), "agens-workflow-"));
    try {
      const file = join(temporary, basename(new URL(source).pathname) || "WORKFLOW.md");
      await download(source, file);
      return await fn(file);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  const local = resolve(templateDir, source);
  if (!existsSync(local)) throw new Error(`Workflow source does not exist: ${source}`);
  return fn(local);
}

function copyWorkflowSource(source: string, destination: string, requestedMain: string | undefined): { root: string; main: string; mainFile: string } {
  const stats = statSync(source);
  if (stats.isDirectory()) {
    if (!requestedMain) throw new Error(`Workflow source is a directory, so a main file is required: ${source}`);
    const main = resolve(source, requestedMain);
    if (!inside(source, main) || !existsSync(main) || !statSync(main).isFile()) {
      throw new Error(`Workflow main file does not exist: ${requestedMain}`);
    }
    rmSync(destination, { recursive: true, force: true });
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    cpSync(source, destination, { recursive: true, filter: (entry) => !["node_modules", ".git"].includes(basename(entry)) });
    return {
      root: destination,
      main: requestedMain.split(sep).join("/"),
      mainFile: resolve(destination, requestedMain),
    };
  }
  if (!stats.isFile()) throw new Error(`Workflow source is not a file or directory: ${source}`);
  const destinationIsFile = destination.toLowerCase().endsWith(".md")
    || destination.toLowerCase().endsWith(".markdown")
    || destination.toLowerCase().endsWith(".txt");
  const destinationDirectory = destinationIsFile ? dirname(destination) : destination;
  const fileName = requestedMain ?? (destinationIsFile ? basename(destination) : basename(source));
  if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
    throw new Error(`Workflow main must be a file name for a file source: ${fileName}`);
  }
  if (destinationIsFile) {
    mkdirSync(destinationDirectory, { recursive: true, mode: 0o700 });
    rmSync(destination, { recursive: true, force: true });
  } else {
    rmSync(destinationDirectory, { recursive: true, force: true });
    mkdirSync(destinationDirectory, { recursive: true, mode: 0o700 });
  }
  const target = destinationIsFile ? destination : join(destinationDirectory, fileName);
  copyFileSync(source, target);
  return { root: destinationDirectory, main: relative(destinationDirectory, target).split(sep).join("/"), mainFile: target };
}

function destinationFor(envDir: string, ref: WorkflowRef, sourceIsFile: boolean): string {
  const configured = ref.path?.trim();
  const base = configured ? resolve(envDir, configured) : join(envDir, "workflows", ref.name);
  if (!inside(envDir, base)) throw new Error(`Workflow path escapes the environment directory: ${ref.path}`);
  if (sourceIsFile && configured && /\.(md|markdown|txt|ya?ml|json)$/i.test(configured)) return base;
  return base;
}

export async function installWorkflows(
  envDir: string,
  templateDir: string,
  refs: WorkflowRef[],
  log: (line: string) => void = () => undefined,
): Promise<InstalledWorkflowRef[]> {
  const workflowsRoot = join(envDir, "workflows");
  if (existsSync(workflowsRoot)) rmSync(workflowsRoot, { recursive: true, force: true });
  const installed: InstalledWorkflowRef[] = [];
  for (const ref of refs) {
    if (!ref.source) {
      if (!ref.optional) throw new Error(`Workflow "${ref.name}" has no source`);
      continue;
    }
    try {
      const sourceIsFile = await withSourceDirectory(ref.source, templateDir, async (source) => {
        const stats = statSync(source);
        const destination = destinationFor(envDir, ref, stats.isFile());
        const copied = copyWorkflowSource(source, destination, ref.main);
        const meta = frontmatter(copied.mainFile);
        const root = relative(envDir, copied.root).split(sep).join("/");
        const main = relative(envDir, copied.mainFile).split(sep).join("/");
        installed.push({
          name: ref.name,
          title: ref.title ?? meta.title ?? meta.name,
          description: ref.description ?? meta.description,
          root,
          main,
          path: main,
          files: walkFiles(copied.root),
        });
        return stats.isFile();
      });
      log(`Installed workflow ${ref.name}${sourceIsFile ? "" : " folder"}.`);
    } catch (error) {
      if (ref.optional) {
        log(`Optional workflow ${ref.name} skipped: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      throw error;
    }
  }
  return installed;
}

export function workflowSummary(ref: InstalledWorkflowRef): string {
  return `${ref.main}${ref.title ? ` — ${ref.title}` : ""}${ref.description ? `: ${ref.description}` : ""}`;
}

export function workflowFileList(ref: InstalledWorkflowRef): string[] {
  return ref.files?.length ? ref.files : [ref.main];
}

export function workflowMainText(envDir: string, ref: InstalledWorkflowRef, limit = 16_000): string {
  try {
    const file = resolve(envDir, ref.main);
    const inside = relative(envDir, file);
    if (inside.startsWith("..") || isAbsolute(inside) || !existsSync(file)) return "";
    const text = readFileSync(file, "utf8");
    return text.length > limit ? `${text.slice(0, limit)}\n\n[Workflow truncated; read the full file with envs_workflow_read.]` : text;
  } catch {
    return "";
  }
}

export function workflowFileHeaders(envDir: string, ref: InstalledWorkflowRef): Array<{ path: string; title?: string; description?: string }> {
  const root = resolve(envDir, ref.root);
  return workflowFileList(ref)
    .filter((file) => `${ref.root}/${file}`.replaceAll("\\", "/") !== ref.main && /\.(md|markdown|txt|ya?ml)$/i.test(file))
    .map((file) => {
      const full = resolve(root, file);
      const meta = frontmatter(full);
      return { path: `${ref.root}/${file}`.replaceAll("\\", "/"), ...meta };
    });
}

export function readWorkflowFile(envDir: string, path: string, limit = 32_000): string {
  const full = resolve(envDir, path);
  const inside = relative(envDir, full);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error("Workflow path escapes the environment directory");
  if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`No workflow file: ${path}`);
  const text = readFileSync(full, "utf8");
  return text.length > limit ? `${text.slice(0, limit)}\n\n[Workflow truncated.]` : text;
}
