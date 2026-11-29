import type { ReferenceSpec } from "./types.js";
import { asString, isRecord } from "./util/text.js";

function urlName(url: string, fallback: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return fallback;
  }
}

function normalizeReference(value: unknown, fallbackName: string): ReferenceSpec | null {
  if (typeof value === "string" && value.trim()) {
    return { name: urlName(value.trim(), fallbackName), url: value.trim() };
  }
  if (!isRecord(value)) return null;
  const url = asString(value.url) ?? asString(value.link) ?? asString(value.href);
  const name = asString(value.name) ?? asString(value.title) ?? asString(value.label) ?? (url ? urlName(url, fallbackName) : fallbackName);
  const description = asString(value.description) ?? asString(value.note) ?? asString(value.summary);
  if (!name.trim() && !url && !description) return null;
  return {
    name: name.trim() || fallbackName,
    ...(url ? { url: url.trim() } : {}),
    ...(description ? { description } : {}),
  };
}

export function normalizeReferences(value: unknown): ReferenceSpec[] | undefined {
  if (value === undefined) return undefined;
  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((entry, index) => [`Reference ${index + 1}`, entry])
    : isRecord(value)
      ? Object.entries(value)
      : [];
  const output: ReferenceSpec[] = [];
  for (const [name, entry] of entries) {
    const normalized = normalizeReference(entry, name);
    if (normalized) output.push(normalized);
  }
  return output.length ? output : undefined;
}

export function formatReferences(references: ReferenceSpec[]): string[] {
  return references.map((reference) => {
    const label = reference.url ? `[${reference.name}](${reference.url})` : `**${reference.name}**`;
    return `- ${label}${reference.description ? ` — ${reference.description}` : ""}`;
  });
}

export function referencesBlock(references: ReferenceSpec[] | undefined): string {
  if (!references?.length) return "";
  return ["## References", "", ...formatReferences(references)].join("\n");
}
