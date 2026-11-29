# Remote GPU with Vast.ai

agens can run GPU work on a remote Vast.ai instance while the local environment
stays the control plane. This is optional: a template opts in with a
`spec.cloud-gpu` block.

**Current release:** Vast.ai is the supported production GPU provider. More
providers are planned. Managed agens Cloud environments are not included in this
release.

## How it fits together

```text
Local agens environment
  ├─ project workspace
  ├─ skills / workflows
  └─ gpu.* tools
          │
          ▼
   Vast.ai instance
     GPU · packages · job runner
          │
          ▼
   jobs, logs, artifacts
```

The agent uses `gpu.*` tools. You configure the Vast.ai API key and the template
budget. agens keeps the API key and SSH credentials out of the environment.

## 1. Get a Vast.ai API key

Create a Vast.ai account and an API key with permission to:

- read offers;
- create and destroy instances;
- read instance status.

Keep credit on the account; provisioning fails without it.

## 2. Store the key

The key is never passed on the command line. Put it in an environment variable
and import it:

```sh
export VAST_API_KEY="your-key"
agens gpu key set --from-env VAST_API_KEY
agens gpu key status
```

The key is written to:

```text
$AGENS_HOME/gpu/providers/vast.json
```

with owner-only permissions. Alternatively, set `VAST_API_KEY` in the
environment that launches agens.

Remove the stored key:

```sh
agens gpu key clear
```

## 3. Enable it in a template

Add a `cloud-gpu` block to `environment.agens`:

```yaml
spec:
  cloud-gpu:
    enabled: true
    monolithic: false

    provider:
      name: vastai
      runtype: ssh_direct
      disk_gb: 100
      default_image: vastai/pytorch:2.5.1-cuda-12.4.1-py312-22.04

    budget:
      max_hourly_price: 1.50
      max_runtime_minutes: 360
      max_cost_usd: 10.00
      idle_timeout_minutes: 10
      keep_alive: false

    resources:
      gpu_name: [RTX 4090, RTX 3090, A100 SXM4]
      num_gpus: 1
      min_vram_gb: 24
      min_reliability: 0.98
      min_disk_gb: 100

    packages:
      python_version: "3.12"
      manager: uv
      system_site_packages: true
      system: [git, curl, rsync, tmux, htop]
      python:
        shared: [numpy==2.1.3, pandas==2.2.3]
        local:
          index: https://download.pytorch.org/whl/cpu
          packages: [torch==2.5.1]
        remote:
          index: https://download.pytorch.org/whl/cu124
          packages: [torch==2.5.1, ultralytics==8.3.40]

    setup:
      - name: verify-cuda
        run: python -c "import torch; print(torch.cuda.is_available())"
        timeout_minutes: 5

    env:
      HF_HOME: /workspace/.cache/huggingface
      HF_TOKEN:
        from_env: HF_TOKEN
        secret: true
        description: Hugging Face read token, only if a gated resource is needed.
```

`monolithic: true` also installs the remote package set in the local
environment. `false` keeps the local environment lean and installs the remote
set on the GPU.

## 4. Start the environment

```sh
agens start my-environment
```

The GPU is **not** provisioned at start. The agent provisions it when it needs
it.

## 5. What the agent can do

| Tool | Purpose |
|---|---|
| `gpu.offers` | Search offers and prices |
| `gpu.provision` | Request an instance |
| `gpu.list` | List instances owned by this environment |
| `gpu.status` | Follow provisioning state and cost |
| `gpu.describe` | Show instance details |
| `gpu.sync` | Sync the local project to the instance |
| `gpu.files` | List the live remote workspace |
| `gpu.job.start` | Sync, snapshot, and start a job |
| `gpu.job.status` | Check a job |
| `gpu.job.logs` | Read job logs |
| `gpu.job.cancel` | Cancel a job |
| `gpu.fetch` | Fetch selected files from a job snapshot |
| `gpu.terminate` | Archive and terminate the instance |

Typical flow:

1. `gpu.offers`
2. `gpu.provision`
3. poll `gpu.status` until `provisionState: ready`
4. `gpu.sync` or `gpu.job.start`
5. `gpu.job.status` and `gpu.job.logs`
6. `gpu.fetch`
7. `gpu.terminate`

`gpu.job.start` syncs the workspace, creates an immutable snapshot, and starts
the entrypoint through the persistent runner. One workspace has one active job.
Use relative output paths inside the snapshot so `gpu.fetch` can retrieve them.

Read logs and fetch results **before** `gpu.terminate`. After termination the
instance is gone.

## 6. Budgets and idle shutdown

Budgets are template-defined. `null` means no limit.

- `max_hourly_price` — reject offers above this price.
- `max_runtime_minutes` — maximum instance lifetime.
- `max_cost_usd` — maximum accrued cost.
- `idle_timeout_minutes` — stop after no job and no `gpu.*` activity.
- `keep_alive` — keep an idle instance alive.

The agent receives budget warnings and job notices through `agens_inbox`.

## 7. Inspect and archive

```sh
agens gpu instances
agens gpu instances --env my-environment --json
agens gpu archives
agens gpu archives --env my-environment
```

Before termination agens archives the venv inventory, job snapshots, and
selected workspace files under:

```text
$AGENS_HOME/gpu/archive/<environment>/<instance>/
```

The archive is for you; the agent does not receive the provider credentials or
an unrestricted remote shell.

## 8. Images

Use a Vast base image:

- `vastai/base-image`
- `vastai/pytorch`

Vast’s SSH launch modes expect the image to provide `sshd` and the
`/etc/vast_boot.d` layout. Plain images such as `python:3.12-slim` may start but
never complete SSH setup. The Vast derivatives are also more likely to be cached
on Vast hosts, so they provision faster.

If you use `packages.system_site_packages: true`, the session environment can see
the CUDA PyTorch already installed in the Vast image.

## 9. Current limits

- **Vast.ai is the only production GPU provider.** The `fake` provider is for
  tests only.
- More GPU providers are planned.
- Managed agens Cloud environments are not part of this release.
- GPU access depends on Vast.ai availability, account credit, and the image.
- agens does not expose the Vast API key or SSH private key to the agent.

## 10. Troubleshooting

| Problem | Check |
|---|---|
| `Vast.ai API key is not configured` | Run `agens gpu key status`; set `VAST_API_KEY` and run `agens gpu key set --from-env VAST_API_KEY` |
| No offers | Relax `gpu_name`, `min_vram_gb`, price, reliability, or disk constraints |
| Provisioning never becomes ready | Check `gpu.status`; use a Vast base image; check Vast account credit |
| SSH fails | Use a Vast image with `sshd` and the boot layout; retry with a fresh instance |
| Job output is missing | Use relative paths inside the snapshot; call `gpu.fetch` before `gpu.terminate` |
| Unexpected cost | Set `max_hourly_price`, `max_runtime_minutes`, `max_cost_usd`, and `idle_timeout_minutes`; terminate unused instances |
| Job failed | Read `gpu.job.logs`; check the entrypoint, packages, and working directory |

For the full template field reference, see
[`spec.cloud-gpu`](../reference/index.md#speccloud-gpu).
