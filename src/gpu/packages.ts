import { createHash } from "node:crypto";

import type { CloudGpuConfig } from "../types.js";
import { shellQuote } from "../util/command.js";

export interface PackagePlan {
  key: string;
  marker: string;
  packages: string[];
  index?: string;
  script: string;
  empty: boolean;
  /** Present on remote plans: the per-instance virtual environment. */
  venvPath?: string;
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/**
 * A wheel index such as download.pytorch.org replaces PyPI, so only the
 * framework wheels use it. Everything else resolves from PyPI. Without this
 * split, `--index-url .../cu124` makes `ultralytics` and `transformers`
 * unresolvable.
 */
function isIndexedPackage(name: string): boolean {
  return /^(torch|torchvision|torchaudio|xformers|triton)([=<>!~[]|$)/i.test(name.trim());
}

function splitPackages(
  packages: string[],
  index: string | undefined,
  command: (index: string | undefined, packages: string[]) => string,
): string[] {
  if (!packages.length) return [];
  if (!index) return [command(undefined, packages)];
  const indexed = packages.filter(isIndexedPackage);
  const rest = packages.filter((entry) => !isIndexedPackage(entry));
  return [
    ...(indexed.length ? [command(index, indexed)] : []),
    ...(rest.length ? [command(undefined, rest)] : []),
  ];
}

function packageList(packages: string[]): string {
  return packages.map((entry) => shellQuote(entry)).join(" ");
}

function systemPipCommand(manager: "uv" | "pip", pythonVersion: string | undefined, index: string | undefined, packages: string[]): string {
  const python = pythonVersion ? `python${pythonVersion}` : "python3";
  const indexArg = index ? `--index-url ${shellQuote(index)}` : "";
  const list = packageList(packages);
  const pip = `${python} -m pip install ${indexArg} ${list}`;
  if (manager === "pip") return pip;
  return `if command -v uv >/dev/null 2>&1; then uv pip install --system ${indexArg} ${list} || ${pip}; else ${pip}; fi`;
}

function venvPipCommand(manager: "uv" | "pip", venvPython: string, index: string | undefined, packages: string[]): string {
  const indexArg = index ? `--index-url ${shellQuote(index)}` : "";
  const list = packageList(packages);
  const pip = `${venvPython} -m pip install ${indexArg} ${list}`;
  if (manager === "pip") return pip;
  return `if [ -n "$UV" ]; then "$UV" pip install --python ${venvPython} ${indexArg} ${list} || ${pip}; else ${pip}; fi`;
}

/**
 * Local packages are installed inside the environment container. `monolithic`
 * controls whether the remote package set is also installed locally. System
 * packages are remote-only: the local image owns its system layer.
 */
export function localPackagePlan(config: CloudGpuConfig): PackagePlan {
  const packages = [
    ...config.packages.python.shared,
    ...config.packages.python.local.packages,
    ...(config.monolithic ? config.packages.python.remote.packages : []),
  ];
  const index = config.packages.python.local.index
    ?? (config.monolithic ? config.packages.python.remote.index : undefined);
  const key = hash({ packages, index, python: config.packages.pythonVersion, manager: config.packages.manager });
  const marker = `/workspace/.agens/local-packages-${key}.done`;
  const install = splitPackages(packages, index, (chosen, list) =>
    systemPipCommand(config.packages.manager, config.packages.pythonVersion, chosen, list),
  ).join("\n");
  const script = install
    ? `set -e\nmkdir -p /workspace/.agens\nif [ -f ${shellQuote(marker)} ]; then exit 0; fi\n${install}\ntouch ${shellQuote(marker)}\n`
    : "";
  return { key, marker, packages, ...(index ? { index } : {}), script, empty: !install };
}

/**
 * Remote bootstrap runs once per instance. It creates the per-session uv venv,
 * installs the remote Python set into that venv, runs the trusted setup steps
 * with the venv on PATH, and writes a marker. Secrets are never included here;
 * they are injected at job time.
 */
export function remotePackagePlan(config: CloudGpuConfig, remoteRoot = "/workspace"): PackagePlan {
  const packages = [...config.packages.python.shared, ...config.packages.python.remote.packages];
  const index = config.packages.python.remote.index;
  const key = hash({
    packages,
    index,
    system: config.packages.system,
    setup: config.setup,
    python: config.packages.pythonVersion,
    manager: config.packages.manager,
    venv: true,
  });
  const agens = `${remoteRoot}/.agens`;
  const venvPath = `${agens}/venv`;
  const venvPython = `${venvPath}/bin/python`;
  const uvPath = `${agens}/bin/uv`;
  const site = config.packages.systemSitePackages ? " --system-site-packages" : "";
  const marker = `${agens}/bootstrap-${key}.done`;
  const lines = [
    "set -e",
    // Vast hosts often have a slow first hop to PyPI/PyTorch. The default uv
    // HTTP timeout is too short for the ~1.7 GiB CUDA stack.
    "export UV_HTTP_TIMEOUT=300",
    `mkdir -p ${shellQuote(`${agens}/jobs`)} ${shellQuote(`${agens}/workspaces`)} ${shellQuote(`${agens}/bin`)}`,
    `if [ -f ${shellQuote(marker)} ] && [ -x ${shellQuote(venvPython)} ]; then exit 0; fi`,
    'UV=""',
    'if command -v uv >/dev/null 2>&1; then UV="$(command -v uv)";',
    `elif [ -x ${shellQuote(uvPath)} ]; then UV=${shellQuote(uvPath)};`,
    "else",
    "  if command -v curl >/dev/null 2>&1; then",
    `    curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=${shellQuote(`${agens}/bin`)} sh >/dev/null 2>&1 || true`,
    "  fi",
    `  if [ -x ${shellQuote(uvPath)} ]; then UV=${shellQuote(uvPath)}; fi`,
    "fi",
    `if [ ! -x ${shellQuote(venvPython)} ]; then`,
    `  if [ -n "$UV" ]; then "$UV" venv --seed${site} ${shellQuote(venvPath)}${config.packages.pythonVersion ? ` --python ${shellQuote(config.packages.pythonVersion)}` : ""} || "$UV" venv --seed${site} ${shellQuote(venvPath)}; else python3 -m venv${site} ${shellQuote(venvPath)}; fi`,
    "fi",
    `export VIRTUAL_ENV=${shellQuote(venvPath)}`,
    `export PATH=${shellQuote(`${venvPath}/bin`)}:${shellQuote(`${agens}/bin`)}:$PATH`,
  ];
  if (config.packages.system.length) {
    lines.push(`if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ${config.packages.system.map((entry) => shellQuote(entry)).join(" ")}; fi`);
  }
  for (const command of splitPackages(packages, index, (chosen, list) =>
    venvPipCommand(config.packages.manager, shellQuote(venvPython), chosen, list),
  )) {
    lines.push(command);
  }
  for (const step of config.setup) {
    const workdir = step.workdir ? `${remoteRoot}/${step.workdir.replace(/^\/+/, "")}` : remoteRoot;
    const timeout = step.timeoutMinutes ? `timeout ${Math.max(1, Math.round(step.timeoutMinutes))}m ` : "";
    lines.push(`(cd ${shellQuote(workdir)} && ${timeout}sh -lc ${shellQuote(step.run)})`);
  }
  lines.push(`touch ${shellQuote(marker)}`);
  const script = `if [ -f ${shellQuote(marker)} ] && [ -x ${shellQuote(venvPython)} ]; then exit 0; fi\n${lines.join("\n")}\n`;
  return { key, marker, packages, ...(index ? { index } : {}), script, empty: false, venvPath };
}
