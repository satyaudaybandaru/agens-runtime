#!/usr/bin/env node
// End-to-end test for `agens update` and `agens check-updates`.
// Uses a throwaway AGENS_HOME, a local directory source, and a local git repository.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cli = join(root, "bin", "agens.mjs");
const home = mkdtempSync(join(tmpdir(), "agens-updates-"));
const work = mkdtempSync(join(tmpdir(), "agens-updates-src-"));
let failed = 0;

function log(message) {
  process.stdout.write(`updates: ${message}\n`);
}

function check(condition, message) {
  if (condition) {
    log(`ok — ${message}`);
    return;
  }
  failed += 1;
  log(`FAILED — ${message}`);
}

function run(args, { expectFail = false } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, AGENS_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timeout: agens ${args.join(" ")}`));
    }, 180_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !expectFail) throw new Error(`agens ${args.join(" ")} exited ${code}\n${stdout}\n${stderr}`);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function write(file, content) {
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

async function git(cwd, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      if (code !== 0) rejectPromise(new Error(`git ${args.join(" ")} failed: ${stderr}`));
      else resolvePromise({ stdout, stderr });
    });
  });
}

function template(version, resources, mcpBlock) {
  return `apiVersion: agens.dev/v1
kind: Environment

metadata:
  name: updates-demo
  version: ${version}
  title: Updates Demo
  description: Fixture used by the update test.
  useFor: Testing.
  tags: [test]

spec:
  image: agens/does-not-run:1.0.0
  desktop:
    enabled: false
    viewer: none
  workspace:
    path: /workspace
    mode: bind
  resources:
    cpus: 1
    memory: ${resources}
    pids: 256
    shm: 256m
  runtime:
    cua: false
  mcp:
${mcpBlock}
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
`;
}

const MCP_TWO = `    - name: keep-me
      command: node
      args: ["-e", "setInterval(()=>{},9999)"]
      env: {}
    - name: drop-me
      command: node
      args: ["-e", "setInterval(()=>{},9999)"]
      env: {}
`;
const MCP_ONE = `    - name: keep-me
      command: node
      args: ["-e", "setInterval(()=>{},9999)"]
      env: {}
`;

const source = join(work, "demo");
mkdirSync(source, { recursive: true });
write(join(source, "environment.agens"), template("1.0.0", "1g", MCP_TWO));
write(join(source, "skills/guide/SKILL.md"), "# Guide\n\nRevision one.\n");
write(join(source, "workflows/ship/MAIN.md"), "# Ship\n\nStep one.\n");
write(join(source, "workflows/ship/EXTRA.md"), "# Extra\n\nDetail.\n");
write(join(source, "SCRATCH.md"), "Remove me upstream.\n");

log(`temporary home ${home}`);

// --- directory source ---------------------------------------------------------------------
// The test image is intentionally absent; install the metadata only.
await run(["install", source, "--no-pull", "--no-prepare"]);
const installed = readJson(join(home, "catalog.json")).environments["updates-demo"];
check(installed.upstream?.kind === "directory", "install remembered the directory source");
check(Boolean(installed.upstream?.tree), "install recorded the source tree hash");
check(existsSync(join(home, "cache", "updates", "updates-demo.files.json")), "install wrote the source file snapshot");

const first = await run(["check-updates", "updates-demo"]);
check(first.stdout.includes("up to date"), "an unchanged source reports no update");

write(join(source, "environment.agens"), template("1.1.0", "1536m", MCP_ONE));
write(join(source, "skills/guide/SKILL.md"), "# Guide\n\nRevision two, rewritten upstream.\n");
write(join(source, "workflows/ship/MAIN.md"), "# Ship\n\nStep one.\n\nStep two added upstream.\n");
unlinkSync(join(source, "SCRATCH.md"));

const found = await run(["check-updates", "updates-demo"]);
check(found.stdout.includes("update available"), "a changed source reports an update");
check(found.stdout.includes("Skills changed: skills/guide/SKILL.md"), "the report names the changed skill");
check(found.stdout.includes("MCP servers unlinked from this environment: drop-me"), "the report names the dropped MCP");
check(found.stdout.includes("Container settings changed"), "the report says the container must be recreated");

const applied = await run(["update", "updates-demo"]);
check(applied.stdout.includes("updates-demo: 1.0.0 -> 1.1.0") || applied.stdout.includes("Updated updates-demo to 1.1.0"), "update applied");
check(readFileSync(join(home, "envs/updates-demo/skills/guide/SKILL.md"), "utf8").includes("Revision two"), "the skill file was replaced");
check(readFileSync(join(home, "envs/updates-demo/workflows/ship/MAIN.md"), "utf8").includes("Step two added upstream"), "the workflow was rebuilt");
check(!existsSync(join(home, "envs/updates-demo/SCRATCH.md")), "a file removed upstream was removed locally");
check(readFileSync(join(home, "envs/updates-demo/environment.agens"), "utf8").includes("memory: 1536m"), "the template was replaced");

const afterCatalog = readJson(join(home, "catalog.json")).environments["updates-demo"];
check(afterCatalog.version === "1.1.0", "the catalog version was updated");
check(JSON.stringify(afterCatalog.mcp) === JSON.stringify(["keep-me"]), "the dropped MCP was unlinked from the environment");
check(Boolean(readJson(join(home, "mcps.json")).servers["drop-me"]), "the dropped MCP is still configured globally");
check(afterCatalog.update?.available === false, "the cached check now says up to date");

const again = await run(["update", "updates-demo"]);
check(again.stdout.includes("up to date"), "a second update finds nothing to do");

// --- git source ---------------------------------------------------------------------------
const repository = join(work, "git");
const repoTemplate = join(repository, "env");
mkdirSync(repoTemplate, { recursive: true });
write(join(repoTemplate, "environment.agens"), template("2.0.0", "1g", MCP_ONE).replace("name: updates-demo", "name: updates-git"));
write(join(repoTemplate, "skills/guide/SKILL.md"), "# Guide\n\nGit revision one.\n");
write(join(repoTemplate, "workflows/ship/MAIN.md"), "# Ship\n\nStep one.\n");
await git(repository, ["init", "-q"]);
await git(repository, ["add", "-A"]);
await git(repository, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "first"]);

await run(["install", `file://${repository}`, "--template", "env/environment.agens", "--name", "updates-git", "--no-pull", "--no-prepare"]);
const gitInstalled = readJson(join(home, "catalog.json")).environments["updates-git"];
check(gitInstalled.upstream?.kind === "git", "install remembered the git source");
check(/^[0-9a-f]{40}$/.test(gitInstalled.upstream?.commit ?? ""), "install recorded the commit");

const gitClean = await run(["check-updates", "updates-git"]);
check(gitClean.stdout.includes("up to date"), "an unchanged repository reports no update");

write(join(repoTemplate, "skills/guide/SKILL.md"), "# Guide\n\nGit revision two.\n");
await git(repository, ["add", "-A"]);
await git(repository, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "second"]);

const gitUpdate = await run(["check-updates", "updates-git"]);
check(gitUpdate.stdout.includes("update available"), "a new repository commit reports an update");
check(/-> [0-9a-f]{10}/.test(gitUpdate.stdout), "the report shows the commit transition");

await run(["update", "updates-git"]);
check(readFileSync(join(home, "envs/updates-git/skills/guide/SKILL.md"), "utf8").includes("Git revision two"), "the git update was applied");
const gitAfter = await run(["check-updates", "updates-git"]);
check(gitAfter.stdout.includes("up to date"), "the repository is clean after updating");


// --- secret env values are user-managed ---------------------------------------------------
const secretSource = join(work, "secret");
mkdirSync(secretSource, { recursive: true });
const secretTemplate = `apiVersion: agens.dev/v1
kind: Environment

metadata:
  name: updates-secret
  version: 1.0.0
  title: Updates Secret
  description: Fixture used by the update test.
  useFor: Testing.

spec:
  image: agens/does-not-run:1.0.0
  desktop:
    enabled: false
    viewer: none
  workspace:
    path: /workspace
    mode: bind
  resources:
    cpus: 1
    memory: 1g
    pids: 256
    shm: 256m
  runtime:
    cua: false
  mcp: []
  skills: []
  workflows: []
  permissions:
    network: full
    filesystem: workspace
    clipboard: false
  envFile: .env
`;
write(join(secretSource, "environment.agens"), secretTemplate);
write(join(secretSource, ".env"), `nonDisclosure:
  TOKEN:
    value: ""
    description: Test credential.
`);

await run(["install", secretSource, "--no-pull", "--no-prepare"]);
const installedEnv = join(home, "envs", "updates-secret", ".env");
write(installedEnv, `nonDisclosure:
  TOKEN:
    value: "secret-value"
    description: Test credential.
`);
const secretClean = await run(["check-updates", "updates-secret"]);
check(secretClean.stdout.includes("up to date"), "an installed secret does not look like a template update");

write(join(secretSource, "environment.agens"), secretTemplate.replace("version: 1.0.0", "version: 1.0.1"));
await run(["update", "updates-secret"]);
check(readFileSync(installedEnv, "utf8").includes("secret-value"), "the update preserves the installed secret");
const secretAfter = await run(["check-updates", "updates-secret"]);
check(secretAfter.stdout.includes("up to date"), "the secret environment is clean after updating");

// --- report for every environment ---------------------------------------------------------
const all = await run(["check-updates"]);
check(all.stdout.includes("3 environment(s) checked"), "the default report covers every environment");
const json = await run(["check-updates", "--json"]);
check(JSON.parse(json.stdout).checks.length === 3, "--json returns a machine-readable report");

rmSync(home, { recursive: true, force: true });
rmSync(work, { recursive: true, force: true });

if (failed) {
  process.stdout.write(`updates: ${failed} check(s) failed\n`);
  process.exit(1);
}
process.stdout.write("updates: ok\n");
