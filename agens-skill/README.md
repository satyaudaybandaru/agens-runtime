# agens — an agent skill for using agens

A [Agent Skills](https://agentskills.io/specification)-format skill that teaches an
AI agent how to work with [agens](https://github.com/satyaudaybandaru/agens-runtime): what it is, how to pick and
start an environment, how to act inside it, and how to behave while a human is
watching.

agens's 21 MCP tools are documented at high level only — when to use each and what
it takes, including the staged-project and remote-GPU tools. Exact tool names and
input schemas come from the server itself (`envs_tools`) when the agent connects,
which is the right place for detail.

## Contents

- [What this is for](#what-this-is-for)
- [Layout](#layout)
- [Install](#install)
- [Install into a specific agent](#install-into-a-specific-agent)
- [What the agent gets](#what-the-agent-gets)
- [Limits of this skill](#limits-of-this-skill)
- [Check it before publishing](#check-it-before-publishing)
- [Keeping it accurate](#keeping-it-accurate)

## What this is for

An agent that has never seen agens wastes its first few calls discovering the shape
of the thing: does it need a session id, where do files persist, what happens when
a human takes control, when should it stop. This skill answers those once, so the
agent spends its context on the task instead.

It also encodes the rules that keep a shared machine sane: only `/workspace`
persists, credentials are never improvised, a person holding control is waited on
rather than retried, and every run ends with a stop and an honest report.

## Layout

```text
agens/
  SKILL.md                            name + description + the core loop
  references/
    setup.md                          connect the agens MCP server to a client
    mcp-tools.md                      all 21 tools: when to use, what it takes
    environments.md                   what an environment is made of, what persists
    patterns.md                       recipes: research, builds, data, GUI QA, handoff
    troubleshooting.md                real error strings and what to do about each
```

One `SKILL.md`, five reference files, all linked directly from it. No scripts: an
agent acts on environments through MCP tools, not helper programs.

## Install

The skills CLI drops it into whichever agents you use:

```sh
npx --yes skills@latest add ./agens-agent-install-skill
```

or from a repository once you push it:

```sh
npx --yes skills@latest add <owner>/<repo> --path agens-agent-install-skill
```

Pointed at a specific agent rather than all of them:

```sh
npx --yes skills@latest add ./agens-agent-install-skill --agent claude-code
npx --yes skills@latest add ./agens-agent-install-skill --agent codex
npx --yes skills@latest add ./agens-agent-install-skill --agent opencode
```

## Install into a specific agent

Copy the skill folder where that agent reads skills, keeping the directory name
`agens` (the spec requires `name` to match it):

| Agent | Destination |
|---|---|
| Claude Code | `~/.claude/skills/agens/` (user) or `.claude/skills/agens/` (project) |
| Codex | `~/.codex/skills/agens/` |
| OpenCode | `~/.config/opencode/skill/agens/` |
| Cursor, other skill-capable clients | the client's skills directory |
| No skills support | paste `agens/SKILL.md` into the system prompt or project rules, and keep the reference files reachable as files |

The skill assumes the agens MCP server is configured too. It is one command, and
`references/setup.md` covers every client:

```sh
agens agents install claude --write
```

## What the agent gets

**At startup**, only ~100 tokens: the skill's `name` and `description`, which is
what makes it trigger on the right task — a sandboxed computer, a browser, a
toolchain the host lacks, an untrusted install, or any mention of `agens`,
`envs_start`, or a `sess-…` id.

**When it activates**, the core loop in `SKILL.md`: pick deliberately, start once,
read the briefing, discover tools before calling them, work in verifiable steps,
stop when finished — plus the rules about persistence, credentials, and control.

**When a task needs it**, one reference file at a time: tool arguments,
environment anatomy, a task recipe, or the meaning of an error message it just hit.

## Limits of this skill

- It documents the *surface*, not the catalog. What environments exist, what tools
  each one has, and which MCP servers are linked are all read at run time
  (`envs_list`, `envs_tools`) because they differ per machine and change per release.
- It does not create or publish templates. Authoring is a different skill; the
  template format lives in agens's own `docs/reference`.
- It assumes a working install. It cannot help an agent when Docker is not running —
  that is a message for the human, and `references/troubleshooting.md` says so.

## Check it before publishing

```sh
npx --yes skills-ref@latest validate ./agens-agent-install-skill/agens
# or the structural checks by hand:
awk 'END{print "SKILL.md lines:", NR}' ./agens-agent-install-skill/agens/SKILL.md
grep -c "" ./agens-agent-install-skill/agens/references/*.md
```

Checks worth making by eye: frontmatter parses, `name` matches the folder, the
description says both what and when, `SKILL.md` stays under 500 lines, and every
reference file is linked from `SKILL.md` rather than chained from another file.

## Keeping it accurate

Two things drift: the tool list and the error strings.

```sh
# tools: name and required arguments
node --input-type=module -e '
const { AGENS_TOOLS } = await import("./dist/mcp/server.js");
for (const t of AGENS_TOOLS)
  console.log(t.name, JSON.stringify(t.inputSchema.required ?? []));
'

# error strings worth quoting
grep -rhoE "\"[A-Z][^\"]{15,120}\\.(\"| )" src/mcp/server.ts src/runtime/session.ts | sort -u
```

Compare against `references/mcp-tools.md` and the tables in
`references/troubleshooting.md`.
