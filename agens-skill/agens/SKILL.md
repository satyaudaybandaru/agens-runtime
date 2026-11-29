---
name: agens
description: Runs work inside agens execution environments - isolated Linux desktops and shells on the local machine that an agent controls through MCP. Use when a task needs a sandboxed computer, a browser or GUI app, a toolchain the host lacks, an isolated place to install or run untrusted code, or whenever the user mentions agens, an environment name, envs_start, envs_call, or a sessionId like sess-something.
license: MIT
metadata:
  version: "1.0"
  surface: "agens 0.1 — 21 MCP tools, agens"
compatibility: Requires the agens binary on PATH and a container engine (Docker or Podman) on the machine that runs agens. Environments are Linux containers; the agent needs no sandbox of its own.
---

# Using agens

agens is a local **environment broker**. It does not host agents or replace your
model. It starts disposable Linux containers that carry a desktop, a shell,
instruction files, and their own MCP servers, then exposes them through one MCP
server you already have: `agens`.

Reach for it when the task needs a *computer*, not just a tool call: a browser or
GUI application, a compiler or Python version the host does not have, installing
untrusted packages, or any work that should not touch the user's real machine.

## The core loop

```
1. agens:envs_list        what exists here, and what each environment is for
2. agens:envs_inspect     is this the right one? desktop? tools? skills? permissions? staged?
3. agens:envs_start       get a sessionId (or agens:envs_attach to reuse one); staged projects also need project
4. read the briefing       skills first, then main workflow, project status, available MCP servers
5. agens:envs_tools       exact tool names and input schemas for THIS environment
6. agens:envs_call        do the work, one step at a time
7. agens:envs_stop        always, when finished
```

Copy that checklist into your reasoning and keep your place in it.

### 1-2. Pick an environment deliberately

`agens:envs_list` shows what is installed. `agens:envs_search` looks in the
registry for what is not installed yet. Read `useFor`, `desktop`, `tools`,
`skills`, and `permissions` from `agens:envs_inspect` before starting: an
environment with `desktop: false` has no screen to click, and one with
`filesystem: workspace` cannot read the host.

If nothing installed fits, install rather than force a bad match:
`agens:envs_install` with a registry name, a folder, a `.agens` template, an
archive, an image reference, or a GitHub repo (`remote: true`).

### 3. Start once, reuse forever

```
agens:envs_start({ env: "web-research", task: "compare pricing pages" })
```

Returns a briefing, not just a status: `sessionId`, container name, workspace
path, viewer URL, skill headers, the full text of each workflow's main file, and
the names of the MCP servers this environment is allowed to use. Save the
`sessionId` and reuse it for every later call. Starting the same environment
again is a cheap no-op that reuses the running container.

If your previous session went away (the agent reconnected, the container idled
out), call `agens:envs_attach({ env })` instead of `envs_start`: it returns the
same briefing and the workspace still holds everything you wrote.

If `envs_inspect` shows a staged workflow, the environment runs a multi-stage
project. Start it with `project: "<slug>"`; there is no implicit project. agens
creates the project folders and stage scaffold, and the briefing includes the
active stage. `project.status` is then authoritative for the current stage and
deliverables.

## Tool-call contract

- **Start and attach:** call `envs_inspect` first. A staged environment needs
  `project: "<slug>"` on the first `envs_start` or `envs_attach`; there is no
  implicit project. `envs_attach` reuses the bound project when one exists.
  `envs_help({ topic: "project" | "stages" | "review" | "runs" | "shell" | "gpu" })`
  returns agens's own contract; use it instead of guessing.
- **Call shape:** `envs_call` takes `sessionId`, `tool`, and `arguments`
  (`input` is an alias). The key is not `args`. The underlying tool's own
  arguments, including `shell.exec`'s `command`, go inside that object.
- **Long payloads:** write Python, shell, JSON, or YAML with
  `shell.write_file`, then run it with `shell.exec`. Do not paste long scripts
  into a Code Mode template literal; backticks and `${` terminate or interpolate
  the script. Write it first, then execute the file.
- **Shell state:** every `shell.exec` starts in the default workspace/workdir.
  A `cd` from one call does not persist to the next. Create directories with
  `mkdir -p`. Foreground commands default to two minutes and are capped at 30
  minutes; for longer work or a service that must stay up, use
  `shell.process_start`, then `shell.process_logs`. Kill it with
  `shell.process_kill` when done.
- **No timers:** Code Mode has no `setTimeout` or sleep helper. Use
  `shell.process_start`, `gpu.status`, or `gpu.job.status` to wait or poll.
  Never hold a long `shell.exec` open just to wait.
- **Staged projects:** `envs_copy` is disabled; use `project.deliver` or the
  project host folder. `envs_workflow_read` uses `workflow` and optional `file`;
  read the active stage from `project.status` and the mounted current-stage
  workflow under `/workspace/workflows` with `shell.read_file`. Only the current
  stage and allowlisted files are mounted, not the whole project root.
- **Remote GPU:** `gpu.provision` is asynchronous; wait for
  `provisionState: ready` in `gpu.status`. `gpu.sync` is a synchronous transfer
  with a fixed two-minute SSH timeout, not a bulk upload path: do not push a
  large dataset with `includeData`; fetch or generate data on the remote, or use
  `dryRun` to see the payload. `gpu.job.start` performs its own sync and snapshot, and one
  workspace has one active job; check `gpu.job.status` before starting another.
  A job runs in its snapshot working directory, so use relative paths for
  outputs. Fetch logs and result files before `gpu.terminate`; `gpu.fetch`
  resolves only exact files present in the immutable job snapshot.
- **GUI rule:** when the environment has a desktop, all GUI/desktop interaction
  must use `cua.*` only. Do not drive the GUI through `shell.*` (`xdotool`,
  `wmctrl`, `scrot`, `import`, `ffmpeg x11grab`, or similar), do not scrape or
  click the VNC/noVNC viewer, and do not use Playwright/Puppeteer for visible
  browser interaction. Use `cua.screenshot` / `envs_screenshot` for screen
  evidence.
- **Shell and SSH are not GUI-gated:** `shell.*` works in both headless and
  desktop environments for commands, files, tests, and headless browser
  automation; it is not a GUI path. SSH is independent of the desktop and CUA
  and works in both modes.

### 5. Discover tools before calling them

`agens:envs_tools({ sessionId })` is authoritative for the environment you are
in. Tool names are namespaced:

| Prefix | Meaning |
|---|---|
| `shell.*` | commands and files: `shell.exec`, `shell.read_file`, `shell.write_file`, `shell.process_start`, `shell.process_logs` |
| `cua.*` | the desktop: windows, click, type, scroll, screenshots, browser |
| `mcp.<server>.*` | tools of an MCP server that belongs to this environment |

Never guess a `cua.*` or `mcp.*` name. Call `envs_tools` again if a call reports
an unknown tool; a driver can expose more tools than the last listing.

### 6. Work in verifiable steps

- **One command per step** when the result matters. `shell.exec` gives exit code,
  stdout, and stderr - read them before continuing instead of chaining `a && b && c`.
- **Look before you act on the desktop.** `agens:envs_screenshot({ sessionId })`
  then click. Never click coordinates from a stale screen.
- **Write results down as you go**, into `/workspace`. A note file is what makes a
  long task resumable after a context break.
- **Every path you use is inside the environment.** Relative paths resolve against
  the workspace; `shell.exec` runs there by default.

### 7. Stop

Call `agens:envs_stop({ sessionId })` when your part of the work is done. The
workspace survives; the container is released for the next agent. Leaving it
running blocks nobody (it idles out on its own after about 30 minutes) but it
holds resources, and the person watching the UI sees an environment that should
be finished.

## Rules that matter

**Only `/workspace` is durable.** Everything else — installed packages, files in
`/tmp`, home-directory dotfiles, screenshots outside the workspace — can vanish
when the container is recreated. Write anything worth keeping into the workspace.
Never delete an environment with `deletePersistentStorage` unless the user asked
for that data to go.

**Do not install into the image expectation.** You may `pip install` or `apt-get`
inside a container, but it is temporary and the next recreate loses it. If a
tool is genuinely needed again, tell the user the environment's template or image
should carry it.

**Credentials are not yours to store.** If an environment's MCP server reports
that it needs configuration, say so and point at `agens mcp configure <name>`
or Settings → MCP servers. Do not write a token into `/workspace`, and do not
put one in a template.

**A person may be working in the same screen.** When someone holds control,
`envs_call` is refused: *"A person has taken control of this environment, so this
call was not performed."* That is not an error to retry. Wait, then take a fresh
screenshot before acting. If a person starts collaborating, the briefing tells
you they are alongside you; use `agens:send_quickandshort_message` for anything
they should know right now — it only works while collaboration is on.

**Read the environment's skills before acting.** At the first connection, read
the skill headers from `envs_start`/`envs_attach`, then open the relevant full
skill with `agens:envs_skill_read` before running commands in that domain. Do not
pull every unrelated skill into context. The same applies to secondary workflow
files via `agens:envs_workflow_read`. In a staged project, `project.status({ context: true })`
re-reads the active project/stage workflow after a context break.

**Follow the environment's own workflow.** If a main workflow was handed to you at
start, it is the local convention - follow it over your own habits, and say so
when you could not.

## When something goes wrong

| Symptom | What to do |
|---|---|
| tool not found | `agens:envs_tools` again, then `envs_call` with the exact name |
| call refused, person has control | wait, re-screenshot, then act |
| environment will not start | `agens:envs_logs({ sessionId, tail: 100 })`, then read [references/troubleshooting.md](references/troubleshooting.md) |
| `mcp.<server>.*` missing | that server needs configuration or is disabled; tell the user |
| desktop is blank | the image may have no desktop; check `envs_inspect` for `desktop` |
| work disappeared | it was outside `/workspace`; redo it there and keep going |
| no agens MCP server at all | ask the user to connect one - see [references/setup.md](references/setup.md) |

## Reference files

- [references/setup.md](references/setup.md) — connect agens to Claude Code, Codex, OpenCode, or any MCP client; verify it
- [references/mcp-tools.md](references/mcp-tools.md) — all 21 agens tools, including staged-project and GPU tools: when to use each, what it takes
- [references/environments.md](references/environments.md) — what an environment is made of, what persists, how skills, workflows, MCP servers, and updates behave
- [references/patterns.md](references/patterns.md) — recipes for research, coding, data, and GUI QA work; collaboration etiquette; how to report an environment run
- [references/troubleshooting.md](references/troubleshooting.md) — failure messages you will actually see and what fixes them
