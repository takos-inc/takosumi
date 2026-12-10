# Operations: Patch Management

> Scope: patch management policy for the Takosumi platform worker, dashboard,
> runner container, Bun/npm dependencies, and operator reference templates.

This runbook defines patch management for a **Takosumi operated environment**.
Operators run a single Takosumi origin and select storage, queue, lease, and
runner adapters through explicit composition. Cloudflare Workers/Containers is
a public reference composition rather than a requirement for all operators.
Patch gates for Takos or installable apps live in their own product repositories.

Deploy production surfaces through this repository's entrypoint (`takos-control`
`engineering.policy.json` -> `deploy` is the shared policy source of truth):

```bash
bun run deploy
```

The checks below produce pre-deploy evidence for the owner gate. Green checks or
this runbook alone never authorize a production deploy.

## Scope

| Area                                     | Owner                                                               | Patch path                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Platform service source                  | `takosumi/worker` / `takosumi/core`                                 | Takosumi service checks + selected composition deploy                       |
| Dashboard SPA                            | `takosumi/dashboard`                                                | dashboard typecheck / build                                                 |
| Reference runner image                   | `takosumi/runner/Dockerfile`, `takosumi/scripts/runner-image-release.ts` | owning runner-image build + platform release + runner verification         |
| CredentialRecipe / provider policy packs | `takosumi/docs/internal/core-spec.md`, schema/store/policy packages | CredentialRecipe/provider allowlist tests + custom provider policy evidence |
| Custom runner policy                     | `takosumi/runner`, operator boundary policy                         | custom runner smoke + egress policy evidence                                |
| Provider mirror/cache policy             | runner tofu CLI config / provider mirror                            | provider install attestation tests                                          |
| App-owned provider CLI runtime            | pinned Node binary in `runner/Dockerfile`                            | checksum verification + selected lifecycle-action smoke                     |
| OpenTofu modules                         | `takosumi/opentofu-modules`                                         | module tests / fixture plan where available                                 |
| Bun/npm dependencies                     | each Takosumi package root                                          | `bun outdated`, `bun update`, checks                                        |
| Operator realized config                 | operator-owned state outside source repositories                    | private config review; no secrets committed                                 |

private deploy credentials and rotation evidence live outside public repos in
the operator vault / approved run log. Public docs may mention secret classes
and commands, but never secret values, provider account ids, or raw object keys.

## Base Image Rules

- Runner Dockerfile must not use `latest` or floating major-only tags.
- Language/runtime images should be pinned to a patch or digest where practical.
- Distro suite tags are allowed only with scheduled rebuild and vulnerability scan evidence.
- Production container references in realized config should be digest-pinned after promotion.
- Package installs must avoid unnecessary packages (`--no-install-recommends` or equivalent).
- The runner's Bun server and app-owned provider CLI runtime are separate contracts. Provider
  CLIs that declare a Node engine run through the checksum-pinned Node binary, not through Bun.

## Weekly Patch Window

Default window:

- Tuesday 13:00-15:00 JST: dependency / image update review and staging deploy
- Wednesday 13:00-15:00 JST: production deploy when the owner gate is green

Emergency window:

- exploited critical CVE
- suspected secret exposure
- internet-facing remote code execution path
- provider-mandated patch or deprecation deadline

During emergency patch work, unrelated platform worker deploys are frozen.

## Candidate Checks

Before preparing the release candidate:

```bash
cd takosumi
bun run check
bun test
bun run check:dashboard
```

`bun run check` is the package-level gate: it includes the root typecheck and
supported distribution builds. Do not replace it with a raw
`tsc --noEmit`-only check for release or patch promotion.

When docs or public contract changed:

```bash
cd takosumi
bun run docs:build
cd ..
bun run check:architecture
bun run check:architecture:strict
bun run check:design-docs
bun run check:legacy-names
```

When a runner artifact changed, add a staging smoke through the selected
`RunnerProfile.executorId` and real executor adapter, not only a local image
start. For the Cloudflare reference adapter this means the deployed Container
runner path through the owning runner-image build, platform release, and
[`takosumi-runner-image`](./runner-image-release.md) verification workflow;
other adapters provide their own equivalent versioned hardening contribution.

## Severity SLA

| Severity                                 | Target      | Required action                                           |
| ---------------------------------------- | ----------- | --------------------------------------------------------- |
| Critical exploited / internet-facing RCE | 24h         | emergency patch, staging proof, production promotion      |
| Critical not known exploited             | 72h         | patch PR, rebuild affected artifact, production promotion |
| High                                     | 7 days      | normal patch window                                       |
| Medium                                   | 30 days     | next dependency refresh                                   |
| Low                                      | best effort | batch with routine updates                                |

If the affected package is not present in the runtime path or is unreachable,
record a time-boxed exception with owner and expiry.

## Promotion Checklist

- dependency / image update PR is merged
- affected artifact is rebuilt
- tests / typecheck / dashboard build are green
- runner smoke is green when runner changed
- staging platform worker is healthy for one observation window
- rollback worker version / commit / image digest is known
- the deploy entrypoint's owner gate is green and its `--contract` guards are intact
- the operator's private deploy log records the shipped commit, artifact
  digest, previous deployment, and readback result

## Evidence

public evidence:

- PR link
- CI / local gate summary
- shipped commit, artifact digest, and readback result

private evidence:

- provider account id
- secret rotation log
- production deploy operator log
- substrate deployment version and runner image digest
