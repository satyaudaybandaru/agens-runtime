import { truncate } from "./text.js";

/**
 * Code Mode clients (including OpenCode) prefer `structuredContent` over the
 * MCP `content` blocks. Tools whose useful payload is prose therefore have to
 * repeat that prose inside the structured object, or the model sees only
 * metadata such as `{ path, bytes }`.
 */
export const MAX_VISIBLE_TEXT = 64_000;

export function withVisibleText(structured: unknown, text: string): unknown {
  if (!structured || typeof structured !== "object" || Array.isArray(structured)) return structured;
  if (Object.prototype.hasOwnProperty.call(structured, "text")) return structured;
  return { ...(structured as Record<string, unknown>), text: truncate(text, MAX_VISIBLE_TEXT) };
}
