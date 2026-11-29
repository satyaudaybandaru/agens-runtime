# Quickstart

This is the shortest path from a fresh install to an agent working inside an
environment.

## 1. Install agens

Follow [Installation](installation.md), or run the one-command installer:

```sh
bash scripts/install/install.sh --all        # Linux and macOS
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install\install.ps1 -All   # Windows
```

Use `--cli` / `-Cli` if you do not want the desktop app. Both modes install and
start the background engine.

Check the install:

```sh
agens doctor
```

## 2. Start the desktop app

Open the registered **agens** app/shortcut, or run:

```sh
agens ui
```

The installer opens the app after installation. It does not start at sign-in;
open it later from the app/shortcut or with `agens ui`.


## 3. Add an environment

Use **Add Environment** in the app, or install from the CLI:

```sh
agens install reference-template
```

The reference template uses the public `python:3.12-slim` image and creates a
staged project.

For a desktop environment, install a template whose image already contains a
desktop and enables `runtime.cua`; GUI work then uses `cua.*` only. For a staged
project, install a template with a staged workflow.

## 4. Start it

In the app, click **Start & Connect**. From the CLI:

```sh
agens start reference --project smoke
```

For any other staged project:

```sh
agens start my-environment --project my-project --project-title "My project"
```

The environment is ready when the app shows **running** or the CLI reports
`State: ready`.

## 5. Connect an agent

Add the MCP server once:

```sh
agens agents install claude --write --project .
agens agents install codex --write
agens agents install opencode --write --project .
```

Or use the generic configuration:

```sh
agens agents config generic
```

Restart the agent if it was already running. Ask it to call `envs_list`; it
should see the installed environment.

The agent starts the environment lazily when it calls `envs_start`, so you do
not have to keep it running just to connect.

## 6. Work with the agent

Once attached, the agent can use:

- `shell.*` for headless commands and files;
- `cua.*` for a desktop;
- `envs_skills` and `envs_workflows` for the environment’s instructions;
- `mcp.<server>.*` for linked MCP servers;
- project and stage tools when the template is staged.

When the environment has a desktop, **GUI work must use `cua.*` only**. Do not
drive X through `shell.*`, scrape the viewer, or use Playwright/Puppeteer for
visible browser interaction. Use `envs_screenshot` or `cua.screenshot` for
screen evidence.

`shell.*` works in both headless and desktop environments for commands, files,
tests, and headless browser automation; it is not a GUI path. SSH is independent
of the desktop and CUA, and works in both modes.

You can watch the desktop, open an SSH terminal, or start collaboration from the
app. SSH is available for both headless and desktop environments; it does not
require CUA.


## 7. Stop or remove

Stop keeps the workspace:

```sh
agens stop shell
```

Remove the environment:

```sh
agens remove shell
```

Storage is kept by default. Use `--delete-persistent-storage` only when you are
sure you want to delete the workspace. `--keep-image` keeps the image for reuse.

## Next steps

- [Using agens](using-agens.md) — the app and everyday CLI tasks
- [Environment variables](environment-variables.md) — `.env` files and secrets
- [Remote GPU with Vast.ai](cloud-and-gpu.md) — GPU templates and jobs
- [Troubleshooting](troubleshooting.md) — when something does not start
