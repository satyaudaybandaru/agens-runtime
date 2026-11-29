import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import type { DisclosedEnvVar, EnvVariableSpec, Manifest } from "./types.js";
import { asString, isRecord } from "./util/text.js";

export interface EnvFileConfig {
  disclosure: Record<string, EnvVariableSpec>;
  nonDisclosure: Record<string, EnvVariableSpec>;
}

function scalar(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function normalizeEntry(value: unknown, description?: string): EnvVariableSpec | null {
  const direct = scalar(value);
  if (direct !== undefined) return { value: direct, ...(description ? { description } : {}) };
  if (!isRecord(value)) return null;
  const resolved = scalar(value.value ?? value.default ?? "") ?? "";
  const note = asString(value.description) ?? asString(value.note) ?? asString(value.help) ?? description;
  return { value: resolved, ...(note ? { description: note } : {}) };
}

function isEntry(value: unknown): boolean {
  return isRecord(value) && ("value" in value || "description" in value || "note" in value || "help" in value || "disclosure" in value);
}

function sectionFor(key: string): "disclosure" | "nonDisclosure" | null {
  const normalized = key.toLowerCase().replace(/[-_]/g, "");
  if (normalized === "disclosure") return "disclosure";
  if (normalized === "nondisclosure") return "nonDisclosure";
  return null;
}

function addVariable(
  target: Record<string, EnvVariableSpec>,
  seen: Set<string>,
  name: string,
  value: unknown,
  description?: string,
): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid environment variable name: ${name}`);
  }
  if (seen.has(name)) throw new Error(`Duplicate environment variable: ${name}`);
  const normalized = normalizeEntry(value, description);
  if (!normalized) throw new Error(`Environment variable ${name} must be a value or {value, description}`);
  seen.add(name);
  target[name] = normalized;
}

function parseYamlConfig(value: Record<string, unknown>): EnvFileConfig {
  const config: EnvFileConfig = { disclosure: {}, nonDisclosure: {} };
  const seen = new Set<string>();
  const sectionKeys = Object.keys(value).filter((key) => sectionFor(key) !== null && isRecord(value[key]) && !isEntry(value[key]));
  if (sectionKeys.length) {
    for (const [key, entry] of Object.entries(value)) {
      const section = sectionFor(key);
      if (section) {
        if (!isRecord(entry) || isEntry(entry)) continue;
        for (const [name, spec] of Object.entries(entry)) {
          addVariable(config[section], seen, name, spec);
        }
        continue;
      }
      const normalized = normalizeEntry(entry);
      if (normalized) {
        const disclosed = isRecord(entry) && entry.disclosure === true;
        addVariable(disclosed ? config.disclosure : config.nonDisclosure, seen, key, entry);
      }
    }
    return config;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!isEntry(entry) && !isRecord(entry)) {
      addVariable(config.nonDisclosure, seen, key, entry);
      continue;
    }
    if (!isRecord(entry)) {
      addVariable(config.nonDisclosure, seen, key, entry);
      continue;
    }
    const disclosed = entry.disclosure === true;
    addVariable(disclosed ? config.disclosure : config.nonDisclosure, seen, key, entry);
  }
  return config;
}

function parseDotenv(text: string): EnvFileConfig {
  const config: EnvFileConfig = { disclosure: {}, nonDisclosure: {} };
  const seen = new Set<string>();
  let section: "disclosure" | "nonDisclosure" = "nonDisclosure";
  let description: string | undefined;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (!trimmed) {
      description = undefined;
      continue;
    }
    if (trimmed.startsWith("#")) {
      const body = trimmed.replace(/^#+\s?/, "").trim();
      const sectionMatch = /^\[?(disclosure|non[-_ ]?disclosure)\]?$/i.exec(body);
      if (sectionMatch?.[1]) {
        section = /^non/i.test(sectionMatch[1]) ? "nonDisclosure" : "disclosure";
        description = undefined;
        continue;
      }
      const descriptionMatch = /^@?description\s*:\s*(.+)$/i.exec(body) ?? /^@description\s+(.+)$/i.exec(body);
      if (descriptionMatch?.[1]) {
        description = descriptionMatch[1].trim();
        continue;
      }
      continue;
    }
    const assignment = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!assignment?.[1]) {
      throw new Error(`Invalid .env line ${index + 1}: ${trimmed}`);
    }
    const name = assignment[1];
    let value = (assignment[2] ?? "").trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    addVariable(config[section], seen, name, value, description);
    description = undefined;
  }
  return config;
}

export function parseEnvFile(text: string): EnvFileConfig {
  if (!text.trim()) return { disclosure: {}, nonDisclosure: {} };
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (cause) {
    // A dotenv file with section comments can trip the YAML parser. If it has
    // KEY=value lines, parse it as dotenv; otherwise report the YAML error.
    if (/^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/m.test(text)) return parseDotenv(text);
    throw new Error(`env file is not valid YAML: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (isRecord(parsed)) return parseYamlConfig(parsed);
  return parseDotenv(text);
}

export interface EnvUpdateStats {
  added: string[];
  updated: string[];
  unchanged: string[];
  removed: string[];
}

export interface MergeEnvResult {
  config: EnvFileConfig;
  stats: EnvUpdateStats;
}

function findSection(config: EnvFileConfig, name: string): "disclosure" | "nonDisclosure" | null {
  if (name in config.disclosure) return "disclosure";
  if (name in config.nonDisclosure) return "nonDisclosure";
  return null;
}

function copyConfig(config: EnvFileConfig): EnvFileConfig {
  return {
    disclosure: { ...config.disclosure },
    nonDisclosure: { ...config.nonDisclosure },
  };
}

/**
 * Merge an uploaded env file into the installed configuration.
 *
 * A non-empty uploaded value wins. An empty uploaded value keeps an existing
 * non-empty value, which matches the install merge and prevents an accidental
 * credential wipe. `replace` makes the upload authoritative and reports the
 * keys it removed.
 */
export function mergeEnvConfig(
  existing: EnvFileConfig,
  incoming: EnvFileConfig,
  options: { replace?: boolean } = {},
): MergeEnvResult {
  const stats: EnvUpdateStats = { added: [], updated: [], unchanged: [], removed: [] };
  if (options.replace) {
    for (const section of ["disclosure", "nonDisclosure"] as const) {
      for (const name of Object.keys(existing[section])) {
        if (!(name in incoming.disclosure) && !(name in incoming.nonDisclosure)) stats.removed.push(name);
      }
    }
    for (const section of ["disclosure", "nonDisclosure"] as const) {
      for (const [name, spec] of Object.entries(incoming[section])) {
        const previous = findSection(existing, name);
        if (!previous) stats.added.push(name);
        else if (existing[previous][name]?.value !== spec.value || previous !== section) stats.updated.push(name);
        else stats.unchanged.push(name);
      }
    }
    return { config: copyConfig(incoming), stats };
  }

  const config = copyConfig(existing);
  for (const section of ["disclosure", "nonDisclosure"] as const) {
    for (const [name, spec] of Object.entries(incoming[section])) {
      const previous = findSection(config, name);
      if (!previous) {
        config[section][name] = { ...spec };
        stats.added.push(name);
        continue;
      }
      const old = config[previous][name]!;
      if (spec.value === "" && old.value !== "") {
        const nextSpec = { ...spec, value: old.value };
        if (previous !== section) {
          delete config[previous][name];
          config[section][name] = nextSpec;
          stats.updated.push(name);
        } else {
          config[section][name] = nextSpec;
          if (old.description !== spec.description) stats.updated.push(name);
          else stats.unchanged.push(name);
        }
        continue;
      }
      if (previous !== section) delete config[previous][name];
      const changed = old.value !== spec.value || previous !== section || old.description !== spec.description;
      config[section][name] = { ...spec };
      if (changed) stats.updated.push(name);
      else stats.unchanged.push(name);
    }
  }
  return { config, stats };
}

/** Write the canonical structured format the installed .env files use. */
export function serializeEnvFile(config: EnvFileConfig): string {
  const document: Record<string, unknown> = {};
  for (const section of ["disclosure", "nonDisclosure"] as const) {
    const entries = config[section];
    if (!Object.keys(entries).length) continue;
    document[section] = Object.fromEntries(
      Object.entries(entries).map(([name, spec]) => [
        name,
        { value: spec.value, ...(spec.description ? { description: spec.description } : {}) },
      ]),
    );
  }
  return stringifyYaml(document, { lineWidth: 0 });
}

/**
 * Merge a template .env with the installed one. A template ships empty
 * credential values; an install/update must not wipe the value the user
 * configured in the installed environment. Non-empty template values win.
 */
export function mergeEnvFileText(incoming: string, existing: string): string {
  const next = parseEnvFile(incoming);
  const previous = parseEnvFile(existing);
  let text = incoming;
  for (const section of ["disclosure", "nonDisclosure"] as const) {
    for (const [name, spec] of Object.entries(next[section])) {
      if (spec.value !== "") continue;
      const old = previous[section][name];
      if (!old?.value) continue;
      const pattern = new RegExp(`(^\\s*${name}:\\s*\\n\\s*value:\\s*)(?:"[^"]*"|'[^']*'|[^\\n]*)(\\s*)$`, "m");
      text = text.replace(pattern, (_match, prefix, suffix) => `${prefix}${JSON.stringify(old.value)}${suffix}`);
    }
  }
  return text;
}

export function loadEnvFile(directory: string, file: string): EnvFileConfig {
  const raw = file.trim();
  if (!raw) return { disclosure: {}, nonDisclosure: {} };
  const target = resolve(directory, raw);
  const inside = relative(directory, target);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(`envFile must stay inside the environment directory: ${file}`);
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    throw new Error(`envFile does not exist: ${file}`);
  }
  try {
    return parseEnvFile(readFileSync(target, "utf8"));
  } catch (cause) {
    throw new Error(`Invalid envFile "${file}": ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

export function disclosedEnvVariables(manifest: Manifest): DisclosedEnvVar[] {
  return Object.entries(manifest.spec.envDisclosure ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, spec]) => ({
      name,
      value: spec.value,
      ...(spec.description ? { description: spec.description } : {}),
    }));
}

export function formatDisclosedEnv(vars: DisclosedEnvVar[]): string[] {
  return vars.map((entry) => `- ${entry.name}=${entry.value}${entry.description ? ` — ${entry.description}` : ""}`);
}

export function disclosureEnvBlock(manifest: Manifest): string {
  const vars = disclosedEnvVariables(manifest);
  if (!vars.length) return "";
  return ["## Environment variables disclosed to you", "", ...formatDisclosedEnv(vars)].join("\n");
}
