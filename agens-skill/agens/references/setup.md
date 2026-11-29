# Connecting an agent to agens

agens's MCP server is one command:

```sh
agens mcp
```

It runs on stdio, so the agent's client starts it as a subprocess. There is no
port, no token, and no daemon to keep alive. The server talks to the same
`~/.agens` state the CLI uses, so an environment the user started from a terminal
is immediately available to the agent, and vice versa.

## Contents

- [Before you connect](#before-you-connect)
- [Claude Code](#claude-code)
- [Codex](#codex)
- [OpenCode](#opencode)
- [Any other MCP client](#any-other-mcp-client)
- [Windows](#windows)
- [Verify the connection](#verify-the-connection)
- [Multiple machines and shared state](#multiple-machines-and-shared-state)
- [If the agent cannot see agens](#if-the-agent-cannot-see-agens)

## Before you connect

agens needs three things on the machine that runs it:

1. Node.js 22.12 or newer and the `agens` binary on PATH (`npm link` from the
   agens project, or a global install).
2. A container engine: Docker Desktop / Docker Engine, or Podman. `docker info`
   must succeed.
3. `git` on PATH if environments will be installed from GitHub.

Check all three at once:

```sh
agens doctor
```

## Claude Code

```sh
agens agents install claude --write
```

or add it by hand to `.mcp.json` in the project root (project scope) or your user
MCP config (global scope):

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

Claude Code then lists 21 `mcp__agens__*` style tools. If the model calls an
environment tool before any environment exists, it gets a listing back - that is
normal, not an error.

## Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.agens]
command = "agens"
args = ["mcp"]
```

Or generate it:

```sh
agens agents install codex --write
```

## OpenCode

`opencode.json`:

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

Or `agens agents install opencode --write`.

## Any other MCP client

Print the generic block and paste it wherever the client reads server
definitions:

```sh
agens agents config generic
```

```json
{ "mcpServers": { "agens": { "command": "agens", "args": ["mcp"] } } }
```

If the client cannot find `agens` on PATH, use the absolute interpreter and
entry point instead:

```json
{
  "mcpServers": {
    "agens": {
      "command": "node",
      "args": ["/absolute/path/to/agens/bin/agens.mjs", "mcp"]
    }
  }
}
```

Keep the server name `agens`: the skill and the tool names assume it.

## Windows

`agens` on Windows is an npm shim, so a client that refuses `.cmd` shims
should launch Node directly:

```json
{
  "mcpServers": {
    "agens": {
      "command": "node",
      "args": ["C:\\path\\to\\agens\\bin\\agens.mjs", "mcp"]
    }
  }
}
```

The agent runs on Windows; the environments are still Linux containers, so all
paths *inside* an environment use forward slashes. Docker Desktop must share the
user home directory so `~/.agens/envs/<name>/workspace` can be bind mounted.

## Verify the connection

From the agent, in this order:

```
agens:envs_list        → at least one environment, or "none installed"
agens:envs_status      → session list (may be empty)
agens:envs_start({env})→ a sessionId and a briefing
```

From a terminal, the equivalent checks:

```sh
agens doctor
agens list
agens status
```

A connection that lists environments but fails to start one is a container-engine
problem, not an MCP problem. `agens logs <env> --container` shows the engine's
side.

## Multiple machines and shared state

`~/.agens` is the whole state: installed environments, their workspaces, session
records, MCP registry, and activity journals. Set `AGENS_HOME` when the agent and
the terminal must point at the same place:

```sh
AGENS_HOME=/srv/agens agens serve
```

The agent's MCP server must then run with the same `AGENS_HOME`, otherwise it
sees an empty catalog. Two agens processes on one machine are fine, but only one
should own a given environment: a container name is per environment, not per
process.

`agens serve` runs the JSON API for the desktop UI. It is not needed for MCP.

## If the agent cannot see agens

| Observation | Cause | Fix |
|---|---|---|
| no `envs_*` tools at all | server not configured or client not restarted | add the block above, restart the client |
| client says the server exited | `agens` not on PATH for the client | use `node` plus the absolute `.mjs` path |
| `No container runtime found` | Docker/Podman missing or not running | start the engine; `agens doctor` |
| agent sees zero environments | different `AGENS_HOME` | align `AGENS_HOME` in the client config |
| `envs_start` fails on pull | no network or a private registry | load the image locally, or install an environment that exists |
