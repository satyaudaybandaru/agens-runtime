#!/usr/bin/env node
/**
 * Run the staged project container test against Podman when it is installed.
 * This host may only have Docker; a missing Podman is a skip, not a failure.
 */
import { spawnSync } from "node:child_process";

const probe = spawnSync("podman", ["--version"], { encoding: "utf8" });
if (probe.status !== 0) {
  process.stdout.write("podman is not installed; staged Podman mount test skipped.\n");
  process.exit(0);
}
const run = spawnSync("npx", ["tsx", "scripts/project-container-test.mts"], {
  cwd: process.cwd(),
  env: { ...process.env, AGENS_TEST_CONTAINER_CLI: "podman" },
  stdio: "inherit",
});
process.exit(run.status ?? 1);
