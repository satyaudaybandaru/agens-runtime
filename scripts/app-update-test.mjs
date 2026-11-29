#!/usr/bin/env node
// End-to-end test for `agens app-update`. Uses a throwaway AGENS_HOME and a
// local git repository; never touches the official agens repository and never
// runs the real installer (apply is exercised with --no-install).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cli = join(root, "bin", "agens.mjs");
const home = mkdtempSync(join(tmpdir(), "agens-app-update-home-"));
const work = mkdtempSync(join(tmpdir(), "agens-app-update-src-"));
let failed = 0;

function log(message) {
  process.stdout.write(`app-update: ${message}\n`);
}

function check(condition, message) {
  if (condition) {
    log(`ok — ${message}`);
    return;
  }
  failed += 1;
  log(`FAILED — ${message}`);
}

function run(args, env = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, AGENS_HOME: home, NO_COLOR: "1", ...env },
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
    }, 120_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

function git(cwd, args) {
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
      else resolvePromise(stdout);
    });
  });
}

function write(file, content) {
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

const repo = join(work, "repo");
write(join(repo, "package.json"), `${JSON.stringify({ name: "agens", version: "0.1.0-alpha.1" }, null, 2)}\n`);
write(join(repo, "scripts/install/install.mjs"), "#!/usr/bin/env node\nconsole.log('installer stub');\n");
write(join(repo, "marker.txt"), "one\n");
await git(repo, ["init", "-q"]);
await git(repo, ["add", "-A"]);
await git(repo, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "one"]);
const first = (await git(repo, ["rev-parse", "HEAD"])).trim();
const repoUrl = `file://${repo}`;

log(`temporary home ${home}`);

// --- fake trigger --------------------------------------------------------------------------
const fake = await run(["app-update", "--check", "--json", "--fake", "available"], {
  AGENS_UPDATE_REPO: "file:///definitely-not-a-repository",
});
const fakeReport = JSON.parse(fake.stdout);
check(fake.code === 0, "fake check exits successfully");
check(fakeReport.check?.available === true, "fake available reports an update");
check(fakeReport.check?.fake === true, "fake available is marked as a preview");
check(fakeReport.check?.remoteCommit === "9f3c2a1e8b7d6c5f4a3b2c1d0e9f8a7b6c5d4e3f", "fake check uses the preview commit");

const fakeCurrent = await run(["app-update", "--check", "--json", "--fake", "current"]);
check(JSON.parse(fakeCurrent.stdout).check?.available === false, "fake current reports up to date");

const untouchedDir = join(work, "never-created");
const fakeApply = await run(["app-update", "--fake", "available", "--dir", untouchedDir, "--json"]);
const fakeJob = JSON.parse(fakeApply.stdout).job;
check(fakeJob?.phase === "done", "fake apply completes without running git or the installer");
check(fakeJob?.fake === true, "fake apply is marked as a preview");
check(!existsSync(untouchedDir), "fake apply does not create the target folder");

// --- real git checkout ---------------------------------------------------------------------
const baseEnv = {
  AGENS_UPDATE_REPO: repoUrl,
  AGENS_APP_UPDATE_COMMIT: first,
};

const clean = await run(["app-update", "--check", "--json"], baseEnv);
check(JSON.parse(clean.stdout).check?.available === false, "matching commit reports up to date");

write(join(repo, "marker.txt"), "two\n");
await git(repo, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qam", "two"]);
const second = (await git(repo, ["rev-parse", "HEAD"])).trim();
const available = await run(["app-update", "--check", "--json"], baseEnv);
const availableReport = JSON.parse(available.stdout);
check(availableReport.check?.available === true, "a new commit reports an update");
check(availableReport.check?.remoteCommit === second, "the report names the new commit");

const checkout = join(work, "checkout");
const cloned = await run(["app-update", "--dir", checkout, "--no-install", "--json"], baseEnv);
const cloneJob = JSON.parse(cloned.stdout).job;
check(cloneJob?.phase === "done", "apply clones into a missing folder");
check(cloneJob?.toCommit === second, "the cloned checkout is at the new commit");
check(readFileSync(join(checkout, "marker.txt"), "utf8").trim() === "two", "the cloned files are current");

write(join(repo, "marker.txt"), "three\n");
await git(repo, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qam", "three"]);
const third = (await git(repo, ["rev-parse", "HEAD"])).trim();
const pulled = await run(["app-update", "--dir", checkout, "--no-install", "--json"], baseEnv);
const pullJob = JSON.parse(pulled.stdout).job;
check(pullJob?.phase === "done", "apply pulls an existing checkout");
check(pullJob?.toCommit === third, "pull records the newest commit");
check(readFileSync(join(checkout, "marker.txt"), "utf8").trim() === "three", "the existing checkout was fast-forwarded");

const after = await run(["app-update", "--check", "--json"], { ...baseEnv, AGENS_APP_UPDATE_COMMIT: third });
check(JSON.parse(after.stdout).check?.available === false, "the updated commit reports up to date");

const failedCheckout = join(work, "not-a-checkout");
mkdirSync(failedCheckout, { recursive: true });
write(join(failedCheckout, "keep.txt"), "do not delete\n");
const failedReport = await run(["app-update", "--dir", failedCheckout, "--no-install", "--force", "--json"], baseEnv);
const failedJob = JSON.parse(failedReport.stdout).job;
check(failedJob?.phase === "error", "a folder without git is refused instead of overwritten");
check(failedReport.code === 1, "a failed update exits non-zero");
check(existsSync(join(failedCheckout, "keep.txt")), "a refused folder was left untouched");

rmSync(home, { recursive: true, force: true });
rmSync(work, { recursive: true, force: true });

if (failed) {
  process.stdout.write(`app-update: ${failed} check(s) failed\n`);
  process.exit(1);
}
process.stdout.write("app-update: ok\n");
