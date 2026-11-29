# agens documentation

> **Docs site:** this folder is also the VitePress source for the published
> documentation. Run `npm install && npm run dev` here, or read
> [deploy/README.md](deploy/README.md) for the build and GitHub Pages workflow.

agens is an MCP-native environment broker. It installs containerized Linux
environments and exposes them to Claude Code, Codex, OpenCode, or any other
MCP-capable agent. The person can watch the desktop and take control from the
agens app.

## User documentation

Start with the [user guide](user/README.md).

| Guide | What it covers |
|---|---|
| [What is agens?](user/what-is-agens.md) | The product, the three layers, and what it is not |
| [Features](user/features.md) | What is available in this release |
| [How agens works](user/how-it-works.md) | Containers, sessions, storage, MCP, projects, and GPU execution |
| [Installation](user/installation.md) | Requirements, one-command install, source install, and first launch |
| [Quickstart](user/quickstart.md) | Install → first environment → connect an agent |
| [Using agens](user/using-agens.md) | Desktop app, CLI tasks, storage, updates, SSH, activity, and MCP |
| [Environment variables](user/environment-variables.md) | `.env` files, disclosure, upload, merge, and secrets |
| [Remote GPU with Vast.ai](user/cloud-and-gpu.md) | Vast.ai setup, GPU templates, jobs, costs, and limits |
| [Troubleshooting](user/troubleshooting.md) | Common installation, runtime, agent, and GPU problems |

## Advanced documentation

- [Installation and agent connection manual](full-install.md) — the full
  platform-by-platform install guide.
- [agens manual](MANUAL.md) — templates, staged projects, review, loops, CLI,
  and MCP tools.
- [How agens works](architecture.md) — runtime and architecture internals.
- [Template reference](reference/index.md) — every manifest field and the
  reference template.
- [Agent authoring guide](reference/agents.md) — how an agent should create a
  template with the user.

## Current release status

- **Local environments:** available.
- **Desktop app, CLI, MCP server, staged projects, skills, workflows, scripts,
  SSH, and `.env` files:** available.
- **Remote GPU:** Vast.ai is the supported production provider. More providers
  are planned.
