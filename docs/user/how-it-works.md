# How agens works

agens sits between your agent and a container. The agent talks to one MCP server;
agens owns the environment, the session, the workspace, and the project state.

## Local architecture

```text
agens desktop app          CLI / API clients          Agent
        │                        │                     │ MCP
        └──────────────┬─────────┘                     │
                       ▼                               ▼
                agens session manager  ◄────── agens mcp
                       │
          ┌────────────┼─────────────┐
          ▼            ▼             ▼
      Docker/Podman  workspace    host-side MCP
          │            disk          servers
          ▼
   Linux environment container
     shell · desktop · tools · skills
```

The desktop app and CLI share the same local API and data directory. The agent
does not need the desktop app; it only needs the MCP server command.

## Template → environment → session

1. **Template** — a folder or file describing what the environment should be.
2. **Install** — agens copies the template into its data directory, installs
   skills and workflows, and prepares the image.
3. **Start** — agens creates or reuses a container, mounts the workspace, starts
   the desktop driver when needed, and waits for the health check.
4. **Session** — an agent connects to `agens mcp`, starts or attaches to the
   environment, and receives namespaced tools.
5. **Project** — if the workflow is staged, agens creates stage folders and owns
   deliverables, questions, review, loops, and final delivery.

## Container lifecycle

agens uses Docker by default, with optional Podman support.

- **install** prepares skills and workflows, then ensures the image: a template
  with a `Dockerfile` is built locally using Docker's layer cache; otherwise a
  published image is pulled.
- **start** creates the container if it does not exist, or reuses a stopped one.
- **health** runs the template’s health command before reporting ready.
- **stop** stops the container but keeps the workspace.
- **remove** deletes the environment; persistent storage is kept unless
  `--delete-persistent-storage` is used.

Containers are recreated when the image, workspace mode, or container settings
change. A running environment is restarted only when an update requires it.

## What the agent sees

The agent connects to one MCP server and gets:

- environment discovery and lifecycle tools (`envs_*`)
- shell and file tools (`shell.*`)
- desktop tools (`cua.*`) when the environment has a desktop
- MCP servers linked by the template (`mcp.<server>.*`)
- skills and workflows through agens
- read + execute template scripts mounted at their declared workspace paths, with names, paths, and descriptions in context
- project, stage, run, review, and GPU tools when the template enables them

Skills are served by agens, so the agent does not need a host filesystem path.
Workflows are loaded when the environment connects; secondary files are read on
demand.

## Desktop and Cua

A desktop environment runs an X server and a viewer in the container. agens
publishes the viewer on loopback only. When `runtime.cua` is enabled, agens
mounts its own desktop driver into the container and exposes `cua.*` tools.

A headless environment skips the desktop entirely. Use a headless template when
the task can be done with shell commands, files, and screenshots produced by the
tools themselves.

**GUI rule:** when the environment has a desktop, all GUI/desktop interaction
must use `cua.*` only. Do not drive the GUI through `shell.*` (`xdotool`,
`wmctrl`, `scrot`, `import`, `ffmpeg x11grab`, or similar), do not scrape or
click the VNC/noVNC viewer, and do not use Playwright/Puppeteer for visible
browser interaction. Use `envs_screenshot` or `cua.screenshot` for screen
evidence.

`shell.*` works in **both** headless and desktop environments. It remains the
path for commands, files, tests, and headless browser automation; it is not a GUI
automation path. SSH is independent of the desktop and CUA, and remains available
whether or not a GUI is enabled.

## Persistent storage

The default workspace is a host directory:

```text
~/Documents/agens/envs/<environment>/workspace
```

`<AGENS_HOME>` can be changed; `~/Documents/agens` is the default.

Templates can use:

- `volume` — a Docker volume, isolated from the host filesystem;
- `bind` — a host directory, visible to the user;
- `ephemeral` or `container` — no durable workspace.

A `volume` is the safer default for agent work. Use `envs_copy` to move files in
and out explicitly. A `bind` workspace is convenient for a human editor but lets
same-user host tools bypass agens’s audit trail.

## Projects and stages

A staged workflow turns one task into an ordered set of stages. At each stage
agens:

1. serves the stage instructions;
2. checks the declared deliverables;
3. runs validators when configured;
4. returns the fixed questions;
5. records the answers;
6. waits for reviewer approval;
7. promotes and locks the stage.

Previous stages become read-only. A loop can return to an earlier stage for a
bounded number of iterations. The final stage produces the delivery pack.

See the [agens manual](../MANUAL.md) for the full project contract.

## Host-side MCP servers

MCP servers linked by a template run on the host, outside the environment
container. They are exposed to the agent through the same `envs_call` gateway as
`mcp.<server>.<tool>`. Only servers named by the template are visible to that
environment.

Credentials stay in agens’s MCP configuration, not in the template.

## Remote GPU

A template can enable a Vast.ai GPU with `spec.cloud-gpu`. The local environment
stays the control plane; the remote instance runs the heavy work.

The agent can:

- search offers;
- provision and inspect an instance;
- sync the workspace;
- start, monitor, and cancel jobs;
- fetch selected results;
- terminate the instance.

agens generates its own SSH key and keeps the Vast API key outside the
environment. Budgets and the idle watchdog limit spend.

Vast.ai is the only production GPU provider in this release. More providers are
planned. Managed agens Cloud environments are not included.

## Security boundaries

agens runs environments with:

- dropped Linux capabilities;
- `no-new-privileges`;
- no Docker socket;
- loopback-only viewer and SSH ports;
- workspace path confinement for file tools;
- credentials kept outside the container.

These controls reduce risk, but a container is still a shared-kernel boundary.
Do not run untrusted images without stronger isolation such as a microVM or
gVisor.

## Current release

agens runs environments locally. Remote GPU execution is available through
Vast.ai. Managed agens Cloud environments are not part of this release.

Continue with [Installation](installation.md) or [Using agens](using-agens.md).
