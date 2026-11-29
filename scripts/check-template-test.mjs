#!/usr/bin/env node
/**
 * Regression test for scripts/check-template.mjs.
 *
 * Part one proves the checker reports every error class the format reference
 * describes, using broken templates written to a temporary directory.
 *
 * Part two proves the checker never blocks a template agens itself installs: the
 * shipped templates must install *and* validate with zero errors. That is what
 * keeps this tool from drifting away from the real parser.
 *
 *   node scripts/check-template-test.mjs
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const checker = join(repo, "scripts", "check-template.mjs");
const cli = join(repo, "bin", "agens.mjs");

let failed = 0;
const log = (line) => process.stdout.write(`  ${line}\n`);
const check = (ok, message) => {
  log(`${ok ? "ok —" : "FAILED"} ${message}`);
  if (!ok) failed += 1;
};

function run(command, args, { expectFail = false, env = {} } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { cwd: repo, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`timeout: ${args.join(" ")}`));
    }, 240_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !expectFail) rejectPromise(new Error(`exit ${code}: ${args.join(" ")}\n${stdout}\n${stderr}`));
      resolvePromise({ code, stdout, stderr });
    });
  });
}

async function checkTarget(target, extraArgs = []) {
  const result = await run(process.execPath, [checker, target, "--json", ...extraArgs], { expectFail: true });
  return JSON.parse(result.stdout);
}

function scaffold(root, name, manifest, files = {}) {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "environment.agens"), manifest);
  for (const [path, content] of Object.entries(files)) {
    const full = join(directory, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return directory;
}

/**
 * reference-template is the single reference template, so it can drift from
 * the format the checker accepts.
 * These assertions bind them in both directions: nothing the reference shows may
 * be a field the format does not accept, and nothing the format accepts may be
 * missing from the reference. Also binds the documented package-copy list to the
 * lists in agens's own installer, because that sentence is what tells a reader
 * which files belong in a template.
 */
async function referenceStaysTrue() {
  const { KNOWN_TEMPLATE_FIELDS: known } = await import(pathToFileURL(checker).href);
  const manifestText = readFileSync(join(repo, "reference-template", "environment.agens"), "utf8");
  const readmeText = readFileSync(join(repo, "reference-template", "README.md"), "utf8");
  const canonicalChecker = readFileSync(join(repo, "scripts", "check-template.mjs"), "utf8");
  const referenceChecker = readFileSync(join(repo, "reference-template", "tools", "check-template.mjs"), "utf8");

  const allKeys = new Set(Object.values(known).flat());
  const normalise = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

  /** Where a key lives, by the path above it. Falls back to "any known field". */
  const LEAF = {
    "": "root",
    metadata: "metadata",
    spec: "spec",
    "spec.desktop": "desktop",
    "spec.workspace": "workspace",
    "spec.persistent": "workspace",
    "spec.resources": "resources",
    "spec.runtime": "runtime",
    "spec.health": "health",
    "spec.healthcheck": "health",
    "spec.container": "container",
    "spec.permissions": "permissions",
    "spec.mcp": "mcp",
    "spec.mcps": "mcp",
    "spec.cloud-gpu": "cloudGpu",
    "spec.cloudGpu": "cloudGpu",
    "spec.cloud-gpu.budget": "cloudGpuBudget",
    "spec.cloudGpu.budget": "cloudGpuBudget",
    "spec.cloud-gpu.provider": "cloudGpuProvider",
    "spec.cloudGpu.provider": "cloudGpuProvider",
    "spec.cloud-gpu.resources": "cloudGpuResources",
    "spec.cloudGpu.resources": "cloudGpuResources",
    "spec.cloud-gpu.packages": "cloudGpuPackages",
    "spec.cloudGpu.packages": "cloudGpuPackages",
    "spec.cloud-gpu.packages.python": "cloudGpuPython",
    "spec.cloudGpu.packages.python": "cloudGpuPython",
    "spec.cloud-gpu.packages.python.local": "cloudGpuPythonTarget",
    "spec.cloudGpu.packages.python.local": "cloudGpuPythonTarget",
    "spec.cloud-gpu.packages.python.remote": "cloudGpuPythonTarget",
    "spec.cloudGpu.packages.python.remote": "cloudGpuPythonTarget",
    "spec.cloud-gpu.setup": "cloudGpuSetup",
    "spec.cloudGpu.setup": "cloudGpuSetup",
    "spec.skills": "skill",
    "spec.workflows": "workflow",
  };
  // maps whose keys are user-chosen names rather than format fields
  const FREE_FORM = new Set(["env", "environmentVariables", "headers", "keys", "requires", "required", "scope"]);

  const sectionFor = (path) => {
    const clean = path.replace(/\.\d+(?=\.|$)/g, "");
    if (LEAF[clean]) return LEAF[clean];
    if (clean.endsWith(".auth")) return "auth";
    return null;
  };

  const unexpected = [];
  const walk = (node, path) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, path);
      return;
    }
    if (!node || typeof node !== "object") return;
    const section = sectionFor(path);
    const allowed = section ? known[section] ?? [] : null;
    for (const [key, value] of Object.entries(node)) {
      const where = path ? `${path}.${key}` : key;
      const ok = allowed ? allowed.includes(key) : allKeys.has(key);
      if (!ok) unexpected.push(where);
      if (FREE_FORM.has(key)) continue;
      walk(value, path ? `${path}.${key}` : key);
    }
  };
  walk(parseYaml(manifestText), "");
  check(unexpected.length === 0, `every field in the reference manifest is accepted (unexpected: ${unexpected.join(", ") || "none"})`);

  // the commented variants are documentation too, and would drift unnoticed
  const commented = [...manifestText.matchAll(/^[ \t]*#[ \t]+([a-z][A-Za-z0-9_-]{1,24}):[ \t]/gm)].map((match) => match[1]);
  const unknownComments = [...new Set(commented)].filter((key) => !allKeys.has(key));
  check(commented.length >= 20, `the reference annotates commented variants (${commented.length} found)`);
  check(unknownComments.length === 0, `no commented example names an unknown field (${unknownComments.join(", ")})`);

  // in the other direction: no accepted field may go undocumented
  const docsHay = normalise(manifestText + readmeText);
  const missing = Object.entries(known)
    .flatMap(([section, keys]) => keys.map((key) => ({ section, key })))
    .filter(({ key }) => !docsHay.includes(normalise(key)))
    .map(({ section, key }) => `${section}.${key}`);
  check(missing.length === 0, `every accepted field appears in the reference (${missing.join(", ")})`);

  // the sentence about which files travel with a single template file
  const bullet = readmeText.match(/- Only [\s\S]{0,400}?are copied/);
  const documented = bullet ? [...bullet[0].matchAll(/`([^`]+)`/g)].map((match) => match[1].replace(/\/$/, "")).sort() : [];
  const inSource = (file, pattern) => {
    const text = readFileSync(join(repo, file), "utf8");
    return [...text.matchAll(pattern)].map((match) => [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]).sort().join(",")).filter(Boolean);
  };
  const installerLists = [
    ...inSource("src/catalog.ts", /for \(const entry of \[([^\]]+)\]\)/g),
    ...inSource("src/cli.ts", /for \(const entry of \[([^\]]+)\]\)/g),
    ...inSource("src/updates.ts", /TEMPLATE_ENTRIES = new Set\(\[([^\]]+)\]\)/g),
  ];
  const expectedList = documented.join(",");
  check(documented.length >= 5, `the reference lists the files copied with a template (${documented.join(", ")})`);
  check(
    installerLists.length >= 3 && installerLists.every((list) => list === expectedList),
    `agens's own copy lists match the reference (${installerLists.length} found)`,
  );
  check(
    referenceChecker === canonicalChecker,
    "the reference copy of check-template.mjs matches scripts/check-template.mjs",
  );
}

const HEADER = "metadata: { name: ok, version: 1.0.0, description: d, useFor: u }\n";
const BASE = `${HEADER}spec:\n  image: python:3.12-slim\n  desktop: false\n`;
const ASSETS = { "skills/g/SKILL.md": "# g\n", "workflows/f/MAIN.md": "# m\n" };

const broken = [
  {
    name: "bad-name",
    manifest: "metadata:\n  name: My_Environment\n  version: \"1\"\nspec:\n  resources: { cpus: 2 }\n",
    expect: ["not a slug", "required: an environment without an image", "is not semver"],
  },
  {
    name: "bad-enums",
    manifest: `${HEADER}spec:
  image: python:3.12-slim
  desktop: { enabled: true, viewer: vnc2, port: 70000, resolution: wide }
  workspace: { path: workspace, mode: shared, hostPath: "../escape" }
  resources: { cpus: -1, memory: lots, pids: 0 }
  permissions: { network: limited, filesystem: every }
`,
    expect: ['"vnc2"', "must be an integer between", "1280x800", "must be absolute inside", '"shared"', "must stay inside the environment directory", "must be a positive number", '"lots"', '"limited"', '"every"'],
  },
  {
    name: "cua-without-desktop",
    manifest: `${HEADER}spec:
  image: python:3.12-slim
  desktop: false
  runtime: { cua: true }
`,
    expect: ["true without a desktop"],
  },
  {
    name: "bad-skills",
    manifest: `${HEADER}spec:
  image: python:3.12-slim
  desktop: false
  skills:
    - ../outside/SKILL.md
    - skills/missing/SKILL.md
    - { name: dup, path: skills/g/SKILL.md }
    - { name: dup2, path: skills/g/SKILL.md }
    - { name: badhash, source: https://e.com/SKILL.md, path: skills/bad/SKILL.md, sha256: zzz }
    - { name: badinst, source: https://e.com/SKILL.md, path: skills/bi/SKILL.md, installer: curl }
    - { name: localfile, source: ./not-here.md, path: skills/lf/SKILL.md }
`,
    files: ASSETS,
    expect: ["must be a relative path inside the environment directory", "is not in the package and has no source", "duplicate skill target", "64 hex characters", "must be auto, file, or npx", "is not in the package"],
  },
  {
    name: "bad-workflows",
    manifest: `${HEADER}spec:
  image: python:3.12-slim
  desktop: false
  workflows:
    - { name: nomain, source: ./workflows/empty }
    - { name: missingentry, source: ./workflows/f, main: NOPE.md }
    - { name: ghost, source: ./workflows/does-not-exist }
    - { name: same, source: ./workflows/f, main: MAIN.md }
    - { name: same, source: ./workflows/f, main: MAIN.md }
`,
    files: { ...ASSETS, "workflows/empty/README.txt": "no main here\n" },
    expect: ["needs main:", "is missing from", "does not exist in the package", 'duplicate workflow name "same"'],
  },
  {
    name: "bad-mcp",
    manifest: `${HEADER}spec:
  image: python:3.12-slim
  desktop: false
  mcp:
    - { name: nothing, title: neither command nor url }
    - { name: both, command: npx, url: https://e.com/mcp }
    - name: secrets
      command: node
      env: { API_TOKEN: "sk-supersecretvalue123" }
      auth: { type: env, keys: [MISSING_KEY] }
    - { name: oauth-stdio, command: node, auth: { type: oauth, scopes: [read] } }
    - { name: dup, command: node }
    - { name: dup, url: https://e.com/two }
    - { name: hs, command: node, headers: { Authorization: "" }, auth: { type: headers, keys: [Authorization] } }
    - { name: noauth, command: node, env: { ACME_TOKEN: "" } }
`,
    expect: ["needs command (stdio), url", "both command and url", "must leave credentials empty", "is not declared in env", "oauth requires a url transport", "duplicate MCP server name", "headers auth on a stdio server", "without auth: nothing marks"],
  },
  {
    name: "bad-keys",
    manifest: `${HEADER}spec:
  image: python:3.12-slim
  desktop: false
  memmory: 2g
  health: { command: 42, timeoutMs: -5 }
  container: { workdir: relative, extraArgs: "--x", privileged: "yes" }
`,
    expect: ["unknown key", "must be a string or a list of strings", "positive number of milliseconds", "must be an absolute container path", "must be a list of strings", "must be true or false"],
  },
  {
    name: "bad-values",
    manifest: `${HEADER}spec:
  image: python:3.12-slim
  desktop: { enabled: true, url: "http://{host}:{port}/{session}", password: letmein }
  env: { PUBLISH: "\${not-name}", PASSWORD: hunter2, COUNT: 4 }
`,
    expect: ["unknown placeholder", "is not a valid host reference", "must not contain a password", "a credential must not be committed", "values must be strings"],
  },
  {
    name: "bad-shape",
    manifest: `${HEADER}image: python:3.12-slim\nspec:\n  desktop: false\n`,
    expect: ["mixes nested spec"],
  },
  {
    name: "bad-staged-layout",
    manifest: `${HEADER}spec:
  image: python:3.12-slim
  scripts:
    - name: missing
      location: scripts/missing.py
  workflows:
    - name: life
      source: ./workflows/life
      main: MAIN.md
`,
    files: {
      "workflows/life/MAIN.md": `---
name: life
project:
  budget:
    wallMinutes: lots
  restricted:
    - id: ""
stages:
  - id: 01-plan
    title: Plan
    workflow: stages/01-plan/STAGE.md
    deliverables: [PLAN.md]
  - id: 99-final
    title: Final
    final: true
    workflow: stages/99-final/STAGE.md
    deliverables: [README.md]
loops:
  - id: bad
    start: 99-final
    end: 01-plan
    maxIterations: 99
---
# Life
`,
      "workflows/life/stages/01-plan/STAGE.md": "# Plan\n",
      "workflows/life/stages/99-final/STAGE.md": "# Final\n",
    },
    expect: [
      "scripts/missing.py",
      "QUESTIONS.md",
      "non-negative number",
      "missing restricted resource id",
      "loop start must be before end",
      "must be an integer from 1 to 10",
    ],
  },
  {
    name: "bad-yaml",
    manifest: 'metadata:\n  name: ok\n  description: "unclosed\nspec:\n  image: python:3.12-slim\n',
    expect: ["does not parse"],
  },
];

const root = join(tmpdir(), `agens-template-check-${process.pid}`);
rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });

try {
  log("part 1: broken templates must be reported");
  for (const fixture of broken) {
    const directory = scaffold(root, fixture.name, fixture.manifest, fixture.files ?? {});
    const report = await checkTarget(directory);
    const text = report.entries.map((entry) => `${entry.where} ${entry.message} ${entry.hint ?? ""}`).join("\n");
    check(report.errors >= 1, `${fixture.name}: reported at least one error`);
    for (const needle of fixture.expect) {
      check(text.toLowerCase().includes(needle.toLowerCase()), `${fixture.name}: "${needle}"`);
    }
  }

  log("\npart 2: an empty folder must not pass silently");
  const empty = scaffold(root, "no-manifest", "");
  rmSync(join(empty, "environment.agens"));
  writeFileSync(join(empty, "README.md"), "no template here\n");
  const emptyReport = await checkTarget(empty, []);
  check(emptyReport.errors >= 1, "a folder without a template is an error");
  check(
    emptyReport.entries.some((entry) => /holds no template/.test(entry.message)),
    "and says what it expected",
  );

  log("\npart 3: everything agens installs must validate clean");
  const installable = ["reference-template"];
  const installHome = join(root, "home");
  for (const target of installable) {
    const report = await checkTarget(join(repo, target));
    const installed = await run(process.execPath, [cli, "install", target], { env: { AGENS_HOME: installHome } });
    check(report.errors === 0, `${target}: checker reports no errors`);
    check(/^Installed /m.test(installed.stdout), `${target}: agens installs it too`);
  }

  log("\npart 4: --strict fails on warnings only, never on notes");
  const loose = scaffold(root, "loose-templates", BASE);
  writeFileSync(join(loose, "other.agens"), BASE.replace("name: ok", "name: other"));
  const strict = await checkTarget(loose, ["--strict"]);
  check(strict.errors === 0 && strict.warnings >= 1, "a folder with two .agens files warns under --strict");

  log("\npart 5: the format reference cannot drift from the format it describes");
  await referenceStaysTrue();

  log("\npart 6: runtime traps the format alone can reveal");
  const traps = scaffold(root, "runtime-traps", `${HEADER}spec:
  image: python:3.12-slim
  desktop: { enabled: true, viewer: novnc, port: 6080, resolution: 1920x1080 }
  container: { user: "1000:1000", extraArgs: ["--cap-add", "SYS_ADMIN"] }
  skills:
    - name: one
      source: someone/repo
      skill: folder-name
      path: skills/vendor/one/SKILL.md
      installer: npx
      optional: true
    - name: two
      source: https://raw.githubusercontent.com/o/r/main/skills/two/SKILL.md
      path: skills/vendor/two/SKILL.md
`, {
    "Dockerfile": "FROM python:3.12-slim\nRUN apt-get update && apt-get install -y curl\n",
    "skills/guide/SKILL.md": "# Guide\n\n```sh\nsudo apt-get install -y ffmpeg\n```\n\nprose mention of systemctl start x is only a note\n",
    "workflows/flow/MAIN.md": "# Flow\n\n```sh\ndocker build -t helper .\n```\n",
  });
  const trapReport = await checkTarget(traps);
  const mentions = (pattern) =>
    trapReport.entries.some((entry) => pattern.test(entry.message) || pattern.test(entry.hint ?? ""));
  check(
    mentions(/recorded but not applied/),
    "desktop.resolution is flagged: agens's own Xvfb is fixed at 1280x800x24",
  );
  check(
    mentions(/keep itself in the foreground/),
    "a template with no command or entrypoint gets the foreground note",
  );
  check(
    mentions(/cannot undo the --cap-drop ALL agens applies/),
    "extraArgs cannot buy back privileges agens drops",
  );
  check(
    mentions(/never installs an X server/),
    "a desktop template whose Dockerfile has no X server is warned",
  );
  check(
    mentions(/no x11vnc\/websockify/),
    "and the missing VNC listener is noted",
  );
  check(
    mentions(/skills\/guide\/SKILL\.md:4 tells the agent to use sudo/),
    "a fenced sudo in a skill is a warning",
  );
  check(
    mentions(/workflows\/flow\/MAIN\.md:4 tells the agent to use a docker command/),
    "a fenced docker command in a workflow is a warning",
  );
  check(
    !mentions(/prose mention of systemctl/),
    "…while the same words in prose are not reported as a command",
  );
  check(
    mentions(/raw SKILL\.md URL fetches only that file/),
    "a single-file skill URL is noted for missing siblings",
  );
  check(
    mentions(/reported once during install, then simply absent/),
    "an optional remote skill is noted as silently skippable",
  );
  check(trapReport.errors === 0, "all of these are advisory, never errors");
  check(trapReport.warnings >= 4, `the serious ones are warnings (${trapReport.warnings})`);
  const referenceReport = await checkTarget(join(repo, "reference-template"));
  check(
    !referenceReport.entries.some((entry) => /keep itself in the foreground/.test(entry.message)),
    "and no note when container.command is set (reference-template)",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

process.stdout.write(failed ? `\ntemplate-check: ${failed} expectation(s) missed\n` : "\ntemplate-check: ok\n");
process.exit(failed ? 1 : 0);
