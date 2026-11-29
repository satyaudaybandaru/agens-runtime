# Using agens

This page covers everyday use: the desktop app, common CLI tasks, storage,
updates, SSH, activity, and MCP servers.

## The desktop app

Open the registered **agens** app/shortcut, or run:

```sh
agens ui
```

The app starts the local API on `127.0.0.1:7788` if the background engine is not
already running. The viewer and SSH ports are published on loopback only.

The app is never launched at sign-in. Check, start, or remove the background
engine independently:

```sh
agens ui-manager status
agens ui-manager on
agens ui-manager off
```


### Environment list

- Search by name, description, or tag.
- Filter by status and agent.
- **Add Environment** installs from a local template, archive, image, registry
  name, or GitHub repository.
- **Start & Connect** starts the environment and opens its desktop.
- **Connect** attaches to an existing session.
- The row menu includes stop, remove, SSH, and environment actions.
- An `Update` chip appears when the source has changes.

### Environment details

The detail page shows:

- description and use-for text
- image and installed version
- skills and workflows
- linked MCP servers
- workspace type and path
- container stats
- updates
- agent and session state
- the live desktop

The **⋯** menu includes **Upload env file** and other environment actions.


### Stop and remove

**Stop** keeps the container’s workspace and stops the process. If an agent is
working, the app warns you and notifies the agent after you confirm.

**Remove** deletes the installed environment. Persistent storage is kept unless
you check **Delete persistent storage** in the dialog. Images are removed unless
you keep them.

### Storage

The default workspace is a host directory:

```text
~/Documents/agens/envs/<environment>/workspace
```

A template can use a Docker volume instead. A volume is isolated from the host
filesystem; use `envs_copy` to move files in and out. A bind workspace is visible
on the host and convenient for a human editor, but it also lets same-user host
tools bypass agens’s file-tool audit.

Change the data directory with:

```sh
agens home <directory> --move
```

or from **Settings → Data location**.

### Updates

agens remembers where each environment came from. It compares the installed
template, skills, workflows, MCP list, and container settings with the source.

- The app checks when it starts, when an environment starts, and on demand.
- An environment with changes shows an `Update` chip.
- The update dialog lists what changed before applying it.
- Skill and workflow files are replaced.
- New MCP servers are linked; removed ones are unlinked from that environment
  only.
- If the image or container settings changed, the container is recreated on the
  next start.
- Persistent workspace storage, MCP credentials, and OAuth tokens are kept.

From the CLI:

```sh
agens check-updates
agens check-updates my-environment
agens update --check --deep my-environment
agens update my-environment
```

### Updating agens itself

The application has its own update manager, separate from environment updates.
Every build stamps the commit it was built from into `build-info.json`. When the
desktop UI launches, it asks `git ls-remote` whether the official
`satyaudaybandaru/agens-runtime` repository has moved; a cached answer avoids
repeating the network call for ten minutes.

- If a newer commit exists, a banner offers **Update now** and **Later**.
  Closing the banner leaves a blue **Update** button in the title bar; pressing
  it opens the banner again.
- **Update now** pulls the commit into the checkout this build came from. If
  that folder is missing it clones the repository there, then runs the
  checkout's installer (`scripts/install/install.mjs`) in the background. The
  UI streams the pull and installer output and asks for a restart when done.
- **Settings → Application updates** shows the running build, last check,
  target checkout, and a **Check now** button. The same check is available from
  the CLI.

```sh
agens app-update --check               # report the current and remote commit
agens app-update                       # pull and run the installer
agens app-update --dir ~/agens         # choose the checkout explicitly
agens app-update --repo <git-url> --ref <branch>
agens app-update --check --json
agens app-update --check --fake available   # preview the UI without touching git
```

`--fake available` and `--fake current` show what the update surfaces would look
like without contacting a repository. Fake apply jobs never create folders or
run the installer. The screenshots in [`screenshots/`](https://github.com/satyaudaybandaru/agens-runtime/tree/main/screenshots)
were made with this trigger.

### Activity

Every environment keeps a journal:

```text
~/Documents/agens/logs/activity/<environment>.jsonl
~/Documents/agens/logs/activity/global.jsonl
```

The **Activity** page lists environments and shows one line per event. Expand a
line to see the tool, arguments, response, session, and agent.


From the CLI:

```sh
agens logs my-environment
agens logs my-environment --tail 100
agens logs my-environment --follow
agens logs my-environment --kind tool.call
agens logs my-environment --actor agent
agens logs my-environment --since 6h
agens logs my-environment --container
```

### SSH

Select **Connect with SSH** on a running environment. agens publishes SSH on
loopback and prepares `sshd` on first connect. If the image does not include it,
agens installs `openssh-server` through the image’s package manager.

SSH is independent of the desktop and CUA. It is available for both headless and
desktop environments, and does not require a viewer or `runtime.cua`.

The terminal uses an ephemeral key. No host key or password is stored. SSH is
intended for the local agens UI, not remote access.

From the CLI:

```sh
agens ssh my-environment
```

An image without a usable package manager may not support automatic SSH setup.
If SSH is unavailable, the app shows a warning and the environment still works
through `shell.*` and the desktop tools.


### Collaboration and agent messages

**Collaborate** lets you click and type in the desktop while the agent is
attached. Clicks and Enter are reported to the agent. Ending collaboration
blocks further input and notifies the agent.

The agent can send short messages while collaboration is active. They appear in
the notification center and as a popup. Activity you share while collaborating
is sent to the agent, not listed as a notification.

### MCP servers

MCP servers run on the host, not inside the environment container. A template
links only its own servers to that environment.

Open **Settings → MCP servers** to:

- see configured and unconfigured servers;
- enter environment-variable or header credentials;
- complete OAuth sign-in;
- test a server;
- enable, disable, link, or unlink it.

From the CLI:

```sh
agens mcp list
agens mcp configure github --env GITHUB_PERSONAL_ACCESS_TOKEN=...
agens mcp sign-in linear
agens mcp test github
agens mcp link my-environment github
```

An environment shows a warning when a template-linked MCP server still needs
credentials.

## Common CLI tasks

| Task | Command |
|---|---|
| List environments | `agens list` |
| Search | `agens search "data"` |
| Inspect a template or environment | `agens inspect my-environment` |
| Install | `agens install path/to/template` |
| Install from GitHub | `agens install owner/repo --remote` |
| Start | `agens start my-environment` |
| Start a staged project | `agens start my-environment --project my-project --project-title "My project"` |
| Connect | `agens connect my-environment` |
| Open the desktop | `agens open my-environment` |
| Status | `agens status my-environment` |
| Run a command | `agens exec my-environment -- sh -lc 'python --version'` |
| Stop | `agens stop my-environment` |
| Remove | `agens remove my-environment` |
| Update | `agens update my-environment` |
| Upload env file | `agens update-env my-environment .env` |
| SSH | `agens ssh my-environment` |
| Skills | `agens skills my-environment` |
| Workflows | `agens workflows my-environment` |
| Doctor | `agens doctor` |
| Change data directory | `agens home <directory> --move` |

## Agent connection

The agent uses one MCP server:

```sh
agens mcp
```

Add it with:

```sh
agens agents install claude --write --project .
agens agents install codex --write
agens agents install opencode --write --project .
agens agents config generic
```

The agent can discover environments, start one, run shell and desktop tools, and
read skills and workflows. It does not need the desktop app.

When an environment has a desktop, **all GUI interaction must use `cua.*` only**.
Do not drive the GUI through `shell.*` (`xdotool`, `wmctrl`, `scrot`, `import`,
`ffmpeg x11grab`, or similar), scrape or click the viewer, or use
Playwright/Puppeteer for visible browser interaction. Use
`envs_screenshot`/`cua.screenshot` for screen evidence.

`shell.*` works in both headless and desktop environments. It remains the path
for commands, files, tests, and headless browser automation; it is not a GUI
path. SSH is independent of the desktop and CUA, and remains available in both
modes.

If the agent cannot see environments, make sure the MCP client launches
`agens mcp` with the same user and data directory as the CLI.

## Skills and workflows

Skills are markdown briefings. Workflows are procedures loaded when the
environment connects.

```sh
agens skills my-environment
agens workflows my-environment
agens skill my-environment skills/my-guide/SKILL.md
agens workflow my-environment workflows/my-flow/MAIN.md
```

A staged workflow is loaded as a project. See the
[agens manual](../MANUAL.md) for stages, deliverables, questions, review, loops,
and delivery.

## Template scripts

Some templates include helper scripts declared under `spec.scripts`. They are
readable and executable, but not writable in the workspace. Their names,
container paths, and descriptions are included in the agent’s persistent
context. Run them by path; edit the template and restart the environment to
change them.

## Environment variables

Use the environment detail menu **Upload env file**, or:

```sh
agens update-env my-environment .env
```

For the file format, disclosure rules, merge behavior, and secrets, see
[Environment variables](environment-variables.md).

## Remote GPU

If a template enables Vast.ai, the agent gets GPU tools. See
[Remote GPU with Vast.ai](cloud-and-gpu.md).

## Troubleshooting

See [Troubleshooting](troubleshooting.md), or run:

```sh
agens doctor
agens logs my-environment
```
