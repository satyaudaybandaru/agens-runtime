# Environment variables

agens can inject variables into an environment from two places:

1. the template’s `.env` file, referenced by `spec.envFile`;
2. the installed environment’s own `.env` file.

The installed file is the one you edit or upload after installation. It is what
lets you add local values without changing the template.

## Where the files live

In a template:

```text
my-environment/
  environment.agens
  .env
```

In an installed environment:

```text
~/Documents/agens/envs/<environment>/.env
```

The exact installed path is `<AGENS_HOME>/envs/<environment>/<envFile>`. The
default `AGENS_HOME` is `~/Documents/agens`.

## Format

agens accepts a structured YAML file:

```yaml
disclosure:
  DATA_DIR:
    value: /workspace/project/data
    description: Put downloaded datasets here; this path survives stages.

nonDisclosure:
  PRIVATE_CACHE:
    value: /workspace/project/.cache
    description: Internal cache path; do not mention it to the agent.
```

It also accepts plain dotenv syntax:

```dotenv
# [disclosure]
# @description Put downloaded datasets here; this path survives stages.
DATA_DIR=/workspace/project/data

# [non-disclosure]
PRIVATE_CACHE=/workspace/project/.cache
```

In dotenv form the default section is **non-disclosure**. Use the section
comments to mark values as disclosed.

## Disclosure

| Section | Injected into the container | Shown to the agent |
|---|---|---|
| `disclosure` | yes | yes, with its description |
| `nonDisclosure` | yes | no |

Use `disclosure` for paths and configuration the agent needs to know. Use
`nonDisclosure` for internal paths and local credentials that should exist in the
container but should not be printed into the agent’s context.

Disclosed variables appear in the project context next to the main workflow.
Non-disclosure variables are omitted from that context and from
`envs_inspect`.

## Updating an installed environment

### Desktop app

Open the environment detail page, select **⋯**, then **Upload env file**. Choose a
`.env` file.

### CLI

```sh
agens update-env my-environment .env
```

By default the upload **merges** into the installed file:

- a new variable is added;
- a non-empty value replaces the existing value;
- an empty value keeps the existing value.

Replace the installed file instead of merging:

```sh
agens update-env my-environment .env --replace
```

`--replace` makes the upload authoritative for the variables it contains.
Manifest defaults may still apply where the installed file has no value.

The update is applied on the next start. If the resolved environment changed,
agens recreates a stopped container. A running environment is restarted when
needed.

## Precedence

The rules are:

1. In a template, `spec.env` wins over a duplicate key in the template’s `.env`.
2. In an installed environment, a non-empty value in the installed `.env` wins
   over the template default.
3. An empty installed value keeps the template default, so an upload cannot wipe
   a configured credential by accident.
4. When you merge an upload, a non-empty uploaded value wins; an empty uploaded
   value keeps the installed value.

The resolved values are applied when the environment starts.

## Secrets

There are two different situations:

### A published template

Do not commit real credentials to a template. Use empty placeholders:

```yaml
nonDisclosure:
  HF_TOKEN:
    value: ""
    description: Hugging Face read token, supplied by the person who installs the environment.
```

A published template should describe the variable, not contain the secret.

### An installed environment

The installed `.env` may contain local values, including credentials, under
`nonDisclosure`:

```yaml
nonDisclosure:
  HF_TOKEN:
    value: "hf_local_value"
    description: Hugging Face read token for this machine.
```

Keep the installed `.env` out of version control. Use `disclosure` for a
non-secret flag if the agent needs to know that a credential exists:

```yaml
disclosure:
  HF_TOKEN_CONFIGURED:
    value: "true"
    description: A Hugging Face token is configured; never print or echo it.
```

MCP credentials belong in agens’s MCP configuration, not in `.env`. Use
**Settings → MCP servers** or `agens mcp configure`.

`spec.env` is for non-secret container defaults. Do not use it for credentials.

## Example: data paths and a token

```yaml
disclosure:
  DATA_DIR:
    value: /workspace/project/data
    description: Downloaded datasets live here and survive stage changes.

  HF_TOKEN_CONFIGURED:
    value: "true"
    description: A Hugging Face token is configured; never print or echo it.

nonDisclosure:
  HF_TOKEN:
    value: ""
    description: Hugging Face read token for gated datasets.
```

Upload the file:

```sh
agens update-env my-environment .env
```

Then restart:

```sh
agens stop my-environment
agens start my-environment
```

## Troubleshooting

| Symptom | Check |
|---|---|
| Variable missing in the container | Is it in the installed `.env`? Did the environment restart? |
| Agent cannot see a variable | Is it under `disclosure`? `nonDisclosure` values are intentionally hidden from the agent context |
| Empty upload did not clear a value | Empty values keep existing values; use `--replace` if you want the upload to be authoritative |
| Upload fails as invalid | Fix the YAML or dotenv syntax, or use `--replace` when replacing an invalid installed file |
| Token is missing in the agent context | Add a disclosed `*_CONFIGURED` flag, but keep the real token under `nonDisclosure` |
| MCP credential is ignored | MCP credentials are configured in agens’s MCP settings, not `.env` |

For the template-authoring rules, see
[`spec.envFile`](../reference/index.md#specenvfile) in the reference.
