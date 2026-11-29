# What is agens?

agens is an **MCP-native environment broker**. It installs a containerized Linux
environment and exposes it to an MCP-capable agent through one MCP server:
`agens mcp`.

The agent can inspect environments, start one, run shell commands, use a desktop,
read skills, follow workflows, and work inside a persistent project. You can
watch the same desktop through the agens app and take control whenever you want.

```text
Your agent (Claude Code, Codex, OpenCode, …)
        │ MCP
        ▼
agens mcp
        │
        ▼
agens session manager
        ├─ Docker / Podman
        ├─ persistent workspace
        ├─ optional desktop / Cua
        ├─ skills and workflows
        └─ host-side MCP servers
        │
        ▼
Linux container with tools
```

## The three layers

agens has three layers:

| Layer | What it is |
|---|---|
| **Template** | A folder describing an environment: image, resources, skills, workflows, MCP servers, and optional GPU settings |
| **Environment** | An installed template plus a container, workspace, and agent-facing tools |
| **Project** | One task inside an environment, optionally split into reviewed stages |

A template is a description. Installing it creates an environment. Starting it
creates a session. A project gives the agent a scoped place to work.

## What you can do with it

- Give an agent a real Linux shell and a persistent workspace.
- Give it a live desktop when the task needs a GUI or browser.
- Install tools, skills, and workflows with the environment instead of rebuilding
  the agent’s context every time.
- Connect host-side MCP servers for GitHub, browsers, databases, and other
  services.
- Run work as a staged project with deliverables, questions, reviewer approval,
  and final delivery.
- Use a remote GPU through Vast.ai when the task needs more compute.
- Watch, take over, and audit what the agent is doing.

## What agens is not

- It is not a model or an agent. You bring the agent; agens provides the
  environment and the MCP surface.
- It is not a hosted desktop service in this release. Environments run on your
  machine.
- It is not a way to give an untrusted image full host access. agens runs
  containers with dropped capabilities and no Docker socket.
- Managed agens Cloud environments are not part of this release.

## What runs where

- The **CLI** and **desktop app** run on your machine.
- The **environment** runs in Docker or Podman.
- **Skills and workflows** are installed into the environment’s data directory
  and served through agens.
- **MCP servers** linked by a template run on the host, not inside the container.
- **Remote GPU** work runs on a Vast.ai instance when a template enables
  `spec.cloud-gpu`.

## Current release

Available:

- local environments
- desktop and headless environments
- shell and file tools
- persistent workspaces
- skills, workflows, and project scripts
- staged projects with review and loops
- SSH terminals
- environment variables through `.env`
- Vast.ai remote GPU execution

Not included:

- managed agens Cloud environments
- production GPU providers other than Vast.ai

Continue with [Features](features.md), [How agens works](how-it-works.md), or
[Installation](installation.md).
