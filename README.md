<p align="center">
  <img src="docs/assets/agens-banner.svg" alt="agens — Runtime Environments" width="100%">
</p>

**agens** is an MCP-native environment broker. It installs containerized Linux runtime environments and exposes them to any MCP-capable agent — Claude Code, Codex, OpenCode, or a custom harness — with a desktop, shell, skills, workflows, and persistent storage.

The agent gets one MCP server, `agens mcp`. It can discover environments, start one on demand, read its skills, call its tools, and stop it when finished. You can watch the same desktop live through the agens UI and take control at any time.

## Watch the video

<p align="center">
  <video src="https://github.com/user-attachments/assets/698419ab-adcb-40bb-82e9-9771318e239a" controls playsinline width="820" poster="https://img.youtube.com/vi/jEXCtOByK14/maxresdefault.jpg"></video>
</p>

The video is hosted on GitHub, not committed to the repository, so cloning the
repo does not download it. If the inline player is unavailable,
<a href="https://www.youtube.com/watch?v=jEXCtOByK14" target="_blank" rel="noopener noreferrer">watch it on YouTube</a>.

<p align="center">
  <img src="docs/assets/Agens%20MCP%20Runtime%20Environments.png" alt="agens MCP runtime environments" width="100%">
</p>

### Install with an AI agent

**Create your own template:** ask your agent to look into
<a href="reference-template/" target="_blank" rel="noopener noreferrer">reference-template</a>
and describe your use case. It will draft, validate, and install the template
with you.

Paste this prompt into Claude Code, Codex, OpenCode, or another MCP-capable
agent:

```text
Install agens on this machine and help me create my first custom environment
template.

1. Clone https://github.com/satyaudaybandaru/agens-runtime.git into a local
   folder and open it.
2. Detect my operating system and run the installer:
   - Linux: bash scripts/install/install.sh --all
   - Windows: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install\install.ps1 -All
3. Check the prerequisites: Node.js 22.12+, Git, and Docker Engine on Linux or
   Docker Desktop with the WSL2 backend on Windows. If anything is missing,
   stop and ask me before installing it. After I confirm, install the missing
   dependency, then run the agens installer again.
4. Verify the installation with `agens doctor`.
5. Read reference-template/ (especially AGENTS.md and README.md). Ask me what
   I want the environment to do, then help me create, validate, and install my
   first custom template from that reference.

Do not skip a failed installer step. Ask before changing system settings or
installing packages.
```

**Docs:** <a href="https://satyaudaybandaru.github.io/agens-runtime/" target="_blank" rel="noopener noreferrer">satyaudaybandaru.github.io/agens-runtime</a>

**Try out CV Lab:** <a href="https://github.com/satyaudaybandaru/agens-cv-lab.git" target="_blank" rel="noopener noreferrer">satyaudaybandaru/agens-cv-lab</a>

**Marketplace:** *out soon*

## Installation

### Windows

Requires Node.js 22.12+, Git, and Docker Desktop with the WSL2 backend. Run this in PowerShell as your normal user — do **not** use **Run as administrator**.

```powershell
git clone https://github.com/satyaudaybandaru/agens-runtime agens
cd agens
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install\install.ps1 -All
```

### Linux

Requires Node.js 22.12+, Git, and Docker Engine or Podman.

```sh
git clone https://github.com/satyaudaybandaru/agens-runtime agens
cd agens
bash scripts/install/install.sh --all
```

The installer puts `agens` on PATH, registers `agens mcp` with every supported coding agent it finds, installs the low-resource background engine, and installs the desktop app. Add `--cli` / `-Cli` to skip the desktop app. For the complete platform guide and troubleshooting, see <a href="INSTALL.md" target="_blank" rel="noopener noreferrer">INSTALL.md</a>.

> **Note:** This is an alpha release and is expected to have bugs or issues. Kindly raise an <a href="https://github.com/satyaudaybandaru/agens-runtime/issues" target="_blank" rel="noopener noreferrer">issue</a> or contact me.

## Cloud GPU

agens can run GPU work on a remote provider while your local environment stays the control plane. The agent uses the same `gpu.*` tools, and API keys plus SSH credentials stay out of the environment.

**Currently supported: <a href="https://vast.ai/" target="_blank" rel="noopener noreferrer">Vast.ai</a>**

- Connector: `src/gpu/providers/vast.ts`
- Credential file: `~/.agens/gpu/providers/vast.json` (`$AGENS_HOME/gpu/providers/vast.json` when `AGENS_HOME` is set)

Store the key without putting it in shell history:

```sh
export VAST_API_KEY="your-key"
agens gpu key set --from-env VAST_API_KEY
agens gpu key status
```

Enable it per template with a `spec.cloud-gpu` block; the GPU is provisioned only when a job needs one. Full guide: <a href="docs/user/cloud-and-gpu.md" target="_blank" rel="noopener noreferrer">Remote GPU with Vast.ai</a>.

More GPU providers are coming soon, and **VPS support will also be added soon**.

## Updates

For the alpha release, updates arrive as direct commit changes — pull the latest commits and re-run the installer. Later releases will move to published build images.

## License

**agens is released under the MIT License.** See <a href="LICENSE" target="_blank" rel="noopener noreferrer">LICENSE</a>.

Third-party components retain their own licenses. OpenMausBot is Apache-2.0;
see <a href="THIRD_PARTY_LICENSES.md" target="_blank" rel="noopener noreferrer">THIRD_PARTY_LICENSES.md</a>.

## Acknowledgments

Thanks to <a href="https://github.com/Anupam890" target="_blank" rel="noopener noreferrer">Anupam Mandal</a> for helping me out with TypeScript, frontend frameworks, and UI design, his support there significantly helped me build this product and stay focused on the core architecture and underlying mechanisms.

Parts of the execution logic are adapted from <a href="https://github.com/milind-soni/OpenMausBot" target="_blank" rel="noopener noreferrer">OpenMausBot</a>, used under the Apache License, Version 2.0. See <a href="THIRD_PARTY_LICENSES.md" target="_blank" rel="noopener noreferrer">THIRD_PARTY_LICENSES.md</a> for the full notice. Thanks to the OpenMausBot authors for their open-source work.

Hope you like my work. Stay connected.

<a href="https://x.com/bvsatyauday" target="_blank" rel="noopener noreferrer"><img src="docs/assets/x-logo.svg" width="16" height="16" alt="X" valign="middle"> <b>@bvsatyauday</b></a>

Keep rocking...

<sub><i>Agentic coding is used in the development of this project — a workflow we support.</i></sub>
