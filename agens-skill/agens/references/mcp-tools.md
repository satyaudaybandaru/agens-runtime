# agens MCP tools

Twenty-one tools, one MCP server named `agens`. Every tool takes a strict object
(`additionalProperties: false`) — an unexpected key is a call error, not a warning.

Refer to tools by their fully qualified name when your client needs a server
prefix: `agens:envs_start`.

## Contents

- [Discover what exists](#discover-what-exists)
- [Get a computer](#get-a-computer)
- [Read the environment's own instructions](#read-the-environments-own-instructions)
- [Act inside it](#act-inside-it)
- [Remote GPU](#remote-gpu)
- [Talk to the person](#talk-to-the-person)
- [Arguments you can reuse](#arguments-you-can-reuse)
- [What a good call sequence looks like](#what-a-good-call-sequence-looks-like)

## Discover what exists

| Tool | When to use | Takes |
|---|---|---|
| `envs_list` | First call of any task that may need a computer. Lists installed environments plus registry ones, with what each is for. | `query` (text filter over name, tags, tools, use cases), `installedOnly` (boolean) |
| `envs_search` | Nothing installed fits, and you want to know whether the registry has something that does. | `query` |
| `envs_inspect` | Before `envs_start`, to check desktop, image, resources, tools, skills, workflows, linked MCP servers, and permissions. | `env` **(required)** |
| `envs_status` | After a failure or a reconnect: the state of one session, or a list of all sessions, including who holds control and whether someone is collaborating. | `sessionId` or `env` (neither = all sessions) |
| `envs_help` | You need agens's own contract for staged projects, review, runs, or shell quoting. It is authoritative; use it instead of guessing how `project.*` or `stage.*` work. | `topic` (optional: `project`, `stages`, `review`, `runs`, `shell`) |

## Get a computer

| Tool | When to use | Takes |
|---|---|---|
| `envs_start` | You have chosen an environment and need it running. Idempotent: an already-running environment is reused. Returns the briefing with a `sessionId`, workspace, viewer URL, skill headers, workflow main text, and ready MCP servers. | `env` **(required)**, `task` (short description of what you will do; recorded on the session), `project` **(required for a staged environment on the first call; no implicit project)**, `projectTitle` (optional display title) |
| `envs_attach` | Reconnecting after your session was dropped, or joining an environment a person already started. Starts it if it stopped. Same briefing as `envs_start`. | `env` **(required)**, `project` (needed for a staged environment when the session is not already bound) |
| `envs_stop` | Your work is done. Stops the container. The persistent workspace is **always** kept. | `sessionId` **(required)**, `keepVolume` (deprecated, ignored — do not pass it) |
| `envs_install` | The right environment exists as a template, repo, archive, or image but is not installed yet. | `source` **(required)**: registry name, folder, `.agens` file, archive, image reference, or GitHub URL; `name` (install under a different slug), `remote` (treat `source` as a GitHub repo), `template` (which `.agens` inside it), `ref` (branch, tag, or commit) |
| `envs_remove` | Only when the user asks you to delete an environment. Stops the container first; storage survives unless you say otherwise. **The image is deleted too unless you pass `keepImage: true`** — that breaks any other environment or rebuild sharing it, and a locally built image cannot be downloaded back. Default to `keepImage: true`. | `env` **(required)**, `keepImage` (**default false — the image is removed**), `deletePersistentStorage` (**destroys the workspace — never pass it on your own judgement**), `keepVolume` (deprecated) |

## Read the environment's own instructions

Skills and workflows are local knowledge: they tell you how *this* environment
wants work done. Headers and the main workflow text already arrived at
`envs_start` — open a file only when the task actually needs it.

| Tool | When to use | Takes |
|---|---|---|
| `envs_skills` | You need the skill names and headers again (no bodies, no paths). | `sessionId` or `env` |
| `envs_skill_read` | A specific skill governs what you are about to do. | `name` **(required)** plus `sessionId` or `env` |
| `envs_workflows` | You need the workflow names and their secondary-file list again. | `sessionId` or `env` |
| `envs_workflow_read` | The main workflow points at a secondary file, or a step needs detail from one. For a staged project, the active stage is served by `project.status`; read the mounted current-stage workflow under `/workspace/workflows` with `shell.read_file` instead. | `workflow` **(required; not `name`)**, optional `file`, plus `sessionId` or `env` |
| `envs_copy` | A file or folder must move between the host and the workspace, in either direction. Disabled for staged projects; use `project.deliver` for the final pack or the project host folder for review artifacts. | `direction` (`import` or `export`), `source`, `target`, optional `overwrite`, plus `sessionId` or `env` |

## Act inside it

| Tool | When to use | Takes |
|---|---|---|
| `envs_tools` | Before the first `envs_call` in a session, and again after any "unknown tool" error. Names are namespaced: `cua.*`, `shell.*`, `mcp.<server>.*`. | `sessionId` **(required)** |
| `envs_call` | Everything you want to happen inside the environment: run a command, read or write a file, click, type, scroll, drive a browser, or use the environment's MCP tools. | `sessionId` **(required)**, `tool` **(required)** (exact namespaced name from `envs_tools`), `arguments` (object matching that tool's schema; `input` is an alias; never use `args`) |
| `envs_screenshot` | Any time you need to see the screen: at the start of desktop work, and after anything that may have changed it. Shorthand for `envs_call` with `cua.screenshot`. | `sessionId` **(required)** |
| `envs_logs` | Something failed to start or died: read the container's own stdout/stderr tail. | `sessionId` **(required)**, `tail` (1–2000, default 200) |

The three core shell tools, present in every environment:

| Tool name | What it does | Arguments |
|---|---|---|
| `shell.exec` | Runs a command in the container. Returns exit code, stdout, stderr. Each call starts in the default workspace/workdir; a `cd` from a previous call does not persist. | `command` **(required)**, `workdir`, `root`, `timeoutMs` (1000–1800000; default 120000) |
| `shell.read_file` | Reads a UTF-8 file. Relative paths resolve against the workspace unless the environment has `filesystem: full`. | `path` **(required)** |
| `shell.write_file` | Writes a UTF-8 file and creates parent directories. Use it for long scripts instead of embedding them in a Code Mode template literal. | `path` **(required)**, `content` **(required)**, optional `mode`, `overwrite`, `append`, `expectedSha256` |

Desktop tools (`cua.*`) vary by image and driver version — always take the names
from `envs_tools`, never from memory.

### Staged projects

A staged environment also exposes `project.*`, `stage.*`, and `run.*` tools. They
are not in the MCP server's outer tool list; call them through `envs_call` exactly
like `shell.*`. Read `envs_help` for the full contract before using them.

| Tool | What it is for |
|---|---|
| `project.status` | The active project, current stage, deliverable checklist, and held keys. Pass `context: true` to re-read the active project/stage workflow after context loss. |
| `project.notes` | Read or append `PROCESS.md` / `NEXT.md`; `set_next` replaces the next-action note. Record decisions, evidence paths, and blockers as you go. |
| `project.verify` | Run the stage's declarative validators and write `VERIFY.json` when the stage declares them. |
| `stage.complete` | Ask agens to verify the current stage's deliverables. It returns the stage questions; it does not promote until they are answered and reviewer-approved. |
| `answer_stage_questions` | Submit the fixed question answers during stage evaluation, after `stage.complete` passes. Not a general chat tool. |
| `project.copy_deliverable` | Copy a previous-stage deliverable into the current stage without a stage key. |
| `stage.key_request` / `stage.key_release` | Temporarily unlock a completed previous stage, or release its key when done. |
| `loop_over` | Continue the active loop from its end stage. Requires the iteration files the loop declares. |
| `run.start` / `run.record` / `run.finish` | Record measurements with an explicit protocol. agens never merges different protocols. |
| `run.fail` / `run.not_run` / `run.list` | Record a failed run, a planned run that was not executed, or list recorded runs. |
| `project.deliver` | Copy every stage's deliverables and the final deliverables to the configured host folder. |

The project root is not mounted whole. Only the current stage, the workflow files
agens exposes, and the allowlisted files are visible; use `project.status` and the
stage workflow rather than assuming a previous stage's directory is readable.

## Remote GPU

GPU tools exist only when the environment enables `cloud-gpu`. They are environment
tools, so call them through `envs_call`. Read `gpu.describe` before writing a remote
entrypoint: it defines the image, Python, packages, setup steps, environment-variable
names, remote root, and budget.

| Tool | When to use | Takes |
|---|---|---|
| `gpu.offers` | Before `gpu.provision` when hardware class or price matters. | `gpuName`, `maxHourlyPrice`, `limit` |
| `gpu.provision` | You need a remote GPU. Returns as soon as the provider accepts the request; it does not wait for readiness. Billing starts now and continues until `gpu.terminate` or the idle watchdog releases it. | `offerId` (from `gpu.offers`), `gpuName`, `image`, `diskGb`, `force` |
| `gpu.status` | Follow provisioning through `requested → waiting → ssh → bootstrap → runner → ready`, and check readiness, cost, budget, and idle countdown. Do not sync, start a job, or expect logs before `provisionState` is `ready`. | `instanceId` (omit for the active instance) |
| `gpu.describe` | Before writing the remote entrypoint: paths, image, packages, setup, environment variables, budget. | none |
| `gpu.list` | See the instances this environment owns; `refresh: true` asks the provider. | `refresh` |
| `gpu.sync` | Push the project when you need an explicit sync outside a job. Incremental; data and checkpoints are excluded unless `includeData: true`. It is a synchronous transfer with a fixed two-minute SSH timeout, so it is not a way to upload a large dataset — fetch or generate data on the remote instead. Use `dryRun` first to see the payload. | `includeData`, `dryRun` |
| `gpu.files` | List files in the live remote workspace (not a job snapshot) before starting a job; confirm the entrypoint is present. | `path` (optional subdirectory) |
| `gpu.job.start` | Sync, snapshot, and run an entrypoint through the persistent runner. One workspace has one active job; check `gpu.job.status` and cancel or wait before starting another. The job runs inside its snapshot working directory, not at the local project path: use relative paths so outputs stay in the snapshot. | `entrypoint` **(required, relative)**, `argv`, `includeData`, `maxRuntimeMinutes` |
| `gpu.job.status` | Read one job or the active job; reconciles the runner with the registry. | `jobId` (omit for the active/most recent job) |
| `gpu.job.logs` | Read stdout/stderr while the instance is running. Fetch logs before `gpu.terminate`; after the instance stops they are no longer reachable. | `jobId`, `stream`, `tail` (`0` = full log) |
| `gpu.job.cancel` | Stop the job's process group; the instance stays up for another job. | `jobId` |
| `gpu.fetch` | Download exact files from an immutable job snapshot into the local project (`artifacts/gpu/<jobId>` by default). Paths are relative to the job snapshot and must name files that exist there. Runtime files written outside the snapshot are not fetchable; verify against the job logs or the script's output, not the live `gpu.files` listing. Fetch before `gpu.terminate`. | `jobId` **(required)**, `paths` **(required, relative files)**, `dest` |
| `gpu.terminate` | Release one instance or all instances. Before release, agens copies only remote files whose SHA-256 is not already local; `.agensignore` / `.ignore` in the project root excludes paths. Job metadata and logs stay in the registry. | `instanceId`, `all`, `archive` (default true) |

A remote job does not share the local container's paths. Its working directory is
a snapshot of the synced workspace, so `data/...`, `runs/...`, and
`artifacts/...` are relative to that snapshot. An absolute path such as
`/workspace/project/...` points outside the snapshot and its outputs cannot be
fetched.


## Talk to the person

| Tool | When to use | Takes |
|---|---|---|
| `send_quickandshort_message` | **Only while a person is collaborating** (visible in `envs_status`). Puts a short message in their notification bell and as a popup on whatever screen they are looking at. Use it before doing something they would not expect — a long install, a destructive step, a handoff. Outside collaboration it returns an error and sends nothing. | `message` **(required)**, `sessionId` (needed only when several environments are being collaborated on) |
| `agens_inbox` | Read or acknowledge agens notifications: GPU idle warnings, job completion, budget warnings, provider failures. Notifications are also prepended to other tool results, so this is mainly for an explicit read or acknowledgement. | `sessionId`, `action` (`read`, `ack`, `clear`), `ids`, `unreadOnly` |

## Arguments you can reuse

- **`sessionId`** — `sess-<environment>` is the stable id: `sess-web-research` for
  `web-research`. It does not change when a container restarts. Where a tool lists
  both `sessionId` and `env`, either works; pass `sessionId` once you have one.
- **`project`** — the project slug for a staged environment. It is stable for the
  project and appears in the briefing and `project.status`. The first `envs_start`
  or `envs_attach` must supply it; later calls reuse the bound project.
- **`workflow`** in workflow reads — the name from `envs_workflows`; the key is
  `workflow`, not `name`.
- **`path`** in skill and workflow reads — exactly as shown in the briefing or the
  listing (`skills/guide/SKILL.md`, `workflows/ship/MAIN.md`). No leading `/`.
- **`arguments`** in `envs_call` — an object, even when empty (`{}`), and only keys
  that tool's own schema declares. `input` is accepted as an alias, but `args` is
  not a key.

## What a good call sequence looks like

```
agens:envs_list({ query: "browser" })
agens:envs_inspect({ env: "web-research" })
agens:envs_start({ env: "web-research", task: "compare three pricing pages" })
agens:envs_tools({ sessionId: "sess-web-research" })
agens:envs_screenshot({ sessionId: "sess-web-research" })
agens:envs_call({ sessionId: "sess-web-research", tool: "shell.write_file",
                  arguments: { path: "notes/pricing.md", content: "# Pricing\n" } })
agens:envs_call({ sessionId: "sess-web-research", tool: "cua.click",
                  arguments: { x: 640, y: 300 } })
agens:envs_stop({ sessionId: "sess-web-research" })
```

Eight calls to do real work, one screenshot before touching the desktop, one file
write so the result survives, one stop at the end.
