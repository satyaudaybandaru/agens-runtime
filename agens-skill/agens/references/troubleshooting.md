# Troubleshooting

Match the message you got, then do the fix. Quoted strings are exactly what agens
returns.

## Contents

- [Three checks first](#three-checks-first)
- [Startup failures](#startup-failures)
- [Tool call failures](#tool-call-failures)
- [Desktop and screenshot problems](#desktop-and-screenshot-problems)
- [MCP server problems](#mcp-server-problems)
- [Skills and workflows](#skills-and-workflows)
- [Session and control problems](#session-and-control-problems)
- [Resource and timeout problems](#resource-and-timeout-problems)
- [Host-side problems](#host-side-problems)
- [What to report instead of retrying](#what-to-report-instead-of-retrying)

## Three checks first

```
envs_status()            is the session there, and what state is it in
envs_tools({ sessionId }) did the tool surface change
envs_logs({ sessionId, tail: 100 }) what did the container say
```

From a host shell the same three: `agens status`, `agens doctor`,
`agens logs <env> --container`.

Do not repeat a failing call hoping it will work. agens records every attempt in
the activity journal, so a retry loop is visible to the person watching and tells
them nothing new.

## Startup failures

| Message | Means | Do |
|---|---|---|
| `Environment "<x>" is not installed. Run \`agens install <x>\` first.` | wrong or uninstalled name | `envs_list` for the real names, or `envs_install` |
| `Unknown environment "<source>". Pass a directory, an archive, a Docker image, or a registry name.` | an install source nothing recognizes | give a registry name, a folder holding `environment.agens`, a `.agens` file, an image reference, or a GitHub URL with `remote: true` |
| `Image <img> is not present and --no-pull was set` | the image is not local and pulling was disabled | start without `--no-pull`, or ask the user to pull/load the image |
| `Could not pull <image>: …` | registry unreachable, private, or needs login | report the image and the registry error; only the user can log the engine in |
| `Could not build <tag>: …` | a locally built image failed | report the build output; the Dockerfile belongs to the environment's author |
| `Could not start <container>: …` | the engine refused the run (name clash, missing capability, bad flag) | read the tail of the message; `docker rm -f <container>` then start again is safe — the workspace survives |
| `Container <c> uses <img>, but the environment now wants <img2>. Run \`agens remove <name>\` and start again. Persistent storage is kept by default.` | the environment was updated underneath an old container | ask the user to remove and start again, or do it if they have said you may recreate environments |
| `Health check failed: …` | the container came up but the readiness command failed | read the reported stderr; usually a missing package or path in the image |
| `Required skills could not be prepared for <name>:` | a skill file is missing and cannot be fetched | report which skill and why; do not start around it |
| `No container runtime found.` | Docker/Podman missing or not running | host problem — the user must start the engine |

## Tool call failures

| Message | Means | Do |
|---|---|---|
| `Unknown tool: <tool>. Call envs_tools to see the active environment's tools.` | the name or namespace is wrong | `envs_tools`, then use a name verbatim. Prefixes matter: `cua.`, `shell.`, `mcp.<server>.` |
| `Invalid MCP tool name: <tool>` | `mcp.` prefix without a matching linked server | list tools; the server may be unconfigured or belong to another environment |
| `Unknown tool: <name>` (from agens's own server) | not one of agens's 21 tools | check the spelling against `references/mcp-tools.md` |
| `No session for "<id>".` | the session was removed, or you used an environment name where a `sessionId` was required | `envs_status()` to see live ids, then `envs_attach({ env })` |
| A result marked `isError` with a driver message | the tool ran and the environment refused or failed | read the text; it is usually about the app inside, not about agens |
| `This environment has no desktop server` | a desktop tool ran against a headless environment | work through `shell.*`, or pick an environment with `desktop: true` |

## Desktop and screenshot problems

- **`viewer: unavailable (use envs_screenshot)`** in the start briefing: no viewer
  port is published. Use `envs_screenshot`; do not go looking for a URL.
- **Blank or black screenshot**: the desktop may still be starting. Wait a few
  seconds and re-screenshot before concluding anything is broken.
- **`This environment has no Cua desktop driver.`** and
  **`This environment has no desktop screenshot capability.`**: the environment is
  headless, its image lacks the desktop stack, or the driver never came up. Confirm
  with `envs_inspect` (`desktop`) and `envs_logs`.
- **Old-looking screen**: the feed lags the real desktop. Screenshot again rather
  than trusting the last frame.
- **`This existing container has no viewer port; run \`docker rm -f <c>\` and start
  again to enable the live desktop.`**: the container predates the viewer setting.
  Ask the user to recreate it, or do so if that is within what they approved.
- **Clicks land somewhere else**: you are using coordinates from a stale frame, or
  the person is moving the pointer. Re-screenshot, then act once and re-check.

## MCP server problems

| Message | Means | Do |
|---|---|---|
| `MCP server "<name>" is not available. Needs configuration: <KEYS>` | linked but unconfigured | tell the user which keys. They run `agens mcp configure <name> --env KEY=***` or use Settings → MCP servers. Never supply a value yourself |
| `MCP server "<name>" is not available. MCP server is disabled` | deliberately off | ask before assuming you may enable it |
| `MCP server "<name>" is linked but no longer exists in settings.` | removed globally | report it; the template's link is stale |
| A server's tools never appeared | it failed to start; the reason is in `envs_tools`' error map | report the exact error text — usually a missing binary on the host or a package `npx` could not fetch |
| The server worked and now does not | the host process died or its dependency moved | `envs_tools` again; if it stays broken, hand the user the failure text |

## Skills and workflows

- **`Skill file is missing and the template has no source`**: the template names a
  file that neither ships nor downloads. Report the path; do not invent content for
  it.
- **Skill body will not read** (`No skill file: <path>`): take the path from
  `envs_skills` — headers are authoritative, your memory of the layout is not.
- **A workflow mentions a file that does not exist**: list with `envs_workflows`
  and continue with what is there, noting the gap in your summary.

## Session and control problems

- **`A person has taken control of this environment, so this call was not
  performed. Wait until they hand it back, then take a fresh screenshot before
  acting.`** Not an error to fight. Ask, wait, then re-screenshot.
- **`Collaboration is not active. Start collaboration before using the desktop.`**
  (when you send input through the human-facing path) only a person can start
  collaboration; keep working with `envs_call`.
- **`Collaboration is not active, so the message was not sent. Call
  send_quickandshort_message only while a person is collaborating on an
  environment.`** Put the message in your normal reply instead.
- **Session vanished between calls**: idle stop or an agent disconnect.
  `envs_attach({ env })` returns the same briefing; `/workspace` still has your
  files. Read your own summary before redoing work.
- **Two agents, one environment**: same container, one control holder. Say what you
  are doing in the workspace, and stop the environment when finished.

## Resource and timeout problems

- **A command killed with no message**: usually `memory` or `pids`. Compare against
  the limits in `envs_inspect`, then narrow the work (fewer rows, smaller batch,
  fewer parallel jobs).
- **A result whose first line ends with `(timed out)`** — `exit code: … (timed out)`:
  the command hit `shell.exec`'s timeout. The default is 120000 ms and the ceiling
  is 1800000 ms (30 minutes). Raise `timeoutMs` within that limit for a bounded
  command; for training, a service, or anything longer, use `shell.process_start`
  and read it with `shell.process_logs` as in `references/patterns.md`.
- **Browser crashes, shared-memory errors**: the image needs a larger `shm`. Report
  the value you need; do not try to change container limits from inside.
- **Disk full or writes fail oddly**: `agens doctor` reports free space in the
  agens home. Clean up inside `/workspace` if you generated large artifacts, and say
  what you removed.

## Host-side problems

| Symptom | Cause | Fix for the user |
|---|---|---|
| `No container runtime found` | Docker/Podman not running | start the engine, or set `AGENS_DOCKER=podman` |
| `permission denied` on the Docker socket | user not in the `docker` group | add them and restart the session |
| `agens` not found from the agent | client PATH differs from the terminal's | use `node` plus the absolute `bin/agens.mjs` path in the MCP config |
| Bind mount fails or files are read-only | host directory not shared with the engine (macOS/Windows) | share the user home in the engine settings |
| SELinux denies the mount (Fedora/RHEL) | label enforcement | the template adds `--security-opt label=disable` in `container.extraArgs` |
| Empty live view but tools work | the image has no X/VNC stack | the environment needs a desktop image; work headless |
| Agent sees no environments | different `AGENS_HOME` between CLI and MCP server | set the same `AGENS_HOME` in the client's server config |

## What to report instead of retrying

Anything that belongs to the environment's author or the person, not to you:

- a missing package the image should carry, with the install command you had to run
- an MCP server that needs configuration, with its exact key names
- a resource limit you hit, with the number you need
- a stale template version or a broken skill path
- a permission (`network: none`, `filesystem: workspace`) that blocked the requested
  approach, and what you did instead

That kind of report makes the next run cheaper. A silent workaround makes the
environment quietly worse.
