import { shellQuote } from "../util/command.js";
import type { SshManager } from "./ssh.js";
import type { GpuConnection } from "./types.js";

export function runnerPath(remoteRoot: string): string {
  return `${remoteRoot}/.agens/runner.py`;
}

export function jobsDir(remoteRoot: string): string {
  return `${remoteRoot}/.agens/jobs`;
}

export async function installRunner(
  ssh: SshManager,
  connection: GpuConnection,
  remoteRoot: string,
  pinnedHostKey?: string,
): Promise<void> {
  await ssh.exec(connection, `mkdir -p ${shellQuote(`${remoteRoot}/.agens/jobs`)}`, { pinnedHostKey });
  await ssh.writeFile(connection, runnerPath(remoteRoot), GPU_RUNNER, { pinnedHostKey });
  const result = await ssh.exec(connection, `chmod 700 ${shellQuote(runnerPath(remoteRoot))}`, { pinnedHostKey });
  if (result.code !== 0) throw new Error(`Could not install the GPU runner: ${result.stderr.trim() || `exit ${result.code}`}`);
}

export function runnerCommand(remoteRoot: string, args: string): string {
  return `python3 ${shellQuote(runnerPath(remoteRoot))} --jobs-dir ${shellQuote(jobsDir(remoteRoot))} ${args}`;
}

/**
 * Remote supervisor. The manager uploads this file once per instance. It is
 * intentionally stdlib-only and writes every state transition to disk so a
 * dropped SSH connection never changes a job's state.
 */
export const GPU_RUNNER = String.raw`#!/usr/bin/env python3
"""agens GPU job runner. File-based, survives SSH disconnects."""
import argparse
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import time

JOBS = "/workspace/.agens/jobs"


def job_dir(job_id):
    return os.path.join(JOBS, job_id)


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return default


def write_json(path, value):
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2)
    os.replace(temporary, path)


def now():
    return int(time.time() * 1000)


def status_path(job_id):
    return os.path.join(job_dir(job_id), "status.json")


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def read_exit(job_id):
    try:
        with open(os.path.join(job_dir(job_id), "exit_code"), "r", encoding="utf-8") as handle:
            return int(handle.read().strip())
    except Exception:
        return None


def refresh(job_id):
    data = read_json(status_path(job_id), {}) or {}
    if data.get("state") != "running":
        return data
    if os.path.exists(os.path.join(job_dir(job_id), "cancelled")):
        data.update(state="cancelled", finished_at=now())
        write_json(status_path(job_id), data)
        return data
    code = read_exit(job_id)
    if code is not None:
        state = "timed_out" if code == 124 else ("succeeded" if code == 0 else "failed")
        data.update(state=state, exit_code=code, finished_at=now())
        write_json(status_path(job_id), data)
        return data
    pid = data.get("pid")
    if pid and not pid_alive(pid):
        data.update(state="lost", finished_at=now())
        write_json(status_path(job_id), data)
    return data


def cmd_submit(args):
    directory = job_dir(args.job_id)
    os.makedirs(directory, exist_ok=True)
    request = read_json(os.path.join(directory, "request.json"), {}) or {}
    workspace = os.path.realpath(request.get("workspace") or os.path.join(directory, "src"))
    if not os.path.isdir(workspace):
        print(json.dumps({"ok": False, "error": "workspace does not exist"}))
        return 2
    entrypoint = str(request.get("entrypoint") or "")
    if not entrypoint or entrypoint.startswith("/") or ".." in entrypoint.replace("\\", "/").split("/"):
        print(json.dumps({"ok": False, "error": "invalid entrypoint"}))
        return 2
    entry_path = os.path.realpath(os.path.join(workspace, entrypoint))
    if entry_path != workspace and not entry_path.startswith(workspace + os.sep):
        print(json.dumps({"ok": False, "error": "entrypoint escapes workspace"}))
        return 2
    if not os.path.isfile(entry_path):
        print(json.dumps({"ok": False, "error": "entrypoint is not a file"}))
        return 2
    cwd = os.path.realpath(os.path.join(workspace, str(request.get("cwd") or ".")))
    if cwd != workspace and not cwd.startswith(workspace + os.sep):
        print(json.dumps({"ok": False, "error": "cwd escapes workspace"}))
        return 2
    argv = request.get("argv") or []
    if not isinstance(argv, list) or not all(isinstance(item, str) for item in argv):
        print(json.dumps({"ok": False, "error": "argv must be a list of strings"}))
        return 2

    env = dict(os.environ)
    if args.env_stdin:
        payload = sys.stdin.read().strip()
        if payload.startswith("{"):
            try:
                values = json.loads(payload)
                if isinstance(values, dict):
                    for key, value in values.items():
                        env[str(key)] = str(value)
            except Exception:
                pass
        else:
            for line in payload.splitlines():
                if "=" not in line or not line.strip():
                    continue
                key, value = line.split("=", 1)
                env[key] = value
    env["PYTHONUNBUFFERED"] = "1"

    venv = str(request.get("venv") or "")
    python = sys.executable
    if venv:
        venv_python = os.path.join(venv, "bin", "python")
        if not os.path.isfile(venv_python):
            print(json.dumps({"ok": False, "error": "session venv is missing: " + venv}))
            return 2
        env["VIRTUAL_ENV"] = venv
        env["PATH"] = os.path.join(venv, "bin") + os.pathsep + os.path.join(os.path.dirname(venv), "bin") + os.pathsep + env.get("PATH", "")
        python = venv_python

    if entry_path.endswith(".py"):
        command = [python, entry_path] + argv
    elif entry_path.endswith(".sh"):
        command = ["bash", entry_path] + argv
    else:
        command = [entry_path] + argv

    minutes = request.get("max_runtime_minutes")
    if minutes and shutil.which("timeout"):
        command = ["timeout", "-k", "30", str(max(1, int(float(minutes) * 60)))] + command

    run_sh = os.path.join(directory, "run.sh")
    with open(run_sh, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\n")
        handle.write("cd " + shlex.quote(cwd) + "\n")
        handle.write(" ".join(shlex.quote(item) for item in command) + "\n")
        handle.write("code=$?\n")
        handle.write("echo $code > " + shlex.quote(os.path.join(directory, "exit_code")) + "\n")
        handle.write("exit $code\n")
    os.chmod(run_sh, 0o700)

    stdout = open(os.path.join(directory, "stdout.log"), "ab")
    stderr = open(os.path.join(directory, "stderr.log"), "ab")
    process = subprocess.Popen(
        ["/bin/sh", run_sh],
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=stdout,
        stderr=stderr,
        start_new_session=True,
        close_fds=True,
    )
    stdout.close()
    stderr.close()
    data = {
        "state": "running",
        "pid": process.pid,
        "started_at": now(),
        "job_id": args.job_id,
        "command": command,
    }
    write_json(status_path(args.job_id), data)
    print(json.dumps({"ok": True, **data}))
    return 0


def cmd_status(args):
    print(json.dumps({"ok": True, **refresh(args.job_id)}))
    return 0


def cmd_logs(args):
    directory = job_dir(args.job_id)
    output = {}
    for stream in ("stdout", "stderr"):
        if args.stream not in ("both", stream):
            continue
        path = os.path.join(directory, stream + ".log")
        try:
            with open(path, "rb") as handle:
                if args.tail:
                    handle.seek(0, 2)
                    size = handle.tell()
                    handle.seek(max(0, size - args.tail * 400))
                    text = handle.read().decode("utf-8", "replace")
                    output[stream] = "\n".join(text.splitlines()[-args.tail:])
                else:
                    output[stream] = handle.read().decode("utf-8", "replace")
        except FileNotFoundError:
            output[stream] = ""
    print(json.dumps({"ok": True, "logs": output}))
    return 0


def cmd_cancel(args):
    directory = job_dir(args.job_id)
    os.makedirs(directory, exist_ok=True)
    data = read_json(status_path(args.job_id), {}) or {}
    pid = data.get("pid")
    if pid:
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            pass
        time.sleep(1)
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
    with open(os.path.join(directory, "cancelled"), "w", encoding="utf-8") as handle:
        handle.write(str(now()))
    data.update(state="cancelled", finished_at=now())
    write_json(status_path(args.job_id), data)
    print(json.dumps({"ok": True, **data}))
    return 0


def cmd_list(args):
    jobs = []
    if os.path.isdir(JOBS):
        for name in sorted(os.listdir(JOBS)):
            if os.path.isdir(os.path.join(JOBS, name)):
                jobs.append(refresh(name))
    print(json.dumps({"ok": True, "jobs": jobs}))
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--jobs-dir", default="/workspace/.agens/jobs")
    sub = parser.add_subparsers(dest="command", required=True)
    submit = sub.add_parser("submit")
    submit.add_argument("--job-id", required=True)
    submit.add_argument("--env-stdin", action="store_true")
    submit.set_defaults(func=cmd_submit)
    status = sub.add_parser("status")
    status.add_argument("--job-id", required=True)
    status.set_defaults(func=cmd_status)
    logs = sub.add_parser("logs")
    logs.add_argument("--job-id", required=True)
    logs.add_argument("--stream", choices=["stdout", "stderr", "both"], default="both")
    logs.add_argument("--tail", type=int, default=0)
    logs.set_defaults(func=cmd_logs)
    cancel = sub.add_parser("cancel")
    cancel.add_argument("--job-id", required=True)
    cancel.set_defaults(func=cmd_cancel)
    list_parser = sub.add_parser("list")
    list_parser.set_defaults(func=cmd_list)
    args = parser.parse_args()
    global JOBS
    JOBS = os.path.abspath(args.jobs_dir)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
`;
