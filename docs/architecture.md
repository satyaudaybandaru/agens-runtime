# How agens works

agens is an environment broker and project steward. It does not run the model.
It gives an agent a stable MCP surface, a sandboxed environment, and a
agens-owned project state machine.

This document explains the runtime and how a template maps onto it. For
authoring, read [`MANUAL.md`](MANUAL.md). For the complete reference template,
read [`reference/`](reference/index.md).

---

## 1. Three planes

```text
CONTROL PLANE        agens CLI / UI / MCP
                     catalog, install, sessions, review, delivery
                              |
RUNTIME PLANE        Docker (Podman optional)
                     environment container + project container
                              |
PROJECT PLANE        template workflows -> stages -> deliverables
                     questions -> review -> final pack
```

The control plane never gives the agent a Docker socket. The runtime plane never
gives it another project. The project plane never lets it write a future stage or
a locked previous stage.

---

## 2. Template to environment to project

```text
template folder
  environment.agens
  skills/
  workflows/
       |
       | install
       v
installed environment
  ~/Documents/agens/envs/<name>/
  image + manifest + skills + workflows
       |
       | start with a project name
       v
project
  ~/Documents/agens/projects/<env>/<project>/
  WORKFLOW-MAIN.md
  stages/<id>/{deliverables,artifacts,logs}
  workflows/
```

A template is a description. An environment is an installed copy plus a
container. A project is one task inside that environment.

---

## 3. Install and session lifecycle

```text
install
  resolve template -> copy package -> prepare skills -> build or pull image
  -> create stopped container -> health-check when started

start
  prepare volume/bind -> start environment container
  -> start Cua if configured -> health check
  -> if project: scaffold/load project -> start project container
  -> serve context

stop
  stop project container -> stop environment container
  -> keep workspace and project state

remove
  stop -> remove containers -> optionally delete volume/project data
```

The environment container is for the desktop, CUA, and environment-level MCP.
The project container is where the agent's shell and file tools run when a
project is bound. It has no desktop and only allowlisted project/state mounts;
it never gets arbitrary host paths or another project.

---

## 4. Project architecture

```text
project host directory
  WORKFLOW-MAIN.md
  shared/                 writable; tools, caches, durable datasets
  project/                writable; project.yaml and working files
  workflows/
    stages/<current>/STAGE.md
    shared/...
  stages/
    01-plan/
      deliverables/     current: rw; previous: ro; future: masked
      artifacts/
      logs/
    02-build/
    99-final/
```

Authoritative state is outside the project:

```text
<agens-home>/projects/<env>/.state/<project>/
  project.json          stage, review, budget, restricted resources
  snapshots/            deliverables at completion
  runs/                 protocol-aware run records
  context.jsonl         what context was served
  iterations/           loop archives: <loop>/<loop>-iter<N>/{iteration.json,prev_iter_files,stages/<id>/stage-state.json}
  locked/               future-stage ACCESS.md masks
  visible/              read-only mount targets and main workflow copy
  masks/                OS path masks
```

The agent sees the project, never the state.

---

## 5. Mount architecture

The project root is **never mounted whole**.

```text
/workspace                         visible/ (read-only)
  WORKFLOW-MAIN.md                 read-only
  stages/<current>/deliverables    read-write
  stages/<current>/artifacts       read-write
  stages/<current>/logs            read-write
  stages/<previous>/deliverables   read-only
  stages/<previous>/artifacts      read-only
  stages/<previous>/logs           read-only
  stages/<future>/                 masked: ACCESS.md only
  workflows/stages/<current>/      read-only
  workflows/shared/                read-only
  assets/                          read-only environment assets
  shared/                          read-write persistent host mount
  project/                         read-write persistent host mount
```

The project container sets `HOME` to
`stages/<current>/artifacts/.home`, `XDG_CACHE_HOME` to
`/workspace/shared/cache`, and `TMPDIR` to `/workspace/shared/tmp`. Tools such
as `uv`, Hugging Face, and PyTorch therefore write to a writable path that
survives stage transitions. `/tmp` is ephemeral and is never the durable cache.

`shell.process_start` writes job state under
`stages/<current>/logs/.agens-processes` in staged projects. `shell.watch`
resolves relative paths from the current stage workdir.

At the final stage, previous stages expose only `deliverables/`. A stage key
adds read-write mounts for that stage’s three folders, but **never** mounts the
previous workflow.

OS masks are added when `allowRoot` is off:

```text
/root, /home, /mnt, /media, /srv, /opt,
/etc/ssh, /etc/sudoers, /etc/sudoers.d,
/etc/ssl/private, /etc/shadow, /etc/gshadow
```

They are read-only empty mounts. The toolchain stays available.

---

## 6. State ownership

| State | Owner | Notes |
|---|---|---|
| Manifest, skills, workflows | Template | Installed copy is read-only in spirit. |
| Container, image, mount | agens | Recreated on stage change. |
| Stage status | agens | The agent cannot mark a stage done. |
| Review state/answers | agens | `STAGE-QA.md` is generated. |
| Deliverables | Agent | agens verifies presence and structure. |
| Questions | Template | Fixed; agens parses them. |
| Validators | Template | Executed by `project.verify`; stage completion requires the report. |
| Run records | agens | Agent supplies measurements/protocol. |
| Final pack | agens | Copied, hashed, delivered. |

The agent owns the work and the evidence it produces. agens owns the
transitions, the review gate, and the hand-off.

---

## 7. Tool routing

```text
envs_call(sessionId, tool, arguments)
  |
  +-- project.* / stage.* / answer_stage_questions / run.*
  |      -> project state, review, runs
  |
  +-- shell.* / file tools
  |      -> project container, project root /workspace
  |
  +-- cua.*
  |      -> environment container, desktop
  |
  +-- mcp.<server>.*
         -> environment-level MCP server
```

For a desktop environment, GUI work routes through `cua.*` only. `shell.*` works
in both headless and desktop environments for commands and files; it is not a GUI
automation path. Do not use `xdotool`, `wmctrl`, viewer scraping, or visible
Playwright/Puppeteer as a substitute for CUA. SSH is independent of the desktop
and CUA and remains available in both modes.

In staged mode, file tools run through the project container mounts, not the host
project path. That is what makes previous/future stage access real rather than a
string check. `envs_copy` is disabled for staged projects.

---

## 7.1 Remote GPU execution

```text
agent gpu.* tool
  -> GpuManager
     -> GpuRegistry (durable instances, events, idempotency)
     -> GpuServiceClient
        -> stateless provider gateway (Unix socket, bearer token)
           -> VastProvider -> Vast.ai REST
     -> SshManager (persistent ed25519 key, pinned host key)
        -> remote workspace root, package bootstrap, runner, sync
```

`GpuManager` owns budgets, the idle deadline, reconciliation, and the internal
GPU id. The gateway owns only the provider credential and request shapes; it has
no lifecycle state. `GpuRegistry` is the source of truth. `SshManager` never
exposes the private key or connection details to the agent.

`cloud-gpu.monolithic` controls local installation: `true` installs the remote
package set locally too; `false` installs only `packages.local` plus
`packages.shared` locally and `packages.remote` plus `packages.shared` on the
instance. The remote bootstrap runs once per instance and is marker-cached.

## 8. Context flow

```text
envs_start / envs_attach
  -> main workflow (always)
  -> current stage workflow
  -> stage list + deliverable checklist
  -> future-stage lock message

stage transition / approval
  -> new current stage workflow
  -> main workflow remains
  -> previous stage workflow is no longer served
  -> loop banner if the stage is a loop end

loop gate
  -> banner: loops, conditions, iteration, choices
  -> archived iteration range and visibility notice

stage key
  -> no previous workflow reload
  -> list available files/folders
  -> current stage context stays unchanged

project.status
  -> compact by default
  -> context: true returns the active pack

project.notes
  -> reads/updates PROCESS.md and NEXT.md
  -> agens appends stage, loop, review, and delivery events
  -> disclosed env vars + descriptions; non-disclosure omitted
```

MCP cannot erase what the model already saw. agens controls what it serves, keeps
the pack stage-scoped, and records what it served. Native agents can add hard
context isolation later.

---

## 9. Review state machine

```text
active
  -> stage.complete
      -> deliverables_missing
      -> questions_pending
          -> answer_stage_questions
              -> user_review
                  -> approved   -> promote + lock
                  -> interrupted -> same stage; work preserved
                  -> rejected    -> same stage; exact message
                  -> talking     -> conversation; no promotion
```

Loop gate:

```text
end stage approved
  -> active loops end here?
      -> no  -> promote
      -> yes -> snapshot + keep currentStage at end stage
                -> show banner with conditions
                -> loop_over  -> archive iteration, reset range, increment
                -> loop_exit  -> close loop; promote if no loops remain
                -> create_loop -> add a bounded loop
```

`loop_over` copies the stage range and the three iteration files before it
clears anything. The archive is append-only. `previous_iter_data` and
`loop_files` expose only the latest two archived iterations.

- `STAGE-QA.md` is written when answers are submitted.
- The reviewer sees the questions, answers, and deliverables.
- Interrupt freezes promotion only; the container and background processes keep
  running.
- After interrupt/reject, `stage.complete` re-verifies and asks again; approval
  is still required.
- Final approval triggers delivery.

Reviewer actions are UI/CLI/TUI only. They are not worker MCP tools.

---

## 10. Runs, verification, and delivery

```text
run.start -> provenance envelope
run.record -> protocol + value + split/unit/task
run.finish -> completed, exit code, measurements or no-measurement reason
run.fail -> failed + error
run.not_run -> reason + claim it would have supported
```

`project.verify` runs template validators:

```yaml
verify:
  - file: reports/results.json
  - hash: data/manifest.sha256
  - command: ["python", "scripts/check_evidence.py"]
```

It writes `VERIFY.json`; stage completion requires a passing report when
validators exist. `project.budget.diskFreeGb` is checked there.

Final delivery:

```text
<destination>/
  stages/<id>/...
  final/...
  STAGE-QA.md (per stage, inside its deliverables/ and the pack)
  delivery.json
  provenance.json
  VERIFY.json (where present)
```

Delivery is timestamped instead of overwritten. The default is
`~/Desktop/<project>-delivery`.

---

## 11. Security boundaries

```text
agent
  | MCP
  v
agens
  | Docker/Podman
  v
project container
  - only allowlisted mounts
  - no other projects
  - no host files
  - no agens state
  - OS masks when allowRoot is off
  - system installs blocked without allowRoot
```

The environment container is separate and is used for the desktop/CUA. The
project container is the shell/file boundary. Root inside the project container
still cannot see other projects or the host.

---

## 12. Legacy and staged templates

- A template without a `stages:` main file is **legacy**: one workspace, no
  project review.
- A template with a staged workflow is **project mode**: project name required,
  stage folders, questions, review, keys, delivery.
- Existing skills, MCP links, images, and commands are unchanged.
- The staged example is
  [`reference/`](reference/index.md).

---

## 13. Failure and repair

| Failure | Behavior |
|---|---|
| Deliverables missing | `stage.complete` returns the exact list; no promotion. |
| Questions unanswered | Stage stays `questions_pending`. |
| User interrupts | Stage stays active; files/processes continue; agent notified. |
| Answers rejected | Exact message; agent revises and completes again. |
| Validators fail | `VERIFY.json` records the failure; stage blocked. |
| Previous deliverables changed | Key release returns `file:line` warnings; no automatic downstream invalidation. |
| Project state missing | Start refuses a folder without state; choose another project or restore state. |
| Project folder missing | Start reports the missing root; state is not silently recreated. |
| Container mount stale | Stage transitions recreate the project container; state is authoritative. |

---

## 14. Docker and Podman

Docker is the default. Podman is an optional compatible runtime. The project
mount plan uses only bind mounts, read-only flags, and standard container flags.
The Podman test is skip-aware; this environment only has Docker.

---

## 15. What is intentionally not in the core

- Dataset license rules.
- Optimizer/learning-rate checks.
- mAP/F1/accuracy definitions.
- ONNX/export-specific parity.
- Model-family preferences.
- A single mandatory evaluator.
- Auto-approval.

Those belong in template workflows, validators, or reviewer policy. The core
provides generic state, mounts, review, runs, provenance, and delivery.
