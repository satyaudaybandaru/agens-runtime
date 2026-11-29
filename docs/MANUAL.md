# agens manual

This is the operating manual for agens: templates, environments, staged
projects, review, runs, verification, delivery, CLI, UI, MCP, and security.

The one-sentence model:

> A **template** describes an environment; agens installs it; a **project**
> gives one task a scoped home; **stages** turn that task into reviewable
> deliverables; **agens** owns the state and the hand-off.

---

## 1. The three layers

| Layer | What it is | Who owns it |
|---|---|---|
| **Template** | `environment.agens`, workflows, skills, assets | The template author |
| **Environment** | Installed template + image + container + workspace | agens |
| **Project** | One task inside an environment, with stage folders and review | agens + the agent + the reviewer |

A template is YAML, Markdown, and optional helper files. It can ship a
`Dockerfile`, which agens builds locally on first install using Docker's layer
cache. Without one, agens pulls the published image. Installing, building,
pulling, starting, and running happen on the user's machine.

---

## 2. Quick start

```sh
# author and validate the reference template
node scripts/check-template.mjs docs/reference

# install it
agens install docs/reference --name my-lab

# start a staged project
agens start my-lab --project my-project --project-title "My project"

# inspect the project
agens project status my-lab my-project

# review a pending stage
agens stage review my-lab my-project

# approve, interrupt, reject, or talk
agens stage approve my-lab my-project 01-plan
agens stage interrupt my-lab my-project 01-plan --message "Need more evidence"
agens stage reject-answers my-lab my-project 01-plan --message "Answers are too vague"
agens stage talk my-lab my-project 01-plan --message "Please explain the baseline"

# run records
agens run list my-lab my-project
agens run status my-lab my-project <run-id>

# loops and previous iterations
agens loop list my-lab my-project
agens loop status my-lab my-project
agens loop files my-lab my-project <loop-id> [iteration]
agens loop over my-lab my-project <loop-id>
agens loop exit my-lab my-project <loop-id>
agens previous my-lab my-project <loop-id> <iteration> <stage> --list

# final delivery
agens project deliver my-lab my-project
agens project open my-lab my-project
```

---

## 3. Template anatomy

```text
my-template/
  environment.agens
  .env
  README.md
  skills/
    my-guide/SKILL.md
  scripts/
    prepare.py
    tools/
      check_evidence.py
  workflows/
    project-lifecycle/
      MAIN.md
      project.yaml
      stages/
        01-plan/
          STAGE.md
          QUESTIONS.md
        02-build/
          STAGE.md
          QUESTIONS.md
        99-final/
          STAGE.md
          QUESTIONS.md
  assets/
    ... optional data/templates ...
```

### 3.1 Mandatory manifest fields

| Field | Why |
|---|---|
| `metadata.name` | Stable install key, container name, workspace key. |
| `metadata.version` | Updates and reproducibility. |
| `spec.image` | Published image that already contains the tools. |
| `spec.workflows` | At least one workflow. A staged workflow is required for project mode. |
| `spec.container.command` | Required unless the image keeps itself in the foreground. |

The checker hard-requires `spec.image`. `metadata.name` and `metadata.version`
are warnings for a local draft, but treat them as mandatory for anything you
publish: the name keys the install and workspace, and the version drives updates.

### 3.2 Mandatory staged-workflow fields

| Part | Rule |
|---|---|
| `stages` in `MAIN.md` frontmatter | Non-empty list. |
| `id`, `workflow` per stage | Unique id; workflow file must exist. `title` is optional. |
| `QUESTIONS.md` per stage | At least one `## Q...` question. |
| `deliverables` per stage | At least one path relative to `stages/<id>/deliverables/`. |
| One `final: true` | Must be the last stage. |

### 3.3 Optional manifest fields

| Field | Use |
|---|---|
| `metadata.title/description/useFor/publisher/license/icon/tags` | Discovery and presentation. |
| `spec.platform` | Multi-arch selection. |
| `spec.desktop` | Live desktop and viewer. |
| `spec.workspace.mode` | `volume`, `bind`, `ephemeral`, or `container`. |
| `spec.workspace.volume/hostPath` | Storage location override. |
| `spec.resources` | CPU, memory, PIDs, shared memory. |
| `spec.runtime` | CUA desktop driver. |
| `spec.env` | Container variables. Never secrets. |
| `spec.envFile` | Optional `.env` file with descriptions and disclosure policy. |
| `spec.scripts` | Template files/folders mounted read + execute (not writable) in the persistent session workspace and listed in the always-on agent context. |
| `spec.references` | Always-on references injected with the main workflow. |
| `spec.health` | Readiness command. |
| `spec.container.user/entrypoint/extraArgs` | Runtime identity and entrypoint. |
| `spec.permissions` | Network, filesystem, clipboard, devices. |
| `spec.mcp` | Host-side MCP servers. |
| `spec.skills` | Briefing files. |
| `spec.workflows` | One or more workflow bundles. |

`spec.envFile` points to an optional structured `.env` file relative to the
template:

```yaml
disclosure:
  DATASET_ROOT:
    value: /workspace/shared/datasets
    description: Download datasets here; this path survives stage changes.
nonDisclosure:
  PRIVATE_CACHE:
    value: /workspace/shared/private-cache
    description: Internal path; never mention it to the agent.
```

`disclosure` variables and descriptions are injected into the agent context with
the main workflow. `nonDisclosure` variables are injected into the container but
omitted from that context and from `envs_inspect`. Plain dotenv syntax is also
accepted with `# [disclosure]` / `# [non-disclosure]` sections and
`# @description` comments.

In a template, `spec.env` wins for a duplicate key. In an installed environment,
a non-empty value in the installed env file wins, so the UI **Upload env file**
action or `agens update-env` can override a manifest default; an empty
placeholder keeps the manifest value. The resolved environment is applied on
the next start, and a stopped container is recreated when it changed. See the
[Environment variables user guide](user/environment-variables.md) for examples
and the secrets policy.

### 3.4 Optional template scripts

`spec.scripts` mounts template files or folders into the persistent project
workspace as read + execute helpers and describes them in the always-on
agent context:

```yaml
scripts:
  - name: prepare-data
    location: scripts/prepare.py
    description: Prepare the dataset before training; run with python.
  - name: tools
    location: scripts/tools
    description: Helper scripts for evaluation and packaging.
```

The source location is relative to the template directory. It may be a file or a
folder. The scripts are readable and executable, but not writable; edit the template and
restart to change them. The same relative path is used under `/workspace` in both
staged and non-staged environments. The agent receives the name, container path,
and description for every stage.

### 3.5 Optional staged-workflow fields

```yaml
project:
  files: [project.yaml]          # copied into the writable project/ folder
  budget:
    wallMinutes: 240             # recorded
    diskFreeGb: 4                # enforced by project.verify
  restricted:
    - id: holdout
      description: Open once after the decision is frozen.
stages:
  - id: 02-build
    title: Build
    workflow: stages/02-build/STAGE.md
    questions: stages/02-build/QUESTIONS.md
    deliverables: [IMPLEMENTATION.md, EVIDENCE.md]
    verify:
      - file: stages/02-build/deliverables/EVIDENCE.md
      - hash: stages/02-build/deliverables/EVIDENCE.md
      - command: ["python", "scripts/check_evidence.py"]
loops:
  - id: dataset-to-eval
    title: Dataset search
    start: 02-build
    end: 04-evaluate
    maxIterations: 3
    conditions:
      - id: dataset-unfit
        text: The data audit fails.
        action: Return to dataset selection.
```

A loop is a bounded return path. `start` and `end` are stage ids, `start` must
be before `end`, and `end` cannot be the final stage. `maxIterations` defaults
to 3 and is capped at 10. Conditions are optional but recommended.

---

## 4. Environment manifest fields

The complete annotated dictionary is
[`docs/reference/environment.agens`](reference/index.md). The short
version:

- **Image** — published OCI image; pin a digest for reproducibility.
- **Desktop** — optional; `desktop: false` is the normal staged project.
- **Workspace** — `/workspace`; volume by default.
- **Resources** — CPU/memory/PID/shm limits.
- **Runtime** — CUA desktop driver when a live desktop is enabled.
- **GUI interaction** — when a desktop is enabled, all GUI work must use `cua.*`
  only. Do not drive X through `shell.*` (`xdotool`, `wmctrl`, `scrot`,
  `import`, `ffmpeg x11grab`), scrape or click the viewer, or use
  Playwright/Puppeteer for visible browser interaction.
- **Shell and SSH** — `shell.*` works in both headless and desktop
  environments for commands, files, tests, and headless browser automation; it
  is not a GUI path. SSH is independent of the desktop and CUA and works in both
  modes.
- **Env and envFile** — container variables, disclosure policy, descriptions.
- **Scripts** — template helpers mounted read + execute (not writable) in the persistent session workspace.
- **References** — always-on research and troubleshooting links.
- **Cloud GPU** — optional remote execution with budgets and packages.
- **Health** — the command agens waits for before reporting ready.
- **Container** — user, workdir, entrypoint, command, extra args.
- **Permissions** — network, filesystem, clipboard, devices.
- **Skills** — local files or hosted skill packages.
- **MCP** — host-side servers linked to this environment.
- **Workflows** — markdown procedures; one may be staged.

---

## 5. Staged workflow contract

### 5.1 Main file

```yaml
---
name: project-lifecycle
title: Staged project lifecycle
stages:
  - id: 01-plan
    title: Plan
    workflow: stages/01-plan/STAGE.md
    questions: stages/01-plan/QUESTIONS.md
    deliverables: [PLAN.md, REFERENCES.md]
  - id: 99-final
    title: Final
    workflow: stages/99-final/STAGE.md
    questions: stages/99-final/QUESTIONS.md
    final: true
    deliverables: [README.md, DELIVERY.md]
---
# Project lifecycle
```

### 5.2 Stage workflow

`STAGE.md` explains what to do and links the reference files. It should end with:

```markdown
## Stage questions

[Stage questions](QUESTIONS.md)
```

agens also accepts a `questions:` frontmatter field; the last Markdown link is
the fallback.

### 5.3 Questions file

```markdown
# Stage 01 — Stage completion questions

## Q1. What decision does this stage support?
Description: Why this matters and what the reviewer checks. Optional.

## Q2. Which evidence proves it?
```

Rules: at least one question; unique ids; non-empty text; optional description
on the next line.

### 5.4 Deliverables

- Paths are relative to `stages/<id>/deliverables/`.
- Required files must exist, be regular files, and be non-empty.
- Directories must contain at least one file.
- JSON/YAML deliverables are parsed for validity.
- Extra files are allowed and copied at delivery.
- Symlinks are rejected.

### 5.5 Validators

`verify` is optional. Supported checks:

| Check | Meaning |
|---|---|
| `file: path` | File exists and is non-empty. |
| `hash: path` | File exists and its sha256 is recorded. Add `sha256:` to compare. |
| `command: [argv...]` | Command runs in the current stage and must exit 0. |
| `project.budget.diskFreeGb` | Disk free must be at least the value. |

Run `project.verify` before `stage.complete`. It writes
`stages/<id>/deliverables/VERIFY.json`; stage completion requires a passing
report when validators exist. Comparison semantics are intentionally left to a
template command; the core does not guess domain-specific comparisons.

### 5.6 Budget and restricted resources

- `project.budget.wallMinutes` is recorded.
- `project.budget.diskFreeGb` is enforced by `project.verify`.
- `project.restricted` declares open-once resources. The agent calls
  `project.open_resource`; agens records who opened it and refuses a second open.

---

## 6. Project lifecycle

### 6.1 Start

```sh
agens start <env> --project <name> [--project-title "Title"]
```

agens:

1. resolves the staged workflow;
2. creates `<agens-home>/projects/<env>/<project>/`;
3. copies `WORKFLOW-MAIN.md` and the workflow tree;
4. copies template `project.files` into the writable `project/` folder;
5. creates `shared/`, `project/`, and the stage folders;
6. installs `assets/tools/ml_lab.py` into `shared/tools/` when present;
7. parses the questions and loops;
8. creates the project container with only allowlisted mounts;
9. serves the main workflow plus the first stage workflow.

If the project is new, it is scaffolded. If it exists, it is resumed.

### 6.2 Project layout

```text
<project>/
  WORKFLOW-MAIN.md
  <phase-guide>.md        top-level workflow reference files, read-only
  shared/                 writable, persistent across stages
    tools/ml_lab.py
    cache/
    tmp/
  project/                writable project-level files
    project.yaml
    README.md
    PROCESS.md            agens-maintained running log
    NEXT.md               agens-maintained next action and blockers
  stages/<id>/
    deliverables/
    artifacts/
    logs/
  workflows/...
```

Authoritative state lives outside the project:

```text
<agens-home>/projects/<env>/.state/<project>/
  project.json
  snapshots/
  runs/
  context.jsonl
  iterations/             loop archives, one directory per loop/iteration
  locked/
  visible/
  masks/
```

### 6.3 Access model

| Area | Read | Write |
|---|---|---|
| Outside project | No | No |
| Other projects | No | No |
| agens state/host | No | No |
| OS files | Only with `allowRoot` | Only with `allowRoot` |
| Future stages | `ACCESS.md` only | No |
| Previous stages | Yes | Only with a stage key |
| Current stage | Yes | Yes |
| `/workspace/assets` | Yes | No |
| `/workspace/shared` | Yes | Yes |
| `/workspace/project` | Yes | Yes |
| Previous stage workflow | No | No |
| Current stage workflow | Yes | No |

Previous-stage `deliverables/` are read-only and can be copied into the current
stage without a key:

```json
{"from":"01-plan","path":"REFERENCES.md"}
```

The default destination is `artifacts/previous/<stage>/`. Use `to` to place it
under the current `deliverables/`, `artifacts/`, or `logs/`.

### 6.4 Stage completion and review

```text
active
  -> stage.complete
      -> deliverables missing       -> returns the missing list
      -> deliverables pass          -> returns questions
          -> answer_stage_questions
              -> STAGE-QA.md written
              -> user_review
                  -> approve        -> promote + lock
                  -> interrupt      -> stay in stage; work preserved
                  -> reject answers -> exact rejection message
                  -> talk           -> conversation; no promotion
```

Important:

- `stage.complete` never promotes on the first call.
- `answer_stage_questions` only works during stage evaluation.
- At a loop end stage, approval completes the stage but blocks promotion until
  every loop at the gate is resolved.
- The worker agent cannot approve its own stage.
- Interrupt freezes promotion only; files and running processes continue.
- After interrupt/reject, the agent must call `stage.complete` again and answer
  again; promotion requires explicit approval.
- Final approval triggers delivery.

### 6.5 Stage keys

- Request a key for a previous completed stage with `stage.key_request`.
- Holding a key blocks current-stage completion.
- Release with `stage.key_release`.
- agens re-locks the stage, re-checks deliverables, and returns
  `stages/<id>/deliverables/<file>:<start>-<end>` warnings for changed files.
- Downstream stages are not invalidated.

### 6.6 Loops

A template can declare loops in `MAIN.md` frontmatter; the agent can also call
`create_loop` at runtime. A loop has an id, a start stage, an end stage, a
maximum iteration count, and optional conditions.

When the end stage is approved:

1. agens marks the stage completed and snapshots it.
2. If active loops end at that stage, agens does **not** promote.
3. `projectContext` starts with a loop banner listing every loop, its
   conditions, and the choices.
4. `currentStage` stays at the end stage until the agent resolves each loop.

Before `loop_over`, the agent writes three files in the end stage:

```text
/workspace/stages/<end>/artifacts/iter/ITERATION-SUMMARY.md
/workspace/stages/<end>/artifacts/iter/ITERATION-WHAT-WORKED.md
/workspace/stages/<end>/artifacts/iter/ITERATION-WHAT-NOT-WORKED.md
```

`loop_over`:

- validates the three files;
- copies the stage range to
  `.state/<project>/iterations/<loopId>/<loopId>-iter<N>/stages/`;
- copies the three files to `.../prev_iter_files/`;
- writes `iteration.json` and each stage's `stage-state.json`;
- increments the loop iteration;
- when every loop at the gate is resolved, clears the working stage folders,
  resets the range to the earliest loop start, and recreates the project
  container.

`loop_exit` closes a loop. When no loops remain at the gate, agens promotes. If
another loop already archived an iteration at the gate, agens resets the range
instead of promoting.

Tools:

| Tool | Use |
|---|---|
| `loop_over` | Archive the iteration and return to the loop start. |
| `loop_exit` | Close the loop and allow promotion when no loops remain. |
| `create_loop` | Add a bounded loop at runtime. |
| `loop_files` | Read the three iteration files. |
| `previous_iter_data` | List, read, glob, or grep archived stage data. |

Only the latest **two** archived iterations are exposed through
`previous_iter_data` and `loop_files`. Older iterations remain on disk and are
refused by the tools.

### 6.7 Final delivery

On final approval agens:

- copies each stage’s `deliverables/` to `<destination>/stages/<id>/`;
- copies the final stage to `<destination>/final/`;
- includes every `STAGE-QA.md`;
- copies loop archives under `iterations/` when the project used loops;
- writes `delivery.json` and `provenance.json`;
- includes `VERIFY.json` when the stage produced one;
- defaults to `~/Desktop/<project>-delivery`;
- appends a timestamp instead of overwriting.

---

## 7. Runs and measurements

Use run records for any measured work.

```json
{"name":"baseline","protocol":"my-evaluator","task":"benchmark","unit":"ms"}
```

Tools:

```text
run.start
run.record
run.finish
run.fail
run.not_run
run.list
```

Rules:

- Every measurement declares a protocol.
- agens never merges different protocols into one number.
- `run.finish` requires measurements or an explicit no-measurement reason.
- `run.fail` requires an error.
- `run.not_run` requires a reason and can record the claim it would support.
- Provenance auto-captures workflow/input/dependency hashes, command, CPU/disk,
  host, timestamps, and exit code where available.
- Optional `seed` and `repeat` fields are recorded; repeats are not forced.

---

## 8. Context

- `WORKFLOW-MAIN.md` is always served for the project.
- The current stage workflow is served at start and transitions.
- Previous stage workflows are not served.
- A stage key does not reload the previous workflow; it only exposes files.
- `project.status` is compact by default; `context: true` returns the full pack.
- `project.notes` reads or updates `PROCESS.md` and `NEXT.md` at any time. agens
  appends stage, loop, review, and delivery events; the agent can append
  decisions, failures, evidence paths, and blockers.
- agens-to-agent notices (stage approval, loop gate, reviewer interrupt or
  rejection, collaboration changes, GPU lifecycle, environment stopped, and
  update-applied) are delivered through the durable inbox, `agens_inbox`, and
  every `envs_call` result. MCP `logging` and `resources.subscribe` clients also
  receive notifications.
- Disclosed `.env` variables and their descriptions are part of the project
  context; non-disclosure variables are not mentioned there.
- `spec.references` is injected with the main workflow and stays in the project
  context for the whole run.
- The loop banner and loop definitions are part of the project context.
- When a loop is past iteration 1, the context names the visible archived range.
- `envs_help` explains the tool contract.
- agens records what context it served in `context.jsonl`.

### 8.1 Remote GPU

`spec.cloud-gpu` is optional. When present and enabled, the environment exposes
GPU lifecycle tools and the project context carries a `GPU Available: ...` line
next to `WORKFLOW-MAIN.md` for the whole session. The GPU is not provisioned
until the agent calls `gpu.provision`.

Implemented tools:

```text
gpu.offers, gpu.provision, gpu.list, gpu.status, gpu.describe,
gpu.sync, gpu.files, gpu.job.start, gpu.job.status, gpu.job.logs,
gpu.job.cancel, gpu.fetch, gpu.terminate
```

`gpu.provision` returns after the provider accepts the request; use `gpu.status`
and wait for `provisionState: ready` before syncing or starting jobs. On
termination the archive compares SHA-256 and copies only files not already
present locally. Put paths that must never be archived in `.agensignore` or
`.ignore` at the project root.

`gpu.sync` incrementally sends the local project to the instance. `gpu.job.start`
syncs, creates an immutable snapshot, and starts the entrypoint through the
persistent runner. One workspace has one active job. Read logs and fetch results
before termination. Vast.ai is the only production GPU provider in this release;
more providers are planned. See the
[user guide](user/cloud-and-gpu.md) for setup and current limits.

`monolithic` defaults to `true`. When it is `false`, the `cloud-gpu` block must
define a remote package set or setup step; local gets `packages.local` plus
`packages.shared`, and the GPU gets `packages.remote` plus `packages.shared`.

Budgets are template-defined. `null` means no limit. The idle timeout defaults to
10 minutes and is configurable. One workspace is created per instance.

Credentials stay outside the template:

```text
$AGENS_HOME/gpu/providers/vast.json   {"apiKey":"..."}
# or
VAST_API_KEY=...
```

agens generates an ed25519 key, registers the public key with the provider, pins
the host key on first connect, and never exposes SSH credentials or the provider
API key to the agent. The provider gateway is a stateless HTTP service over a
Unix socket; Vast-specific request shapes live in
`src/gpu/providers/vast.ts`.

`agens_inbox` reads the durable notice inbox. Notices are also prepended to every
tool result, so an idle warning or job result reaches the agent even when the MCP
client does not surface server notifications. Clients that declare MCP `logging`
also receive `notifications/message`; clients that declare `resources.subscribe`
receive `notifications/resources/updated` for `agens://inbox/<sessionId>`.

---

## 9. UI

- Environment list: expandable projects, status, current stage, deliverable
  progress, run count, loop iteration, and loop gate.
- Project click: opens the delivery folder when complete, otherwise the current
  stage’s `deliverables/`.
- Environment detail: project card, loop banner and loop list, stage timing,
  stage list, review panel, questions/answers, approve/interrupt/reject/talk,
  recent runs, open folder, deliver again, SSH terminal, and a **⋯** menu with
  **Upload env file** and other environment actions.
- Notification center: stage answers ready for review, project delivered,
  interrupt/reject notices.
- `allowRoot` toggle is per environment.

---

## 10. CLI

```sh
agens install <source> [--name <name>]
agens list [--ids] [--json]
agens start <env> [--project <name>] [--project-title <title>]
agens ssh <env> [--json]
agens update-env <env> <path-to-.env> [--replace] [--json]
agens stop <env|session>
agens status [env|session]
agens inspect <env>
agens workflows <env>
agens workflow <env> <path>
agens skills <env>
agens skill <env> <path>

agens project list [env]
agens project status <env> <project>
agens project open <env> <project>
agens project deliver <env> <project> [--to <dir>]

agens stage key <env> <project> <stage>
agens stage release <env> <project> <stage> <key>
agens stage review <env> <project> [stage]
agens stage answers <env> <project> [stage]
agens stage verify <env> <project>
agens stage approve <env> <project> [stage]
agens stage interrupt <env> <project> [stage] [--message ...]
agens stage reject-answers <env> <project> [stage] [--message ...]
agens stage talk <env> <project> [stage] --message ...
agens stage tui <env> <project> [stage]

agens run list <env> <project> [stage]
agens run status <env> <project> <run>

agens loop list <env> <project>
agens loop status <env> <project>
agens loop files <env> <project> <loop-id> [iteration]
agens loop over <env> <project> <loop-id>
agens loop exit <env> <project> <loop-id>
agens previous <env> <project> <loop-id> <iteration> <stage> [--list|--read path|--glob pattern|--grep pattern]

agens gpu key status [--json]
agens gpu key set [--from-env VAST_API_KEY]
agens gpu key clear
agens gpu instances [--env <name>] [--json]
agens gpu archives [--env <name>] [--json]
agens root <env> [--enable|--disable]
agens update <env> [--check]
agens mcp
agens serve
```

The dynamic TUI supports `A` approve, `I` interrupt, `R` reject, `T` talk,
`Q` quit, and shows questions/answers plus recent activity.

---

## 11. MCP tools

Top-level:

```text
envs_list, envs_search, envs_inspect, envs_start, envs_attach,
envs_status, envs_tools, envs_help, envs_call, envs_screenshot,
envs_skills, envs_skill_read, envs_workflows, envs_workflow_read,
envs_logs, envs_install, envs_remove, envs_copy, envs_stop,
agens_inbox
```

Project/stage:

```text
project.status, project.notes, project.verify, project.open_resource,
project.copy_deliverable, project.deliver,
stage.complete, answer_stage_questions,
stage.key_request, stage.key_release,
loop_over, loop_exit, create_loop, loop_files, previous_iter_data
```

Runs:

```text
run.start, run.record, run.finish, run.fail, run.not_run, run.list
```

GPU (when `spec.cloud-gpu.enabled` is true):

```text
gpu.offers, gpu.provision, gpu.list, gpu.status, gpu.describe,
gpu.sync, gpu.files, gpu.job.start, gpu.job.status, gpu.job.logs,
gpu.job.cancel, gpu.fetch, gpu.terminate
```

Reviewer actions `approve`, `interrupt`, `reject`, and `talk` are not exposed to
the worker agent. They are UI/CLI/TUI actions.

---

## 12. Security and `allowRoot`

- Without `allowRoot`, system installs are blocked with:
  > allowRoot is turned off. Ask the user to turn it on for the specific case
  > you need it.
- Sensitive OS paths are masked (`/root`, `/home`, `/mnt`, `/media`, `/srv`,
  `/opt`, `/etc/ssh`, `/etc/sudoers*`, `/etc/ssl/private`, shadow files).
- The toolchain (`/usr`, `/bin`, `/lib`, `/etc/passwd`, DNS/certs) remains
  readable.
- With `allowRoot`, OS files inside the project container are readable and root
  installs are allowed; other projects, host files, and agens state remain
  unmounted.
- The project root is never mounted whole; only allowlisted stage folders and
  workflow files are mounted.
- `envs_copy` is disabled for staged projects.
- Symlinks in deliverables are rejected.

---

## 13. Troubleshooting

| Symptom | Check |
|---|---|
| `stage.complete` says deliverables missing | Check `stages/<current>/deliverables/`; paths are relative to it. |
| Stage won’t promote | Questions unanswered, stage in `user_review`, or a previous-stage key is held. |
| `answer_stage_questions` says wrong state | Call `stage.complete` first; the stage must be `questions_pending`. |
| Validators fail | Run `project.verify`; read `stages/<stage>/deliverables/VERIFY.json`. |
| Project folder missing | Check agens state; a project folder without state is refused. |
| Old project has no questions | Add `QUESTIONS.md` and a stage link; the next completion will use it. |
| TUI won’t start | It requires an interactive TTY. |
| Podman test skips | Podman is optional; Docker is the default runtime. |

---

## 14. Current limits

- `stage_evaluator_agent` is deferred; review is human by default.
- Custom deterministic evaluation scripts are deferred until after RUN-3.
- The UI shows recent runs, not a full evidence graph.
- `project.yaml` remains a legacy agent-authored file; agens’s authoritative
  gates are the stage/review/run state and `project.status`.
- Comparison semantics beyond file/hash/command/resource checks are
  template-owned.
- Podman is supported by the runtime but not installed in this environment, so
  the Podman mount test skips.

---

## 15. Reference

- [`docs/user/`](user/index.md) — the user guide: install, use, `.env`, and
  remote GPU.
- [`docs/README.md`](index.md) — documentation index.
- [`docs/reference/`](reference/index.md) — the single reference template:
  every manifest field, a complete staged project, scripts, skills, and workflow
  files to copy.
- [`docs/reference/AGENTS.md`](reference/agents.md) — agent authoring
  process: interview, approval gates, workflow/stage design, and tool/skill/MCP
  discovery.
- [`docs/reference/tools/check-template.mjs`](https://github.com/satyaudaybandaru/agens-runtime/blob/main/tools/check-template.mjs)
  — synchronized copy of the standalone validator.
- [`docs/reference/environment.agens`](reference/index.md) — the
  annotated manifest itself.
- [`docs/architecture.md`](architecture.md) — how agens works.
- [`v2_docs/V2.1.md`](https://github.com/satyaudaybandaru/agens-runtime/blob/main/v2_docs/V2.1.md) — stage review implementation contract.
- [`v2_docs/v2.2/ACTION-PLAN.md`](https://github.com/satyaudaybandaru/agens-runtime/blob/main/v2_docs/v2.2/ACTION-PLAN.md) — loop
  contract, archive layout, new ML stages, and runtime fixes.
