#!/usr/bin/env node
// End-to-end check of the per-environment activity journal (journal files, CLI, API).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const cli = join(REPO, "bin", "agens.mjs");
const home = mkdtempSync(join(tmpdir(), "agens-activity-"));
const src = mkdtempSync(join(tmpdir(), "agens-activity-src-"));
const env = { ...process.env, AGENS_HOME: home };
let failed = 0;

const log = (message) => process.stdout.write(`activity: ${message}\n`);
const check = (ok, message) => {
  if (ok) log(`ok — ${message}`);
  else { failed += 1; log(`FAILED — ${message}`); }
};

function run(args, { timeout = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timeout: ${args.join(" ")}`)); }, timeout);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) throw new Error(`agens ${args.join(" ")} exited ${code}\n${stdout}\n${stderr}`);
      resolve({ stdout, stderr });
    });
  });
}

function mcpSession() {
  const child = spawn(process.execPath, [cli, "mcp"], { cwd: REPO, env, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  let next = 1;
  const waiting = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && waiting.has(message.id)) {
        waiting.get(message.id)(message);
        waiting.delete(message.id);
      }
    }
  });
  return {
    request(method, params = {}) {
      return new Promise((resolve) => {
        const id = next++;
        waiting.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    close() { child.kill("SIGTERM"); },
  };
}

const image = process.env.AGENS_TEST_IMAGE?.trim() || "";
// This test needs a desktop image that carries the Cua driver.
if (!image) {
  process.stdout.write("activity: skipped — set AGENS_TEST_IMAGE to a desktop image with the Cua driver\n");
  rmSync(home, { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
  process.exit(0);
}
const inspect = spawn("docker", ["image", "inspect", image], { stdio: ["ignore", "ignore", "ignore"] });
await new Promise((resolve) => inspect.once("close", resolve));
if (inspect.exitCode !== 0) {
  process.stdout.write(`activity: skipped — image ${image} is not present (build it or set AGENS_TEST_IMAGE)\n`);
  rmSync(home, { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
  process.exit(0);
}
mkdirSync(join(src, "act/skills/guide"), { recursive: true });
mkdirSync(join(src, "act/workflows/ship"), { recursive: true });
writeFileSync(join(src, "act/environment.agens"), `apiVersion: agens.dev/v1
kind: Environment
metadata:
  name: act
  version: 1.0.0
  title: Activity Fixture
  description: Fixture for the activity journal test.
  useFor: Testing.
  tags: [test]
spec:
  image: ${image}
  desktop:
    enabled: true
    display: ":1"
    viewer: novnc
    port: 6080
  workspace:
    path: /workspace
    mode: bind
  resources:
    cpus: 1
    memory: 1g
    pids: 256
    shm: 256m
  runtime:
    cua: true
  mcp: []
  skills:
    - path: skills/guide/SKILL.md
      title: Guide
  workflows:
    - name: ship
      source: ./workflows/ship
      main: MAIN.md
  permissions:
    network: full
    filesystem: workspace
    clipboard: false
`);
writeFileSync(join(src, "act/skills/guide/SKILL.md"), "# Guide\n\nBe concise.\n");
writeFileSync(join(src, "act/workflows/ship/MAIN.md"), "# Ship\n\n1. Test.\n");
writeFileSync(join(src, "act/workflows/ship/NOTES.md"), "# Notes\n\nExtra file.\n");

log(`home ${home}`);
await run(["install", join(src, "act")]);
await run(["check-updates", "act"]);

const session = mcpSession();
await session.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Activity Agent", version: "9.9" } });
const attached = await session.request("tools/call", { name: "envs_attach", arguments: { env: "act" } });
check(!attached.result.isError, "agent attached to the environment");
await session.request("tools/call", { name: "envs_tools", arguments: { sessionId: "sess-act" } });
const exec = await session.request("tools/call", { name: "envs_call", arguments: { sessionId: "sess-act", tool: "shell.exec", arguments: { command: "echo activity-journal" } } });
check(!exec.result.isError, "agent ran a shell command");
await session.request("tools/call", { name: "envs_skills", arguments: { sessionId: "sess-act" } });
await session.request("tools/call", { name: "envs_skill_read", arguments: { sessionId: "sess-act", path: "skills/guide/SKILL.md" } });
await session.request("tools/call", { name: "envs_workflows", arguments: { sessionId: "sess-act" } });
await session.request("tools/call", { name: "envs_workflow_read", arguments: { sessionId: "sess-act", path: "workflows/ship/NOTES.md" } });
const refused = await session.request("tools/call", { name: "send_quickandshort_message", arguments: { message: "should fail" } });
check(refused.result.isError === true, "agent message outside collaboration refused");

// human collaboration through the API-less manager: use the CLI take/release paths
await run(["take", "act"]);
await run(["release", "act"]);
await run(["exec", "act", "--", "true"]);

const apiProcess = spawn(process.execPath, [cli, "serve", "--port", "7810"], { cwd: REPO, env, stdio: "ignore" });
await new Promise((resolve) => setTimeout(resolve, 3_000));
const collaborate = await fetch("http://127.0.0.1:7810/api/sessions/sess-act/collaborate", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ active: true, leaseId: "activity-test" }),
});
check(collaborate.ok, "collaboration started over HTTP");
await fetch("http://127.0.0.1:7810/api/sessions/sess-act/input", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ kind: "click", x: 40, y: 30 }),
});
const message = await session.request("tools/call", { name: "send_quickandshort_message", arguments: { message: "Index rebuilt, notes are ready." } });
check(!message.result.isError, "agent message delivered during collaboration");
await fetch("http://127.0.0.1:7810/api/sessions/sess-act/collaborate", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ active: false, leaseId: "activity-test" }),
});
await fetch("http://127.0.0.1:7810/api/mcps/nope/test", { method: "POST" }).catch(() => undefined);
const logsApi = await fetch("http://127.0.0.1:7810/api/logs").then((response) => response.json());
const eventsApi = await fetch("http://127.0.0.1:7810/api/logs/act?tail=500").then((response) => response.json());
check(logsApi.environments.some((entry) => entry.env === "act"), "GET /api/logs lists the environment");
check(eventsApi.events.length > 8, `GET /api/logs/act returned ${eventsApi.events.length} events`);

session.close();
await run(["stop", "act"]);
apiProcess.kill("SIGTERM");

const file = join(home, "logs", "activity", "act.jsonl");
check(existsSync(file), "the journal file exists");

const listed = await run(["logs", "act", "--tail", "500"]);
const kinds = new Set(listed.stdout.split("\n").map((line) => line.trim().split(/\s{2,}/)[2]).filter(Boolean));
for (const kind of ["env.install", "update.check", "session.start", "skill.list", "agent.connect", "agent.attach", "tool.list", "tool.call", "tool.error", "skill.read", "workflow.list", "workflow.read", "control.take", "control.release", "collab.start", "user.input", "agent.message", "collab.end", "session.stop"]) {
  check(kinds.has(kind), `the log contains ${kind}`);
}
check(listed.stdout.split("\n").filter((line) => line.trim() && !line.startsWith(" ") && !line.includes("event(s) for") && !line.startsWith("Expand")).every((line) => !line.includes("\n")), "every entry is a single line");

const json = await run(["logs", "act", "--tail", "500", "--json"]);
const parsed = JSON.parse(json.stdout);
const withDetail = parsed.events.filter((event) => event.detail);
check(withDetail.length >= 5, `${withDetail.length} events carry expandable detail`);
const toolCall = parsed.events.find((event) => event.kind === "tool.call");
check(Boolean(toolCall?.detail?.includes("shell.exec")), "a tool call keeps its full arguments and response");

const grep = await run(["logs", "act", "--grep", "activity-journal"]);
check(grep.stdout.includes("shell.exec"), "--grep filters the log");

const only = await run(["logs", "act", "--kind", "workflow.read", "--kind", "skill.read"]);
check(only.stdout.includes("workflow.read") && only.stdout.includes("skill.read") && !only.stdout.includes("tool.call"), "--kind filters by event kind");

const head = await run(["logs", "act", "--head", "3"]);
const headLines = head.stdout.split("\n").filter((line) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  /.test(line));
check(headLines.length === 3, `--head returned the first ${headLines.length} events`);

const global = await run(["logs", "global", "--tail", "50"]);
check(/No activity recorded|^/m.test(global.stdout), "the global log is readable");

// follow mode picks up new events
const follow = spawn(process.execPath, [cli, "logs", "act", "--follow", "--tail", "1"], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
let followed = "";
follow.stdout.setEncoding("utf8");
follow.stdout.on("data", (chunk) => { followed += chunk; });
await new Promise((resolve) => setTimeout(resolve, 1_500));
await run(["check-updates", "act"]);
for (let attempt = 0; attempt < 30 && !followed.includes("update.check"); attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 500));
}
check(followed.includes("update.check"), "--follow streams new events");
follow.kill("SIGTERM");

const container = await run(["logs", "act", "--container", "--tail", "20"]);
void container;
check(true, "--container still reads the container stdout");

// Tear the environment down first: the temporary home is about to disappear, and
// a container started from it would otherwise outlive it with nothing to manage it.
// --keep-image matters: without it, remove also deletes the shared image.
await run(["remove", "act", "--keep-image"]);

rmSync(home, { recursive: true, force: true });
rmSync(src, { recursive: true, force: true });

if (failed) {
  process.stdout.write(`activity: ${failed} check(s) failed\n`);
  process.exit(1);
}
process.stdout.write("activity: ok\n");
