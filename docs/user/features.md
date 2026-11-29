# Features

This page lists what is available in the current release. For the deeper
contract behind each feature, see the [agens manual](../MANUAL.md) and
[architecture](../architecture.md).

## Environments

| Feature | What it does |
|---|---|
| Local containers | Runs Linux environments in Docker or Podman |
| Desktop or headless | Optional live desktop for GUI and browser work |
| Shell and files | Run commands and read, write, edit, move, and search files in headless and desktop environments |
| Persistent workspace | Keeps work across stops and restarts |
| Resource limits | CPU, memory, PID, and shared-memory limits |
| SSH terminal | Opens a real SSH session to a running environment, with or without a desktop |
| Environment updates | Detects source changes and applies template, skill, workflow, and MCP updates |
| Activity log | Records agent, user, and agens events per environment |
| Storage controls | Keep or delete persistent storage on removal |

## Agent integration

| Feature | What it does |
|---|---|
| One MCP server | The agent connects to `agens mcp` |
| Environment tools | `envs_list`, `envs_inspect`, `envs_start`, `envs_stop`, and related tools |
| Namespaced tools | `shell.*`, `cua.*`, and `mcp.<server>.*` |
| GUI rule | When a desktop is enabled, all GUI interaction uses `cua.*` only; `shell.*` works in both modes but is not a GUI path |
| Skills | Markdown briefings the agent reads before working |
| Workflows | Procedures loaded when the environment connects |
| Collaboration | The agent can message you while you share activity or work in the desktop |
| Activity visibility | The agent can check recent activity and collaboration state |

## Desktop app

| Feature | What it does |
|---|---|
| Environment list | Search, filter, start, connect, stop, and remove environments |
| Environment details | Image, resources, skills, workflows, MCP links, storage, and container stats |
| Live desktop | Watch or control the environment’s desktop in a separate window |
| SSH terminal | Run commands in a real terminal window |
| Activity page | Browse and filter the per-environment event journal |
| Updates | See and apply template and asset updates |
| MCP settings | Configure credentials, OAuth sign-in, links, and tests |
| Notifications | Agent messages, warnings, and status toasts |
| Safe stop and delete | Warns when an agent is working and preserves storage unless asked |

## Staged projects

| Feature | What it does |
|---|---|
| Workflows | One environment can carry multiple procedures |
| Stages | Ordered work with a current stage and locked previous stages |
| Deliverables | Required files checked before a stage can complete |
| Fixed questions | Every stage asks the same completion questions |
| Review | Approve, interrupt, reject answers, or talk to the agent |
| Review dialog | Answers are shown in a scrollable Q&A dialog |
| Validators | File, hash, and command checks |
| Loops | Bounded return paths between stages |
| Budget and restricted resources | Recorded limits and resources opened with a stage key |
| Final delivery | Copies the approved deliverables to a host folder |

## Templates

| Feature | What it does |
|---|---|
| Local or remote install | Install from a folder, `.agens` file, archive, image, registry name, or GitHub repository |
| Manifest | Image, desktop, workspace, resources, permissions, health, and agent surface |
| Skills | Bundled, downloaded, or `npx`-installed skill packages |
| Workflows | Local or GitHub workflow folders and files |
| Scripts | Read + execute helpers mounted into the session workspace |
| MCP servers | Host-side stdio, HTTP, and OAuth servers linked to the environment |
| Environment variables | `.env` files with disclosure and non-disclosure values |
| GPU | Optional `spec.cloud-gpu` block |

## Remote GPU

| Feature | What it does |
|---|---|
| Vast.ai | The supported production GPU provider in this release |
| Offers | Search GPU offers and prices before provisioning |
| Provisioning | Create and track a remote GPU instance |
| Workspace sync | Send the project workspace to the instance |
| Jobs | Start, monitor, cancel, and fetch results from a persistent runner |
| Budgets | Hourly, runtime, total-cost, and idle limits |
| Archives | Save job and workspace evidence before termination |
| Notices | GPU job completion, idle, and budget notices through `agens_inbox` |

More GPU providers are planned. Managed agens Cloud environments are not part of
this release.

## Not in this release

- Managed agens Cloud environments.
- GPU providers other than Vast.ai as a production provider.
- A multi-tenant hosted dashboard.
- A signed Windows installer.

For installation, see [Installation](installation.md). For daily use, see
[Using agens](using-agens.md).
