import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runOrThrow } from "./util/command.js";

const ARCHIVE_EXTENSIONS = [".tar.gz", ".tgz", ".tar"];

export function isArchive(path: string): boolean {
  const lower = path.toLowerCase();
  return ARCHIVE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

export async function packDirectory(directory: string, output: string): Promise<string> {
  const target = resolve(output);
  await runOrThrow("tar", ["-czf", target, "-C", resolve(directory), "."], { timeoutMs: 120_000 });
  return target;
}

export async function withExtractedArchive<T>(archive: string, fn: (directory: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "agens-env-"));
  try {
    await runOrThrow("tar", ["-xzf", resolve(archive), "-C", directory], { timeoutMs: 120_000 });
    return await fn(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
