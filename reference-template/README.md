# Environment template reference

This folder is the **single reference template**. It is both:

- a complete, runnable staged-project package you can copy, install, and edit;
- the annotated field dictionary for every supported `environment.agens` field.

There is no separate “schema” and “example” anymore. The manifest in this folder
uses one staged project end to end, and every optional field is either active or
shown as a commented variant beside the field it explains. Compatible aliases
are collected at the end of the manifest and in
[Alternate spellings](#alternate-spellings-the-format-accepts).

> **Agent authoring a template?** Start with
> [`AGENTS.md`](AGENTS.md). It defines the interview, approval gates,
> workflow and stage design, tool/skill/MCP discovery, and validation process.
> This README is the field dictionary; the guide is the authoring workflow.

> **V2.2 staged architecture:** read [`docs/MANUAL.md`](../MANUAL.md) for the full
> authoring and operation guide, and [`docs/architecture.md`](../architecture.md)
> for how the runtime maps a template to stages, mounts, tools, and delivery.

```text
docs/reference/
  environment.agens                     every supported field, annotated
  AGENTS.md                             authoring process for agents
  .env                                  disclosure and non-disclosure variables
  README.md                             this field dictionary
  skills/reference-guide/SKILL.md       the staged-project skill
  scripts/prepare.py                    read + execute helper mounted in the workspace
  scripts/tools/check_evidence.py       read + execute helper folder mounted in the workspace
  tools/check-template.mjs              synchronized copy of the validator
  workflows/project-lifecycle/
    MAIN.md                             staged workflow: stages, loops, budget
    project.yaml                        project.files copied into project/
    stages/01-plan/STAGE.md             stage workflow
    stages/01-plan/QUESTIONS.md         fixed completion questions
    stages/02-build/...
    stages/03-review/...
    stages/99-final/...
```

To use it, copy this whole folder into your own repository, rename it, and edit
the manifest. To run the reference as-is:

```sh
agens install docs/reference --name my-reference
agens start my-reference --project my-project --project-title "My project"
```

The reference uses the public `python:3.12-slim` image, a headless container, and
a staged workflow. Its two template scripts are ordinary helper programs mounted
readable and executable (not writable) in the session workspace; they do not install packages
or provision the image.

### How this reference behaves

- `01-plan` produces `PLAN.md` and `REFERENCES.md`.
- `02-build` produces `IMPLEMENTATION.md`, `EVIDENCE.md`, and optional
  `NOTES.md`.
- `03-review` produces `REVIEW.md` and `DECISION.md`.
- `99-final` produces `README.md` and `DELIVERY.md`.

At every stage agens checks the declared deliverables, requires a passing
`VERIFY.json` when the stage has validators, returns the fixed questions,
accepts answers through `answer_stage_questions`, writes `STAGE-QA.md`, waits for
reviewer approval, and promotes and locks the stage unless a loop gate applies.

At a loop end stage, approval keeps the stage current and shows a banner. The
agent must write `ITERATION-SUMMARY.md`, `ITERATION-WHAT-WORKED.md`, and
`ITERATION-WHAT-NOT-WORKED.md` under `artifacts/iter/`, then call `loop_over` or
`loop_exit`. The iteration is archived under
`.state/<project>/iterations/<loop>/<loop>-iter<N>/`.

Final approval copies all stage deliverables and `STAGE-QA.md` files to the
configured delivery folder, default `~/Desktop/<project>-delivery`.

If you were asked to "build an environment template", read
[Before you start](#before-you-start-a-template-is-a-description-not-a-deployment)
first: the deliverable is text files, and no step of it installs or runs
anything.

Validate any template with the standalone checker. It only reads files: no
runtime, no container engine, no credentials, no network.

```sh
npm run check:template -- path/to/my-environment
npm run check:template -- my-template.agens --json
npm run check:template -- templates environments --strict
node scripts/check-template.mjs --help

# the checker itself is covered by a regression test
npm run test:template
```

The reference template carries a synchronized copy at `tools/check-template.mjs`.
It is byte-identical to `scripts/check-template.mjs`, and `npm run test:template`
fails if the two drift. From inside a copied template, run:

```sh
node tools/check-template.mjs .
```

The copy needs the `yaml` package; run it from a checkout with dependencies
installed, or install `yaml` next to it.

Run it in CI before publishing:

```yaml
- run: npm run check:template -- environments/my-env --strict
```

## Before you start: a template is a description, not a deployment

If you were handed this folder and asked to "build an environment template", the
deliverable is **a handful of text files**. Nothing is installed, built,
downloaded, or run while you produce them.

| | a **template** (your job) | an **environment** (not your job) |
|---|---|---|
| what it is | YAML + markdown + helper files in a folder | an installed copy plus a running container |
| lives in | your repository | `~/.agens/envs/<name>/` and the container engine |
| produced by | you, editing text | `agens install`, on somebody's machine, later |
| needs | `node scripts/check-template.mjs` to read it | Docker or Podman, an image, network, credentials |

### How to prepare one

1. Copy this folder into your own repository: `my-env/`.
2. Edit `environment.agens`: keep the fields you need, delete the rest and all of
   its comments. The active values form a complete staged project; the commented
   variants show the optional fields.
3. Set `metadata.name` to a permanent slug, and `spec.image` to a **published
   image that already contains the tools** you want.
4. Describe the agent-facing parts: `useFor`, skills (markdown that tells the
   agent how to work in this environment), workflows, scripts, and any MCP
   servers the environment exposes.
5. Validate: `node scripts/check-template.mjs my-env`. Fix errors and warnings.
6. Stop. The template is done.

### What you must not do

While authoring a template, none of the following is part of the job. If you find
yourself about to do one of them, you have switched from describing an
environment to building one:

- writing shell, Python, or Node **setup scripts** that install things. Helper
  scripts referenced by `spec.scripts` are different: they are mounted read + execute
  into the workspace and run by the agent, not by the installer.
- `apt`/`yum`/`pip`/`npm install`, `curl`/`wget`/`git clone` of dependencies, or
  downloading any package into the folder
- treating a `Dockerfile` as part of routine authoring. If the template must
  publish its own image, the Dockerfile and the build/publish commands are a
  separate image step; do not run the build while authoring.
- running `docker build`, `docker pull`, `docker run`, `podman …`
- `agens install`, `start`, `exec`, `attach`, `mcp`, or `serve` — you are not
  deploying or testing an environment
- `npm ci`, `npm run build`, or `npm link` in the agens checkout, and writing to
  `~/.agens`
- editing agens's source, the marketplace registry, or this `docs/reference`
  folder in agens's own checkout. Edit your copy instead.
- adding tests, CI files, or a `package.json` to the template package

A template has **no build step at all**. It only ever says *what should exist*,
never *make it exist now*.

### "But the environment needs tools that the image lacks"

Express that declaratively, and hand the work to whoever owns the image:

- prefer an image that already has them (`spec.image`, pinned by digest)
- list what is missing in the template's `README.md`, or as a note in
  `metadata.useFor`, so the reader knows
- ship agent-facing behaviour as `skills/`, `workflows/`, and `scripts/` — that is
  content, not provisioning
- expose extra capabilities through `spec.mcp` entries, which are a command and
  argument list the *host* runs later, not something you install now
- fetch a published skill package with `spec.skills[].source` plus `installer`
  (`auto`, `file`, `npx`) — agens downloads it during **install**, on the user's
  machine, never while you are authoring

### Done means

- the folder holds `environment.agens`, the optional `.env`, the markdown and
  helper files you wrote, and any `assets/` you chose to include
- `node scripts/check-template.mjs <folder>` reports zero errors and zero warnings
- `git status` shows no new setup scripts, no `node_modules`, no image build
  artifacts, and nothing installed or running on this machine. A `Dockerfile`
  is allowed only when the template must publish its own image.
- A published `.env` contains no real credentials; installed local values are
  not committed.
- you did not run the container engine, the agens CLI, or the agens API

### Prompt to hand an agent

Paste this instead of only pointing at the folder, so the boundary is explicit:

```text
Author an environment template for <what it is for>.

Use docs/reference/ as the single reference template and format specification.
Copy the whole folder into <name>/ in this repository, then edit it.

The deliverable is text files: <name>/environment.agens, an optional <name>/.env,
and <name>/skills/**.md, <name>/workflows/**, and <name>/scripts/** if useful,
plus a short <name>/README.md.

Do NOT: write setup scripts that install things, install or download packages,
run docker/podman, run agens install/start/exec/serve, modify ~/.agens,
change agens's source, or edit the docs/reference folder in agens's checkout. A
Dockerfile is allowed only when the template must publish its own image; building
it is a separate step. Helper scripts referenced by spec.scripts are allowed:
they are copied into the workspace, not run by the installer. A template has no
build step: it describes an environment, it never creates one.

When the files are written, verify with:
  node scripts/check-template.mjs <name>
and iterate until there are no errors or warnings. Report the checker output.
```

## Runtime traps the format cannot catch

The checker proves your files are well-formed. It cannot prove the environment
starts. Everything below passed validation in a real published template and still
failed at `agens start`, so each one is worth reading before you choose an
image or write an instruction.

### 1. Nothing keeps the container alive

agens runs the image and waits for the health check. An image whose command
exits leaves nothing to check:

```text
Creating agens-cv-lecture-studio…  →  Exited (0)
Running health check…
Health check failed: exit 137
```

Most published headless images end in `/bin/bash`, `sh`, or a one-shot process,
so **declare a foreground command**:

```yaml
container:
  command: ["sleep", "infinity"]
```

Images that ship their own desktop entrypoint (X server plus VNC) already stay in
the foreground and need nothing. The checker prints a note when neither
`command` nor `entrypoint` is set; it cannot know the image's behaviour, so
verify by installing and starting.

### 2. The user must be able to write the workspace

`spec.workspace.mode: bind` creates the host directory `0700`, owned by whoever
ran the install — normally your own UID. `spec.container.user: "1000:1000"`
therefore only works on a host whose user *is* 1000. The failure is not a warning
but the agent's very first write:

```text
EACCES: permission denied, touch '/workspace/probe'
```

Two consequences authors miss:

- `shell.exec` runs as `spec.container.user`, so a wrong value breaks *every*
  agent command, not just file writes;
- a published template cannot be right for every host. If you pin a numeric
  user, say so in the README and state the host UID it assumes; otherwise leave
  `user` unset and let the image decide. Do not solve it by running as root: the
  files then land root-owned on the host.

Do not trust a documented username-to-UID mapping — verify it in the image. A
real template claimed its browser image's `pwuser` was UID 1000; in that build
`pwuser` is 1001 and UID 1000 belongs to the base distro's `ubuntu` account:

```sh
docker run --rm --entrypoint getent <image> passwd 1000
```

### 3. Do not promise privileges agens removes

agens creates every environment with `--cap-drop ALL` and `no-new-privileges`
(`docker inspect` on a running container confirms both), and mounts no Docker
socket. So a template must not depend on, or instruct the agent toward:

- setuid helpers, `CAP_SYS_ADMIN`, `CAP_SYS_PTRACE`, or `/proc` writes;
- Chromium's sandbox. As a non-root user it aborts with `No usable sandbox!`, and
  `extraArgs: ["--cap-add","SYS_ADMIN"]` does **not** restore it — the launch then
  dies in the zygote instead. Browser tools already default to the unsandboxed
  path (Playwright's `chromiumSandbox` is `false`), which is why they work; do not
  switch it on, and do not add capability flags to chase it;
- `docker`, `systemctl`, or `apt-get` inside the container: there is no daemon and
  no root. A real template's troubleshooting note said "add `libvulkan1` and
  `mesa-vulkan-drivers`" — the agent could not have run that, and did not need it.
- GPUs, unless the image genuinely provides one.

Isolation comes from agens's posture — dropped capabilities,
`no-new-privileges`, `permissions.network`, `permissions.filesystem: workspace`,
and the workspace path confinement enforced in the `shell.*` tools — not from
anything the template adds. Say exactly that rather than implying browser-level
sandboxing.

Also expect harmless noise: with no X display, Chromium prints D-Bus and ANGLE/EGL
errors on stderr on every start while still rendering correctly. Probes must judge
stdout; otherwise an agent "fixes" a problem that does not exist.

### 4. Desktop fields that do not do what they look like

- `desktop.resolution` is stored and **never applied**. When agens starts Xvfb
  itself the screen is fixed at `1280x800x24`; to get another size the image's own
  entrypoint must start the X server at it. The checker warns.
- `runtime.cua` is computed as *"`cua` is not `false` **and** `desktop.enabled`"*,
  so `cua: true` alongside `desktop: false` is a silent no-op. The checker errors.
- Cua is **injected, not baked in**: agens copies its own driver (plus
  `libxkbcommon`) into `~/.agens/runtime/cua`, bind-mounts it at
  `runtime.mount`, and runs it inside the container as root. There is no "Cua
  image".
- A GUI image therefore only needs the *binaries*; agens starts them. `Xvfb` is
  the one hard requirement (`fluxbox`, `x11vnc`, `websockify`, and `/usr/share/novnc`
  make the window manager and the live viewer work). It must be glibc — the driver
  is a native binary, so musl images such as Alpine cannot host a desktop — and the
  shipped driver build is `linux-x64`.

### 5. External skills fail quietly

`optional: true` keeps a bad source from blocking an install, so the only signal
is a line in the install output:

```text
Optional skill skills/vendor/react-best-practices/SKILL.md failed: npx skills
installed vercel-labs/agent-skills, but the skill "react-best-practices" was not
found in its output.
```

The cause: `skill` is matched against the **published skill name** — the
`name:` in the upstream `SKILL.md` frontmatter — which is often not the folder
name. That skill publishes as `vercel-react-best-practices`.

- After `npx`-installed sources, always read the install output for `failed`;
  "Installed" is printed even when optional skills did not resolve.
- A raw single-file URL delivers only that file. If the upstream skill has
  sibling `references/` or `scripts/` folders, its own instructions then point at
  paths that do not exist — use the repository form with `installer: npx` and a
  correct `skill`, or vendor the files under `skills/` yourself.
- Prefer pinned `sha256` for anything the workflow depends on; optional means
  silently absent, which the agent will notice mid-task instead.

### 6. Write instructions the granted user can actually run

The most damaging mistakes are not in the manifest but in the markdown:

- state only what you measured in the environment you shipped, and mark
  third-party requirements as unverified rather than asserted;
- every prerequisite claim deserves a probe the agent can run as its own user, in
  a preflight step, with expected output — that is how a wrong assumption stops
  being the agent's problem;
- never instruct a package install, service start, or container operation that the
  template's own `user`/`permissions` make impossible;
- if a headless environment needs to "see" something, give it files: PNG renders,
  poster frames, PDF page dumps, `--dump-dom` output. That is cheaper and far more
  deterministic than adding a desktop, and it avoids the whole image contract in
  section 4.

### What the checker now catches for you

The traps above are partly machine-checkable, and `scripts/check-template.mjs`
reports them even though they are about runtime rather than syntax:

| signal | severity | meaning |
|---|---|---|
| no `container.command` and no `container.entrypoint` | note | the image must keep itself in the foreground |
| `desktop.resolution` present | warning | recorded but never applied |
| `runtime.cua: true` without a desktop | error | there is no X display for the driver |
| desktop enabled, `Dockerfile` installs no X server | warning | `Xvfb` missing means "This image has no Xvfb" |
| desktop enabled, no `x11vnc`/`websockify` evidence | note | the live viewer has nothing to connect to |
| `extraArgs` with `--cap-add`, `--privileged`, `seccomp=unconfined`, host namespaces, or `docker.sock` | warning | cannot undo `--cap-drop ALL`; the socket mount defeats confinement |
| fenced `sudo`/`apt-get install`/`systemctl`/`docker`/`--cap-add`/`chromiumSandbox: true` in `skills/**` or `workflows/**` | warning, with file and line | the agent cannot run that |
| the same words in prose, `README.md`, or `assets/` | note | probably about building a derivative |
| raw `.../SKILL.md` source | note | only that file is fetched; sibling `references/` and `scripts/` are lost |
| `optional: true` on a remote skill | note | a wrong `skill:` name disappears silently |

What no checker can see: whether the *image* actually keeps running, whether the
pinned user matches the host UID, and whether your prose claims are true. Those
need the verification sequence below.

### Verifying before you publish

This is a separate, bounded step from authoring, and it is the publisher's job —
not something to do while still writing the files. Run it in a scratch home so an
experiment cannot touch the real `~/.agens` or its environments:

```sh
export AGENS_HOME=$(mktemp -d)
agens install path/to/my-environment     # read every line; look for "failed"
agens start my-environment --no-viewer   # must reach State: ready
agens status my-environment
agens exec my-environment -- sh -lc 'id; <your preflight probes>'
docker inspect --format '{{json .HostConfig.CapDrop}}' agens-<name>   # caps as expected?
agens stop my-environment
agens remove my-environment --keep-image   # keeps the shared image
unset AGENS_HOME
```

`--keep-image` on `remove` matters: without it, removal also deletes the image,
which is destructive for anything else on the machine that shares it.

## Table of contents

- [How this reference behaves](#how-this-reference-behaves)
- [Before you start: a template is a description, not a deployment](#before-you-start-a-template-is-a-description-not-a-deployment)
- [Runtime traps the format cannot catch](#runtime-traps-the-format-cannot-catch)
- [Package layout](#package-layout)
- [Template file](#template-file)
- [metadata: fields](#metadata-fields)
- [spec.image and spec.platform](#specimage-and-specplatform)
- [spec.desktop](#specdesktop)
- [spec.workspace](#specworkspace)
- [spec.resources](#specresources)
- [spec.runtime](#specruntime)
- [spec.env](#specenv)
- [spec.scripts](#specscripts)
- [spec.references](#specreferences)
- [spec.cloud-gpu](#speccloud-gpu)
- [spec.health](#spechealth)
- [spec.container](#speccontainer)
- [spec.permissions](#specpermissions)
- [spec.mcp](#specmcp)
- [spec.skills](#specskills)
- [spec.workflows](#specworkflows)
- [Skill file format](#skill-file-format)
- [Workflow file format](#workflow-file-format)
- [Accepted document shapes](#accepted-document-shapes)
- [Alternate spellings the format accepts](#alternate-spellings-the-format-accepts)
- [Rules the checker enforces](#rules-the-checker-enforces)

## Package layout

```text
my-environment/
  environment.agens       required: the template itself
  .env                    optional: disclosed and non-disclosed variables
  README.md               optional, for humans
  skills/                 files referenced by spec.skills
    my-guide/SKILL.md
  workflows/              folders or files referenced by spec.workflows
    my-flow/MAIN.md
    my-flow/EXTRA.md
    project-lifecycle/
      MAIN.md
      project.yaml
      stages/01-plan/STAGE.md
      stages/01-plan/QUESTIONS.md
  scripts/                files or folders referenced by spec.scripts
    prepare.py
    tools/
      evaluate.sh
  assets/                 anything else that must reach the host machine
  Dockerfile              only if you will publish spec.image yourself
```

The `project-lifecycle/` workflow in this folder is the staged example: its
`MAIN.md` frontmatter declares the stages, questions, deliverables, validators,
budget, restricted resources, and loops. `project.yaml` is copied into the
project's writable `project/` folder because it is listed in `project.files`.

Almost every template is the manifest plus markdown and optional helper files.
`Dockerfile` and
`entrypoint.sh` are **not** part of describing an environment: agens does not run
them when a template is installed, and `agens build <directory>` is a
deliberate separate step someone else takes when they want a locally built image.
Writing one "so the tools are there" turns a template into a build job — pick a
published image instead (see *But the environment needs tools that the image
lacks* above).

- `workspace/` must **not** be part of the package. It is created at install
  time and is the only durable directory.
- `node_modules/`, `.git/`, `dist/`, and `workspace/` are ignored when a
  template is copied into `~/Documents/agens/envs/<name>/`.
- Only `skills/`, `workflows/`, `assets/`, `Dockerfile`, `entrypoint.sh`, and
  `README.md` are copied when you install from a single template file inside a
  larger repository. Use a folder install if you need more.
- `spec.scripts` locations are staged and mounted read + execute, and the file named
  by `spec.envFile` is copied separately, so those helpers and variables work
  even when the rest of the package is a single template file.

## Template file

YAML or JSON, named `environment.agens`, `agens.yaml`, `agens.yml`, `agens.json`,
`manifest.yaml`, `manifest.yml`, `manifest.json`, or `*.agens`. A folder must
contain exactly one of them; several `.agens` files at the same level make
installs ambiguous unless you pass `--template`.

```yaml
apiVersion: agens.dev/v1        # optional, informational
kind: Environment               # optional, must be "Environment" if present

metadata:                       # who this environment is
  name: my-environment
  version: 1.0.0
  title: My Environment
  description: One sentence for search results.
  useFor: When an agent should pick this environment.
  publisher: Acme Tools
  license: MIT
  tags: [python, data]

spec:                           # how it runs
  image: python:3.12-slim
  desktop: false
  workspace: { path: /workspace, mode: bind }
  resources: { cpus: 2, memory: 2g, pids: 512, shm: 512m }
  runtime: { cua: false }
  mcp: []
  skills: []
  workflows: []
```

## metadata: fields

| Field | Required | Rule |
|---|---|---|
| `name` | yes (falls back to the folder name) | slug: `^[a-z0-9][a-z0-9._-]{0,63}$`. It is the install key, the container name, and the workspace folder, so treat it as permanent. |
| `version` | recommended | Any string; semver is the convention. Bump it when the template changes so update checks mean something. |
| `title` | optional | Display name; defaults to a title-cased `name`. |
| `description` | recommended | Shown in the list and in `agens search`. |
| `useFor` | recommended | The line an agent reads when choosing an environment. Make it a decision sentence. |
| `publisher`, `license`, `icon` | optional | Marketplace presentation. `icon` is a path or URL. |
| `tags` | optional | Array of strings; used by search and the UI filters. |

## spec.image and spec.platform

- `image` is the only hard requirement. Anything Docker can run: a public
  registry image, your own `ghcr.io/acme/tool:2.1`, or a tag you build locally.
- Pin a digest for reproducibility: `debian:12-slim@sha256:<64 hex>`.
- `platform` (for example `linux/amd64`) forces a variant on multi-arch images.
- Every system dependency must be inside the image. Nothing installed into a
  running container survives a recreate.

## spec.desktop

Use `desktop: false` for a headless environment. As an object:

| Field | Values | Notes |
|---|---|---|
| `enabled` | bool | `false` hides the live desktop and the desktop tools. |
| `viewer` | `novnc`, `vnc`, `web`, `none` | Defaults to `novnc` when enabled, `none` otherwise. |
| `port` | 1–65535 | Container port of the viewer. Defaults: `6080` novnc, `5900` vnc. |
| `display` | string | X display passed to the container, default `:1`. |
| `resolution` | `WxH` or `WxHxD` | Recorded and **not applied**: when agens starts Xvfb itself the screen is fixed at 1280x800x24. The image's own entrypoint sets the real size. The checker warns. |
| `password` | string | agens exports `LAB_DESKTOP_PASSWORD` and `VNC_PW`. Leave it empty in a published template. |
| `url` | string | Custom viewer URL; `{host}`, `{port}`, `{password}` are substituted. |

The image has to provide what these fields promise: an X server, a VNC or web
listener on `port`, and the desktop tools if `runtime.cua` is true.

> **GUI rule:** when a desktop is enabled, agents must use `cua.*` for all
> GUI/desktop interaction. They must not drive X through `shell.*` (`xdotool`,
> `wmctrl`, `scrot`, `import`, `ffmpeg x11grab`, or similar), scrape or click the
> VNC/noVNC viewer, or use Playwright/Puppeteer for visible browser interaction.
> `cua.screenshot` / `envs_screenshot` is the screen-evidence path. `shell.*`
> works in both headless and desktop environments for commands, files, tests,
> and headless browser automation; it is not a GUI path. SSH is independent of
> the desktop and remains available in both modes.

## spec.workspace

| Field | Values | Notes |
|---|---|---|
| `path` | absolute container path | Default `/workspace`. The only directory guaranteed to survive. |
| `mode` | `bind`, `volume`, `ephemeral`, `container` | `bind` = a host directory under the environment folder (default). `volume` = a named Docker volume. `ephemeral`/`container` = nothing persists. |
| `hostPath` | relative path | Overrides the bind directory, relative to the environment folder. `..` and absolute paths are rejected. |
| `volume` | string | Volume name for `mode: volume`; defaults to `agens-<name>-workspace`. |

Also accepted: the flat key `persistent:` and the string shorthand
`workspace: /data`.

## spec.resources

| Field | Type | Default | Notes |
|---|---|---|---|
| `cpus` | number | 2 | CPU quota, not affinity. |
| `memory` | string | `4g` | `512m`, `2g`, `4096m`. Swap is capped at the same value. |
| `pids` | number | 512 | Process ceiling; browsers and build tools need headroom. |
| `shm` | string | `512m` | Shared memory. Browsers fail on the default when doing real work. |

## spec.runtime

| Field | Type | Notes |
|---|---|---|
| `cua` | bool | Mounts agens's desktop driver and gives agents `cua.*` tools. Needs a desktop image; the driver bundle is mounted read-only. When a desktop is enabled, GUI work must use these tools only. |
| `mount` | path | Where the runtime bundle lands, default `/opt/agens`. |
| `driver` | path | Driver binary inside the container. |
| `socket` | path | Driver socket path. |

## spec.env

A string-to-string map injected into the container. Values may reference one
host variable with the exact form `${NAME}`, resolved at install time and left
empty when unset — a way to pass a non-secret default, never a secret store.

```yaml
env:
  LAB_USER: lab
  PUBLISH_TARGET: "${ACME_PUBLISH_TARGET}"
```

Non-string values are rejected. Anything that looks like a credential belongs in
`spec.mcp` auth keys, which the person configures once in agens.

### spec.envFile

An optional `.env` file, relative to the environment directory, adds structured
variables with an optional description and an explicit disclosure policy:

```yaml
disclosure:
  DATASET_ROOT:
    value: /workspace/shared/datasets
    description: Download datasets here; the path survives stage changes.
nonDisclosure:
  PRIVATE_CACHE:
    value: /workspace/shared/private-cache
    description: Internal cache path; never mention it to the agent.
```

`disclosure` variables and their descriptions are included in the agent context
next to the main workflow. `nonDisclosure` variables are injected into the
container but omitted from that context and from `envs_inspect`. A plain
dotenv file is also accepted:

```dotenv
# [disclosure]
# @description Download datasets here.
DATASET_ROOT=/workspace/shared/datasets

# [non-disclosure]
PRIVATE_CACHE=/workspace/shared/private-cache
```

In dotenv form the default section is non-disclosure. `# @description: ...` or
`# @description ...` applies to the next variable. In a template, `spec.env`
still wins for a duplicate key and keeps the variable's disclosure policy. In
an installed environment, a non-empty value from the installed env file wins;
an empty placeholder keeps the manifest value. This is what lets the UI upload
and `agens update-env` override a default without wiping credentials.

## spec.scripts

An optional list of template-provided files or folders mounted read + execute
(not writable) in the persistent session workspace. They are refreshed from the
template on every start and remain available in every stage. Each entry has a
stable name, a location relative to the template directory, and a description
that tells the agent when and how to use it:

```yaml
scripts:
  - name: prepare-data
    location: scripts/prepare.py
    description: Prepare the dataset before training; run with python.
  - name: tools
    location: scripts/tools
    description: Helper scripts for evaluation and packaging.
```

A script `location` may be a single file or a directory. The same relative path
is used under `/workspace` (the session workspace) in both staged and non-staged
environments. The agent receives the name, container path, and description in its
always-on context; it can run the scripts but cannot edit the originals.

This reference template ships both forms: `scripts/prepare.py` is a single file
and `scripts/tools/` is a directory. Both are ordinary helpers, not installers.

## spec.references

An optional list of always-on references. agens injects them with the main
workflow in both project and non-project sessions, so they stay available for
the whole run. Each entry has a `name`, an optional `url`, and an optional
`description` explaining when to use it.

```yaml
references:
  - name: General web search
    description: Start with the exact error text and version, then narrow to official docs.
  - name: Papers with Code
    url: https://paperswithcode.com/
    description: SOTA tables, benchmarks, and linked code.
  - name: Hugging Face Datasets
    url: https://huggingface.co/datasets
    description: Dataset discovery; check gating and license before use.
```

Use this for broad, durable references. Keep task-specific citations in the
project's own research files.

## spec.cloud-gpu

Optional remote GPU execution. Absent, the environment exposes no `gpu.*` tools.
Present with `enabled: false`, the configuration is kept but inert.

```yaml
cloud-gpu:
  enabled: true
  monolithic: false
  image: vastai/pytorch:2.5.1-cuda-12.4.1-py312-22.04   # or inherit
  budget:
    max_hourly_price: 1.50       # null = no limit
    max_runtime_minutes: 360     # null = no limit
    max_cost_usd: 10.00          # null = no limit
    idle_timeout_minutes: 10
    keep_alive: false
  provider:
    name: vastai
    runtype: ssh_direct
    disk_gb: 64                  # provider default is 8 GB
    cancel_unavail: true
    default_image: vastai/pytorch:2.5.1-cuda-12.4.1-py312-22.04
    label_prefix: agens
  resources:
    gpu_name: [RTX 4090, RTX 3090]
    num_gpus: 1
    min_vram_gb: 24
    min_reliability: 0.98
    verified: true
    min_inet_down_mbps: 200
    min_disk_gb: 64
  packages:
    python_version: "3.12"
    manager: uv                  # uv | pip
    system_site_packages: false  # let the session venv read the image's packages
    system: [git, curl, rsync, tmux, htop]   # remote only
    python:
      shared: [numpy==2.1.3]
      local:
        index: https://download.pytorch.org/whl/cpu
        packages: [torch==2.5.1]
      remote:
        index: https://download.pytorch.org/whl/cu124
        packages: [torch==2.5.1, ultralytics==8.3.40]
  setup:
    - name: verify-cuda
      run: python -c "import torch; print(torch.cuda.is_available())"
      timeout_minutes: 5
  env:
    HF_HOME: /workspace/.cache/huggingface
    HF_TOKEN:
      from_env: HF_TOKEN
      secret: true
```

`monolithic` defaults to `true`. When it is `false`, the block must define at
least one remote package or setup step. `packages.local` and `packages.shared`
install locally; `packages.remote` and `packages.shared` install on the GPU.
`system_site_packages: true` lets the session venv see packages already in the
image, which is useful when the base image ships CUDA PyTorch.

Every GPU instance gets a per-session `uv` venv at `<remoteRoot>/.agens/venv`.
The remote package set, setup steps, and every job run inside that venv. The venv
is never copied into a job snapshot.

Before `gpu.terminate`, agens archives the venv package inventory (including
packages the agent installed), job logs and snapshots, and the current workspace
under `$AGENS_HOME/gpu/archive/<env>/<instance>/`. The archive is user-visible
through `agens gpu archives` and is never exposed to the agent.

For Vast.ai, use a Vast base image (`vastai/base-image` or `vastai/pytorch`).
Vast's SSH launch mode relies on the image's `sshd` and `/etc/vast_boot.d`
scripts; plain images such as `python:3.12-slim` or the official
`pytorch/pytorch` image may never bring SSH up. The Vast derivatives also tend to
be cached on Vast hosts, so they load faster.

The provider API key lives outside the template:

```text
$AGENS_HOME/gpu/providers/vast.json   {"apiKey":"..."}
# or
VAST_API_KEY=...
```

agens generates and registers its own SSH key. Agents never receive SSH
credentials, the provider key, or an unrestricted remote shell.

## spec.health

What agens waits for before reporting the environment ready.

```yaml
health:
  command: "test -d /workspace && command -v python3"   # string → sh -lc
  timeoutMs: 120000
```

`command` also accepts a list (`["sh", "-lc", "…"]`). A bare list at
`health:` is allowed. `timeoutMs` must be a positive number.

## spec.container

Low-level run options, for when the defaults do not fit:

| Field | Type | Notes |
|---|---|---|
| `workdir` | path | Defaults to `workspace.path`. |
| `user` | string | `lab`, `1000:1000`. Root is the default for desktop images that need to configure X. |
| `entrypoint` | string list | Overrides the image entrypoint. Rarely right: you usually also have to start the desktop. |
| `command` | string list | Overrides the image command. **Headless images need this** (e.g. `["sleep", "infinity"]`) unless their own command already stays in the foreground — otherwise the container exits at once and the start dies with `Health check failed: exit 137`. |
| `privileged` | bool | Flagged by the checker. Prefer capabilities in the image. |
| `extraArgs` | string list | Extra raw runtime flags, e.g. `["--security-opt", "label=disable"]` for SELinux hosts. Not a route to extra privileges: agens already applies `--cap-drop ALL` and `no-new-privileges`, so `--cap-add`, `--privileged`, `seccomp=unconfined`, host namespaces and a Docker-socket mount are warned about. |

## spec.permissions

| Field | Values | Notes |
|---|---|---|
| `network` | `full`, `none`, `proxy` | `none` starts the container with no network. |
| `filesystem` | `workspace`, `full` | `full` means host paths shared to the engine are reachable; flag it loudly. |
| `clipboard` | bool | Whether desktop clipboard sharing is expected. |
| `devices` | string list | Advisory list shown to agents and the UI. |

## spec.mcp

MCP servers run on the **host**, outside the container. A template registers
each server once in the user's global MCP config and links it to that
environment; only linked servers reach that environment's agent, as
`mcp.<server>.<tool>`.

Transport is inferred: `command` means stdio, `url` means Streamable HTTP.

```yaml
mcp:
  # stdio, credential via environment variable
  - name: acme-cli
    title: Acme CLI
    description: Read and write Acme projects.
    command: npx
    args: ["-y", "@acme/mcp-cli"]
    env:
      ACME_TOKEN: ""           # empty = the person must fill it in
    auth:
      type: env
      keys: [ACME_TOKEN]

  # Streamable HTTP with a header
  - name: acme-api
    url: https://mcp.acme.example/tools
    headers:
      Authorization: ""
    auth:
      type: headers
      keys: [Authorization]

  # OAuth 2.1, metadata discovered when the URLs are omitted
  - name: acme-sso
    url: https://mcp.acme.example/sso
    auth:
      type: oauth
      scopes: [read, write]

  # link something the user already configured, without redefining it
  - use: github
```

Equivalent map form, keyed by server name:

```yaml
mcp:
  acme-cli:
    command: npx
    args: ["-y", "@acme/mcp-cli"]
    auth: { type: env, keys: [ACME_TOKEN] }
```

| Field | Notes |
|---|---|
| `name` | slug; the tool namespace. Required in the list form, taken from the key in the map form. |
| `type` | Accepted for compatibility; the transport is inferred from `command` or `url`. |
| `command` / `args` / `env` | stdio transport. `command` must exist on the host. |
| `cwd` | Working directory. Absolute, or relative to the installed environment folder — that is how a template ships its own server in `assets/`. |
| `url` / `headers` | Streamable HTTP. SSE-only servers are not supported. |
| `auth.type` | `none`, `env`, `headers`, `oauth`. |
| `auth.keys` | The env var or header names the person has to fill in. Must match keys present in `env`/`headers`. |
| `auth.scopes` | OAuth scopes. |
| `auth.authorizationUrl`, `tokenUrl`, `registrationUrl`, `clientId`, `clientSecret` | Overrides for discovery; leave them out when the provider publishes them. |
| `use` | Links an already-configured server by name. Fails at install if the user has not configured it, so use it only for well-known servers. |

Rules that matter when publishing: leave credential values **empty**. A non-empty
secret in a published template is a leaked secret, and agens will not overwrite
the user's configured value anyway.

## spec.skills

Instruction files an agent reads before working. Four forms:

```yaml
skills:
  # 1. bundled file, listed as a path
  - skills/my-guide/SKILL.md

  # 2. bundled file with presentation metadata
  - path: skills/my-guide/SKILL.md
    title: My guide
    description: What this skill tells the agent.

  # 3. downloaded file, pinned with sha256
  - name: writing-guide
    source: https://raw.githubusercontent.com/acme/skills/main/writing/SKILL.md
    path: skills/writing-guide/SKILL.md
    sha256: <64 hex>
    optional: true

  # 4. skill package installed with the skills CLI on the host
  - name: web-design
    source: acme/agent-skills         # owner/repo, npm:<pkg>, or github:<repo>
    skill: web-design-guidelines       # pick one skill from a multi-skill source
    path: skills/web-design/SKILL.md
    installer: npx
```

| Field | Notes |
|---|---|
| `path` | Relative to the environment folder. A path without `.md` gets `/SKILL.md` appended, so `skills/tool` means `skills/tool/SKILL.md`. Never absolute, never `..`. |
| `source` | A URL, `owner/repo`, `npm:pkg`, or `github:repo`. Local files must live in the package. |
| `name` | Slug used when deriving `path`. |
| `title`, `description` | Shown in the UI and sent to the agent as the skill header. |
| `sha256` | Verified after download and on every start; mismatch triggers a re-fetch. |
| `source` as a raw `.../SKILL.md` URL | Fetches **only that file**. If upstream ships `references/` or `scripts/`, their paths resolve to nothing at run time; use the repository form with `installer: npx` plus the published `skill:` name, or vendor the folder. The checker notes it. |
| `installer` | `auto` (default), `file` for a direct download, `npx` for the skills CLI. |
| `optional` | When true, a failure is reported and the start continues — which means a wrong `skill:` name or moved upstream leaves the skill simply absent. The checker notes it. |

agens checks every skill before each start and repairs missing or mismatched
files, so keep the essential instructions in the package and link the rest.

## spec.workflows

Longer procedures. A workflow is a folder with a main file, or a single file. On
attach, agens sends the **main file only**, plus the titles of the other files;
the agent reads the rest with `envs_workflow_read`.

> **Staged workflows are stricter.** For a workflow with `stages:`, agens serves
> the project main workflow and the current stage workflow only. Previous stage
> workflows are not served; `envs_workflow_read` is blocked for staged sessions.
> The project context is served by `project.status` and stage transitions.

```yaml
workflows:
  # folder in the package: main is required
  - name: project-lifecycle
    title: Staged project lifecycle
    description: How to plan, build, review, and deliver a project here.
    source: ./workflows/project-lifecycle
    main: MAIN.md

  # single file; path controls where it lands
  - name: quick-note
    source: ./workflows/quick-note.md

  # a folder in any Git repository agens can clone
  - name: shared-flow
    source: https://github.com/acme/workflows/tree/v2/review
    main: START.md
    optional: true

  # a downloaded file
  - name: security-notes
    source: https://raw.githubusercontent.com/acme/policies/main/SECURITY.md
```

| Field | Notes |
|---|---|
| `name` | slug; defaults to the source's file or folder name. |
| `source` | Local path (relative to the template), a Git URL or `owner/repo` with an optional `/tree/<ref>/<path>`, or a direct file URL. `url`, `link`, `file`, `folder` are accepted aliases. |
| `main` | Entry file inside a folder source. Required for folders. Aliases: `entry`, `mainFile`, `main-file`. |
| `path` | Where the workflow should land in the environment directory. |
| `title`, `description` | Read from the main file's frontmatter when omitted. |
| `optional` | Skip instead of failing the install when the source cannot be read. |

### Staged project workflow

A workflow main file can opt into agens-managed projects with a `stages` list in
its frontmatter. agens then scaffolds a project, scopes the agent to the current
stage, verifies deliverables, and delivers the final files to the host.

```yaml
---
name: project-lifecycle
title: Staged project lifecycle
description: Plan, build, review, and deliver a small project with verified stages.
project:
  files:
    - project.yaml
  budget:
    wallMinutes: 240
    diskFreeGb: 4
  restricted:
    - id: holdout
      description: Open only after the model and decision rule are frozen.
stages:
  - id: 01-plan
    title: Plan
    workflow: stages/01-plan/STAGE.md
    questions: stages/01-plan/QUESTIONS.md
    deliverables:
      - PLAN.md
      - REFERENCES.md
    verify:
      - file: stages/01-plan/deliverables/REFERENCES.md
  - id: 02-build
    title: Build
    workflow: stages/02-build/STAGE.md
    questions: stages/02-build/QUESTIONS.md
    deliverables:
      - IMPLEMENTATION.md
      - EVIDENCE.md
      - path: NOTES.md
        optional: true
    verify:
      - file: stages/02-build/deliverables/EVIDENCE.md
      - command: ["python", "-c", "print('validator ok')"]
      # - hash: stages/02-build/deliverables/EVIDENCE.md
      #   sha256: <64 hex characters>
  - id: 03-review
    title: Review
    workflow: stages/03-review/STAGE.md
    questions: stages/03-review/QUESTIONS.md
    deliverables:
      - REVIEW.md
      - DECISION.md
    verify:
      - command: ["python", "-c", "print('review validator ok')"]
  - id: 99-final
    title: Final deliverables
    workflow: stages/99-final/STAGE.md
    questions: stages/99-final/QUESTIONS.md
    final: true
    deliverables:
      - README.md
      - DELIVERY.md
    verify:
      - file: stages/99-final/deliverables/README.md
loops:
  - id: build-review
    title: Build and review search
    start: 02-build
    end: 03-review
    maxIterations: 3
    conditions:
      - id: evidence-weak
        text: The evidence cannot support the decision.
        action: Return to build with a cheaper discriminating test.
---
```

The main frontmatter supports `name`, `title`, `description`, `project`,
`stages`, and `loops` (or `loop`). `name` and `title` are shown in the workflow
list; `description` is shown with them.

The stage fields are:

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Unique stage slug. It names the stage folder and the state key. |
| `title` | optional | Display name; defaults to `id`. `name` is accepted as an alias. |
| `workflow` | yes | Stage instructions, relative to the workflow root. Aliases: `file`, `main`. |
| `questions` | optional | Fixed completion questions. If omitted, agens uses the last `.md` link in the stage workflow, then `QUESTIONS.md` next to it. |
| `deliverables` | yes | At least one path relative to `stages/<id>/deliverables/`. A string, or `{ path, optional }`; `file` and `name` are accepted aliases for `path`. |
| `verify` | optional | Declarative checks: `file`, `hash` (with optional `sha256`), or `command` (an argv list). A `hash` entry without `sha256` still checks presence and non-emptiness. Each entry may set `optional: true`. |
| `final` | exactly one | Marks the final stage. It must be last. |

`verify.file` and `verify.hash` paths are relative to the project root (for
example `stages/02-build/deliverables/EVIDENCE.md`). `verify.command` runs from
`/workspace/stages/<id>` and must exit zero.

The project fields are:

| Field | Required | Meaning |
|---|---|---|
| `project.files` | optional | Paths relative to the workflow root copied into the writable `project/` folder. |
| `project.budget.wallMinutes` | optional | Recorded wall-clock budget. Alias: `wall_minutes`. |
| `project.budget.diskFreeGb` | optional | Enforced free-disk floor. Alias: `disk_free_gb`. |
| `project.restricted` | optional | Resources that stay closed until the agent opens them with a stage key. Each entry has `id` and optional `description`; a bare string is also accepted. |

A loop has these fields:

| Field | Required | Meaning |
|---|---|---|
| `id` | optional | Unique loop slug; defaults to `<start>-to-<end>`. |
| `title` | optional | Display name. |
| `start` | yes | Existing stage id where the iteration starts. |
| `end` | yes | Existing stage id where the iteration ends. It cannot be the final stage. |
| `maxIterations` | optional | Defaults to 3, capped at 10. Alias: `max_iterations`. |
| `conditions` | optional | A list of `{ id, text, action }` conditions; a bare string is also accepted. |

The list itself may be written as `loops:` or `loop:`. A condition's `text` may
also be written as `condition` or `description`.

Rules: at least one stage; a `workflow` file per stage; a `QUESTIONS.md` per
stage with at least one `## Q1. …` heading; at least one deliverable per stage;
exactly one `final: true`, and it must be last; deliverable paths are relative to
`stages/<id>/deliverables/`; extra files are allowed. Start it with
`agens start <env> --project <name>`. Previous-stage deliverables are
read-only and can be copied into the current stage with
`project.copy_deliverable`.

Questions use this exact shape; the optional `Description:` or `Why:` line is
returned to the reviewer with the question:

```markdown
# Stage 01 — Stage completion questions

## Q1. What decision does this project support, and for whom?
Description: State the user, the decision, and the cost of a wrong answer.

## Q2. Which references or measurements justify the chosen approach?
Description: Point to the evidence the reviewer should check first.
```

At the end stage, approval does not promote; the agent must write the three
iteration files and call `loop_over` or `loop_exit`. See
[v2_docs/v2.2/ACTION-PLAN.md](../../v2_docs/v2.2/ACTION-PLAN.md) and
[../MANUAL.md](../MANUAL.md) for the loop contract, archive layout, and tools.

## Skill file format

Plain Markdown with optional YAML frontmatter. agens's own skill loader reads
`name` and `description` from it, so use them:

```markdown
---
name: reference-guide
description: What this environment is for, and the conventions an agent must follow. Use it before any other tool.
---

# Reference guide

Short, imperative, specific. Say where things live and what not to do.
```

A good skill answers, in this order: what the environment is for, the paths that
matter, the rules that prevent wasted work, and the finishing step. Prefer 40–80
lines; a skill that reads like a manual costs context on every attach.

## Workflow file format

Same shape. The **main** file is a numbered procedure; the secondary files are
reference material pulled only when needed.

```markdown
---
name: my-flow
description: Main entry point of a workflow.
---

# My flow

1. Read the notes in `/workspace/notes/`.
2. Work the checklist in `DETAILS.md`.
3. Write the outcome to `/workspace/notes/SUMMARY.md`.

## Files here

- `DETAILS.md` — the reference material for this step.
```

Keep every file in the folder self-contained: paths are resolved from the
workflow folder, and an agent reads one file at a time.

## Accepted document shapes

Nested (recommended, shown above):

```yaml
metadata: { name: x, version: 1.0.0 }
spec: { image: y, desktop: false }
```

A spec wrapper is also accepted:

```yaml
metadata: { name: x, version: 1.0.0 }
environment: { image: y, desktop: false }
```

Flat (also valid, used by small templates):

```yaml
name: x
version: 1.0.0
image: y
desktop: false
persistent: { path: /workspace, mode: bind }   # alias for spec.workspace
```

Do not mix them: with a `spec:` or `environment:` present, root-level `image:`
and friends are ignored, which is the most common "my change did nothing" bug.

## Alternate spellings the format accepts

These are read by the parser as well. Write the canonical column in a new
template; recognise the others when reading someone else's.

| canonical | also accepted | where |
|---|---|---|
| `metadata.useFor` | `metadata.use-for`, root `use-for` | agent-facing selection text |
| `spec.cloud-gpu` | `spec.cloudGpu` | remote GPU block |
| `spec.mcp` | `spec.mcps` | host-side MCP servers |
| `spec.env` | `spec.environmentVariables`, root `environmentVariables` | environment variables passed to the container |
| `spec.health` | `spec.healthcheck`, root `healthcheck` | the startup check |
| `spec.workspace` | `spec.persistent` (flat form) | the durable directory |
| `spec.workspace.hostPath` | `spec.workspace.host-path` | bind override |
| `mcp[].command` | `mcp[].cmd` | a stdio server |
| `mcp[].url` | `mcp[].endpoint` | a remote server |
| `mcp[].auth` | `mcp[].authentication` | how it gets credentials |
| `auth.keys` | `auth.requires`, `auth.required` | the names it needs |
| `auth.scopes` | `auth.scope` | OAuth scopes |
| `auth.authorizationUrl` | `auth.authorization_url`, `auth.authorizeUrl` | OAuth, step one |
| `auth.tokenUrl` | `auth.token_url` | OAuth token exchange |
| `auth.clientId` | `auth.client_id` | OAuth client |
| `auth.clientSecret` | `auth.client_secret` | OAuth client secret |
| `auth.registrationUrl` | `auth.registration_url`, `auth.registerUrl` | dynamic client registration |
| `skills[].source` | `skills[].url`, `skills[].link`, `skills[].install` | where a skill comes from |
| `skills[].path` | `skills[].file` | where the skill lands |
| `skills[].installer` | `skills[].type` | `auto`, `file`, or `npx` |
| `workflows[].source` | `workflows[].url`, `workflows[].link`, `workflows[].folder`, `workflows[].file` | where a workflow comes from |
| `workflows[].main` | `workflows[].entry`, `workflows[].mainFile`, `workflows[].main-file` | entry file in a folder |
| `scripts[].location` | `scripts[].path`, `scripts[].file` | template file or folder |
| `stages[].workflow` | `stages[].file`, `stages[].main` | stage instructions |
| `deliverables[].path` | `deliverables[].file`, `deliverables[].name` | output path |
| `project.budget.wallMinutes` | `project.budget.wall_minutes` | recorded wall budget |
| `project.budget.diskFreeGb` | `project.budget.disk_free_gb` | enforced disk floor |
| `loops[].maxIterations` | `loops[].max_iterations` | iteration cap |
| `loops[].start` | `loops[].startStage`, `loops[].start_stage` | loop start stage |
| `loops[].end` | `loops[].endStage`, `loops[].end_stage` | loop end stage |
| `loop.conditions[].text` | `loop.conditions[].condition`, `loop.conditions[].description` | why the loop repeats |

`apiVersion` is stored but never branched on, and `kind` must be `Environment`
when present; both otherwise optional.

## Rules the checker enforces

`scripts/check-template.mjs` reports errors (a valid environment cannot be built
from this) and warnings (publishable, but likely wrong):

Errors include a missing or non-slug `name`, missing `image`, bad `viewer`,
`mode`, `network`, `filesystem`, or `auth.type` values, a `workspace.path` that
is not absolute, a `hostPath` that escapes the environment folder, absolute or
`..` skill paths, bundled skills whose files are missing, folder workflows with
no `main` or a missing main file, MCP entries with neither `command` nor `url`,
`auth.keys` that do not exist in `env`/`headers`, non-empty values in a
credential key, duplicate MCP or skill names, a second manifest in the folder,
`runtime.cua: true` with no desktop (there is no X display for the driver),
staged workflows with a missing stage, questions file, deliverable, or final
stage, non-numeric project budgets, empty or duplicate restricted-resource ids,
loops with unknown stages or out-of-range iterations, scripts whose location is
missing or escapes the package, and
malformed YAML or JSON.

Warnings include missing `description`/`useFor`, an unpinned or non-semver
`version`, `privileged: true`, `filesystem: full`, `use:` links to servers you
cannot verify, OAuth on a stdio server, a `desktop.enabled: true` with
`viewer: none`, a `desktop.resolution` (recorded but never applied — see
*Runtime traps*), a `spec.container.extraArgs` that tries to regain privileges
agens withholds, a desktop whose `Dockerfile` installs no X server, a `workspace/`
directory, and unknown keys — usually a typo such as `memmory:`.

Agent-facing commands are their own warning class. A fenced command inside
`skills/**` or `workflows/**` is something the agent will copy, so `sudo`,
`apt-get install`, `yum`/`dnf`/`apk install`, `systemctl start`, a `docker`
command, `--cap-add`, or `chromiumSandbox: true` there is reported as
`instructions` with the file and line: that user is not root, has no
capabilities, and cannot reach a container engine. The same words in prose, or in
`README.md` and `assets/`, become notes, because they usually describe building a
derivative image.

Notes never fail a run and are not problems by themselves; they are facts about
what the checker could not decide, or advisory prose it recognised. Today they
are: a folder with no `Dockerfile` (so `spec.image` must already be published
somewhere), a template that sets neither `container.command` nor
`container.entrypoint` (the image must keep itself in the foreground, or the
container exits before the health check), a desktop whose image or `Dockerfile`
does not mention the X server and VNC listener it needs, a `skill` marked
`optional: true` (a wrong `skill:` name then disappears silently at install), a
raw `.../SKILL.md` source URL (only that file is fetched), any `instructions`
mention found in prose or in `README.md`/`assets/`, and a folder that contains no
template at all when a directory of templates was requested.

Because the notes and warnings describe runtime behaviour the checker cannot
observe, a clean run still is not proof an environment starts. Use the
verification sequence in *Runtime traps* before publishing.
