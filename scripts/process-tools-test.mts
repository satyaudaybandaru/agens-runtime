import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { agensPaths, ensureHome } from "../src/config.js";
import { SessionManager } from "../src/runtime/session.js";

const root = "/tmp/opencode/agens-process-test";
const home = join(root, "home");
const source = join(root, "source-process-test");
const name = "process-test";
const sessionId = `sess-${name}`;

const manifest = {
  apiVersion: "agens.dev/v1",
  kind: "Environment",
  metadata: { name, version: "1.0.0", title: "Process Test" },
  spec: {
    image: "debian:12-slim",
    desktop: { enabled: false },
    workspace: { path: "/workspace", mode: "bind" },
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
  await manager.start(name, { viewer: false });

  const started = await manager.call(sessionId, "shell.process_start", {
    command: "printf 'process-log-ok\\n'; sleep 60",
  });
  const jobId = String(started.structuredContent?.jobId ?? "");
  assert(jobId, "process_start should return a jobId");

  const logs = await manager.call(sessionId, "shell.process_logs", { jobId, tail: 20 });
  assert(String(logs.structuredContent?.text ?? "").includes("process-log-ok"), "process_logs text must be visible in structuredContent");

  const killed = await manager.call(sessionId, "shell.process_kill", { jobId, force: true });
  assert(killed.structuredContent?.stopped === true, "process_kill should stop the job");

  const listed = await manager.call(sessionId, "shell.process_list", {});
  const job = (listed.structuredContent?.jobs as Array<{ jobId: string; status: string }> | undefined)?.find((entry) => entry.jobId === jobId);
  assert(job?.status === "exited", `killed job should be exited, got ${job?.status}`);

  const resources = await manager.call(sessionId, "shell.resources", {});
  const report = String(resources.structuredContent?.text ?? "");
  assert(report.includes("cpu.stat") && report.includes("== disk =="), "shell.resources should report CPU and disk");

  const startedAt = Date.now();
  const timed = await manager.call(sessionId, "shell.exec", { command: "sleep 20", timeoutMs: 1_000 });
  assert(Date.now() - startedAt < 8_000, "shell.exec timeout should return promptly");
  assert(timed.structuredContent?.timedOut === true, "shell.exec timeout should set timedOut");
  assert(timed.structuredContent?.code === 124, "shell.exec timeout should exit 124");

  console.log("process tools test: PASS");
} finally {
  await manager.remove(name, { deletePersistentStorage: true, keepImage: true }).catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
