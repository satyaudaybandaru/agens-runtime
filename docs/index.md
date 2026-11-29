---
title: Installation
description: What agens is, how to install it, and how to connect an MCP-capable agent.
---

# About agens

agens is an **MCP-native environment broker**. It installs a containerized Linux
environment and exposes it to an MCP-capable agent through one MCP server:
`agens mcp`. The agent gets a shell, an optional live desktop, persistent
storage, skills, workflows, and host-side MCP servers. You can watch the desktop
and take over at any time.

<RepoLink />

## Install agens

agens has two parts: the **CLI and runtime**, which installs, starts, stops, and
exposes environments, and the **desktop app**, the Electron UI for watching
desktops, managing storage, and collaborating with the agent. You can use the
CLI and MCP server without the desktop app.

The installer builds the CLI and, with `--all`, the desktop app, links `agens`
onto your `PATH`, creates the agens home, registers `agens mcp` with the coding
agents it finds, and installs a low-resource background engine at sign-in.

There are two modes. Both install the CLI, register MCP with detected agents,
and install the background engine.

| Mode | Linux/macOS | Windows | Also installs |
|---|---|---|---|
| all (default) | `--all` | `-All` | desktop app, application entry, and shortcuts |
| CLI only | `--cli` | `-Cli` | nothing else |

<InstallTabs />

::: tip Run as a normal desktop user
Do not run the installer or the desktop app as root. On Linux, make sure your
user can reach Docker (add yourself to the `docker` group) or use rootless
Podman.
:::

### Verify the install

```sh
agens doctor
agens list
```

`agens doctor` reports Node, Docker or Podman, the data directory, and agent
configuration. `agens list` is empty until you install your first environment.

## Requirements

| Requirement | Notes |
|---|---|
| Node.js **22.12 or newer** | Node 24 LTS is recommended |
| npm and npx | Included with Node |
| Docker Engine, Docker Desktop, or Podman | The daemon must be running |
| Git | Needed for GitHub template installs |
| `tar` | Needed for `.tar.gz` template packs |
| Graphical desktop | Only for the Electron app |
| Internet access | First npm install, Electron download, images, and skills |

Plan for roughly 500 MB of Node dependencies, 300 MB for the Electron runtime,
1–3 GB per desktop image, and additional space for workspaces.

For platform-by-platform steps, platform notes, troubleshooting, and uninstall,
read the [installation details](/user/installation) and the
[platform install manual](/full-install).

## Start the desktop app

With a normal install, open the registered **agens** app/shortcut, or run:

```sh
agens ui
```

The app starts the local API on `127.0.0.1:7788` if the background engine is not
already running. If the port is busy, it tries `7789` and `7790`. The live
viewer and SSH ports are published on loopback only.

The app is never launched by the installer or at sign-in. Check, start, or
remove the background engine independently:

```sh
agens ui-manager status
agens ui-manager on
agens ui-manager off
```

The first desktop launch downloads the Electron runtime, so it needs network
access once; the `--all` installer downloads it up front. For development,
`npm run ui` rebuilds and launches Electron from the checkout.

## Install your first environment

The portable shell template is the quickest smoke test because it uses the
public `debian:12-slim` image:

```sh
agens install reference-template
agens start shell
agens exec shell -- sh -lc 'uname -a'
agens stop shell
```

Or open the desktop app and choose **Add Environment**. For a desktop
environment, install a template whose image already contains a desktop and
enables `runtime.cua`; GUI work then uses `cua.*` only. Shell tools still work in
both modes, and SSH is available with or without a desktop. For a staged
project, install a template with a staged workflow and start it with `--project`.

## Connect your agent

The agent only needs one MCP server: `agens mcp`. agens can write the common
client configurations for you:

```sh
agens agents install claude --write --project .
agens agents install codex --write
agens agents install opencode --write --project .
```

For any other client, print the generic configuration:

```sh
agens agents config generic
```

Restart the agent if it was already running, then ask it to call `envs_list`.
The agent starts an environment lazily with `envs_start`, so you do not have to
keep it running just to connect.

::: tip Platform note
On Windows, MCP clients that do not inherit your terminal `PATH` may need the
absolute path to `node` and `bin/agens.mjs`. See the
[platform install manual](/full-install#6-connect-agents) for the exact file per
client.
:::

## Explore the documentation

The rest of the documentation follows the product in order — from the first
quickstart and the core concepts, through daily use and remote GPU, to the
complete authoring and runtime reference.

<DocGrid />

## Install from source

If you prefer to build it yourself:

```sh
git clone https://github.com/satyaudaybandaru/agens-runtime.git
cd agens-runtime
npm ci
npm run build:all
npm link
agens doctor
```

`npm run build:all` builds the CLI, API, and desktop UI. `npm run build` builds
only the CLI and API. If you do not run `npm link`, start the CLI with
`node bin/agens.mjs`.

## Where to get help

- **Source, releases, and issues:**
  [https://github.com/satyaudaybandaru/agens-runtime/](https://github.com/satyaudaybandaru/agens-runtime/)
- **Full platform install guide:** [Platform install manual](/full-install)
- **First-run walkthrough:** [Quickstart](/user/quickstart)
- **Something is not starting:** [Troubleshooting](/user/troubleshooting)
- **Agent-friendly docs:** every page can be copied as Markdown with the button
  above, and the site publishes [llms.txt](llms.txt) and
  [llms-full.txt](llms-full.txt).

::: warning Current release
Managed agens Cloud environments are not included in this release. Install and
run environments locally. Remote GPU execution is optional and uses Vast.ai.
:::
