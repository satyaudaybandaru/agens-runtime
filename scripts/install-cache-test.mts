import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { agensPaths, ensureHome } from "../src/config.js";
import { SessionManager } from "../src/runtime/session.js";

const root = "/tmp/opencode/agens-install-cache-test";
const home = join(root, "home");
const source = join(root, "source-cache-test");
const name = "cache-test";

function manifest(image: string) {
  return {
    apiVersion: "agens.dev/v1",
    kind: "Environment",
    metadata: { name, version: "1.0.0", title: "Cache Test" },
    spec: {
      image,
      desktop: { enabled: false },
      workspace: { path: "/workspace", mode: "bind" },
      runtime: { cua: false },
      permissions: { network: "full", filesystem: "workspace" },
      container: { workdir: "/workspace", command: ["sleep", "infinity"] },
    },
  };
}

const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

rmSync(root, { recursive: true, force: true });
mkdirSync(source, { recursive: true, mode: 0o700 });
writeFileSync(join(source, "agens.json"), `${JSON.stringify(manifest("agens/missing-cache-test:1"), null, 2)}\n`);

const paths = ensureHome(agensPaths(home));
const manager = await SessionManager.create({ paths });
const container = manager.containerNameFor(name);

try {
  // First attempt fails while preparing the container because the image is absent.
  let failed = false;
  try {
    await manager.installEnvironment({ source, name, pull: false, prepare: true });
  } catch {
    failed = true;
  }
  assert(failed, "install should fail without the image");
  assert(manager.catalog.list().length === 0, "failed install must not be listed in the catalog");
  const envDir = join(paths.envs, name);
  assert(existsSync(envDir), "failed install should keep the environment directory");
  const cached = manager.installCache.load({ source, name });
  assert(cached?.stage === "prepare", `expected prepare cache stage, got ${cached?.stage}`);
  assert(cached?.installed?.name === name, "cache should carry the installed snapshot");
  assert(!(await manager.docker.containerExists(container)), "failed prepare should not leave a container");

  // Use a local image so the retry can resume at the prepare stage.
  writeFileSync(join(envDir, "agens.json"), `${JSON.stringify(manifest("debian:12-slim"), null, 2)}\n`);
  const cachedFile = join(paths.cache, "installs", `${cached?.key}.json`);
  const snapshot = JSON.parse(readFileSync(cachedFile, "utf8"));
  snapshot.installed.image = "debian:12-slim";
  writeFileSync(cachedFile, `${JSON.stringify(snapshot, null, 2)}\n`);

  const installed = await manager.installEnvironment({ source, name, pull: false, prepare: true });
  assert(installed.name === name, "retry should return the environment");
  assert(manager.catalog.list().some((entry) => entry.name === name), "retry should register the environment");
  assert(manager.installCache.load({ source, name }) === null, "successful retry must delete the cache");
  assert(await manager.docker.containerExists(container), "successful retry should create the stopped container");
  const inspect = await manager.docker.inspectContainer(container);
  assert(!(inspect?.Mounts ?? []).some((mount) => mount.Destination === "/opt/agens"), "cua:false must not mount /opt/agens");

  console.log("install cache test: PASS");
} finally {
  await manager.docker.removeContainer(container).catch(() => undefined);
  try {
    manager.catalog.forget(name, { removeDirectory: true, keepStorage: false });
  } catch {
    // The failed first attempt may have left no catalog entry.
  }
  manager.installCache.clear({ source, name });
  rmSync(root, { recursive: true, force: true });
}
