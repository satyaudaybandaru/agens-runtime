import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { agensPaths, ensureHome } from "../src/config.js";
import { SessionManager } from "../src/runtime/session.js";

const root = "/tmp/opencode/agens-volume-tools-test";
const home = join(root, "home");
const source = join(root, "source-volume-test");
const name = "volume-test";
const sessionId = `sess-${name}`;

const manifest = {
  apiVersion: "agens.dev/v1",
  kind: "Environment",
  metadata: { name, version: "1.0.0", title: "Volume Tools Test" },
  spec: {
    image: "debian:12-slim",
    desktop: { enabled: false },
    workspace: { path: "/workspace", mode: "volume" },
    runtime: { cua: false },
    permissions: { network: "none", filesystem: "workspace" },
    container: { workdir: "/workspace", user: "1000:1000", command: ["sleep", "infinity"] },
  },
};

const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

rmSync(root, { recursive: true, force: true });
mkdirSync(source, { recursive: true, mode: 0o700 });
writeFileSync(join(source, "agens.json"), `${JSON.stringify(manifest, null, 2)}\n`);

const paths = ensureHome(agensPaths(home));
const manager = await SessionManager.create({ paths });

try {
  await manager.installEnvironment({ source, name, pull: false, prepare: true });
  manager.catalog.updateSettings(name, { allowRoot: true });
  await manager.start(name, { viewer: false });

  const wrote = await manager.call(sessionId, "shell.write_file", {
    path: "notes/a.txt",
    content: "alpha\nbeta\n",
  });
  if (wrote.isError) console.log("write_file error:", JSON.stringify(wrote).slice(0, 1500));
  assert(wrote.isError !== true, "write_file should succeed on a volume workspace");

  const edited = await manager.call(sessionId, "shell.edit_file", {
    path: "notes/a.txt",
    oldString: "beta",
    newString: "gamma",
  });
  assert(String(edited.structuredContent?.text ?? "").includes("Edited"), "edit_file should work on a volume workspace");
  const read = await manager.call(sessionId, "shell.read_file", { path: "notes/a.txt" });
  assert(String(read.content?.[0]?.text ?? "").includes("gamma"), "edited content should be readable");

  const patched = await manager.call(sessionId, "shell.apply_patch", {
    patch: "--- a/notes/a.txt\n+++ b/notes/a.txt\n@@ -1,2 +1,2 @@\n alpha\n-gamma\n+delta\n",
  });
  assert(/^sha256 |Applied patch/.test(String(patched.structuredContent?.text ?? "")) || String(patched.structuredContent?.text ?? "").includes("Applied patch"), "apply_patch should work on a volume workspace");

  const globbed = await manager.call(sessionId, "shell.glob", { pattern: "**/*.txt" });
  assert(String(globbed.content?.[0]?.text ?? "").includes("notes/a.txt"), "glob should find the file");

  const grepped = await manager.call(sessionId, "shell.grep", { pattern: "delta" });
  assert(String(grepped.content?.[0]?.text ?? "").includes("notes/a.txt"), "grep should find the file");

  const hashed = await manager.call(sessionId, "shell.hash", { path: "notes/a.txt" });
  assert(/^sha256 [a-f0-9]{64}/.test(String(hashed.content?.[0]?.text ?? "")), "hash should return a sha256");

  const copied = await manager.call(sessionId, "shell.copy", { source: "notes/a.txt", target: "notes/b.txt" });
  assert(copied.isError !== true, "copy should work");
  const moved = await manager.call(sessionId, "shell.move", { source: "notes/b.txt", target: "notes/c.txt" });
  assert(moved.isError !== true, "move should work");

  const chmod = await manager.call(sessionId, "shell.chmod", { path: "notes/c.txt", mode: "600" });
  assert(chmod.isError !== true, "chmod should work when allowRoot is enabled");

  const baseline = await manager.call(sessionId, "shell.watch", { path: "notes" });
  const cursor = String(baseline.structuredContent?.cursor ?? "");
  assert(cursor, "watch should return a cursor");
  await manager.call(sessionId, "shell.write_file", { path: "notes/new.txt", content: "new\n" });
  const changed = await manager.call(sessionId, "shell.watch", { path: "notes", cursor });
  assert(String(changed.structuredContent?.text ?? "").includes("added new.txt"), "watch should report the new file relative to the watched folder");

  console.log("volume file tools test: PASS");
} finally {
  await manager.remove(name, { deletePersistentStorage: true, keepImage: true }).catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
