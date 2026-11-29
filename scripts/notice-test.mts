#!/usr/bin/env tsx
/**
 * Durable notice inbox and agent-surface redaction tests. No Docker, no network.
 * Run with `npm run test:notices`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agensPaths } from "../src/config.js";
import { agentManifest, agentSession } from "../src/mcp/agent-surface.js";
import { normalizeManifest } from "../src/manifest.js";
import type { DockerRuntime } from "../src/runtime/docker.js";
import { SessionManager } from "../src/runtime/session.js";
import { Store } from "../src/store/store.js";
import type { SessionRecord } from "../src/types.js";

const home = mkdtempSync(join(tmpdir(), "agens-notice-test-"));
process.env.AGENS_HOME = home;
const paths = agensPaths();
const store = new Store(paths);
const manager = new SessionManager({ docker: {} as DockerRuntime, paths, store });

let passed = 0;
const check = (value: unknown, label: string) => {
  assert.ok(value, label);
  passed += 1;
  process.stdout.write(`  ok — ${label}\n`);
};

const session: SessionRecord = {
  id: "sess-notice",
  env: "gpu-test",
  container: "agens-gpu-test",
  volume: "agens-gpu-test-workspace",
  viewerPort: null,
  viewerUrl: null,
  state: "running",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  lastAgentAt: null,
  lastUserAt: null,
  control: null,
};
manager.saveSession(session);

try {
  process.stdout.write("\ninbox\n");
  const seen: string[] = [];
  const off = manager.onNotice((sessionId, notice) => seen.push(`${sessionId}:${notice.kind}`));
  const notice = manager.pushNotice("sess-notice", {
    level: "warning",
    kind: "gpu.idle",
    text: "GPU idle shutdown in 60 seconds. Call gpu.status to reset the timer.",
    data: { instanceId: "gpu-1" },
  });
  check(Boolean(notice?.id), "pushNotice returns a durable notice");
  check(seen.length === 1 && seen[0] === "sess-notice:gpu.idle", "onNotice listeners receive the notice");
  check(manager.listNotices("sess-notice").length === 1, "listNotices returns unread notices");
  check(manager.listNotices("sess-notice", { unreadOnly: false }).length === 1, "listNotices can include read notices");

  const delivered = manager.listNotices("sess-notice");
  check(manager.ackNotices("sess-notice", delivered.map((entry) => entry.id)) === 1, "ackNotices acknowledges by id");
  check(manager.listNotices("sess-notice").length === 0, "acknowledged notices leave the unread list");
  check(manager.listNotices("sess-notice", { unreadOnly: false })[0]?.readAt !== undefined, "acknowledgement is persisted");
  check(agentSession(manager.getSession("sess-notice")!).notices.length === 0, "agentSession exposes only unread notices");

  manager.pushNotice("sess-notice", { kind: "gpu.job.finished", text: "Job finished with exit code 0." });
  check(agentSession(manager.getSession("sess-notice")!).notices.length === 1, "agentSession exposes a new unread notice");
  off();

  process.stdout.write("\nall agens-to-agent paths\n");
  manager.setAgentNotice("sess-notice", "This environment was updated to 1.6.2.");
  check(manager.agentNotice("sess-notice") === "This environment was updated to 1.6.2.", "setAgentNotice keeps the legacy notice");
  check(
    manager.listNotices("sess-notice").some((entry) => entry.kind === "agent.notice" && entry.text.includes("updated to 1.6.2")),
    "setAgentNotice also enqueues a durable inbox notice",
  );

  manager.startCollaboration("sess-notice");
  check(
    manager.listNotices("sess-notice").some((entry) => entry.kind === "collaboration.started"),
    "collaboration start is pushed to the inbox",
  );
  manager.endCollaboration("sess-notice");
  check(
    manager.listNotices("sess-notice").some((entry) => entry.kind === "collaboration.ended"),
    "collaboration end is pushed to the inbox",
  );

  process.stdout.write("\nagent surface\n");
  const manifest = normalizeManifest({
    apiVersion: "agens.dev/v1",
    kind: "Environment",
    metadata: { name: "gpu-surface", version: "1.0.0", title: "GPU Surface", description: "test", tags: ["gpu"] },
    spec: {
      image: "python:3.12-slim",
      desktop: false,
      runtime: { cua: false },
      "cloud-gpu": {
        monolithic: false,
        provider: { name: "fake" },
        packages: { python: { remote: { packages: ["torch==2.5.1"] } } },
        env: {
          HF_TOKEN: { from_env: "HF_TOKEN", secret: true, description: "Hugging Face token" },
          API_KEY: { value: "super-secret-value", secret: true },
          HF_HOME: "/workspace/.cache/huggingface",
        },
      },
    },
  }, { directory: home });

  const view = agentManifest(manifest);
  const serialized = JSON.stringify(view);
  check(!serialized.includes("super-secret-value"), "agentManifest redacts literal secret values");
  check(serialized.includes("HF_TOKEN") && serialized.includes('"secret":true'), "agentManifest keeps secret names and flags");
  check(serialized.includes("HF_HOME") && serialized.includes("/workspace/.cache/huggingface"), "agentManifest keeps non-secret values");
  check(view.gpu.available === true, "agentManifest marks GPU availability");
  check(view.gpu.summary.includes("fake"), "agentManifest includes the GPU summary");

  process.stdout.write(`\nall ${passed} notice checks passed\n`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
