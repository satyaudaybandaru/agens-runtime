# Troubleshooting

Start with the built-in checks:

```sh
agens doctor
agens list
agens status my-environment
agens logs my-environment --tail 100
```

For platform-specific installation problems, see the
[installation manual](../full-install.md#9-troubleshooting).

## Installation

| Problem | Check |
|---|---|
| `node` is the wrong version | agens needs Node 22.12 or newer. Check `node -v`. |
| `docker: command not found` | Start Docker Desktop/Engine or install Podman. `agens doctor` shows what it finds. |
| Docker permission denied | Add your user to the `docker` group, or use rootless Podman. |
| Electron does not open on Linux | Install the Electron libraries listed in [INSTALL.md](../full-install.md), then try `ELECTRON_OZONE_PLATFORM_HINT=x11 agens ui`. |
| Port 7788 is busy | The app tries 7789 and 7790. Check the engine with `agens ui-manager status`, or start the API yourself with `agens serve --port 7788` and then run `agens ui`. |
| Background engine is not running | `agens ui-manager status`, then `agens ui-manager on`. Linux logs: `journalctl --user -u agens-ui -f`. The CLI and MCP still work without it; it is only the warm API for the UI. |
| Windows MCP client cannot find `agens` | Use `node` plus the absolute path to `bin/agens.mjs`, with the same data directory as the CLI. |

## Environment will not start

| Problem | Check |
|---|---|
| Image pull fails | Check the image name and registry access; run `agens doctor`. |
| Container exits immediately | A headless image needs `container.command: ["sleep", "infinity"]` unless its own command stays in the foreground. |
| Health check fails | Read the health command in the template and run it with `agens exec`. |
| Workspace permission denied | The container user must be able to write the workspace. Match the host UID for bind workspaces, or use a volume. |
| Update recreated the container | That is expected when the image or container settings changed. The workspace is kept. |
| `remove` deleted the image | Images are deleted unless you pass `--keep-image`. Use `--keep-image` when other environments or a rebuild depend on it. |

## Agent cannot see or start environments

| Problem | Check |
|---|---|
| `envs_list` is empty | The MCP client may be using a different `AGENS_HOME` or user than the app. |
| `agens` not found by the client | Put it on PATH, or configure the client with the absolute path to `node` and `bin/agens.mjs`. |
| Agent starts but no tools work | Check `agens status` and `agens doctor`; inspect the session logs. |
| Agent reconnects to the wrong environment | Use the environment name from `envs_list`; cloud and local environments are separate. |
| Skills or workflows are missing | Run `agens skills <env>` / `agens workflows <env>`; reinstall or update the environment. |

## Desktop or viewer

| Problem | Check |
|---|---|
| Live viewer is blank | Check the environment is running and the viewer port is listening. A headless template has no desktop. |
| Desktop tools are unavailable | `runtime.cua` requires a desktop-enabled image and a supported Cua driver. |
| GUI automation through `shell.*` fails | That is not supported. When a desktop is enabled, use `cua.*` only; do not use `xdotool`, `wmctrl`, viewer scraping, or visible Playwright/Puppeteer automation. |
| I cannot click or type | Another session may hold control. Use `agens release <env>` or stop the other session. |
| Collaboration input does nothing | Start collaboration first; ending collaboration blocks further input. |

## SSH

SSH is independent of the desktop and CUA. Headless environments support it just
as desktop environments do; a missing GUI does not disable SSH.

| Problem | Check |
|---|---|
| SSH button is missing | The environment must be running. Start it and try again. |
| SSH setup fails | agens prepares `sshd` on first connect and installs `openssh-server` when the image’s package manager supports it. An image without a package manager may need its own `sshd`. |
| SSH works but the agent does not see activity | Turn on **Share activity** in the terminal or live view. |
| SSH connection drops | Reconnect; the terminal uses an ephemeral key. |

## Environment variables

| Problem | Check |
|---|---|
| A variable is missing | Is it in the installed `.env`? Did the environment restart? |
| The agent cannot see a value | Use `disclosure`, not `nonDisclosure`. Non-disclosure values are intentionally hidden from the agent context. |
| An empty upload did not clear a value | Empty values keep existing values; use `--replace` to make the upload authoritative. |
| An MCP credential is ignored | Configure it in **Settings → MCP servers**, not `.env`. |

See [Environment variables](environment-variables.md).

## Updates

| Problem | Check |
|---|---|
| No update is detected | Run `agens check-updates --force` or `agens update --check --deep`. |
| Update says the source is unreachable | Check network/Git access; an offline host is recorded as an error but the environment still starts. |
| Update wants to recreate the container | The image or container settings changed; the workspace is preserved. |
| MCP credentials disappeared | They should not. Reinstall preserves credentials; check `agens mcp list`. |

## Remote GPU

| Problem | Check |
|---|---|
| API key is missing | `agens gpu key status`; set `VAST_API_KEY` and run `agens gpu key set --from-env VAST_API_KEY`. |
| No offers | Relax GPU name, VRAM, price, reliability, or disk constraints. |
| Provisioning never becomes ready | Check `gpu.status`; use a Vast base image; check Vast credit. |
| SSH fails | Use `vastai/base-image` or `vastai/pytorch`; plain images may lack the Vast SSH layout. |
| Job output is missing | Write outputs inside the job snapshot, then use `gpu.fetch` before `gpu.terminate`. |
| Unexpected cost | Set hourly, runtime, total-cost, and idle limits; terminate unused instances. |

See [Remote GPU with Vast.ai](cloud-and-gpu.md).

## Logs and diagnostics

```sh
agens doctor --json
agens inspect my-environment
agens status my-environment --json
agens logs my-environment --tail 200
agens logs my-environment --container --tail 200
agens logs my-environment --kind tool.call --actor agent
```

The activity files are under:

```text
~/Documents/agens/logs/activity/
```

If you need to reset the data directory, move it instead of deleting it:

```sh
agens home ~/Documents/agens-backup --move
```
