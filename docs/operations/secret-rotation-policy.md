# Secret Rotation Policy

> Scope: governance policy (cadence, initiators, audit requirements, and
> recovery targets) for secret rotation in Takosumi operated environments.
> Execution steps live in [`./secret-rotation.md`](./secret-rotation.md); raw
> secret values and live rotation evidence stay outside public repositories.

## Scope

Production and staging secret values never belong in public source, deploy-state
repos, or docs:

- `docs/operations/` owns public runbooks and secret-class contracts.
- Realized operator configuration stays outside public source.
- Secret values, rotation evidence, and private rollback notes live in the
  operator vault and private run logs.
- Takosumi control plane owns Capsule Runs, ProviderConnections,
  CredentialRecipes, ProviderBindings, Secrets, credential-mint audits, and
  AuditEvents.

Account-plane OIDC metadata exposes public PKCE client metadata only; runtime
consumer authorization and credential delivery belong to InterfaceBindings
rather than OpenTofu Outputs.

## Rotation cadence

| Secret class | Default cadence | Maximum interval | Maintenance window |
| --- | --- | --- | --- |
| Platform OIDC signing keypair (`TAKOSUMI_ACCOUNTS_ES256_*`) | 12 months | 18 months | Yes |
| Pairwise subject / launch / export secrets | 12 months | 18 months | Production only |
| Internal accounts/control-plane bearer or handshake tokens | 6 months | 12 months | Production only |
| Run credential HMAC signer (`TAKOSUMI_RUN_CREDENTIAL_TOKEN_SECRET`) | 6 months | 12 months | Drain or retry active Runs |
| Upstream OAuth provider secrets | 6 months | 12 months | No if client ID unchanged |
| Hosted service payment processor secrets | 6 months | 12 months | Hosted service only |
| Operator default connection bootstrap credentials | 6 months | 12 months | Production if Runs mint credentials |
| Source Git and ProviderConnection secrets | 6 months | 12 months | Per ProviderConnection status |
| Emergency rotation (suspected exposure or departed operator) | Immediate | n/a | Per secret class |

## Authorized initiators

| Action | Authorized role |
| --- | --- |
| Scheduled cadence rotation | Primary or secondary on-call operator |
| Emergency rotation | Any operator; notify incident commander immediately |
| ProviderConnection / Capsule integration secret rotation | Operator, Workspace owner, or ProviderConnection owner per scope |
| Production maintenance-window rotation | Release owner + on-call operator (two-person) |

## Token and OIDC ownership

- Per-Capsule/account-plane OIDC projections carry public PKCE metadata only
  (issuer, client ID, redirect URI, scopes); no client secret is materialized.
- Consumers using `capsules:read` / `capsules:write` store access and refresh
  tokens encrypted per Workspace binding, update rotated refresh tokens, clear
  both tokens on `invalid`/`revoked`, and never fall back to shared operator
  tokens.
- Rotated integration secrets return raw values once at rotation time; GET
  projections show only expiry and non-secret metadata (never `secret_ref` or
  vault handles). Keep a >=10 minute overlap window on the delivery backend and
  record Workspace/Project/Capsule ID, old/new secret refs, scope, and
  timestamp in `AuditEvent`.
- `TAKOSUMI_RUN_CREDENTIAL_TOKEN_SECRET` must be >=32 random bytes, distinct
  from `TAKOSUMI_RUN_TOKEN_SECRET` and deploy-control tokens. Because the wire
  uses a single active signer, drain active Runs or explicitly plan retries
  before rotating.
- Provider binary trust policies are not credentials and are not recreated on
  ProviderConnection token rotation.

## Audit requirements and escalation

Every rotation logs date, environment, secret class, command, result, and
rollback note in the private run log, updates operator vault inventory, links
the `AuditEvent` when applicable, and never commits raw secret material.

| Trigger | Escalation path |
| --- | --- |
| Rotation blocked by local/remote mismatch | Secondary on-call within 1 business hour |
| Suspected secret exposure | Incident commander immediately (SEV-1; see [oncall.md](./oncall.md) and [incident-response.md](./incident-response.md)) |
| Rotation API failure | Takosumi platform owner immediately |
| Overdue secret | Release owner; block only affected surfaces |

## Recovery targets

| Target | Value |
| --- | --- |
| Rotation RTO | <= 1 hour from decision to verified post-rotation status |
| Rotation RPO | 0 (retain previous secret until verification passes) |
| Rollback window | <= 15 minutes after detecting post-rotation auth failure |
| Evidence latency | <= 1 business day to private run log |

## Cross-references

- Execution procedures: [`./secret-rotation.md`](./secret-rotation.md)
- SEV classification: [`./oncall.md`](./oncall.md)
- Incident response: [`./incident-response.md`](./incident-response.md)
