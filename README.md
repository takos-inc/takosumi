# Takosumi

Takosumi is an open-source control plane for adding and operating Git-hosted OpenTofu and Terraform software on clouds you connect. You connect a provider account (such as Cloudflare, AWS, or a Takoform Edge v1 host like Takoserver), inspect the planned changes, and deploy through a single install flow.

Existing OpenTofu modules and providers run unchanged. Takosumi does not introduce a proprietary resource language or a first-party provider: Cloudflare, AWS, Kubernetes, and Takoform (`registry.opentofu.org/takos-inc/edge` and `registry.opentofu.org/takos-inc/takoform`) execute through their standard upstream providers.

[Software docs](https://takosumi.com/docs/) · [Hosted service docs](https://app.takosumi.com/docs/) · [GitHub](https://github.com/takos-inc/takosumi)

## What it does

- **Single-path install flow**: pick an app from the Store or enter a Git repository URL, connect a provider, review the plan, and apply in one flow.
- **Review before deploy**: every change records a separate `plan` Run and `apply` Run. The apply binds to the exact reviewed plan digest; changes that delete, replace, or import resources require explicit approval.
- **Scoped credentials**: provider API tokens, OAuth grants, and Takoform Direct Login credentials are stored encrypted in Takosumi. Values are write-only and materialized to the isolated runner only while a Run executes.
- **Versioned state and rollback**: each deployment records the pinned commit, state version, and outputs. Restoring an earlier state version produces a reviewable plan before applying.

## Getting started

- **Hosted service**: sign in at [app.takosumi.com](https://app.takosumi.com/). The hosted service is available on a free-tier launch with no credit card required; see the [hosted service docs](https://app.takosumi.com/docs/) for limits, endpoints, and support.
- **Local quickstart**: follow the [quickstart](docs/getting-started/quickstart.md) to run the dashboard, accounts/OIDC, PostgreSQL, and runner locally on Linux with Docker and Bun. The sample app creates no external cloud resources.
- **Self-host**: choose a deployment topology in [running it yourself](docs/concepts/self-host.md) (Cloudflare Workers + Containers or Bun + PostgreSQL).
- **API-only development**: follow [run only the API](docs/getting-started/api-only.md) to start an in-memory API server using only Bun and Git.

## Architecture

In the dashboard, Store entries are **apps** that launch from Home once installed. In the API and specification, each deployed unit is a **Capsule**: a Git URL, ref, module path, variables, and provider bindings.

- **Commit pinning**: Takosumi resolves each ref to a single commit and executes `plan` and `apply` as immutable Runs bound to that commit and plan digest.
- **Repository manifest**: a repository may optionally include `.well-known/takosumi.json` to annotate modules discovered by scanning the commit. The manifest cannot create or choose modules; execution authority remains in the database's `InstallConfig`, `Plan`, and `Run` records ([Repository manifest](docs/reference/repository-manifest.md)).
- **Product boundaries**: Takosumi OSS operates independently of the hosted service at `app.takosumi.com` ([product boundaries](docs/concepts/boundaries.md)). Takos is a separate product that calls Takosumi endpoints as an external client and does not embed Accounts, deploy-control, the Dashboard, or the runner.

## Repository layout

| Path | Role |
| --- | --- |
| `contract/` | Public contract types and JSON schemas |
| `core/` | Control plane, Vault, Run engine, and storage adapters |
| `accounts/` | Accounts, OIDC issuer, and control-plane HTTP API |
| `dashboard/` | SolidJS web dashboard |
| `cli/` | Takosumi CLI |
| `runner/` | Isolated OpenTofu execution runner |
| `deploy/` | Cloudflare Workers and Bun + PostgreSQL deployment templates |
| `docs/` | Software documentation (`takosumi.com/docs/`) and internal/ops docs |
| `app-docs/` | Hosted service documentation (`app.takosumi.com/docs/`) |

## Local verification

```bash
bun run check
```

`bun run check` runs the full portable gate: formatting, static boundary checks, unit/integration tests, dashboard typecheck/build, browser checks, docs checks, and Worker builds. See [CI quality gates](docs/operations/ci-quality.md) for shard details.

A standalone OSS clone does not proxy Takosumi hosted service release or billing automation.

## Documentation

- [Quickstart](docs/getting-started/quickstart.md): local environment with dashboard and runner
- [Overview](docs/concepts/index.md): Sources, Capsules, Runs, State, and Interfaces
- [Credentials](docs/concepts/credentials.md): Cloudflare, AWS, OAuth, and Takoform connections
- [Self-host](docs/concepts/self-host.md): deployment topologies and operator responsibilities
- [Repository manifest](docs/reference/repository-manifest.md): `.well-known/takosumi.json` and `InstallConfig` boundary
- [API reference](docs/reference/api.md) | [CLI reference](docs/reference/cli.md) | [Configuration](docs/reference/configuration.md)
- [Operations runbooks](docs/operations/README.md) | [Local state recovery](docs/operations/local-state-recovery.md) | [Hosted deploy runbook](DEPLOY.md)

## License and security

Licensed under [AGPL-3.0-only](LICENSE). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).
