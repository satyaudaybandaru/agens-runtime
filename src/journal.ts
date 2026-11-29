import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { AgensPaths } from "./config.js";
import { randomId, slugify } from "./util/ids.js";

export type JournalActor = "agent" | "user" | "agens";

/** Events that belong to agens itself, not to one environment, land in this file. */
export const GLOBAL_ENV = "global";

/** Every event kind agens records, grouped by what a reader cares about. */
export type JournalKind =
  | "agent.connect"
  | "agent.attach"
  | "agent.detach"
  | "tool.list"
  | "tool.call"
  | "tool.error"
  | "file.copy"
  | "skill.list"
  | "skill.read"
  | "session.scripts"
  | "workflow.list"
  | "workflow.read"
  | "mcp.session"
  | "mcp.call"
  | "mcp.error"
  | "collab.start"
  | "collab.end"
  | "share.on"
  | "share.off"
  | "user.input"
  | "user.terminal"
  | "agent.message"
  | "session.start"
  | "session.stop"
  | "session.recreate"
  | "session.error"
  | "project.stage"
  | "project.key"
  | "project.copy"
  | "project.review"
  | "project.loop"
  | "project.run"
  | "project.deliver"
  | "image.pull"
  | "image.build"
  | "env.install"
  | "env.remove"
  | "env.update"
  | "update.check"
  | "mcp.link"
  | "mcp.unlink"
  | "mcp.configure"
  | "mcp.enable"
  | "mcp.signin"
  | "mcp.test"
  | "control.take"
  | "control.release"
  | "terminal.open"
  | "terminal.close";

export interface JournalEvent {
  id: string;
  at: number;
  env: string;
  kind: JournalKind;
  actor: JournalActor;
  /** Always a single line, so lists and the CLI stay readable. */
  summary: string;
  /** The full record: arguments, output, error text. Expanded on demand. */
  detail?: string;
  session?: string;
  agent?: string;
}

export interface JournalInput {
  env: string;
  kind: JournalKind;
  actor: JournalActor;
  summary: string;
  detail?: unknown;
  session?: string;
  agent?: string;
  at?: number;
}

export interface JournalQuery {
  /** Newest `tail` events. */
  tail?: number;
  /** Oldest `head` events. */
  head?: number;
  /** Only events at or after this timestamp. */
  since?: number;
  /** Only events before this timestamp, used to page backwards. */
  until?: number;
  /** Case-insensitive text match on the summary and detail. */
  contains?: string;
  kinds?: JournalKind[];
  actors?: JournalActor[];
}

export interface JournalMeta {
  env: string;
  events: number;
  firstAt: number | null;
  lastAt: number | null;
  bytes: number;
}

const MAX_SUMMARY = 220;
const MAX_DETAIL = 24_000;
/** Rotation only happens once a file grows past this, so normal writes stay cheap. */
const ROTATE_AT_BYTES = 4 * 1024 * 1024;
const ROTATE_KEEP = 3_000;

function oneLine(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_SUMMARY ? `${collapsed.slice(0, MAX_SUMMARY - 1)}…` : collapsed;
}

function detailText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  if (!text) return undefined;
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}\n… truncated …` : text;
}

export function journalPath(paths: AgensPaths, env: string): string {
  return join(paths.logs, "activity", `${slugify(env)}.jsonl`);
}

function activityDirectory(paths: AgensPaths): string {
  const directory = join(paths.logs, "activity");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function parseLine(line: string): JournalEvent | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as JournalEvent;
    if (!parsed || typeof parsed.at !== "number" || typeof parsed.summary !== "string" || typeof parsed.env !== "string") return null;
    return parsed;
  } catch {
    // A half-written line from another process is skipped, never fatal.
    return null;
  }
}

/**
 * Append-only per-environment activity log under
 * `~/.agens/logs/activity/<env>.jsonl`. Every environment has its own file so the
 * Activity page and `agens logs` read one environment without touching others.
 */
export class Journal {
  private readonly paths: AgensPaths;

  constructor(paths: AgensPaths) {
    this.paths = paths;
  }

  record(input: JournalInput): JournalEvent {
    const detail = detailText(input.detail);
    const event: JournalEvent = {
      id: randomId("log"),
      at: input.at ?? Date.now(),
      env: input.env,
      kind: input.kind,
      actor: input.actor,
      summary: oneLine(input.summary),
      ...(detail ? { detail } : {}),
      ...(input.session ? { session: input.session } : {}),
      ...(input.agent ? { agent: oneLine(input.agent) } : {}),
    };
    const file = journalPath(this.paths, input.env);
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    this.rotateIfNeeded(file);
    return event;
  }

  private rotateIfNeeded(file: string): void {
    let bytes = 0;
    try {
      bytes = statSync(file).size;
    } catch {
      return;
    }
    if (bytes < ROTATE_AT_BYTES) return;
    let lines: string[];
    try {
      lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    } catch {
      return;
    }
    if (lines.length <= ROTATE_KEEP) return;
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, `${lines.slice(-ROTATE_KEEP).join("\n")}\n`, { mode: 0o600 });
      renameSync(temporary, file);
    } catch {
      // Windows can refuse to replace an open file; drop the temporary and keep appending.
      try {
        rmSync(temporary, { force: true });
      } catch {
        /* nothing to clean up */
      }
    }
  }

  read(query: JournalQuery & { env: string }): JournalEvent[] {
    const file = journalPath(this.paths, query.env);
    if (!existsSync(file)) return [];
    let events: JournalEvent[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const parsed = parseLine(line);
      if (parsed) events.push(parsed);
    }
    if (query.kinds?.length) events = events.filter((event) => query.kinds?.includes(event.kind));
    if (query.actors?.length) events = events.filter((event) => query.actors?.includes(event.actor));
    if (query.since !== undefined) events = events.filter((event) => event.at >= query.since!);
    if (query.until !== undefined) events = events.filter((event) => event.at < query.until!);
    if (query.contains) {
      const needle = query.contains.toLowerCase();
      events = events.filter(
        (event) => event.summary.toLowerCase().includes(needle) || (event.detail ?? "").toLowerCase().includes(needle),
      );
    }
    if (query.head !== undefined) return events.slice(0, Math.max(0, query.head));
    if (query.tail !== undefined) return events.slice(Math.max(0, events.length - query.tail));
    return events;
  }

  /** Delete one environment's activity log. The next event recreates the file. */
  clear(env: string): { deleted: boolean; bytes: number } {
    const file = journalPath(this.paths, env);
    if (!existsSync(file)) return { deleted: false, bytes: 0 };
    const bytes = statSync(file).size;
    rmSync(file, { force: true });
    return { deleted: true, bytes };
  }

  /** Counts and time range of one environment, without parsing the whole file. */
  meta(env: string): JournalMeta {
    const file = journalPath(this.paths, env);
    if (!existsSync(file)) return { env, events: 0, firstAt: null, lastAt: null, bytes: 0 };
    let bytes = 0;
    try {
      bytes = statSync(file).size;
    } catch {
      return { env, events: 0, firstAt: null, lastAt: null, bytes: 0 };
    }
    const events = this.read({ env, tail: Number.MAX_SAFE_INTEGER });
    return {
      env,
      events: events.length,
      firstAt: events.length ? events[0]!.at : null,
      lastAt: events.length ? events[events.length - 1]!.at : null,
      bytes,
    };
  }

  /** Every environment that has recorded activity, newest activity first. */
  envs(): JournalMeta[] {
    const directory = activityDirectory(this.paths);
    let names: string[] = [];
    try {
      names = readdirSync(directory).filter((name) => name.endsWith(".jsonl"));
    } catch {
      return [];
    }
    return names
      .map((name) => this.meta(basename(name, ".jsonl")))
      .sort((left, right) => (right.lastAt ?? 0) - (left.lastAt ?? 0));
  }

  /**
   * Calls `onEvent` with events newer than the first read. Plain file reads keep
   * this safe for both the UI poll and `agens logs --follow`.
   */
  follow(
    env: string,
    onEvent: (events: JournalEvent[]) => void,
    options: { intervalMs?: number; keepAlive?: boolean } = {},
  ): () => void {
    let lastAt = this.read({ env, tail: 1 })[0]?.at ?? 0;
    let size = 0;
    const file = journalPath(this.paths, env);
    try {
      size = existsSync(file) ? statSync(file).size : 0;
    } catch {
      size = 0;
    }
    const tick = () => {
      let current = 0;
      try {
        current = existsSync(file) ? statSync(file).size : 0;
      } catch {
        return;
      }
      if (current === size) return;
      size = current;
      const events = this.read({ env, since: lastAt + 1 });
      if (!events.length) return;
      lastAt = events[events.length - 1]!.at;
      onEvent(events);
    };
    const timer = setInterval(tick, options.intervalMs ?? 1_000);
    // `--follow` must keep the process alive; embedders can ask for an unref'd timer.
    if (options.keepAlive === false) timer.unref?.();
    return () => clearInterval(timer);
  }
}
