# agens installation and agent connection manual

This manual covers Linux, Windows, and macOS, plus connecting agens to Claude
Code, Codex, OpenCode, Cursor, and other MCP clients.

agens has two parts:

- **CLI/runtime** — `agens`, which installs, starts, stops, and exposes
  environments over MCP.
- **Desktop app** — the Electron UI for watching live desktops, stopping
  environments, collaborating, and managing storage.

You can use the CLI and MCP server without the desktop app. The desktop app is
optional and needs a graphical session.

## 1. Prerequisites

| Requirement | Notes |
|---|---|
| Node.js **22.12 or newer** | Node 24 LTS is recommended. Check with `node -v`. |
| npm and npx | Included with Node. Check `npm -v` and `npx -v`. |
| Docker Engine / Docker Desktop | Or Podman. The daemon must be running. |
| Git | Needed for `--remote` GitHub template installs. |
| `tar` | Needed for `.tar.gz` environment packs. Windows 10/11 includes `tar.exe`. |
| Graphical desktop | Only for the Electron UI. CLI and MCP can run headless. |
| Internet access | First npm install, Electron download, images, and skill links. |

Recommended free disk:

- ~500 MB for Node dependencies.
- ~300 MB for the Electron runtime.
- ~1–3 GB per desktop image.
- Additional space for persistent workspaces.

No sample environments or proprietary images are bundled. For a fresh-machine
test, use `reference-template`, which pulls the public `python:3.12-slim` image
and creates a staged project.

---

## 2. Common install steps

### 2.1 One command per platform

Use a normal desktop user account. Do not run the installer or the Electron app
as root. On Windows, do not use **Run as administrator**; the installer writes
only per-user paths and never needs elevation.

There are two install modes. Both build the CLI, put `agens` on PATH, create
the agens home, find the coding agents on the machine, register the `agens` MCP
server with each, copy the agens skill, and install/start a low-resource
background UI engine. The only difference is the desktop app.

| Mode | Linux/macOS | Windows | Installs |
|---|---|---|---|
| all (default) | `--all` | `-All` | CLI + MCP + engine + desktop app and shortcuts |
| CLI only | `--cli` | `-Cli` | CLI + MCP + engine; no desktop app |

There is no UI-only mode, and no mode skips MCP registration.

Linux and macOS:

```sh
bash scripts/install/install.sh --all        # from a clone of the project
bash scripts/install/install.sh --cli
# or, without a clone:
curl -fsSL <raw-url>/scripts/install/install.sh | bash -s -- --all --repo <repository-url>
```

Windows (PowerShell):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install\install.ps1 -All
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install\install.ps1 -Cli
powershell -NoProfile -File scripts\install\install.ps1 -All -RepoUrl <repository-url>
```

See what would change first with `--dry-run` / `-DryRun`. Re-running is safe:
files edited for the first time are backed up as `<file>.agens-backup`, and an
agent that already has an `agens` server is left alone rather than given a
second one.

Before any build or file write, the installer checks every dependency for the
selected mode. If anything is missing it prints the complete list at once, with
platform-specific install commands, and stops without touching the repository,
PATH, MCP configuration, or shortcuts. It never runs `apt`, `brew`, `winget`,
`choco`, `sudo`, or an elevated shell, and never installs Node, Docker, Git, or
system libraries. `npm ci`, the agens build, and the Electron download are
project dependencies, not system applications.

To have an AI agent perform the install, copy the prompt from
[README → Install with an AI agent](README.md#install-with-an-ai-agent). It
tells the agent to collect missing prerequisites, avoid system installs without
approval, run `--all`, open the UI after installation, and never start an environment.

| Option | Linux/macOS | Windows | Effect |
|---|---|---|---|
| mode | `--all` / `--cli` | `-All` / `-Cli` | full install or CLI + engine only |
| source | `--repo <url>` | `-RepoUrl <url>` | clone from this repository when there is no checkout |
| clone target | `--into <dir>` | `-Into <dir>` | where to clone (default `~/agens`) |
| engine port | `--port <n>` | `-Port <n>` | background engine port (default 7788) |
| data directory | `--home <dir>` | `-HomeDir <dir>` | agens home (default `~/Documents/agens`) |
| limit agents | `--agents a,b` | `-Agents a,b` | only configure these ids |
| skip project steps | `--skip-deps` `--skip-build` | `-SkipDeps` `-SkipBuild` | reuse existing dependencies or build output |
| skip registration | `--no-path` `--no-shortcuts` `--no-launch` | `-NoPath` `-NoShortcuts` `-NoLaunch` | do not edit PATH, skip desktop shortcuts, or skip the first app launch |
| preview | `--dry-run` | `-DryRun` | print every change, touch nothing |

Recognised agent ids: `claude`, `codex`, `opencode`, `gemini`, `cursor`,
`windsurf`, `copilot`, `zed`. An agent is detected from its command on PATH or
from its own configuration directory, so an editor installed from a package is
still found.

A fresh install deliberately publishes no environments: the installer writes an
empty marketplace index in the data directory and points
`AGENS_REGISTRY_FILE` at it from the shell startup file, the background engine,
and every agent MCP entry it writes. `agens list` and `search` therefore show
only what you install yourself. No sample or proprietary environments are
bundled.

The background engine runs at sign-in with low idle CPU and memory, skips the
background update sweep, and listens on `127.0.0.1:7788` (change it with
`--port`). The installer opens the desktop UI after a successful `--all`
install; the UI does not start at sign-in. Use `--no-launch` to skip the first
open, then open it from the registered app/shortcut or with `agens ui`. Turn the
engine on or off with:

```sh
agens ui-manager on      # install, enable, and start
agens ui-manager status
agens ui-manager off     # stop, disable, and remove the service
```

At the end the installer prints `Setup Successful`, which agents were configured,
and — for anything it could not configure — the exact MCP object, OpenCode
shape, Codex TOML block, and skill paths to add by hand.

What it changes:

- **PATH** — appends a marked block to `~/.bashrc`, `~/.zshrc`, or `~/.profile`
  (Linux/macOS), or the user `Path` and `AGENS_REGISTRY_FILE` variables
  (Windows).
- **Agents** — one MCP server entry per detected agent plus a `agens` skill
  folder in its skills directory; unrelated keys in those files are preserved.
- **Background UI engine** — a per-user service: a systemd user unit
  `agens-ui.service` (with `loginctl enable-linger` when permitted, so it starts
  at boot), a launchd agent `dev.agens.ui`, or a Task Scheduler logon task
  `agens-ui`. It runs `agens serve --no-update-sweep` on `127.0.0.1:7788`.
  If Task Scheduler is unavailable, Windows falls back to a per-user Startup
  folder launcher; neither path needs administrator rights. This service starts
  at sign-in; the desktop UI does not.
- **Desktop app** (only with `--all`) — a Linux application entry and desktop
  shortcut, a macOS `~/Applications/agens.app` plus desktop alias, or Windows
  Start Menu and desktop shortcuts. The installer opens the app once after
  installation; use `--no-launch` to skip that.
- **agens home** — creates `<data>/{envs,runtime,logs,cache,skills}` with mode
  `0700`, and records the location in `~/.config/agens/location.json`. The default
  is `~/Documents/agens`, chosen so it is visible and never mistaken for a build
  artifact. Nothing in an existing home is deleted.
- **Data location** — change it later with `agens home <directory> [--move]`,
  or in the desktop app under **Settings → Data location**. The desktop app and
  agents launched from a dock or taskbar find the data through that recorded
  pointer, so the background engine intentionally does not pin `AGENS_HOME`.
  Moving while the engine runs requires a restart; stop environments first.

**Isolation boundary.** The installer can stop agens from handing host paths,
container names, and volume names to an agent — it does, and skills, workflows,
and file copies all travel through agens's tools. It cannot hide the container
engine from a process that already has access to it. If the account running your
AI agent is in the `docker` group (Linux) or can use Docker Desktop (macOS,
Windows), that agent can reach every container directly and bypass agens. The
installer says so when it detects the group. Strict isolation means running the
agent as a different OS user without container access, or inside a VM.

### 2.2 Uninstall

Preview first, then run the uninstaller:

```sh
bash scripts/uninstall/uninstall.sh --dry-run
bash scripts/uninstall/uninstall.sh
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall\uninstall.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall\uninstall.ps1
```

It removes the background service, desktop app and shortcuts, CLI link and
wrapper, PATH and registry entries, MCP registrations, copied skills, caches,
runtime state, and logs.

It keeps your data:

- `<data>/envs` — installed environments and workspaces
- `<data>/projects` — staged projects and their state
- `<data>/catalog.json`, `config.json`, `mcps.json` — installed environment
  metadata, settings, and MCP credentials
- `<data>/.agens-registry.json` — your marketplace index
- `~/.config/agens/location.json` — the recorded data location, so a reinstall
  finds the same data

It does **not** touch Docker containers, images, or volumes, or Node, Docker,
Git, or any other software. The source checkout is not deleted.

To only stop the background engine, use `agens ui-manager off`. If the CLI has
already been removed, the manual fallback is:

```sh
# Linux
systemctl --user disable --now agens-ui.service && rm -f ~/.config/systemd/user/agens-ui.service
# macOS
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/dev.agens.ui.plist 2>/dev/null
```

```powershell
Unregister-ScheduledTask -TaskName "agens-ui" -Confirm:$false
```

### 2.3 Doing it by hand

The steps below are what the installer automates.

```sh
git clone <repository-url> agens
cd agens
node -v                    # must be v22.12.0 or newer
npm ci                     # use npm install if you are changing dependencies
npm run build:all          # build the CLI, API, and desktop UI
npm link                   # puts agens and agens on PATH
agens doctor
```

`npm run build` builds the CLI/API only. `npm run build:all` also builds the UI
assets.

If `npm link` is not appropriate, use `node bin/agens.mjs <command>` from
the project folder, or configure the MCP client with an absolute path as shown
below.

### 2.4 Verify the installation

```sh
agens --version
agens doctor
agens agents config generic
```

`doctor` should report Docker as available. If the Cua driver files are missing,
desktop environments will fail but shell-only environments can still work.

### 2.5 Download Electron once

Electron downloads its runtime on first use. To do it before opening the app:

```sh
npx electron --version
```

This needs network access once (about 100 MB).

---

## 3. Linux

With [section 2.1](#21-one-command-per-platform) the installer does 3.3 and 3.4
for you; the container engine still has to be installed by hand.

### 3.1 Install Docker

Install Docker Engine from the official instructions for your distribution:
<https://docs.docker.com/engine/install/>

For Ubuntu/Debian, after installing Docker:

```sh
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
newgrp docker
docker run --rm hello-world
```

Log out and back in if the group change does not apply to new terminals.

### 3.2 Install Node.js 22.12+ or 24

Using nvm:

```sh
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
source ~/.bashrc
nvm install 24
nvm use 24
node -v
```

Or install `nodejs`/`npm` from your distribution or NodeSource, as long as the
version is 22.12 or newer.

### 3.3 Install and verify agens

```sh
cd ~/agens
npm ci
npm run build:all
npm link
agens doctor
```

If `agens` is not found after `npm link`:

```sh
npm config get prefix
```

Add `<prefix>/bin` to `PATH`, then run `npm link` again.

### 3.4 Electron dependencies

The Electron UI needs a graphical session. On headless servers, use the CLI and
MCP only.

On Ubuntu/Debian, if Electron fails with missing shared libraries, install the
usual desktop libraries:

```sh
sudo apt-get update
sudo apt-get install -y \
  libnss3 libgtk-3-0 libgbm1 libxss1 libasound2t64
```

On distributions where `libasound2t64` does not exist, use `libasound2`.

### 3.5 Start the desktop app

Open the **agens** app entry or shortcut, or run:

```sh
agens ui
```

The first run may take longer while Electron downloads. The app uses the
background engine on `127.0.0.1:7788` when it is running, and otherwise starts
its own API.

Wayland note: if the window is blank or fails to appear, force XWayland:

```sh
ELECTRON_OZONE_PLATFORM_HINT=x11 agens ui
```

### 3.6 Test an environment

The reference template uses the public `python:3.12-slim` image and creates a
staged project:

```sh
agens install reference-template
agens start reference --project smoke
agens exec reference -- python --version
agens stop reference
```

The project is kept under `~/Documents/agens/projects/reference/smoke/`.
Start the environment again with the same project name and the files are still
there.

SELinux note: if the container cannot write to the bind-mounted workspace,
disable SELinux labeling for that environment in its manifest:

```yaml
container:
  extraArgs: ["--security-opt", "label=disable"]
```

This is a per-environment workaround; review your security policy before using
it broadly.

---

## 4. macOS

The installer in [section 2.1](#21-one-command-per-platform) covers 4.3 and the
launchd service; Docker Desktop still has to be installed by hand.

### 4.1 Install Docker Desktop

Install Docker Desktop for Mac from <https://www.docker.com/products/docker-desktop/>.
Start Docker Desktop and wait for “Docker Desktop is running”.

```sh
docker run --rm hello-world
```

Docker Desktop’s default file sharing includes your home directory, so the
default `~/Documents/agens` location works.

### 4.2 Install Node.js

Using nvm:

```sh
brew install nvm
mkdir -p ~/.nvm
```

Follow the Homebrew nvm shell setup, then:

```sh
nvm install 24
nvm use 24
node -v
```

Alternatively install Node 22.12+ from <https://nodejs.org/> or Homebrew.

### 4.3 Install Git and agens

```sh
xcode-select --install      # if Git is not already installed
cd ~/agens
npm ci
npm run build:all
npm link
agens doctor
```

On Apple Silicon, npm’s global bin directory is usually `/opt/homebrew/bin`.
Make sure that directory is on `PATH`. On Intel Macs it is usually
`/usr/local/bin`.

### 4.4 Start the desktop app

Open the **agens** app from `~/Applications` or the desktop alias, or run:

```sh
agens ui
```

If macOS shows a security/Gatekeeper warning on first launch, allow the app in
System Settings → Privacy & Security. The Electron runtime is downloaded from
the official Electron distribution.

### 4.5 Apple Silicon and Cua

The bundled driver under `vendor/cua/linux-x64` is an x86-64 Linux binary. This
matches the common amd64 desktop images, which Docker Desktop runs under
emulation on Apple Silicon.

If you use a native arm64 Linux image with a desktop, you must provide an arm64
Cua driver in `vendor/cua/linux-arm64` and set:

```sh
export AGENS_CUA_ARCH=arm64
```

Without that driver, use an amd64 image or disable Cua/desktop in the template.

### 4.6 Test

```sh
agens install reference-template
agens start reference --project smoke
agens exec reference -- python --version
agens stop reference
```

Then open the UI with `agens ui` and use **Add Environment** or the existing
environment list.

---

## 5. Windows

`scripts\install\install.ps1` ([section 2.1](#21-one-command-per-platform))
covers 5.3, 5.4, the background engine task, and the agent configuration in 5.7;
Docker Desktop still has to be installed by hand.

### 5.1 Install Docker Desktop

Windows 10/11 64-bit is required. Enable hardware virtualization.

1. Install Docker Desktop from
   <https://www.docker.com/products/docker-desktop/>.
2. Choose the **WSL 2** backend.
3. Start Docker Desktop and wait until it is running.
4. In PowerShell:

```powershell
docker run --rm hello-world
```

If bind mounts fail, open Docker Desktop → Settings → Resources → File sharing
and make sure the drive containing your home directory and the agens project is
shared. Restart Docker Desktop after changing it.

### 5.2 Install Node.js 22.12+ or 24

Install the Windows installer from <https://nodejs.org/>. Use the LTS or Current
release that is 22.12 or newer. In a new PowerShell window:

```powershell
node -v
npm -v
npx -v
```

### 5.3 Install Git and get the project

Install Git for Windows from <https://git-scm.com/download/win>. Windows 10/11
also includes `tar.exe`.

```powershell
cd C:\Users\<you>
git clone <repository-url> agens
cd agens
npm ci
npm run build:all
npm link
agens doctor
```

If PowerShell cannot find `agens`:

```powershell
where.exe agens
npm config get prefix
```

Add the npm global bin directory (usually `%APPDATA%\npm`) to your user `PATH`,
then open a new terminal and run `npm link` again.

If PowerShell blocks the generated `.ps1` shim with an execution-policy error,
use `agens.cmd`, or use the explicit Node form:

```powershell
node .\bin\agens.mjs doctor
```

### 5.4 Start the desktop app

Open **agens** from the Start Menu or desktop, or run:

```powershell
agens ui
```

The first launch downloads Electron. The app uses the background engine at
`http://127.0.0.1:7788` when it is running, and otherwise starts its own API.

### 5.5 Test an environment

```powershell
agens install reference-template
agens start reference --project smoke
agens exec reference -- python --version
agens stop reference
```

The persistent folder is:

```text
C:\Users\<you>\Documents\agens\envs\shell\workspace
```

### 5.6 WSL2

You can run the CLI and MCP server inside WSL2 instead of native Windows:

1. Enable Docker Desktop → Settings → Resources → WSL Integration for your
   distribution.
2. Install Node 22.12+ inside WSL.
3. Clone agens inside the WSL home directory.
4. Run `npm ci`, `npm run build:all`, `npm link`, and `agens doctor` inside
   WSL.

Use one environment consistently. A Windows-native agens installation uses
`C:\Users\<you>\Documents\agens`; a WSL installation uses
`/home/<you>/Documents/agens`. Sessions and environments are not shared between
the two. The Electron UI is easiest to run from the native Windows installation.
A WSL CLI plus a native Windows UI will not see the same environments.

### 5.7 MCP configuration on Windows

Some MCP clients do not execute npm’s `.cmd` shims reliably. The most portable
configuration uses `node` directly:

```json
{
  "mcpServers": {
    "agens": {
      "command": "node",
      "args": [
        "C:/Users/<you>/agens/bin/agens.mjs",
        "mcp"
      ]
    }
  }
}
```

Use forward slashes in JSON paths. For Codex TOML, use the same idea:

```toml
[mcp_servers.agens]
command = "node"
args = ["C:/Users/<you>/agens/bin/agens.mjs", "mcp"]
```

### 5.8 Source install vs a released Windows build

For your own testing, no Windows build is required. The source workflow in this
manual is fully supported: install Node and Docker Desktop, run
`npm run build:all`, `npm link`, and `agens ui` from PowerShell.

A packaged Windows build is a distribution convenience, not a functional
requirement. This repository does **not** currently publish a signed `.exe` or
MSI. If you distribute agens to non-developers, a proper Windows release should
include:

1. The Electron desktop app and its UI assets.
2. The `agens` command or a launcher for `agens mcp`, because MCP
   clients start the CLI independently of the desktop window.
3. Documentation or an installer step for Node.js, Docker Desktop/WSL2, and the
   `~/Documents/agens` data directory.

A UI-only installer created with electron-builder is possible, but it would not
remove the Node/Docker requirements for the CLI and agent connections. Until a
full release pipeline is added, use the source installation above.

---

## 6. Connect agents

Before configuring an agent, make sure the command resolves:

```sh
agens --version
```

On Windows, `where.exe agens` should print one or more shims. If not, use
the explicit `node` + absolute `bin/agens.mjs` form from section 5.7.

### 6.1 Claude Code

Project-scoped configuration is written to `.mcp.json`:

```json
{
  "mcpServers": {
    "agens": {
      "command": "agens",
      "args": ["mcp"]
    }
  }
}
```

Let agens write it:

```sh
cd your-project
agens agents install claude --write --project .
```

Or use the Claude Code CLI:

```sh
claude mcp add agens -- agens mcp
```

Restart Claude Code, approve the project MCP server if prompted, and use
`/mcp` to confirm that `agens` is connected.

### 6.2 Codex

agens writes `~/.codex/config.toml`:

```sh
agens agents install codex --write
```

The result is:

```toml
[mcp_servers.agens]
command = "agens"
args = ["mcp"]
```

Restart Codex and check its MCP server list.

### 6.3 OpenCode

agens writes project `opencode.json`:

```sh
cd your-project
agens agents install opencode --write --project .
```

The result is:

```json
{
  "mcp": {
    "agens": {
      "type": "local",
      "command": ["agens", "mcp"],
      "enabled": true
    }
  }
}
```

Restart OpenCode and open its MCP panel.

### 6.4 Cursor and other MCP clients

Use the generic JSON form:

```sh
agens agents config generic
```

Then add it to the client’s MCP configuration:

```json
{
  "mcpServers": {
    "agens": {
      "command": "agens",
      "args": ["mcp"]
    }
  }
}
```

For clients that launch the command without a shell, or on Windows, use the
absolute Node form from section 5.7.

### 6.5 First agent test

Ask the agent to run a reference-template test:

> Use the `agens` MCP server. Call `envs_list`, start `reference` with project
> `smoke`, run `python --version`, read the project status, and stop the
> environment.

Agents that start environments through MCP appear in the UI’s **Agent (In Use)**
column using the name reported by the MCP client. Environments started manually
through the CLI show `—`.

### 6.6 Lifecycle notes for agents

- `envs_start` starts or reuses an environment.
- `envs_call` invokes `shell.*`, `cua.*`, or `mcp.<server>.*` tools.
- `envs_stop` stops the container and keeps persistent storage.
- `envs_remove` preserves storage by default; it deletes storage only when
  `deletePersistentStorage` is true.
- When the MCP process exits, agens schedules a stop after the detach grace
  period unless a person is actively using the environment.

---

## 7. Using the desktop app

Open the registered **agens** app/shortcut, or run:

```sh
agens ui
```

The desktop UI does not start at sign-in. From a source checkout, `npm run ui`
rebuilds before launching.

What to expect:

- **Environments list** — search, status/agent filters, Start & Connect,
  Connect, Stop, and delete.
- **Environment detail** — skills, image details, workspace, template source,
  container stats, agent state, live desktop.
- **Connect / Start & Connect** — opens the live desktop in a separate agens
  window.
- **Stop** — confirms first; if an agent is attached, warns that the agent is
  working and notifies it after confirmation.
- **Delete** — a running environment is stopped first. The delete dialog has a
  **Delete persistent storage** checkbox; leave it unchecked to keep workspace
  files.
- **Collaborate** — lets you click and type in the desktop while the agent is
  attached; clicks and Enter are reported to the agent. Starting it shows a
  five-second toast (no permanent overlay, and the pointer stays a normal
  arrow); ending it blocks further input and notifies the agent.
- **Connect with SSH** — available on every running environment. agens prepares
  `sshd` on first connect and, when the image does not include it, installs
  `openssh-server` through the image’s package manager. The button enables
  collaboration and opens a real SSH terminal in a separate agens window. agens
  publishes SSH on loopback only, installs an ephemeral key, and connects with
  the bundled Node SSH client, so the host does not need an `ssh` binary.
- **Toasts** — bottom-left, sized to their text, each with an icon that matches
  the outcome: check mark for success, info mark for a neutral note, warning
  triangle for a caution (pending updates, unavailable SSH), and a cross for a
  failure. They fade on their own; the collaboration notice lasts five seconds
  and no longer sits over the live screen.
- **Share activity** — the SSH terminal and the live desktop have the same
  switch. It controls whether terminal commands and desktop clicks/Enter are
  sent to the agent. When off, the person can keep working; the agent receives
  no command or interaction details until it is switched back on.
- **Agent messages** — the agent's `send_quickandshort_message` tool is listed
  from the start but works only while you are collaborating; called outside
  collaboration it returns an error and sends nothing. A message appears in the
  title-bar notification center and as a top-right popup on the current screen.
  Long messages are shortened in the list and expand on click; the notification
  panel is scrollable. The notification center holds only these agent messages:
  the activity you share while collaborating goes to the agent and is never
  listed as a notification.
- **Updates** — every install remembers its source. When the app starts, when an
  environment starts, and on demand, agens compares the installed template,
  skills, workflows, MCP list, and container settings with the source. An
  environment with something to apply shows an `Update` chip next to its version
  and an `Update` button in its row. Clicking either opens a dialog that lists
  what changed and applies it: skill and workflow files are replaced, new MCP
  servers are linked, dropped MCP servers are unlinked from that environment
  only (their global config and credentials stay), and the container is removed
  and rebuilt from the new template when its image or settings changed. The
  persistent workspace is never deleted, and a running environment is restarted
  with an agent notice. The environment detail page repeats this under
  **Updates** with a **Check now** action, and the header button checks all
  environments.
- **MCP servers** — settings → MCP servers lists every host-side MCP. MCP
  servers are not installed inside environment containers; a template links
  only its own MCP names to that environment. Unconfigured servers appear first
  with a warning. Configure opens a credential form for environment-variable or
  header auth; OAuth servers open the provider's sign-in page and complete a
  loopback callback.
- **MCP from the CLI** — `agens mcp list` shows status and linked
  environments; `agens mcp configure <name> --env KEY=VALUE` (or
  `--header`), `agens mcp sign-in <name>`, `agens mcp test <name>`,
  `agens mcp enable/disable/remove`, and `agens mcp link/unlink` manage
  them. `agens start` and `connect` print the required commands when a
  linked MCP is missing credentials.
- **Workflows** — a template can install local/GitHub workflow bundles. The
  main workflow file is loaded when the environment connects; secondary files
  are listed and read on demand by the agent. See `reference-template/README.md` for the
  complete schema.
- **Activity** — every environment keeps a journal in
  `~/Documents/agens/logs/activity/<env>.jsonl` (agens-wide events such as MCP
  configuration and sign-ins go to `global.jsonl`). The Activity page lists all
  environments; each event is one line that expands to the full tool, arguments,
  response, session, and agent. From the terminal:
  `agens logs <env>`, `--tail`, `--head`, `--follow`, `--full`,
  `--kind tool.call`, `--actor agent`, `--since 6h`, `--grep`, `--json`, and
  `--container` for the raw container stdout.
- Each terminal command is recorded in the session’s activity log and exposed
  through MCP `envs_status` (recent activity and sharing state). Collaboration
  start/end and sharing changes are also reported.

SSH notes:

- agens prepares `sshd` on first connect. If the image does not include it,
  agens installs `openssh-server` through the image’s package manager. An image
  without a usable package manager needs its own `sshd` and port `2222`.
- Containers created before this feature must be recreated once: stop and start
  the environment, or remove and reinstall it (persistent storage is kept).
  agens detects the missing port/capabilities and recreates a stopped container
  automatically.
- SSH access is bound to `127.0.0.1` and uses an ephemeral key installed into
  the container. It is intended for the local agens UI, not remote access.

If port `7788` is occupied, the Electron app tries `7789` and `7790`. If you
need a specific port, start the API yourself and then launch the UI:

```sh
agens serve --port 7788
agens ui
```

### Updating environments from the CLI

```sh
agens check-updates                    # every environment, one report
agens check-updates my-environment       # one environment
agens update --check --deep            # full file-by-file change list
agens update my-environment              # apply one update
agens update                           # apply every available update
agens update --json                    # machine-readable results
agens update --force --recreate        # reinstall and rebuild the container
agens update my-environment --no-restart # do not restart a running one
```

`agens inspect <environment>` ends with an **Updates** block that shows the
remembered source, when it was last checked, and what changed. `agens start`
and `agens connect` print the same notice before the environment starts;
pass `--no-update-check` to skip it.

Requirements and behaviour:

- Git sources need `git` on PATH. `git ls-remote` is used to spot a new commit
  without downloading anything; the repository is only fetched when an update is
  actually reported or applied.
- Checks are cached in `~/Documents/agens/catalog.json` for six hours, and the file list
  of the installed source is kept in `~/Documents/agens/cache/updates/<env>.files.json`.
  `--force` ignores the cache, `--deep` lists every changed file.
- An offline host is not an error: the check records
  `Could not reach <source>` and the environment still starts.
- Applying an update never deletes persistent workspace storage, MCP
  credentials, or OAuth tokens. MCP servers dropped by the new template are
  unlinked from that environment only and stay configured in agens.
- If the template's image or container settings changed, the container is
  removed and rebuilt on the next start; a running environment is restarted and
  its agent is notified.

---

## 8. Verification checklist

Run these after installation:

```sh
npm run check:template -- reference-template   # validate a template format
agens doctor
agens list
agens agents config generic
agens install reference-template
agens start reference --project smoke
agens exec reference -- python --version
agens stop reference
```

Check the project state:

```sh
agens project status reference smoke
ls ~/Documents/agens/projects/reference/smoke
```

Check deletion behavior:

```sh
# Keeps the project state. The image is deleted unless you pass --keep-image.
agens remove reference --keep-image

# Reinstall, then delete the project state explicitly
agens install reference-template
agens remove reference --delete-persistent-storage
```

Windows path equivalent:

```powershell
Get-Content "$HOME\Documents\agens\envs\shell\workspace\marker.txt"
```

Then launch `agens ui`, start an environment, and verify the live feed or
details. For a running environment, click **Connect with SSH**, run a command,
and toggle **Share activity** in both the terminal and live view to confirm the
switches stay in sync. Finally, connect one agent and ask it to call `envs_list`
and `envs_start`.

---

## 9. Troubleshooting

| Problem | What to check |
|---|---|
| `No container runtime found` | Install Docker Desktop/Engine or Podman. Start the daemon. Try `docker info`. Set `AGENS_DOCKER=podman` if using Podman. |
| `permission denied` on Docker socket | Add your user to the `docker` group (`sudo usermod -aG docker "$USER"`), then log out/in or run `newgrp docker`. |
| `docker: command not found` inside an MCP client | The client’s environment does not have Docker on PATH. Launch the client from a terminal where `docker` works, fix the desktop PATH, or set the client’s environment variables. |
| `agens` not found | Run `npm link` again. Check `npm config get prefix` and add its `bin` directory to PATH. On Windows use `where.exe agens`. |
| PowerShell blocks `agens.ps1` | Use `agens.cmd`, or set `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, or call `node .\bin\agens.mjs`. |
| Missing Cua driver | Check `agens doctor` for `cua.vendorPresent`. The default is `vendor/cua/linux-x64`. On arm64 use `AGENS_CUA_ARCH=arm64` only after adding an arm64 driver. |
| Desktop starts but live view is blank | Verify the image starts Xvfb/noVNC on the configured port. Check `agens logs <env> --container --tail 200` and the container’s port mapping. |
| Need to see what an agent actually did | `agens logs <env> --tail 100`, or the Activity page. Add `--full` for the arguments and response of each call. |
| `agens open` opened a browser | Expected when the agens desktop app is not running: the CLI asks the app for a viewer window, and otherwise opens the container's own live desktop page. Start the app (`agens ui`) to keep the desktop inside agens. |
| Electron window does not open on Linux | Run as a normal desktop user, install the Electron libraries from section 3.4, and try `ELECTRON_OZONE_PLATFORM_HINT=x11 agens ui`. |
| Electron is slow or fails on Windows/macOS | Make sure Docker Desktop is fully started and hardware virtualization is enabled. The first Electron launch downloads the runtime. |
| Skill install fails | Check `npx` and network access. Repository skills need a valid GitHub/npm source; for multi-skill repositories set `skill` in the template. |
| Workspace permission/SELinux issue | On Fedora/RHEL, try the `container.extraArgs: ["--security-opt", "label=disable"]` workaround or Podman. |
| API port 7788 busy | The UI tries 7789/7790. Check `agens ui-manager status`; for a fixed API run `agens serve --port <port>` first, then `agens ui`. |
| Agent does not see environments | Confirm the MCP client launches `agens mcp` with the same user/home as the CLI. The UI and WSL/Windows installations must share the same `~/Documents/agens`. |
| SSH button is missing | The environment is stopped, or `sshd` setup has not completed. Start it; agens prepares `sshd` on first connect. If the image has no usable package manager, add `openssh-server` and port `2222` to the image. |
| SSH terminal says `Unable to request a pseudo-terminal` or closes immediately | The container is missing `SYS_CHROOT`/`AUDIT_WRITE`. Stop and start the environment so agens recreates it with the SSH capabilities; older containers are recreated automatically when stopped. |
| Agent does not see terminal commands | Collaboration must be active and **Share activity** must be on. Check `envs_status` for `Activity sharing: on` and the recent activity log. |
| Update check reports `Could not reach …` | The source is offline, the repository moved, or `git` is not on PATH. The environment still runs; re-run `agens update --check --force <env>` with network access. |
| Update says the source is not remembered | The environment was installed before update tracking. Reinstall it from its directory, archive, or repository once; persistent storage is kept. |
| `Multiple .agens templates are in …` | A repository holds several templates and the install did not pin one. Reinstall with `--template <name>` so updates know which file to track. |
| Environment shows an MCP setup warning | Open Settings → MCP servers, fill the missing credential or complete the OAuth sign-in, then use **Test**. Reinstall does not erase saved MCP credentials. |
| OAuth sign-in does not finish | Keep the browser on the same machine. agens listens on `127.0.0.1`; a browser on another device cannot complete the loopback callback. Retry from Settings. |
| Workflow install fails | A folder source requires `main` (the entry file). Check that the local path is relative to the template or the GitHub tree URL is correct. Secondary files are optional. |
| Agent sees too much context | Only skill headers and the main workflow are loaded at connect time. Keep secondary workflow files separate; the agent reads them with `envs_workflow_read` when needed. |
| Stopping an environment did not delete files | This is intentional. Storage is preserved by default. Use Stop → delete with the storage checkbox, or `agens remove --delete-persistent-storage`. |

---

## 10. Uninstall and cleanup

Use the uninstaller from the repository:

```sh
bash scripts/uninstall/uninstall.sh --dry-run
bash scripts/uninstall/uninstall.sh
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall\uninstall.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall\uninstall.ps1
```

It removes the service, app and shortcuts, CLI link and PATH entries, MCP
registrations, copied skills, caches, runtime state, and logs. It keeps
`<data>/envs`, `<data>/projects`, the catalog/config/MCP credentials, the
marketplace index, and the recorded data location.

The uninstaller does not remove Docker containers, images, or volumes, and does
not remove Node, Docker, Git, or other software. If you want a full purge:

1. While agens is still installed, remove environments and their persistent
   workspaces:

   ```sh
   agens list
   agens stop <environment>
   agens remove <environment> --delete-persistent-storage
   ```

2. Run the uninstaller above.
3. Delete the kept data directory:

   ```sh
   rm -rf ~/Documents/agens
   rm -f ~/.config/agens/location.json
   ```

4. Optionally inspect and remove agens-created Docker artifacts:

   ```sh
   docker ps -a --filter label=com.agens.managed
   docker volume ls --filter name=agens-
   docker images
   ```

Removing those is optional and entirely manual. Environment images can be
large, and volumes can contain work you want to keep.
