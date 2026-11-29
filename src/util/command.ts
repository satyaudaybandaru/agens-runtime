import { spawn, type SpawnOptionsWithoutStdio } from "node:child_process";

export interface CommandResult {
  command: string;
  args: string[];
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  maxOutputBytes?: number;
  /** Called line-by-line as output arrives, without waiting for the process to exit. */
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
}

const DEFAULT_MAX_OUTPUT = 4 * 1024 * 1024;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function shellQuoteWindows(value: string): string {
  if (!/[\s"&<>|^]/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

export function windowsSpawn(command: string, args: string[]): { command: string; args: string[] } {
  if (process.platform !== "win32") return { command, args };
  // npm/npx create .cmd shims on Windows. spawn() cannot execute those directly
  // without a shell, so route them through cmd.exe.
  if (/^(npx|npm|pnpm|yarn)$/i.test(command)) {
    return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command, ...args] };
  }
  return { command, args };
}

export function runCommand(command: string, args: string[], options: RunOptions = {}): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const spawnTarget = windowsSpawn(command, args);
  return new Promise((resolve, reject) => {
    const child = spawn(spawnTarget.command, spawnTarget.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    } satisfies SpawnOptionsWithoutStdio);

    let stdout = "";
    let stderr = "";
    let stdoutPartial = "";
    let stderrPartial = "";
    let timedOut = false;
    let settled = false;
    let outputTruncated = false;

    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= maxOutput) {
        outputTruncated = true;
        return current;
      }
      const next = current + chunk.toString("utf8");
      if (next.length > maxOutput) {
        outputTruncated = true;
        return next.slice(0, maxOutput);
      }
      return next;
    };

    const emitLines = (text: string, stream: "stdout" | "stderr"): string => {
      let partial = stream === "stdout" ? stdoutPartial : stderrPartial;
      partial += text;
      const parts = partial.split(/\r\n|\n|\r/);
      const remaining = parts.pop() ?? "";
      if (stream === "stdout") stdoutPartial = remaining;
      else stderrPartial = remaining;
      if (!options.onLine) return remaining;
      for (const part of parts) {
        const line = part.trim();
        if (!line) continue;
        try {
          options.onLine(line, stream);
        } catch {
          // Progress reporting must never break the command itself.
        }
      }
      return remaining;
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
      emitLines(chunk.toString("utf8"), "stdout");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
      emitLines(chunk.toString("utf8"), "stderr");
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.onLine) {
        for (const [partial, stream] of [[stdoutPartial, "stdout"], [stderrPartial, "stderr"]] as const) {
          if (!partial.trim()) continue;
          try {
            options.onLine(partial.trim(), stream);
          } catch {
            // ignored
          }
        }
      }
      if (outputTruncated) stderr += "\n[output truncated]";
      resolve({
        command,
        args,
        code: code ?? 1,
        stdout,
        stderr,
        timedOut,
      });
    });

    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

export async function runOrThrow(command: string, args: string[], options: RunOptions = {}): Promise<CommandResult> {
  const result = await runCommand(command, args, options);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exited with code ${result.code}`;
    throw new Error(`${command} ${args.join(" ")}: ${detail}`);
  }
  return result;
}

export async function commandExists(command: string): Promise<boolean> {
  const probe = process.platform === "win32" ? "where.exe" : "which";
  try {
    const result = await runCommand(probe, [command], { timeoutMs: 5_000 });
    return result.code === 0 && Boolean(result.stdout.trim());
  } catch {
    return false;
  }
}

export async function findOnPath(command: string): Promise<string | null> {
  const probe = process.platform === "win32" ? "where.exe" : "which";
  try {
    const result = await runCommand(probe, [command], { timeoutMs: 5_000 });
    if (result.code !== 0) return null;
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
  } catch {
    return null;
  }
}
