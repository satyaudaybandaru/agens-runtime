import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyPatchTool,
  chmodTool,
  copyPathTool,
  editFileTool,
  globTool,
  grepTool,
  hashTool,
  movePathTool,
  readFileTool,
  removePathTool,
  statTool,
  watchTool,
  writeFileTool,
} from "../src/runtime/files.ts";
import { callShellTool } from "../src/runtime/shell.ts";

const text = (result: any) => result.content.map((item: any) => item.text ?? "").join("\n");
let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail = "") => {
  if (condition) {
    pass++;
    console.log(`ok   ${name}`);
  } else {
    fail++;
    console.log(`FAIL ${name}${detail ? ` ${detail}` : ""}`);
  }
};

const root = await mkdtemp(join(tmpdir(), "agens-file-tools-"));
const workspace = { root, containerRoot: "/workspace" };
try {
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "a.ts"), "export const a = 1;\nexport const b = 2;\n");

  const read = await readFileTool(workspace, { path: "src/a.ts" });
  check("read returns numbered lines", text(read).includes("1: export const a = 1;"), text(read));

  const created = await writeFileTool(workspace, { path: "src/new.ts", content: "let x = 1;\n" });
  check("write creates a file", !created.isError && text(created).includes("Created"), text(created));
  const overwrite = await writeFileTool(workspace, { path: "src/new.ts", content: "x", overwrite: false });
  check("write refuses overwrite=false", overwrite.isError === true, text(overwrite));

  const edit = await editFileTool(workspace, { path: "src/a.ts", oldString: "export const b = 2;", newString: "export const b = 3;" });
  check("edit replaces a unique string", !edit.isError && text(edit).includes("Edited"), text(edit));
  check("edit persisted", (await readFile(join(root, "src/a.ts"), "utf8")).includes("b = 3"));

  const patch = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-export const a = 1;",
    "+export const a = 10;",
    " export const b = 3;",
    "--- /dev/null",
    "+++ b/src/added.ts",
    "@@ -0,0 +1,2 @@",
    "+one",
    "+two",
    "",
  ].join("\n");
  const applied = await applyPatchTool(workspace, { patch });
  check("patch applies update and add", !applied.isError && text(applied).includes("Applied"), text(applied));
  check("patch update content", (await readFile(join(root, "src/a.ts"), "utf8")).includes("a = 10"));
  check("patch add content", (await readFile(join(root, "src/added.ts"), "utf8")) === "one\ntwo\n");

  const glob = await globTool(workspace, { pattern: "src/*.ts" });
  check("glob finds files", text(glob).includes("src/a.ts") && text(glob).includes("src/added.ts"), text(glob));
  const grep = await grepTool(workspace, { pattern: "export const", include: "*.ts" });
  check("grep finds content", text(grep).includes("src/a.ts:1:"), text(grep));

  const stat = await statTool(workspace, { path: "src/a.ts" });
  check("stat is structured", (stat.structuredContent as any)?.type === "file" && Boolean((stat.structuredContent as any)?.mode), text(stat));

  const copied = await copyPathTool(workspace, { source: "src/a.ts", target: "src/copy.ts" });
  check("copy works", !copied.isError && (await readFile(join(root, "src/copy.ts"), "utf8")).includes("a = 10"), text(copied));
  const moved = await movePathTool(workspace, { source: "src/copy.ts", target: "src/moved.ts" });
  check("move works", !moved.isError && (await readFile(join(root, "src/moved.ts"), "utf8")).includes("a = 10"), text(moved));

  const hash = await hashTool(workspace, { path: "src/a.ts" });
  check("hash works", !hash.isError && /^sha256 [0-9a-f]{64}/.test(text(hash)), text(hash));

  const chmod = await chmodTool(workspace, { path: "src/a.ts", mode: "600" });
  check("chmod works", !chmod.isError && ((await statTool(workspace, { path: "src/a.ts" })).structuredContent as any).mode === "0600", text(chmod));
  const setuid = await chmodTool(workspace, { path: "src/a.ts", mode: "4755" });
  check("chmod refuses setuid", setuid.isError === true, text(setuid));

  const baseline = await watchTool(workspace, { path: "." });
  const cursor = (baseline.structuredContent as any).cursor;
  check("watch returns a cursor", Boolean(cursor) && (baseline.structuredContent as any).baseline === true);
  await writeFile(join(root, "src", "watched.ts"), "watch me\n");
  const changed = await watchTool(workspace, { path: ".", cursor });
  check("watch reports additions", (changed.structuredContent as any).changes.some((change: any) => change.path === "src/watched.ts" && change.type === "added"), JSON.stringify(changed.structuredContent));

  const outside = join(tmpdir(), "agens-file-tools-outside.txt");
  await writeFile(outside, "secret");
  await symlink(outside, join(root, "escape.txt"));
  const escaped = await readFileTool(workspace, { path: "escape.txt" }).catch((cause) => ({ isError: true, content: [{ type: "text", text: String(cause) }] }));
  check("read rejects symlink escape", escaped.isError === true && text(escaped).includes("escapes"), text(escaped));
  const escapedWrite = await writeFileTool(workspace, { path: "escape.txt", content: "pwn" }).catch((cause) => ({ isError: true, content: [{ type: "text", text: String(cause) }] }));
  check("write rejects symlink escape", escapedWrite.isError === true && text(escapedWrite).includes("escapes"), text(escapedWrite));
  await rm(outside, { force: true });

  const removed = await removePathTool(workspace, { path: "src/added.ts" });
  check("remove works", !removed.isError && !(await readFile(join(root, "src/added.ts")).then(() => true).catch(() => false)), text(removed));

  const manifest: any = {
    spec: { workspace: { path: "/workspace", mode: "bind" }, permissions: { filesystem: "workspace" }, container: { user: "1000:1000" }, env: {} },
  };
  const docker: any = {
    async execShell() {
      return { code: 0, stdout: "__AGENS_WORKTREE__\n/workspace\n/workspace/.agens/worktrees/w1\nagens/w1\n", stderr: "", timedOut: false };
    },
  };
  const chmodOff = await callShellTool(docker, manifest, "container", "shell.chmod", { path: "src/a.ts", mode: "600" }, { allowRoot: false, workspaceHost: root });
  check("chmod requires allow-root", chmodOff.isError === true && text(chmodOff).includes("Root access is disabled"), text(chmodOff));
  const chmodOn = await callShellTool(docker, manifest, "container", "shell.chmod", { path: "src/a.ts", mode: "600" }, { allowRoot: true, workspaceHost: root });
  check("chmod works when enabled", !chmodOn.isError, text(chmodOn));
  const rootOff = await callShellTool(docker, manifest, "container", "shell.exec", { command: "id", root: true }, { allowRoot: false, workspaceHost: root });
  check("root exec requires allow-root", rootOff.isError === true && text(rootOff).includes("Root access is disabled"), text(rootOff));
  const watchOff = await callShellTool(docker, manifest, "container", "shell.watch", { path: "." }, { allowRoot: false, workspaceHost: root });
  check("watch works without allow-root", !watchOff.isError, text(watchOff));
  const worktree = await callShellTool(docker, manifest, "container", "shell.worktree_create", { name: "w1" }, { allowRoot: false, workspaceHost: root });
  check("worktree create parses output", !worktree.isError && (worktree.structuredContent as any).branch === "agens/w1", text(worktree));
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
