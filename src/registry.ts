import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { packageRoot } from "./platform.js";
import type { EnvironmentCard } from "./types.js";

export interface RegistryEntry {
  name: string;
  title: string;
  description: string;
  useFor?: string;
  version?: string;
  image: string;
  directory?: string;
  tags?: string[];
  publisher?: string;
  license?: string;
}

export interface RegistryFile {
  version: 1;
  environments: RegistryEntry[];
}

export function registryFile(): string {
  return process.env.AGENS_REGISTRY_FILE?.trim() || join(packageRoot(), "registry", "index.json");
}

export function loadRegistry(): RegistryFile {
  const file = registryFile();
  if (!existsSync(file)) return { version: 1, environments: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RegistryFile>;
    return {
      version: 1,
      environments: Array.isArray(raw.environments) ? raw.environments.filter(isRegistryEntry) : [],
    };
  } catch {
    return { version: 1, environments: [] };
  }
}

function isRegistryEntry(value: unknown): value is RegistryEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.name === "string" && typeof entry.image === "string" && typeof entry.title === "string";
}

export function registryRoot(): string {
  return resolve(join(registryFile(), ".."));
}

export function searchRegistry(query?: string): RegistryEntry[] {
  const entries = loadRegistry().environments;
  const needle = query?.trim().toLowerCase();
  if (!needle) return entries;
  return entries.filter((entry) => {
    const haystack = [entry.name, entry.title, entry.description, entry.useFor, entry.publisher, ...(entry.tags ?? [])]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function findRegistryEntry(name: string): RegistryEntry | undefined {
  return loadRegistry().environments.find((entry) => entry.name === name);
}

export function registryCard(entry: RegistryEntry): EnvironmentCard {
  return {
    name: entry.name,
    version: entry.version ?? "1.0.0",
    title: entry.title,
    description: entry.description,
    useFor: entry.useFor ?? entry.description,
    tags: entry.tags ?? [],
    image: entry.image,
    desktop: true,
    viewer: "novnc",
    tools: ["cua.*", "shell.exec"],
    skills: [],
    resources: { cpus: 2, memory: "4g", pids: 512, shm: "512m" },
    installed: false,
  };
}

export function registryEntryDirectory(entry: RegistryEntry): string {
  if (!entry.directory) return "";
  return resolve(registryRoot(), entry.directory);
}
