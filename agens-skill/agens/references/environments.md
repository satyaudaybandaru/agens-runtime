# What an environment is made of

An environment is a Linux container plus the files and services around it. Knowing
where each part lives tells you what will survive and what will not.

## Contents

- [The image](#the-image)
- [The workspace, and what persists](#the-workspace-and-what-persists)
- [The desktop and SSH](#the-desktop-and-ssh)
- [The Cua driver](#the-cua-driver)
- [Sessions and control](#sessions-and-control)
- [Skills](#skills)
- [Workflows](#workflows)
- [Environment MCP servers](#environment-mcp-servers)
- [Permissions and limits](#permissions-and-limits)
- [Templates, versions, and updates](#templates-versions-and-updates)
- [The activity journal](#the-activity-journal)
- [Where things live on the host](#where-things-live-on-the-host)

## The image

`spec.image` in the template is the whole operating system: distribution,
interpreters, browsers, libraries. If a tool is not in the image, install it in
the container for this run, and expect it to be gone after a recreate. Tell the
user what belongs in the image if the environment will be used again.

agens may pull the image on first start. A start that fails with a pull error is
usually a missing login or an offline host, not something you can fix from inside.

## The workspace, and what persists

```
/workspace        ← durable, shared with the host
everything else   ← disposable
```

| Survives a stop | Survives a container recreate | Survives `envs_remove` |
|---|---|---|
| `/workspace` | `/workspace` | only with `--delete-persistent-storage` **off** |
| installed packages, `/tmp`, home dotfiles | ❌ |  |

Treat `/workspace` as the only filesystem you are allowed to depend on. Write
intermediate results there, name them so another agent can find them, and put a
short `notes/SUMMARY.md` before you stop.

Relative paths inside the environment resolve against the workspace. Absolute paths
outside it are refused unless the environment declares `filesystem: full`.

## The desktop and SSH

A desktop environment runs an X server (`DISPLAY=:1`), a VNC listener, and a browser
gateway on the container's viewer port (usually 6080). agens publishes it on
`127.0.0.1` only and gives you a `viewer` URL for the human to watch. The URL is a
person-facing link: do not try to scrape it, use the desktop tools instead.

When a desktop is enabled, **all GUI/desktop interaction must use `cua.*` only**.
Do not drive X through `shell.*` (`xdotool`, `wmctrl`, `scrot`, `import`,
`ffmpeg x11grab`), scrape or click the viewer, or use Playwright/Puppeteer for
visible browser interaction. `shell.*` still works in both headless and desktop
environments for commands, files, tests, and headless browser automation; it is
not a GUI path. SSH is independent of the desktop and CUA and works in both
modes.

If the image exposes SSH on port 2222, the person can open a real terminal into the
same container. Commands they run there reach you as collaboration activity.

An environment with `desktop: false` has no screen at all. Check `envs_inspect`
before attempting `cua.*` work there — the tools will not exist.

## The Cua driver

For desktop environments agens mounts its driver into the container and talks to it
over a local socket. This is what produces the `cua.*` tools: windows, clicks,
typing, scrolling, screenshots, and browser control. It is mounted read-only from
the host, so you cannot modify the driver from inside.

If a desktop call answers *"This environment has no Cua desktop driver."* the
environment is headless or the driver did not come up. Read
`references/troubleshooting.md`.

## Sessions and control

One environment has one container and one session id, stable across restarts:
`sess-<environment>`. The session tracks who is driving:

| State | Who can act |
|---|---|
| `ready` / `agent` | you, through `envs_call` |
| `user` | a person has taken control; your `envs_call` is refused |
| `collaborating` | both; the person's clicks, Enter presses, and terminal commands are reported to you |

While a person holds control, do not retry in a loop. Ask them to hand it back, or
wait for the state to change (`envs_status`). While collaborating, expect the screen
to change under you: screenshot immediately before every click, and re-screenshot
after anything that could have moved a window.

Two agents on one machine get the same session for the same environment. The last
one to act owns the context; be explicit about what you did, and stop the
environment when you are finished rather than leaving it ambiguous.

Idle sessions are stopped by themselves: shortly after an agent disconnects (a
grace of about 20 seconds), and on a longer timer (about 30 minutes) if nobody uses
them. Both keep `/workspace`. If your session is gone, `envs_attach` gets it back.

## Skills

Markdown instruction files that describe this environment's conventions. At start
you get their **headers** — path, title, first description line — not their bodies.
Read one with `envs_skill_read` by its name when the task touches its subject.

A skill may be bundled in the template, downloaded from a URL (verified by
`sha256`), or installed from a skill package. agens re-verifies every skill file
before each start and repairs missing or drifted ones. If you see a skill header
that clearly matters and the body will not load, say so instead of guessing the
convention.

## Workflows

Longer procedures, stored as bundles: a folder with a **main** file plus secondary
files, or a single file. When you attach, agens gives you the full main text and the
titles of the secondary files. Fetch a secondary file only when the step you are on
needs it (`envs_workflow_read` by workflow name).

Follow a workflow over your own habits: it encodes what the environment's author
expects — where files go, how to name them, what to check before finishing. If a
step is impossible, note it in your summary rather than silently skipping it.

## Environment MCP servers

A template can link host-side MCP servers to the environment. They run on the host,
never inside the container, and their tools appear as `mcp.<server>.<tool>` in
`envs_tools`.

- Only servers that are **enabled and configured** are exposed. If a server you
  expected is missing, it needs a credential or a sign-in; tell the user which one
  and let them configure it. Never invent a token.
- Servers linked to other environments are not available to you, even if the host
  has them configured.
- These are ordinary MCP tools: read their schemas from `envs_tools`, and treat a
  server that disappears mid-task as an environment problem, not a code problem.

## Permissions and limits

From `envs_inspect`:

| Field | What it means for you |
|---|---|
| `network: full` | internet access from inside |
| `network: none` | no outbound calls; do not try to `pip install` from the network |
| `filesystem: workspace` | only `/workspace` is reachable |
| `filesystem: full` | host paths the engine shares are reachable — handle with care |
| `clipboard` | whether desktop clipboard sharing is expected |
| `cpus`, `memory`, `pids`, `shm` | hard container limits; a build that needs more will be killed, not slowed |

A command that gets killed without a message usually hit `memory` or `pids`. Split
the work, or say what the environment needs.

## Templates, versions, and updates

Each installed environment remembers its source: a Git repository, a folder, a
`.agens` template file, an archive, or an image. agens compares the installed copy
with that source when the app starts, when an environment starts, and on demand.

- `Update available` means template files, skills, workflows, MCP links, or container
  settings differ from the source.
- Applying an update replaces those things and recreates the container when needed.
  It never touches `/workspace` or credentials.
- MCP servers the new template dropped are unlinked **from this environment only**.
- If you are mid-task when an update is needed, finish or checkpoint first: a
  recreate resets everything outside the workspace.

Version numbers matter: an environment whose `metadata.version` never changes makes
update checks meaningless. Mention it if you notice a template that never bumps.

## The activity journal

Every environment keeps an append-only record of what happened to it: installs,
starts and stops, container recreates, image pulls, agent connects and disconnects,
every tool call with its arguments and response, skill and workflow reads, MCP
configuration, collaboration start and end, shared terminal commands and desktop
actions, and agent messages.

The person can watch it live (`agens logs <environment> --follow`) or in the
desktop app's Activity page. Write for that reader: make your `task` note in
`envs_start` truthful and specific, because it is the first line of the story.

## Where things live on the host

```
~/.agens/
  catalog.json                 installed environments and their sources
  sessions.json                session records: state, control, collaboration, messages
  mcps.json                    host-side MCP servers and their credentials
  envs/<name>/                 template files as installed
    skills/, workflows/, assets/, Dockerfile, environment.agens
    workspace/                 ← the durable /workspace of the container
  logs/activity/<name>.jsonl   the activity journal
  cache/                       runtime bundle and update caches
```

`AGENS_HOME` relocates all of it. Never edit `mcps.json` or `sessions.json` by hand
from inside an environment; they are host files and belong to the user.
