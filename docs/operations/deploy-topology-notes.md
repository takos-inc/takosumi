# Deploy Topology Notes

> Scope: Takosumi single-origin logical topology, swappable substrate adapters,
> and retired architectural patterns that must not be reintroduced.

## Canonical topology

Operators expose Accounts, control plane, and dashboard behind **one logical
Takosumi origin**. That boundary is substrate-neutral: `deploy/platform` is the
Cloudflare Workers/Containers reference composition and `deploy/node-postgres`
is the Bun + PostgreSQL composition. `app.takosumi.com` is the official hosted
service origin, not a default for third-party operators. Takos is a separate
product worker deployed independently by its operator.

Surfaces behind the single origin:

- Accounts plane: identity, membership, bare-origin OIDC issuer, dashboard API
- Control plane: `/api/v1` and `/hooks/*`
- Dashboard SPA, static assets, and external install prefill (`/install?git=...`)
- RunOwner / scheduled handlers and Capsule lease adapters
- Runner adapter/pool selected via `RunnerProfile.executorId`

`/internal/*` routes are reserved for executor callbacks, host-internal control
seams, and operator hardening gates. OSS Takosumi does not expose
provider-compatible Gateway bridges, provider `base_url` routes, or Gateway
run-key exchange endpoints.

## OpenTofu Capsule boundary

Takosumi registers Git URLs as OpenTofu/Terraform Capsules under a Workspace
and Project. Repositories remain plain Git repos and do not require a
Takosumi-specific manifest. The durable control ledger is the authority for
Workspace, Project, Capsule, Source, ProviderConnection, CredentialRecipe,
ProviderBinding, Secret, Run, StateVersion, Output, Runner, AuditEvent, and
UsageEvent. Interface and InterfaceBinding records map explicitly to ordinary
Outputs. Legacy Space/Installation/Deployment rows, if present, are immutable
migration state only.

## Logical adapter ports

A Takosumi composition explicitly binds:

- Durable Accounts and control-plane stores
- Opaque source, artifact, state, and backup object stores
- Durable RunOwner or inline dispatch adapter
- Capsule lease / Run ownership adapter
- Per-`executorId` runner adapter
- Dashboard static assets

Concrete binding names, database IDs, buckets, endpoints, and secrets stay in
operator config/vault outside public repositories.

## Guardrails

Do not reintroduce:

- Separate public origins for accounts, control plane, and dashboard
- Retired `apps/control` or manifest-era deploy engine terminology
- GitHub-specific core identifiers such as `githubInstallationId`
- Required Takosumi metadata files in user repositories
- Public HTTP boundaries for runner internals
- Substrate names, binding names, or hosted URLs as scheduling authority
- Retired runtime names (`control-web`, `control-dispatch`, `runtime-host`,
  `executor-host`, `deployment-paas`)

`deploy/local-substrate` reproduces the single-origin boundary at
`app.takosumi.test`; its local process/container count is not a production
contract.
