import { posix } from "node:path";

import type { DockerRuntime } from "./docker.js";
import type { Manifest, ToolResult } from "../types.js";
import { randomId } from "../util/ids.js";
import { shellQuote } from "../util/command.js";
import { withVisibleText } from "../util/tool-result.js";

const MAX_COMMAND = 20_000;
const JOB_ROOT = ".agens/processes";

export interface ProcessOptions {
  /** Container user, e.g. "1000:1000" or "0:0". */
  user?: string;
  /** Validated container workdir. */
  workdir?: string;
  /** Writable container directory for job state. Staged projects use the current stage logs. */
  jobRoot?: string;
}

function textResult(text: string, structured?: unknown): ToolResult {
  const visible = structured === undefined ? undefined : withVisibleText(structured, text);
  return { content: [{ type: "text", text }], ...(visible === undefined ? {} : { structuredContent: visible }) };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function rootFor(manifest: Manifest, options: ProcessOptions = {}): string {
  if (options.jobRoot) return posix.normalize(options.jobRoot);
  return posix.join(manifest.spec.workspace.path, JOB_ROOT);
}

function jobDir(manifest: Manifest, jobId: string, options: ProcessOptions = {}): string {
  return posix.join(rootFor(manifest, options), jobId);
}

function validJobId(value: unknown): string {
  const id = String(value ?? "").trim();
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(id) || id === "." || id === "..") {
    throw new Error("jobId is invalid");
  }
  return id;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

export async function startProcess(
  docker: DockerRuntime,
  manifest: Manifest,
  container: string,
  args: Record<string, unknown>,
  options: ProcessOptions = {},
): Promise<ToolResult> {
  const command = typeof args.command === "string" ? args.command : "";
  if (!command.trim()) return errorResult("command is required");
  if (command.length > MAX_COMMAND) return errorResult(`command exceeds ${MAX_COMMAND} characters`);
  const jobId = randomId("job");
  const dir = jobDir(manifest, jobId, options);
  const processRoot = rootFor(manifest, options);
  const script = posix.join(dir, "run.sh");
  const log = posix.join(dir, "output.log");
  const exit = posix.join(dir, "exit");
  const pid = posix.join(dir, "pid");
  const workdir = options.workdir ?? manifest.spec.workspace.path;

  const body = [
    "#!/bin/sh",
    "set +e",
    `cd ${shellQuote(workdir)} || { echo 127 > ${shellQuote(exit)}; exit 127; }`,
    `echo $$ > ${shellQuote(pid)}`,
    `trap 'echo 143 > ${shellQuote(exit)}' TERM INT`,
    `sh -c ${shellQuote(command)} > ${shellQuote(log)} 2>&1`,
    "code=$?",
    `echo $code > ${shellQuote(exit)}`,
    "exit $code",
    "",
  ].join("\n");

  const rootJob = options.user === "0:0" || options.user === "root";
  const setup = await docker.execShell(
    container,
    `mkdir -p ${shellQuote(processRoot)} ${shellQuote(dir)} && (chmod 777 ${shellQuote(processRoot)} 2>/dev/null || true) && chmod ${rootJob ? "777" : "700"} ${shellQuote(dir)} && cat > ${shellQuote(script)} && chmod 700 ${shellQuote(script)}`,
    { input: body, timeoutMs: 30_000, user: options.user },
  );
  if (setup.code !== 0) {
    return errorResult(`Could not create the process script: ${setup.stderr.trim() || setup.stdout.trim() || `exit ${setup.code}`}`);
  }

  const launch = `if command -v setsid >/dev/null 2>&1; then setsid sh ${shellQuote(script)}; else sh ${shellQuote(script)}; fi`;
  try {
    await docker.execDetached(container, launch, { user: options.user });
  } catch (cause) {
    return errorResult(`Could not start the background process: ${cause instanceof Error ? cause.message : String(cause)}`);
  }

  return textResult(
    `Started ${jobId} in ${workdir}. Log: ${log}. Poll with shell.process_list and read with shell.process_logs.`,
    { jobId, command, workdir, logPath: log, exitPath: exit, pidPath: pid, status: "running" },
  );
}

export async function listProcesses(
  docker: DockerRuntime,
  manifest: Manifest,
  container: string,
  args: Record<string, unknown>,
  options: ProcessOptions = {},
): Promise<ToolResult> {
  const limit = clamp(args.limit, 1, 100, 50);
  const root = rootFor(manifest, options);
  const command = [
    "set +e",
    `root=${shellQuote(root)}`,
    'for d in "$root"/*; do',
    '  [ -d "$d" ] || continue',
    '  id=$(basename "$d")',
    '  pid=$(cat "$d/pid" 2>/dev/null | tr -d "\\n")',
    '  code=$(cat "$d/exit" 2>/dev/null | tr -d "\\n")',
    '  if [ -n "$code" ]; then status=exited;',
    '  elif [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then status=running;',
    '  elif [ -n "$pid" ]; then status=exited;',
    "  else status=unknown; fi",
    '  started=$(stat -c %Y "$d/run.sh" 2>/dev/null || echo 0)',
    '  printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "$id" "$status" "$code" "$pid" "$started"',
    "done",
  ].join("\n");
  const result = await docker.execShell(container, command, { timeoutMs: 30_000, user: options.user });
  if (result.code !== 0) {
    return errorResult(`Could not list processes: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`);
  }
  const jobs = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [jobId, status, exitCode, pid, started] = line.split("\t");
      return {
        jobId,
        status,
        exitCode: exitCode ? Number(exitCode) : undefined,
        pid: pid ? Number(pid) : undefined,
        startedAt: started && Number(started) > 0 ? Number(started) * 1000 : undefined,
        logPath: `${root}/${jobId}/output.log`,
      };
    })
    .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))
    .slice(0, limit);
  return textResult(
    jobs.length
      ? jobs.map((job) => `${job.jobId}  ${job.status}${job.exitCode !== undefined ? ` (${job.exitCode})` : ""}${job.pid ? `  pid ${job.pid}` : ""}  ${job.logPath}`).join("\n")
      : "No background processes have been started in this environment.",
    { jobs },
  );
}

export async function processLogs(
  docker: DockerRuntime,
  manifest: Manifest,
  container: string,
  args: Record<string, unknown>,
  options: ProcessOptions = {},
): Promise<ToolResult> {
  let jobId: string;
  try {
    jobId = validJobId(args.jobId);
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const tail = clamp(args.tail, 1, 2000, 200);
  const dir = jobDir(manifest, jobId, options);
  const log = posix.join(dir, "output.log");
  const exit = posix.join(dir, "exit");
  const result = await docker.execShell(
    container,
    `tail -n ${tail} ${shellQuote(log)} 2>/dev/null || true; printf '\\n---\\n'; if [ -f ${shellQuote(exit)} ]; then printf 'exit '; cat ${shellQuote(exit)}; else echo 'still running (or no exit file)'; fi`,
    { timeoutMs: 30_000, user: options.user },
  );
  if (result.code !== 0) {
    return errorResult(`Could not read process logs: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return textResult(result.stdout.trim() || "(no output yet)", { jobId, logPath: log, tail });
}

export async function killProcess(
  docker: DockerRuntime,
  manifest: Manifest,
  container: string,
  args: Record<string, unknown>,
  options: ProcessOptions = {},
): Promise<ToolResult> {
  let jobId: string;
  try {
    jobId = validJobId(args.jobId);
  } catch (cause) {
    return errorResult(cause instanceof Error ? cause.message : String(cause));
  }
  const dir = jobDir(manifest, jobId, options);
  const pidPath = posix.join(dir, "pid");
  const exitPath = posix.join(dir, "exit");
  const pidResult = await docker.execShell(container, `cat ${shellQuote(pidPath)} 2>/dev/null || true`, {
    timeoutMs: 15_000,
    user: options.user,
  });
  const pid = Number(pidResult.stdout.trim());
  if (!Number.isInteger(pid) || pid <= 1) {
    return errorResult(`No running process found for ${jobId}`);
  }
  const signal = args.force === true ? "KILL" : "TERM";
  const command = [
    "set +e",
    `if kill -${signal} -${pid} 2>/dev/null; then :; else kill -${signal} ${pid} 2>/dev/null || true; fi`,
    "sleep 1",
    `if kill -0 ${pid} 2>/dev/null; then echo still-running; else echo stopped; fi`,
  ].join("\n");
  const result = await docker.execShell(container, command, { timeoutMs: 30_000, user: options.user });
  if (result.code !== 0) {
    return errorResult(`Could not stop ${jobId}: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  const stopped = result.stdout.includes("stopped");
  if (stopped) {
    // SIGKILL cannot run the shell trap in run.sh. Record a conventional
    // signal exit code so process_list does not leave the job "unknown".
    const code = signal === "KILL" ? 137 : 143;
    await docker
      .execShell(container, `if [ ! -f ${shellQuote(exitPath)} ]; then echo ${code} > ${shellQuote(exitPath)}; fi`, {
        timeoutMs: 15_000,
        user: options.user,
      })
      .catch(() => undefined);
  }
  return textResult(
    stopped ? `Stopped ${jobId} (pid ${pid}, SIG${signal}).` : `${jobId} is still running after SIG${signal}; retry with force: true.`,
    { jobId, pid, signal, stopped },
  );
}
