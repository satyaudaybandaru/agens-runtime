# Task patterns

Recipes for the work people actually ask for, plus how to behave when a human is
watching and how to hand the result back.

## Contents

- [Choose an environment](#choose-an-environment)
- [Web research and browsing](#web-research-and-browsing)
- [Coding, building, and testing](#coding-building-and-testing)
- [Data analysis](#data-analysis)
- [GUI application testing](#gui-application-testing)
- [A service that must stay up](#a-service-that-must-stay-up)
- [Long jobs without waiting](#long-jobs-without-waiting)
- [Resuming after a break](#resuming-after-a-break)
- [Two environments in one task](#two-environments-in-one-task)
- [Working with a collaborating person](#working-with-a-collaborating-person)
- [Reporting an environment run](#reporting-an-environment-run)
- [Anti-patterns](#anti-patterns)

## Choose an environment

```
envs_list({ installedOnly: true })        what is here
envs_list({ query: "python" })            filter by tag, tool, use case
envs_search({ query: "blender" })         what the registry offers
envs_inspect({ env })                     desktop? tools? permissions? skills?
```

Prefer an installed environment whose `useFor` matches the task sentence for
sentence. Install something new only when nothing installed fits, and say why.
Never force a headless environment into a GUI task, or a `network: none`
environment into a task that must fetch packages.

## Web research and browsing

1. `envs_start({ env: "<browser environment>", task: "<what you are comparing>" })`
2. `envs_tools` once, then use the browser tools it exposes — never invent names.
3. One page at a time: navigate → `envs_screenshot` → read the page (accessibility
   or text tools if the environment has them).
4. Append findings to `/workspace/notes/<topic>.md` after **each** page, with the
   URL beside each claim. If you collect five pages and summarize at the end, a
   dropped session costs all five.
5. Summarize into `/workspace/notes/SUMMARY.md`, then `envs_stop`.

Screenshots prove what you saw. When the finding depends on a specific UI state,
save the image into `/workspace/screens/` and name it after the claim it supports.

## Coding, building, and testing

```
envs_call({ sessionId, tool: "shell.exec", arguments: { command: "git clone … /workspace/repo" } })
envs_call({ sessionId, tool: "shell.exec", arguments: { command: "cd /workspace/repo && <build>", workdir: "/workspace/repo", timeoutMs: 1800000 } })
envs_call({ sessionId, tool: "shell.exec", arguments: { command: "<test>", workdir: "/workspace/repo" } })
```

- Clone and build **inside the workspace**, never in `/tmp` or the home directory:
  only the workspace survives a recreate, and a long build that gets interrupted
  should not start from zero.
- Put `command`, `workdir`, and `timeoutMs` inside `arguments`; they are fields of
  `shell.exec`, not of `envs_call`.
- `shell.exec` defaults to two minutes and caps at 30 minutes (1800000 ms). For a
  build that may exceed that, or anything that should outlive the call, use
  `shell.process_start` and read it with `shell.process_logs`.
- Split steps so a failure names itself rather than timing out at the end.
- Read exit codes. A zero-exit build with an error in stderr is still a failure.
- Install missing packages only as a workaround; report what the image should have
  contained.
- Commit your changes before stopping. Uncommitted work in the workspace is fine,
  but a repository diff is easier for the next person than a loose directory.

## Data analysis

- Put raw inputs in `/workspace/data/`, notebooks or scripts in `/workspace/src/`,
  outputs in `/workspace/out/`. Future agents look for exactly these.
- Print row counts, dtypes, and file sizes as you go — `shell.exec` output is the
  cheapest way to prove a step worked.
- Large numbers belong in files, not in your message: write the CSV or Parquet,
  then report the path and a short summary.
- A memory kill is a design problem. Narrow the read, chunk the work, or ask for a
  bigger environment instead of retrying the same command.

## GUI application testing

1. Screenshot, then act. Never click coordinates you have not just seen.
2. One interaction per step: click → screenshot → next. Screens change in ways the
   tool result will not tell you about.
3. Use the window and accessibility tools (`envs_tools` lists them) rather than
   pixel-hunting when they exist.
4. Type into fields with the typing tool, not by simulating every keystroke you
   could have scripted.
5. Record pass or fail per screen, with the screenshot path as evidence.

If the app is slow to appear, wait and re-screenshot rather than clicking into a
blank desktop. If a menu never opens, that is a finding, not an obstacle: write it
down with the screenshot.

## A service that must stay up

Start it in the background with `shell.process_start`, which returns a `jobId` and
a log path:

```
envs_call({ sessionId, tool: "shell.process_start", arguments: { command: "cd /workspace/app && python3 -m http.server 8000" } })
envs_call({ sessionId, tool: "shell.process_logs", arguments: { jobId } })
envs_call({ sessionId, tool: "shell.exec", arguments: { command: "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/" } })
```

Use `shell.process_list` to see what is running and `shell.process_kill` to stop
it. Verify with a second command instead of assuming. A session that idles out
takes the service with it — that is expected. If the service must outlive your
turn, say so explicitly and stop the environment instead of leaving it running
silently.

## Long jobs without waiting

`shell.exec` defaults to two minutes and has a 30-minute ceiling. For anything
longer — training, a full evaluation, or a process that must outlive the call —
start it with `shell.process_start`, then poll `shell.process_logs`:

```
envs_call({ sessionId, tool: "shell.process_start", arguments: { command: "cd /workspace && ./train.sh" } })
envs_call({ sessionId, tool: "shell.process_list", arguments: {} })
envs_call({ sessionId, tool: "shell.process_logs", arguments: { jobId, tail: 40 } })
```

`shell.process_logs` returns the tail and the exit code when the process has
finished. Do not sleep in Code Mode — it has no `setTimeout`, and a long
`shell.exec` ties up the call. Report progress as it happens rather than going
quiet for twenty minutes.

For a remote GPU job, `gpu.job.start` already runs through a persistent runner and
continues if SSH drops. Poll `gpu.job.status` and read `gpu.job.logs` instead of
holding a shell open; fetch logs and artifacts before `gpu.terminate`.

## Resuming after a break

If your session vanished (reconnect, idle stop, context break):

```
envs_status()                    what is running, and who holds control
envs_attach({ env })             rejoin; returns the same briefing as a start
shell.read_file: notes/SUMMARY.md
```

Read your own summary before redoing anything. The workspace is the shared memory
between your past and present self; if it is not there, write it next time.

## Two environments in one task

Each environment has its own session id, so nothing stops you from holding two:

```
a = envs_start({ env: "reference", task: "build" })
b = envs_start({ env: "web-research", task: "verify against live docs" })
```

Pass the right `sessionId` on every `envs_call`, stop both when finished, and keep
artifacts separate — files do not cross environments except through you, or through
the host paths an environment with `filesystem: full` can reach.

## Working with a collaborating person

Collaboration means a human is clicking in the same desktop right now.

- Their clicks, Enter presses, and SSH terminal commands are reported to you as
  activity. Treat them as intent you have not been told about: if they open a file,
  read it before you overwrite it.
- Re-screenshot before every action; their window moved.
- Do not fight for the pointer. If the same step fails twice with the screen
  changing underneath you, use `send_quickandshort_message` to ask what they need.
- Use `send_quickandshort_message` before anything surprising: a long install, a
  destructive delete, a restart, or a handoff. Keep it short and factual — it is a
  notification, not a report. It only works while collaboration is on; outside it
  returns an error and sends nothing.
- When sharing is paused, you see none of their activity. Do not assume the desktop
  is idle; screenshot before acting.

## Reporting an environment run

End with three things:

1. **What you did and what happened**, in the terms the task was asked in.
2. **Where the artifacts are**, as environment paths: `/workspace/notes/SUMMARY.md`,
   `/workspace/screens/step-3.png`. Paths, not promises.
3. **What the environment cost you**, honestly: a missing tool that should be in the
   image, a credential that was not configured, a permission that blocked a step, a
   resource limit you hit. That is how environments get better.

If you stopped the environment, say so. If you deliberately left it running, say
that too and why.

## Anti-patterns

- Guessing a `cua.*` or `mcp.*` tool name instead of calling `envs_tools`.
- Passing `command`, `timeoutMs`, or other tool fields directly on `envs_call`
  instead of inside its `arguments` object. `args` is not a key; `input` is only
  an alias.
- Using `name` where `envs_workflow_read` expects `workflow`.
- Pasting a long Python, shell, or JSON script into a Code Mode template literal.
  Write it with `shell.write_file`, then run it.
- Sleeping in Code Mode, or holding a `shell.exec` open for a long job instead of
  using `shell.process_start`.
- Clicking from a screenshot taken before the last three actions.
- Doing work in `/tmp` or the home directory and reporting it as durable.
- Writing remote GPU job outputs to an absolute `/workspace/project/...` path;
  that is outside the job snapshot, so `gpu.fetch` cannot retrieve it. Use paths
  relative to the job working directory.
- Starting a second GPU job while one is active. Check `gpu.job.status` first.
- Treating *"A person has taken control"* as a transient error and retrying it.
- Putting a secret in a file, a command line, or a template.
- Reaching for `deletePersistentStorage` because a task "should start clean".
- Leaving an environment running after the work is finished, without saying so.
- Chaining five commands with `&&` and then not knowing which one broke.
