# agens user guide

agens gives an MCP-capable agent a real Linux environment to work in: a
container with a shell, an optional desktop, persistent storage, skills,
workflows, and host-side MCP servers. You can watch the desktop and take over at
any time from the agens app.

This folder is the user guide. It explains what agens is, how to install it, how
to use it, how environment variables work, and how remote GPU execution works.

## Start here

If you are new to agens, read these in order:

1. [What is agens?](what-is-agens.md)
2. [Features](features.md)
3. [How agens works](how-it-works.md)
4. [Installation](installation.md)
5. [Quickstart](quickstart.md)

Then use the guide for the task you are doing:

| Guide | Use it for |
|---|---|
| [Using agens](using-agens.md) | The desktop app, common CLI tasks, storage, updates, SSH, activity, and MCP servers |
| [Environment variables](environment-variables.md) | Creating and uploading `.env` files, disclosure rules, merge behavior, and secrets |
| [Remote GPU with Vast.ai](cloud-and-gpu.md) | Vast.ai setup, `spec.cloud-gpu`, GPU jobs, costs, and current cloud limits |
| [Troubleshooting](troubleshooting.md) | Installation, container, agent, SSH, MCP, and GPU problems |

## Current release status

- Local environments, the desktop app, CLI, MCP server, staged projects,
  environment variables, and SSH are available.
- **Remote GPU execution is available through Vast.ai.** More GPU providers are
  planned.
- **Managed agens Cloud environments are not included in this release.** Use
  local environments, or Vast.ai for remote GPU work.

## Other documentation

- [Documentation index](../README.md)
- [Installation and agent connection manual](../full-install.md) — full
  platform-by-platform installation, verification, and uninstall details.
- [agens manual](../MANUAL.md) — templates, staged projects, review, loops, CLI,
  and MCP tools.
- [How agens works](../architecture.md) — runtime and architecture internals.
- [Template reference](../reference/index.md) — how to author an environment
  template.
- [Agent authoring guide](../reference/agents.md) — the process an agent should
  follow when creating a template.
