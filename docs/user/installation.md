# Installation

agens has two parts:

- **CLI/runtime** — `agens`, which installs, starts, stops, and exposes
  environments.
- **Desktop app** — the Electron UI for watching desktops, managing storage, and
  collaborating with the agent.

You can use the CLI and MCP server without the desktop app. The desktop app is
optional and needs a graphical session.

For the full platform-by-platform guide, including troubleshooting and
uninstall, read the [installation manual](../full-install.md).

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

Recommended free disk:

- about 500 MB for Node dependencies;
- about 300 MB for the Electron runtime;
- 1–3 GB per desktop image;
- additional space for workspaces.

## One-command install

Use a normal desktop user account. Do not run the installer or the desktop app as
root. On Windows, do not use **Run as administrator**; administrator rights are
not required.

There are two modes, and both install the CLI, register MCP with detected
agents, and install a low-resource background engine at sign-in:

| Mode | Linux/macOS | Windows | Also installs |
|---|---|---|---|
| all (default) | `--all` | `-All` | desktop app, application entry, and shortcuts |
| CLI only | `--cli` | `-Cli` | nothing else |

The installer opens the desktop UI after a successful `--all` install. It does
not start at sign-in; open it later from the app/shortcut or with `agens ui`.
Use `--no-launch` to skip the first open.

### Linux and macOS

From a clone of the repository:

```sh
bash scripts/install/install.sh --all
bash scripts/install/install.sh --cli
```

Preview the changes first:

```sh
bash scripts/install/install.sh --dry-run
```

### Windows

From a clone of the repository, in PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install\install.ps1 -All
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install\install.ps1 -Cli
```

Preview with `-DryRun`.

### What the installer does

1. Checks every dependency for the selected mode.
2. If anything is missing, prints the complete list once and stops before
   changing anything. It never installs Node, Docker, Git, system libraries, or
   other applications, and never uses `sudo` or an elevated shell.
3. Builds the project and (with `--all`) downloads the Electron runtime.
4. Puts `agens` on PATH with `npm link`, or a user-local wrapper.
5. Registers `agens mcp` with every coding agent it detects, copies the agens
   skill, and prints manual MCP schemas for anything it could not configure.
6. Installs and starts the background engine at sign-in.
7. With `--all`, registers the desktop app and shortcuts. It does not open the
   app.

The background engine listens on `127.0.0.1:7788`, skips the update sweep, and
idles with low CPU and memory. Toggle it with:

```sh
agens ui-manager status
agens ui-manager on
agens ui-manager off
```

### Let an AI agent install

The README has a prompt you can paste into Claude Code, Codex, OpenCode, or
another agent with shell access:
[Install with an AI agent](https://github.com/satyaudaybandaru/agens-runtime#install-with-an-ai-agent).
It tells the agent to report missing prerequisites and never install a system
package without approval.

## Manual source install

If you prefer to build it yourself:

```sh
cd agens
npm ci
npm run build:all
npm link
agens doctor
```

`npm run build:all` builds the CLI, API, and desktop UI. `npm run build` builds
only the CLI and API.

`npm link` puts `agens` on PATH. If you do not link it, run the CLI through
`node bin/agens.mjs`, and start the app with `npm run ui`.

Verify:

```sh
agens doctor
agens list
```

## Start the desktop app

With a normal install, open the registered **agens** app/shortcut, or run:

```sh
agens ui
```

The app starts the local API on `127.0.0.1:7788` if the background engine is not
already running. If the port is busy, it tries `7789` and `7790`.

The installer opens the app after installation unless you pass `--no-launch`. It
does not start at sign-in. The first desktop launch downloads the Electron
runtime, so it needs network access once; the installer downloads it up front.

For development, `npm run ui` rebuilds and launches Electron from the checkout.

## Uninstall

Preview, then remove the CLI link, MCP registrations, desktop app and shortcuts,
background engine, caches, runtime state, and logs:

```sh
bash scripts/uninstall/uninstall.sh --dry-run
bash scripts/uninstall/uninstall.sh
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall\uninstall.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall\uninstall.ps1
```

Your environments, workspaces, projects (`envs/` and `projects/`),
catalog/config/MCP credentials, and the recorded data location are kept. Docker
containers, images, volumes, Node, Docker, Git, and other software are not
touched.

To only stop the background engine without uninstalling, use
`agens ui-manager off`.

## Connect an agent

Add `agens mcp` as a stdio MCP server. agens can write the common
configurations:

```sh
agens agents install claude --write --project .
agens agents install codex --write
agens agents install opencode --write --project .
agens agents config generic
```

The agent needs `agens` on PATH and access to the same agens data directory
as the app. On Windows, MCP clients that do not inherit your terminal PATH may
need the absolute path to `node` and `bin/agens.mjs`.

See [Connect agents](../full-install.md#6-connect-agents) in the installation
manual for each client’s exact file and Windows path notes.

## Install your first environment

The reference template uses the public `python:3.12-slim` image and creates a
staged project:

```sh
agens install reference-template
agens start reference --project smoke
agens exec reference -- python --version
agens stop reference
```

Or open the desktop app and use **Add Environment**.

For a desktop environment, install a template whose image contains a desktop and
enables `runtime.cua`. When a desktop is enabled, GUI work must use `cua.*` only.
Shell tools still work in both headless and desktop environments for commands,
files, and tests; SSH is available with or without a desktop. For a staged
project, install a template with a staged workflow and start it with `--project`.

## Platform notes

### Linux

- Docker Engine or Podman.
- Add your user to the `docker` group, or use rootless Podman.
- The desktop app needs X11 or Wayland libraries; see
  [INSTALL.md](../full-install.md) if Electron does not open.

### macOS

- Docker Desktop.
- Apple Silicon runs `linux/amd64` images unless the image and Cua driver provide
  an arm64 build.
- Docker Desktop must be allowed to share `~/Documents/agens`.

### Windows

- Docker Desktop with the WSL2 backend.
- Use PowerShell for the installer.
- MCP clients should launch `agens mcp` with the same user and data
  directory as the CLI.
- If `agens` is not on PATH, use `node` plus the absolute path to
  `bin/agens.mjs`.

## Current release

Managed agens Cloud environments are not included in this release. Install and
run environments locally. Remote GPU execution is optional and uses Vast.ai.

## Next

- [Quickstart](quickstart.md)
- [Using agens](using-agens.md)
- [Environment variables](environment-variables.md)
- [Troubleshooting](troubleshooting.md)
