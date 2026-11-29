#!/usr/bin/env node
// Stamps the checkout commit into build-info.json so an installed agens can
// tell which commit it was built from without guessing at runtime.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    }).trim();
  } catch {
    return "";
  }
}

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function normalizeRepository(value) {
  if (typeof value !== "string" || !value.trim()) return "https://github.com/satyaudaybandaru/agens-runtime.git";
  return value.trim().replace(/^git\+/, "").replace(/^github:/, "https://github.com/");
}

const pkg = (() => {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    return {};
  }
})();

const inside = git(["rev-parse", "--is-inside-work-tree"]) === "true";
const commit = process.env.AGENS_BUILD_COMMIT?.trim() || (inside ? git(["rev-parse", "HEAD"]) : "");
const branch = process.env.AGENS_BUILD_BRANCH?.trim() || (inside ? git(["rev-parse", "--abbrev-ref", "HEAD"]) : "");
const info = {
  version: readVersion(),
  ...(commit ? { commit } : {}),
  ...(branch && branch !== "HEAD" ? { branch } : {}),
  repoUrl: normalizeRepository(process.env.AGENS_UPDATE_REPO || pkg.repository?.url),
  builtAt: Date.now(),
};

writeFileSync(join(root, "build-info.json"), `${JSON.stringify(info, null, 2)}\n`);
process.stdout.write(`build-info: ${info.version}${commit ? ` ${commit.slice(0, 10)}` : " (no commit)"}\n`);
