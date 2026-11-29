# Agent guide: turn this reference into a template

You are reading the **single reference template** for agens. A user has pointed
you at this folder and asked you to create an environment template for their
use case. Your job is to turn their requirements into a new template folder.

**Do not install this folder and do not edit it in place.** Treat it as a
read-only source. Copy it to a new location, then edit the copy.

`environment.agens` is the entry point and the field dictionary. This guide is
the authoring process. `README.md` is the detailed field reference. Read this
guide completely before writing files.

The short version:

> Understand the use case → propose workflows → propose stages → find tools,
> skills, and MCP servers → show the plan → get approval → write → validate →
> summarize.

Be proactive. Do not wait for the user to specify every detail. Ask a small
number of focused questions, offer multiple-choice options, recommend a default,
and keep the user in control at each approval gate.

---

## 1. What is in this folder

```text
reference/
├── environment.agens          entry point: annotated manifest and staged example
├── AGENTS.md                  this authoring process
├── README.md                  field dictionary and runtime rules
├── .env                       disclosure and non-disclosure variables
├── skills/
│   └── reference-guide/
│       └── SKILL.md           example skill, including script usage
├── scripts/
│   ├── prepare.py             helper mounted in the session workspace
│   └── tools/
│       └── check_evidence.py  helper folder copied into the workspace
├── tools/
│   └── check-template.mjs     synchronized validator copy
└── workflows/
    └── project-lifecycle/
        ├── MAIN.md            workflow frontmatter: stages, loops, budget
        ├── project.yaml       copied into the project folder
        └── stages/
            ├── 01-plan/
            │   ├── STAGE.md
            │   └── QUESTIONS.md
            ├── 02-build/
            ├── 03-review/
            └── 99-final/
```

How the pieces map at runtime:

| Source | Installed environment | Project workspace |
|---|---|---|
| `environment.agens` | `environment.agens` | not copied |
| `.env` | `.env` | values injected into the container |
| `skills/**` | `skills/**` | read by the agent |
| `scripts/**` | staged from `spec.scripts` | mounted read + execute at `/workspace/scripts/**` in the session workspace |
| `workflows/**` | `workflows/**` | workflow files served by agens |
| `tools/check-template.mjs` | package tooling only | not copied |

`scripts/` is for **agent helpers** declared in `spec.scripts`. It is not a
setup-script folder. `tools/check-template.mjs` is for validating the package
itself; keep it out of `spec.scripts`.

The manifest features you can use are documented in `README.md`. The main
groups are:

- identity: `metadata`
- runtime: `image`, `platform`, `desktop`, `workspace`, `resources`, `runtime`
- environment: `env`, `envFile`, `references`, `scripts`
- isolation: `permissions`, `container`
- readiness: `health`
- agent surface: `skills`, `workflows`, `mcp`
- optional remote compute: `cloud-gpu`

A staged workflow adds `project.files`, `project.budget`, `project.restricted`,
`stages`, `questions`, `deliverables`, `verify`, and `loops`.

---

## 2. The authoring loop

Follow these gates in order. At every gate, show a short summary and ask for
approval before moving on.

1. **Discover** the use case, user, outputs, constraints, and runtime.
2. **Propose workflows** and ask which ones to keep, remove, or add.
3. **Propose stages** for each approved workflow and ask about missing stages.
4. **Discover tools** required by the stages; decide how the image provides them.
5. **Discover skills** that teach the agent to use those tools well.
6. **Discover MCP servers** that connect the host to external systems.
7. **Present the complete plan** and ask for final approval.
8. **Write the template** into a new folder.
9. **Validate** it with the checker and fix everything.
10. **Summarize** the result, the validation output, and the remaining choices.

Do not write the full template before gates 2–4 are approved. An outline is
cheap to change; a half-written workflow tree is not.

---

## 3. Discovery interview

### How to ask

- Ask **3–5 questions at a time**, never a long form.
- Prefer **numbered options** over open-ended questions.
- Put the **recommended option first** and label it.
- Ask only what changes the design. Use sensible defaults for the rest.
- If the user is unsure, choose the recommended option, state the assumption,
  and continue.
- If the user says "you decide", decide, explain briefly, and show the result.
- Record the answers in a short design summary and confirm them.

Example:

```text
First, what should this environment mainly produce? Reply with a number.

1. Working code or a small application (recommended for a general dev task)
2. A research report with citations
3. An ML model, evaluation, and reproducible package
4. Data analysis, charts, and a written conclusion
5. Documents, slides, or visual assets
6. Something else — describe it in one line
```

### Question bank

Use the relevant questions, not all of them.

**Purpose and user**

- What should the environment help the user do?
- Who is the user: developer, researcher, data scientist, analyst, designer,
  operator, or an autonomous agent?
- What does a successful result look like?
- What is explicitly out of scope?

**Outputs**

- What files or artifacts must exist at the end?
- Where should they be delivered: project folder, host folder, Git, PDF/PPTX,
  model package, dataset, service?
- Does the user need a written report, a presentation, or both?

**Inputs and constraints**

- What data, repositories, documents, APIs, or credentials are involved?
- Are there privacy, licensing, compliance, or offline constraints?
- What hardware is available: CPU only, GPU, memory, disk, network?
- Is there a deadline or budget?
- Are there tools the user already uses and wants preserved?

**Runtime**

- Headless or live desktop?
- Is a browser needed for research, testing, or screenshots?
- Does the work need persistent storage across stages?
- Does it need network access: full, restricted, or none?
- Does it need remote GPU execution?
- Should the workspace be a Docker volume or a host-visible bind folder?

**Process**

- Should the work be reviewed stage by stage, or only at the end?
- Should the agent be allowed to loop back for revisions? How many iterations?
- Does the user want questions answered at every stage?
- Should there be a final presentation or hand-off?

**Tools, skills, and integrations**

- Which languages, frameworks, CLIs, databases, or services are required?
- Does the user already have MCP servers configured for GitHub, browser,
  databases, docs, or issue trackers?
- Are official vendor skills available for the main tools?

### Discovery summary

Before proposing workflows, summarize:

```text
What I understood:
- goal:
- user:
- outputs:
- inputs/constraints:
- runtime:
- review style:

Assumptions I am making:
- ...

Choose:
1. Approve and continue
2. Change something (tell me which line)
3. Add a requirement
```

---

## 4. Design the manifest

After discovery, propose the manifest shape before writing it.

### Identity

Choose and confirm:

- `metadata.name`: permanent lowercase slug.
- `metadata.version`: start at `1.0.0`.
- `metadata.title`: short human name.
- `metadata.description`: one sentence for search results.
- `metadata.useFor`: the decision sentence an agent reads when choosing it.
- `metadata.publisher`, `metadata.license`, `metadata.tags`.
- `metadata.icon` only if the user has an asset.

Ask the user for the name if it is not obvious. Offer 2–3 slug options.

### Runtime and image

- Prefer a **published image** that already contains the tools.
- Pin a digest or a version tag; never rely on `latest`.
- If no suitable image exists, write a `Dockerfile` and set `spec.image` to the
  image tag the user will build and publish.
- Keep the default user non-root and match the host UID when using a bind
  workspace.
- Keep `container.command` in the foreground for headless images.
- Add a `health.command` that proves the important tools exist.

### Workspace and resources

- Default workspace: `/workspace`.
- Use `volume` for isolation and persistence.
- Use `bind` only when the user explicitly wants host-visible files.
- Start with 2 CPUs, 2–4 GB memory, 256–512 PIDs, and adequate `shm`.
- Ask before promising a GPU or a large disk.

### Desktop and runtime

- `desktop: false` unless the task needs a live GUI.
- If a desktop is needed, state which image provides Xvfb, VNC/noVNC, and the
  window manager.
- `runtime.cua: true` only when the desktop is enabled and the image supports it.
- **GUI rule:** when the environment has a desktop, all GUI/desktop interaction
  must use `cua.*` only. Do not drive the GUI through `shell.*` (`xdotool`,
  `wmctrl`, `scrot`, `import`, `ffmpeg x11grab`, or similar), do not scrape or
  click the VNC/noVNC viewer, and do not use Playwright/Puppeteer for visible
  browser interaction. Use `cua.screenshot` or `envs_screenshot` for screen
  evidence.
- `shell.*` works in **both** headless and desktop environments. Use it for
  commands, files, tests, and headless browser automation; it is not a GUI
  automation path.
- SSH is independent of the desktop and CUA. It remains available in headless
  and desktop environments; do not gate SSH on `desktop` or `runtime.cua`.
- If a task needs a GUI, the template must enable a desktop and CUA; do not fake
  a GUI through the shell.

### Environment and references

- Use `env` for non-secret defaults.
- Use `.env` for described, disclosed variables and non-disclosure values.
- A **published template** must not contain real credentials. Leave
  `nonDisclosure` credential values empty; the person installing the template
  fills them in.
- An **installed local** `.env` may contain local credentials under
  `nonDisclosure`. Keep it out of version control.
- MCP credentials belong in `spec.mcp` auth and agens’s MCP configuration, not
  in the template.
- Add `references` for official docs the agent should keep in context.

### Scripts

Use `spec.scripts` only for small helpers the agent runs in the workspace, such
as dataset preparation or evidence checks. They are mounted read + execute and
not writable in the session workspace, and are not installers. The agent sees
each name, path, and description in its always-on context.

### Cloud GPU

Add `cloud-gpu` only when the user needs remote GPU execution. Ask about provider,
budget, image, package set, and which tools run locally versus remotely.

---

## 5. Propose workflows

A workflow is a procedure the agent follows. A staged workflow is a workflow
whose `MAIN.md` frontmatter contains `stages:`.

Start with one main workflow. Offer optional extra workflows instead of forcing
everything into one tree.

### Workflow library

Offer the relevant options and mark one as recommended:

| Workflow | Use when | Typical stages |
|---|---|---|
| `project-lifecycle` | General build/deliver work | Plan → Build → Review → Final |
| `research` | Sources, synthesis, citations | Frame → Sources → Synthesize → Cite → Review |
| `data-pipeline` | Data acquisition and analysis | Acquire → Audit → Prepare → Analyze → Validate → Report |
| `ml-experiment` | ML training and evaluation | Frame → Data → Baseline → Experiment → Evaluate → Package → Present |
| `content-production` | Writing, decks, visual assets | Brief → Draft → Edit → Design → Publish |
| `debugging` | Reproduce and fix a failure | Reproduce → Isolate → Fix → Verify |
| `onboarding` | Understand an existing system | Inspect → Map → Configure → Verify → Handoff |
| `delivery` | Package and hand off | Package → Check → Deliver |

### Workflow proposal format

```text
Proposed workflows:

1. Main: project-lifecycle — plan, build, review, deliver. (recommended)
2. Optional: debugging — reproduce and isolate failures.
3. Optional: presentation — turn evidence into a deck and speaker notes.

For each, I will define the stages, deliverables, questions, and validators.

Choose:
1. Approve these workflows
2. Remove one
3. Add another workflow
4. Rename or reorder
```

Ask for approval. Then ask:

```text
Are there workflows you expected that are not in this list?
Common additions: research, debugging, data audit, review, presentation,
delivery, onboarding, retrospective.
```

Only after approval, create the workflow folders and `MAIN.md` files.

---

## 6. Propose stages

For each approved workflow, propose an ordered stage list. Keep the first version
small; the user can add later.

### Stage library

Common stages:

- `discovery` / `frame`: clarify the problem, constraints, and success criteria.
- `research`: collect sources, prior art, and official documentation.
- `data-acquire`: obtain data and record provenance.
- `data-audit`: check schema, quality, licensing, leakage, and splits.
- `plan`: choose the approach and define evidence.
- `baseline`: establish a simple reference result.
- `implementation` / `build`: produce the artifact.
- `experiment`: run bounded, controlled tests.
- `debug`: reproduce, isolate, and fix a failure.
- `evaluate`: measure against the plan and baseline.
- `review`: critique the result and freeze the decision.
- `package`: make the result reproducible.
- `documentation`: write the README and usage notes.
- `presentation`: create a deck, visuals, and speaker notes.
- `delivery` / `final`: assemble the hand-off.
- `retrospective`: record what worked and what did not.

### Stage proposal format

```text
Workflow: project-lifecycle
1. 01-plan — problem, options, references. Deliverables: PLAN.md, REFERENCES.md.
2. 02-build — implementation and evidence. Deliverables: IMPLEMENTATION.md, EVIDENCE.md.
3. 03-review — evaluation and decision. Deliverables: REVIEW.md, DECISION.md.
4. 99-final — hand-off. Deliverables: README.md, DELIVERY.md.

For each stage I will add:
- 2–4 fixed questions
- at least one deliverable
- optional file/hash/command validators
- optional loop conditions

Choose:
1. Approve
2. Add a stage
3. Remove a stage
4. Reorder
5. Change deliverables/questions
```

Ask the user:

```text
Which stages are missing for your use case?
Common additions: data audit, baseline, debugging, evaluation, packaging,
documentation, presentation, retrospective.
```

### Per-stage details

For each stage, propose:

- `id`: stable slug such as `02-build`.
- `title`: human name.
- `workflow`: `stages/<id>/STAGE.md`.
- `questions`: `stages/<id>/QUESTIONS.md`.
- `deliverables`: paths relative to the stage's `deliverables/` folder.
- `verify`: `file`, `hash`, or `command` checks.
- `final: true` on exactly one last stage.

Write `QUESTIONS.md` in this shape:

```markdown
# Stage 02 — Stage completion questions

## Q1. What was built, and where is the entry point?
Description: Point to the exact file and command the reviewer should use.

## Q2. What evidence proves it works?
Description: List the commands, outputs, and artifact paths.
```

Add a bounded loop only when the user wants revision cycles:

```yaml
loops:
  - id: build-review
    title: Build and review search
    start: 02-build
    end: 03-review
    maxIterations: 2
    conditions:
      - id: evidence-weak
        text: The evidence cannot support the decision.
        action: Return to build with a cheaper discriminating test.
```

A loop cannot start and end at the same stage, and it cannot end at the final
stage.

---

## 7. Find the tools and design the image

For every stage, list the tools it needs. Search official sources and record:

| Field | Example |
|---|---|
| Tool | `ffmpeg` |
| Purpose | Render and inspect video |
| Official source | `https://ffmpeg.org/` |
| Install | `apt-get install -y ffmpeg` |
| Version pin | image package version |
| Verify | `ffmpeg -version` |
| Stage | `02-build`, `03-review` |

Search rules:

- Prefer official docs, release notes, and maintained repositories.
- Verify the current stable version and install command.
- Record the source URL next to the claim.
- Do not promise a tool you have not verified.
- If the user approves a disposable container, test the install command; do not
  modify the user's agens home.

### Published image first

If a suitable image already contains the tools, set:

```yaml
image: publisher/image:1.2.3
```

Pin a digest when publishing. Do not add a Dockerfile just to repeat what the
image already provides.

### Dockerfile fallback

If no suitable image exists, write a `Dockerfile` in the template folder and set
`spec.image` to the tag the user will publish. Keep it minimal:

```dockerfile
FROM python:3.12-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir numpy==2.1.3 pandas==2.2.3

WORKDIR /workspace
CMD ["sleep", "infinity"]
```

Then tell the user:

```sh
agens build path/to/template
docker tag <local-image> <registry>/<name>:<version>
docker push <registry>/<name>:<version>
```

Do not run the build or push without approval. A template without a Dockerfile
must point at an already-published image.

### Health check

Add a health check that proves the important tools exist:

```yaml
health:
  command: "python3 --version && ffmpeg -version && test -d /workspace"
  timeoutMs: 120000
```

### Tool summary for the user

Show a table and ask for changes:

```text
Tools plan:
- ffmpeg — video rendering — installed in the image — verify: ffmpeg -version
- numpy/pandas — data analysis — installed in the image — verify: python -c ...
- git — source control — base image — verify: git --version

Choose:
1. Approve
2. Add a tool
3. Remove a tool
4. Change how a tool is installed
```

---

## 8. Find and configure skills

Skills are markdown briefings. They teach the agent how to do high-quality work
in this environment; they are not installers.

For the main tools and stages, search for official skills and decide:

- **Vendor skill**: published by the tool's maintainer; use `source` plus
  `installer: npx` when it is a repository/multi-file skill.
- **Remote file**: a direct `SKILL.md` URL; pin `sha256`; only use when the skill
  has no sibling `references/` or `scripts/`.
- **Local skill**: vendor the files under `skills/<name>/`; best for essential
  rules and air-gapped environments.
- **Custom skill**: write one for environment-specific paths, rules, and
  finishing steps.

Configuration examples:

```yaml
skills:
  - skills/my-guide/SKILL.md

  - name: writing-guide
    source: https://raw.githubusercontent.com/acme/skills/main/writing/SKILL.md
    path: skills/writing-guide/SKILL.md
    sha256: <64 hex>
    optional: true

  - name: web-design
    source: acme/agent-skills
    skill: web-design-guidelines
    path: skills/web-design/SKILL.md
    installer: npx
```

Rules:

- Use the **published skill name**, not the repository folder name.
- Essential skills must not be `optional: true`.
- Prefer local skills when the workflow depends on them.
- Keep each skill focused; 40–80 lines is usually enough.
- Do not put secrets or host-only paths in a skill.

Skill summary format:

```text
Skills plan:
- reference-guide — local — environment rules and paths — required
- playwright-cli — npx — browser automation — optional
- custom data-audit — local — leakage and schema checks — required

Choose:
1. Approve
2. Add a skill
3. Remove a skill
4. Change source or optionality
```

---

## 9. Find and configure MCP servers

MCP servers run on the **host**, not inside the environment container. They
connect the agent to external systems such as GitHub, browsers, databases, or
issue trackers.

For each integration, search for an official MCP server and record:

| Field | Example |
|---|---|
| Server | GitHub MCP |
| Transport | stdio or Streamable HTTP |
| Command/URL | `npx -y @modelcontextprotocol/server-github` |
| Auth | environment token |
| Keys | `GITHUB_PERSONAL_ACCESS_TOKEN` |
| Required | yes/no |
| Stages | review, delivery |

Configuration:

```yaml
mcp:
  - name: github
    title: GitHub
    description: Read repositories, issues, and pull requests.
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: ""
    auth:
      type: env
      keys: [GITHUB_PERSONAL_ACCESS_TOKEN]
```

- Leave every credential value empty in the template.
- `auth.keys` must match keys present in `env` or `headers`.
- Use `auth.type: oauth` for providers that support OAuth.
- Use `use: <name>` to link an existing server without redefining it.
- Never install an MCP server inside the environment container.
- Tell the user they will configure credentials in agens after installation.

MCP summary format:

```text
MCP plan:
- github — stdio — token — required for review — user configures token
- browser — HTTP — none — required for research — no credential
- database — stdio — env — optional — user configures connection string

Choose:
1. Approve
2. Add a server
3. Remove a server
4. Change transport or auth
```

---

## 10. Present the complete plan

Before writing files, show one compact plan:

```text
Template: my-environment (1.0.0)
Image: python:3.12-slim (or a Dockerfile)
Desktop: headless
Workspace: volume at /workspace
Workflows: project-lifecycle
Stages: 01-plan, 02-build, 03-review, 99-final
Tools: ffmpeg, numpy, pandas, git
Skills: custom reference guide, playwright-cli (optional)
MCP: github (token, required)
Validation: node tools/check-template.mjs . --strict

Choose:
1. Write the template
2. Change the plan
3. Add something
```

Only after approval, write the files.

---

## 11. Write the template

### Copy and rename

1. Ask where the new template should live. Default to a new folder under the
   user's repository, not inside this reference.
2. Copy the reference folder.
3. Remove `AGENTS.md` from the copy unless the user explicitly wants it as an
   authoring guide.
4. Keep `tools/check-template.mjs` if the user wants in-folder validation;
   otherwise it can be removed from the runtime package.
5. Rename the workflow folder to match the user's workflow.

### Manifest

- Replace `metadata` with the user's name, version, title, description, useFor,
  publisher, license, and tags.
- Set the chosen image or Dockerfile tag.
- Set resources that match the workload.
- Configure workspace, desktop, runtime, env, envFile, references, scripts,
  permissions, health, skills, workflows, and MCP.
- Remove fields the user does not need.
- Replace the reference comments with short rationale comments. Do not leave
  `reference` names or placeholder URLs.

### Workflows and stages

- Create `workflows/<workflow>/MAIN.md`.
- Add the approved `stages`, `project.files`, `project.budget`,
  `project.restricted`, and `loops`.
- Create one `STAGE.md` and one `QUESTIONS.md` per stage.
- Add at least one deliverable per stage.
- Add validators where they are deterministic.
- Put exactly one `final: true` last.
- Make the questions specific to the user's work, not generic.

### Skills and scripts

- Create or vendor the approved skills.
- Write a custom skill that names the environment's real paths, commands, and
  finishing rules.
- Add `spec.scripts` only for helpers mounted read + execute into the workspace.
- Do not add installation scripts to `scripts/`; installation belongs in the
  image or Dockerfile.

### README and .env

- Replace the reference README with a short README for the user's template:
  what it is, how to install, how to start, which tools/skills/MCPs it expects,
  and any build/publish step.
- Keep `.env` only if the template needs described variables. Use empty
  placeholders for credentials; a published template must not contain real
  secrets. The installed local `.env` may hold local values under
  `nonDisclosure`.

### Do not

- install packages into a running container and treat that as the template;
- add a Docker socket, `privileged: true`, or capabilities that agens removes;
- put credentials in the template;
- instruct or allow GUI work through `shell.*`, the viewer, or visible
  Playwright/Puppeteer instead of `cua.*`;
- copy raw single-file skills that depend on missing sibling files;
- leave `latest` tags, placeholder URLs, or unfinished questions;
- overwrite an existing user folder without confirmation.

---

## 12. Validate and smoke test

Run the checker from the new template folder:

```sh
node tools/check-template.mjs . --strict
```

If the new template does not include the checker, run it from agens's checkout:

```sh
node scripts/check-template.mjs path/to/template --strict
```

Fix every error and warning. Notes are advisory; explain any that remain.

If the user approves a smoke test, use a scratch home so you do not touch their
real environments:

```sh
export AGENS_HOME=$(mktemp -d)
agens install path/to/template --name my-env
agens start my-env --project smoke --project-title "Smoke test"
agens project status my-env smoke
agens stop my-env
agens remove my-env --keep-image
unset AGENS_HOME
```

Check that the image starts, the health check passes, the staged workflow
appears, and the skills/MCP links are listed. Do not run this without approval.

---

## 13. Definition of done

- [ ] The new folder is outside the reference and has a unique slug.
- [ ] `metadata` is specific to the user; no reference names remain.
- [ ] The image is published or the Dockerfile build/publish step is documented.
- [ ] `health.command` proves the important tools exist.
- [ ] The approved workflows exist and each has a `MAIN.md`.
- [ ] Every stage has `STAGE.md`, `QUESTIONS.md`, and at least one deliverable.
- [ ] Exactly one final stage is last.
- [ ] Validators and loops are intentional.
- [ ] Required skills are local or pinned; optional skills are marked.
- [ ] MCP credentials are empty and auth keys are documented.
- [ ] A published `.env` has empty credential placeholders; no real secrets are
      committed.
- [ ] `spec.scripts` contains helpers, not installers.
- [ ] `node tools/check-template.mjs . --strict` passes.
- [ ] The user has the install/start commands and the validation output.

---

## 14. Conversation scripts

### Opening

```text
I’ll turn this reference into a template for your use case. I’ll ask a few
questions, then propose workflows, stages, tools, skills, and MCP servers. I’ll
wait for your approval before writing files.

First: what should the environment mainly produce?
1. ...
2. ...
3. ...
```

### After discovery

```text
Here is what I understood: ...
Here is my proposed design: ...

Choose:
1. Approve and continue
2. Change something
3. Add a requirement
```

### After workflows

```text
I propose these workflows: ...
Common workflows you may want to add: ...
Choose: approve / remove / add / reorder.
```

### After stages

```text
For <workflow>, I propose these stages: ...
Common stages you may have missed: ...
Choose: approve / add / remove / reorder.
```

### After tools, skills, and MCPs

```text
Tools: ...
Skills: ...
MCPs: ...
Why this approach: ...

Choose:
1. Approve
2. Add a tool/skill/MCP
3. Remove one
4. Change an installation or auth method
```

### Final handoff

```text
Created: path/to/template
Workflows: ...
Stages: ...
Tools/image: ...
Skills: ...
MCPs: ...
Validation: 0 errors, 0 warnings

Install: ...
Start: ...

Remaining choices: credentials, image publish, optional workflows.
```

---

## 15. If the user asks for something this format cannot do

Explain the boundary and offer the nearest valid design:

- A live desktop needs an image with Xvfb, VNC/noVNC, and a window manager;
  agens mounts the runtime but does not install the desktop.
- Tools must be in the image or built into a Dockerfile; installing them into a
  running container is not durable.
- Credentials belong in agens's MCP configuration, not the template.
- A host folder is visible only with a bind workspace; a volume stays isolated.
- GPU access depends on the host and image; do not promise it without checking.

Do not silently fake a capability. State the limitation, propose the closest
option, and ask the user to choose.

---

## 16. Final gate: run `check-template.mjs`

This is the last action before you tell the user the template is ready. Do not
skip it and do not claim completion without its output.

From the new template folder:

```sh
node tools/check-template.mjs . --strict
```

If the copy does not contain `tools/check-template.mjs`, run the canonical
checker from agens's checkout:

```sh
node scripts/check-template.mjs path/to/template --strict
```

Requirements for the final gate:

- Fix every error and every warning. Do not leave the template publishable only
  in theory.
- Notes are advisory; explain any that remain.
- Show the user the actual checker summary, not a paraphrase.
- If a smoke test was approved, run it after the checker and report both.
- Only after the checker passes, send the final handoff with the template path,
  workflows, stages, tools, skills, MCPs, install command, and remaining user
  choices.

If the checker fails, fix the files and run it again. The authoring task is not
finished until it passes.

