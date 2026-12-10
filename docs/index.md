# Takosumi

Takosumi is an open-source server that installs and operates Git-hosted OpenTofu and Terraform software on the clouds you connect. Before anything is added or updated, you inspect the exact resources to be created, changed, and deleted.

Your modules and providers stay unchanged, with no Takosumi-specific configuration language.

## What you can do

- **Single-path install**: pick an app from the Store or enter a Git URL, connect a provider (Cloudflare, AWS, a Takoform Edge v1 host such as Takoserver, and others), review the plan, and apply in one flow.
- **Check before deploying**: review the resource create, update, and delete counts before applying. Changes that delete, replace, or import resources wait for explicit approval.
- **Keep keys out of modules**: cloud API tokens, OAuth grants, and Takoform Direct Login credentials are stored encrypted in Takosumi. Values cannot be read back and reach the runner only while a review or deploy executes.
- **Keep a record you can restore**: Takosumi records which Git commit was deployed, by whom, and what changed. Each deploy stores a state version with its outputs, and rolling back produces a reviewable plan before applying.

## Getting started

Pick the entry point that matches what you want to do.

- **Use the hosted service**: sign in at [app.takosumi.com](https://app.takosumi.com/) and choose an app in the **Store**, or enter a Git URL under **Install from Git**. The hosted service is available as a free-tier launch with no credit card required; see the [hosted service documentation](https://app.takosumi.com/docs/) for quotas, endpoints, and support.
- **Try adding and deploying locally**: follow the [Quickstart](./getting-started/quickstart.md) to run the dashboard, sign-in, database, and runner on Linux with Docker and Bun. It uses `sudo` to configure a local certificate authority and DNS. The sample creates no external cloud resources, so no cloud credentials are required. On macOS, test the API with [Run only the API](./getting-started/api-only.md).
- **Run it in your own environment**: choose a topology in [Running it yourself](./concepts/self-host.md). The Cloudflare template includes a runner, though apply and destroy require release-tool digests ([About apply and destroy](./self-host/cloudflare.md#about-apply-and-destroy)); the Bun + PostgreSQL template needs a separately composed runner for plan and apply. The software itself has no fee; you pay only for hosting and the resources your apps create ([Costs](./concepts/self-host.md#costs)).
- **Run only the API**: for API development and testing, start an in-memory API server with [Run only the API](./getting-started/api-only.md).

## How it works

In the dashboard, Store listings and installed items on Home are called **apps**. Apps with a UI open directly from Home, and selecting an app opens its management page (**Version**, **Settings**, **History**, and **Uninstall**). In the docs and API, each deployed unit is a **Capsule**: a Git URL, ref, and module path paired with its variables and provider connections ([Glossary](./reference/glossary.md)). Each change to a Capsule is recorded as two Runs: a plan (shown as Review) and an apply (shown as Apply). The apply Run is pinned to the reviewed plan Run (`planRunId`), so the changes you read are the changes that execute.

Adding or updating an app follows these steps:

1. Select a Store app or provide a Git URL and module path.
2. Connect the required providers and fill in inputs.
3. Plan the changes.
4. Review the plan, and approve any destructive or policy-gated changes.
5. Apply the reviewed plan.
6. Persist the new state version, outputs, and audit history.

Takosumi does not ship a first-party Terraform/OpenTofu provider. Cloudflare, AWS, Takoform (`takos-inc/edge`, `takos-inc/takoform`), and others execute through their existing upstream providers.

## Related products

- **Takosumi** (these docs): the open-source server for installing, updating, and managing Git-hosted OpenTofu modules like apps.
- **Takosumi hosted service** ([hosted service docs](https://app.takosumi.com/docs/)): the official hosted service at `app.takosumi.com`.
- **[Takoserver](https://takoserver.com/)**: an independent, self-hostable cloud control plane and Takoform Host. You can connect to it from Takosumi as an external provider, though Takosumi OSS does not require it.
- **[Takoform](https://takoform.com/)**: the independent portable Host API, Form specification, and OpenTofu providers.

See [Product boundaries](./concepts/boundaries.md) for the full ownership split.

## Where to go next

- [Update, restore, delete](./getting-started/after-adding.md): update an installed app, roll back to an earlier version, or uninstall it
- [Prepare a repository](./getting-started/prepare-repository.md): make your own software installable from Takosumi
- [Share an install link](./getting-started/install-link.md): link from your README straight to the install screen
- [Show your app on the home screen](./getting-started/home-launcher.md): add a Home launcher tile for your web UI
- [Concepts](./concepts/index.md): core terminology and the deployment lifecycle
- [Sources and Capsules](./concepts/sources.md): pinning a Git ref to a commit
- [Run model](./concepts/run-model.md): plan, approval, apply, and destroy
- [Credentials](./concepts/credentials.md): passing provider connections safely to runs
- [Interfaces](./concepts/interfaces.md): declaring endpoints and granting access
- [Running it yourself](./concepts/self-host.md): operating a self-hosted installation
- [Repository manifest](./reference/repository-manifest.md), [Store API](./reference/store-api.md), [API](./reference/api.md), [CLI](./reference/cli.md), and [Configuration](./reference/configuration.md) references

The legacy Resource Shape / Form Host API is documented only in the [Resource migration note](./concepts/resources.md); it is not a current authoring surface.
