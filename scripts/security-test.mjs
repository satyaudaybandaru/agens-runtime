#!/usr/bin/env node
/**
 * Proves the isolation surface an agent sees:
 *
 *  - no host path, container name, volume, or viewer URL in any tool payload;
 *  - skills and workflows are addressed by name, with the body returned by agens;
 *  - envs_copy copies both ways, never links, refuses silent overwrites, and is
 *    recorded in the activity journal;
 *  - `agens home` records a new data directory and tightens its permissions.
 *
 *   node scripts/security-test.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const cli = join(repo, "bin", "agens.mjs");

let failed = 0;
const log = (line) => process.stdout.write(`  ${line}\n`);
const check = (ok, message) => {
  log(`${ok ? "ok —" : "FAILED"} ${message}`);
  if (!ok) failed += 1;
};

const home = mkdtempSync(join(tmpdir(), "agens-sec-home-"));
const xdg = mkdtempSync(join(tmpdir(), "agens-sec-xdg-"));
const src = mkdtempSync(join(tmpdir(), "agens-sec-src-"));
const inbox = mkdtempSync(join(tmpdir(), "agens-sec-inbox-"));
const outbox = mkdtempSync(join(tmpdir(), "agens-sec-outbox-"));
const env = { ...process.env, AGENS_HOME: home, XDG_CONFIG_HOME: xdg };

const run = (args, options = {}) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: repo, env: { ...env, ...(options.env ?? {}) }, encoding: "utf8", timeout: 300_000 });

const mcp = spawn(process.execPath, [cli, "mcp"], { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"] });
let next = 1;
const waiting = new Map();
let buffer = "";
mcp.stdout.setEncoding("utf8");
mcp.stdout.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const resolveWaiting = waiting.get(message.id);
    if (resolveWaiting) {
      waiting.delete(message.id);
      resolveWaiting(message);
    }
  }
});
const rpc = (method, params = {}) =>
  new Promise((resolvePromise) => {
    const id = next++;
    waiting.set(id, resolvePromise);
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
const call = async (name, args = {}) => {
  const reply = await rpc("tools/call", { name, arguments: args });
  if (reply.error) throw new Error(`${name}: ${reply.error.message}`);
  return reply.result;
};
const textOf = (result) => result.content?.find((item) => item.type === "text")?.text ?? "";

try {
  log("\npart 1: the recorded data directory is configurable and private");
  const target = join(home, "moved-here");
  const moved = run(["home", target, "--no-move"], { env: { AGENS_HOME: "" } });
  check(moved.status === 0, `agens home records a new location (${moved.stderr.trim().slice(0, 120) || "exit 0"})`);
  const location = join(xdg, "agens", "location.json");
  check(JSON.parse(readFileSync(location, "utf8")).home === target, "the bootstrap file points at it");
  check((statSync(target).mode & 0o777) === 0o700, "the directory is 0700");
  const shown = run(["home"], { env: { AGENS_HOME: "" } });
  check(shown.stdout.includes(target), "agens home reports it");

  mkdirSync(join(target, "logs"), { recursive: true });
  writeFileSync(join(target, "logs/marker.txt"), "moved\n");
  const second = join(home, "moved-again");
  const relocated = run(["home", second], { env: { AGENS_HOME: target } });
  check(relocated.status === 0 && readFileSync(join(second, "logs/marker.txt"), "utf8") === "moved\n", "an existing data directory is moved intact");
  check(JSON.parse(readFileSync(location, "utf8")).home === second, "the pointer follows the move");

  log("\npart 2: a template with a skill and a workflow");
  mkdirSync(join(src, "skills/guide"), { recursive: true });
  mkdirSync(join(src, "workflows/flow"), { recursive: true });
  writeFileSync(join(src, "environment.agens"), `apiVersion: agens.dev/v1
kind: Environment
metadata:
  name: sec-test
  version: 1.0.0
  description: Isolation regression fixture.
  useFor: Testing the agent-facing surface.
spec:
  image: debian:12-slim
  desktop: false
  workspace:
    path: /workspace
    mode: bind
  container:
    command: ["sleep", "infinity"]
  skills:
    - skills/guide/SKILL.md
  workflows:
    - name: flow
      source: ./workflows/flow
      main: MAIN.md
`);
  writeFileSync(join(src, "skills/guide/SKILL.md"), "# Guide\n\nSECRET-SKILL-BODY\n");
  writeFileSync(join(src, "workflows/flow/MAIN.md"), "# Flow\n\nmain body\n");
  writeFileSync(join(src, "workflows/flow/CHECKLIST.md"), "# Checklist\n\nsecondary body\n");

  const installed = run(["install", src]);
  check(installed.status === 0, "installs", installed.stderr.trim());

  log("\npart 3: start leaks no host path or container identity");
  const started = await call("envs_start", { env: "sec-test" });
  const startedJson = JSON.stringify(started);
  const session = started.structuredContent?.session ?? {};
  check(!("container" in session) && !("workspaceHost" in session) && !("viewerUrl" in session) && !("volume" in session), "session payload has only id, env, state, notice");
  check(!startedJson.includes(home), "the data directory never appears in the payload");
  check(!/agens-sec-test|workspaceHost|viewerUrl|\/workspace\/\.agens/.test(startedJson), "no container, volume, or host workspace string");
  check(Array.isArray(started.structuredContent?.environment?.skills) && "name" in started.structuredContent.environment.skills[0], "skills are listed by name");
  check(!startedJson.includes("skills/guide"), "the skill's package path is not exposed");
  check(started.structuredContent?.instructions?.includes("main body"), "the initial workflow body is in structuredContent.instructions");

  log("\npart 4: skills and workflows are read by name");
  const skills = await call("envs_skills", { env: "sec-test" });
  check(textOf(skills).includes("guide") && !textOf(skills).includes("skills/"), "envs_skills returns names, not paths");
  const skill = await call("envs_skill_read", { env: "sec-test", name: "guide" });
  check(textOf(skill).includes("SECRET-SKILL-BODY"), "the body comes back through agens");
  check(skill.structuredContent?.text?.includes("SECRET-SKILL-BODY"), "the body is also in structuredContent.text for Code Mode");
  const workflows = await call("envs_workflows", { env: "sec-test" });
  check(textOf(workflows).includes("flow") && textOf(workflows).includes("CHECKLIST.md"), "workflows list names and file names");
  const workflowFile = await call("envs_workflow_read", { env: "sec-test", workflow: "flow", file: "CHECKLIST.md" });
  check(textOf(workflowFile).includes("secondary body"), "workflow file read by workflow and file name");
  check(workflowFile.structuredContent?.text?.includes("secondary body"), "workflow text is also in structuredContent.text");
  const inspect = await call("envs_inspect", { env: "sec-test" });
  check(!JSON.stringify(inspect).includes(home) && !("sourceDir" in (inspect.structuredContent?.environment ?? {})), "envs_inspect does not leak the host source directory");
  const status = await call("envs_status", { env: "sec-test" });
  check(!JSON.stringify(status).includes(home), "envs_status stays redacted");

  log("\npart 5: copy in both directions, real bytes, never a link");
  writeFileSync(join(inbox, "a.txt"), "alpha\n");
  mkdirSync(join(inbox, "nested"));
  writeFileSync(join(inbox, "nested/b.txt"), "beta\n");
  const imported = await call("envs_copy", { direction: "import", source: inbox, target: "incoming", env: "sec-test" });
  check(imported.structuredContent?.files >= 2, `import copied ${imported.structuredContent?.files} entries`);
  const count = await call("envs_call", { sessionId: session.id, tool: "shell.exec", arguments: { command: "find /workspace/incoming -type f | wc -l" } });
  check(textOf(count).includes("2"), "both files are inside the workspace");
  const write = await call("envs_call", { sessionId: session.id, tool: "shell.exec", arguments: { command: "printf 'from-container\\n' > /workspace/incoming/made.txt" } });
  check(!write.isError, "a file created in the workspace");
  const exported = await call("envs_copy", { direction: "export", source: "incoming/made.txt", target: join(outbox, "made.txt"), env: "sec-test" });
  check(exported.structuredContent?.files === 1, "export reports one file");
  check(readFileSync(join(outbox, "made.txt"), "utf8").includes("from-container"), "the exported bytes are a copy, not a link");
  const again = await call("envs_copy", { direction: "export", source: "incoming/made.txt", target: join(outbox, "made.txt"), env: "sec-test" });
  check(again.isError === true, "a second export refuses to overwrite silently");
  const replaced = await call("envs_copy", { direction: "export", source: "incoming/made.txt", target: join(outbox, "made.txt"), env: "sec-test", overwrite: true });
  check(!replaced.isError, "overwrite: true replaces it");

  log("\npart 6: every copy is in the activity journal");
  const logs = run(["logs", "sec-test", "--kind", "file.copy", "--json"]);
  check(logs.status === 0 && (logs.stdout.match(/"kind": "file.copy"/g) ?? []).length >= 3, "three file.copy events are recorded");

  const stopped = run(["stop", "sec-test"]);
  check(stopped.status === 0, "stops");
  const removed = run(["remove", "sec-test", "--keep-image"]);
  check(removed.status === 0, "removes without deleting the image");
} catch (error) {
  check(false, error instanceof Error ? error.message : String(error));
} finally {
  mcp.kill("SIGTERM");
  for (const directory of [home, xdg, src, inbox, outbox]) rmSync(directory, { recursive: true, force: true });
}

process.stdout.write(failed ? `\nsecurity: ${failed} check(s) failed\n` : "\nsecurity: ok\n");
process.exit(failed ? 1 : 0);
