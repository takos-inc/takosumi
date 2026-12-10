# local-substrate

Cloud-independent integration test bed that runs `*.takosumi.test` DNS, TLS,
ingress, OIDC, deploy-control API, and cloud emulators in one Docker network
with zero public network dependencies.

Takos product dev stacks and distributions stay in their own product
repositories and are not launched directly here. Linux native only
(`systemd-resolved` + Docker daemon; macOS, WSL, and native Windows are out of
scope).

## Phases

| Phase | Scope | Definition of Done |
| --- | --- | --- |
| 0 | Pebble (ACME staging) + CoreDNS + Caddy local TLS for `*.takosumi.test` | `curl https://hello.takosumi.test/` returns 200 |
| 1 | Takosumi service + Accounts + cloud worker / dashboard in the same stack | OIDC discovery and deploy-control API succeed |
| 2 | LocalStack / k3d / fake-gcs / Azurite / Miniflare via `compose.emulators.yml` | All `scripts/smoke.sh` cloud fixtures pass |
| 3 | Endpoint override factory + Caddy admin route registrar + public-surface deny guards | Dynamic subdomain hits immediately and `prove-no-public-leak.sh` passes |

Phases 0 to 3 are implemented. `scripts/smoke.sh` verifies the composed
`app.takosumi.test` platform host and the local-only worker probe host. In the
`postgres` profile, OpenTofu executes via HTTP dispatch to the `opentofu-runner`
service built from `runner/Dockerfile` using the same `takosumi.opentofu-run@v1`
envelope and provider mirror as Cloudflare Container runners.

That runner enables `TAKOSUMI_RUNNER_MUTATION_CUSTODY_MODE=local-http` for
private Apply/Destroy filesystem custody (Cloudflare Containers keep the default
`cloudflare-do` mode). The named volume `substrate-opentofu-runner-runs` stores
all of `/tmp/takosumi-runs` (claims, receipts, and failed provider state
readback); keep it intact across normal restarts. Removing it (`down -v` or
manual deletion) drops mutation custody and runner-local state: never re-send
an indeterminate Apply/Destroy Run until an operator reconciles real provider
state with Core. Never share the volume across containers or commit its
contents.

### Private runner preparation-v2 preview

`TAKOSUMI_LOCAL_SUBSTRATE_RUNNER_PREPARATION` defaults to unset / `v1`. To test
the local-only private preparation-v2 supervisor explicitly on the `postgres`
profile:

```bash
export TAKOSUMI_LOCAL_SUBSTRATE_RUNNER_PREPARATION=v2
export TAKOSUMI_LOCAL_SUBSTRATE_PROFILE=postgres
bash scripts/up.sh --profile postgres
```

Only the `postgres` profile is accepted (`workers` or conflicting profiles fail
closed before Docker starts). `v2` is a local private preview, not a default,
public protocol, or readiness claim; it allows limited same-process client
recovery only and assumes a trusted single-operator local network.

## Scope: Takosumi-only

This test bed covers **Takosumi (service + Accounts + cloud worker + dashboard)**
only. Product runtimes stay in their own repositories:

- `takos/`: Takos product tests (`bun test`, Playwright)
- `yurucommu-core/`: Yurucommu server, ActivityPub, and Capsule tests
- `yurucommu/`: Yurucommu client dev mirror

## Smoke coverage (29 checks)

`scripts/smoke.sh` covers only honest end-to-end checks (Accounts Worker unit
sentinel: `worker_test.ts`):

| Category | Count | Representative checks |
| --- | ---: | --- |
| ingress | 3 | `phase0.hello`, `accounts.oidc-discovery`, `service.health` |
| prod-mirror | 9 | `prod-mirror.landing.*` (4), `prod-mirror.docs.index`, `prod-mirror.cloud.*` (4) |
| OAuth | 3 | `oauth.e2e.oidc`, `oauth.tls-negative`, `oauth.csrf-replay` |
| tenant | 1 | `tenant.isolation` (cross-subject installation read must fail) |
| docs | 1 | `docs.link-check` (one-hop audit across `takosumi.test/docs` + accounts) |
| passkey | 1 | `passkey.e2e` (register + authenticate with virtual P-256) |
| workers | 1 | `workers.cli-smoke` (Worker health + capabilities + D1 semantics) |
| route-registrar | 1 | `registrar.alive` (service -> Caddy admin sync on internal network) |
| object store | 1 | `minio.roundtrip` (`mb -> put -> get -> sha256`) |
| migrations | 1 | `migration.idempotency` (Accounts Worker D1 restart preserves byte-identical schema) |
| otel | 1 | `otel.pipeline` (synthetic OTLP trace lands in Jaeger) |
| k6 perf | 1 | `k6.baseline` (20 RPS x 20s regression watch, not an SLO) |
| mailpit | 1 | `mailpit` (SMTP catcher reachable + probe email delivered) |

Companion public-surface / egress gate: `scripts/prove-no-public-leak.sh`.
Exact-provenance Capsule install/Plan/Apply verification uses
`bun run smoke:platform-control-plane -- ...` rather than a duplicate internal
smoke.

For fresh local verification, run `bash scripts/up.sh --profile postgres`
followed by `bash scripts/smoke.sh`. When `TAKOSUMI_RELEASE_ACTIVATOR_URL` is
configured, also validate release activation evidence separately:

```bash
cd takosumi
bun run release-activation:evidence -- --print-template \
  > "$TAKOSUMI_PRIVATE/evidence/release-activation.json"
bun run release-activation:evidence -- --update-digests \
  "$TAKOSUMI_PRIVATE/evidence/release-activation.json"
```

## Quick start

```bash
cd takosumi/deploy/local-substrate

# Phase 0: ingress only (Pebble + CoreDNS + Caddy)
bash scripts/up.sh

# Phase 1+: full Bun/Postgres substrate + dashboard + route-registrar
bash scripts/up.sh --profile postgres

# Opt-in only on nested Linux hosts where default AppArmor blocks Docker runs:
TAKOSUMI_LOCAL_SUBSTRATE_DISABLE_APPARMOR=1 bash scripts/up.sh --profile postgres

# Worker-first substrate probe (Accounts Worker on D1/R2 + service Worker on D1/R2/DO):
bash scripts/up.sh --profile workers

# One-time host setup
sudo bash scripts/ca-install.sh
sudo bash scripts/configure-dns.sh

# Verify
bash scripts/smoke.sh
bash scripts/prove-no-public-leak.sh
curl https://hello.takosumi.test/
curl https://app.takosumi.test/.well-known/openid-configuration
curl https://service-worker.takosumi.test/healthz  # postgres profile local probe
curl https://service.takosumi.test/healthz         # workers profile local probe
```

`up.sh` generates a fresh dev fixture session bearer on every bring-up (written
to `caddy/runtime/dev-session-id`; override with
`TAKOSUMI_ACCOUNTS_LOCAL_DEV_SESSION_ID=sess_...`).

Rebuild the static dashboard served by Caddy before running browser E2E:

```bash
(
  cd takosumi/deploy/local-substrate
  docker compose -f compose.substrate.yml --profile postgres run --rm takosumi-dashboard-build
  docker compose -f compose.ingress.yml up -d --force-recreate caddy
)

# Separate shell for yurucommu CTA regression (host port 5173):
cd yurucommu-core && bun run dev:web

# Run browser E2E / evidence capture:
cd takosumi/dashboard && PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 bun run e2e
bun run capture:takosumi-local-dashboard-evidence
```

See [docs/root-ca-install.md](docs/root-ca-install.md) and
[docs/operator-runbook.md](docs/operator-runbook.md) for host setup and
troubleshooting.

## File layout

```text
takosumi/deploy/local-substrate/
├── README.md
├── docs/
│   ├── architecture.md
│   ├── root-ca-install.md
│   ├── operator-runbook.md
│   └── browser-test-playbook.md
├── compose.ingress.yml          # Pebble + CoreDNS + Caddy
├── compose.substrate.yml        # service + accounts + cloud worker + dashboard + route-registrar
├── compose.emulators.yml        # opt-in: localstack, k3d
├── caddy/
│   ├── Caddyfile
│   └── runtime/                 # generated by up.sh (gitignored)
├── coredns/
│   ├── Corefile
│   └── zones/{takosumi.test.zone, deny-letsencrypt.zone}
├── pebble/pebble-config.json
├── wrappers/
│   ├── cloud.ts                            # composed control-plane + account-plane
│   └── takosumi-platform-worker-runner.mjs # local Miniflare D1/R2/DO runner
├── route-registrar/
│   ├── package.json
│   └── mod.ts                   # preserves Caddy dynamic-route partition
└── scripts/
    ├── up.sh
    ├── down.sh
    ├── ca-install.sh
    ├── configure-dns.sh
    ├── smoke.sh
    └── prove-no-public-leak.sh
```

## Browser trust

Because Pebble regenerates its root CA after a full reset (`down -v`), re-run
`sudo bash deploy/local-substrate/scripts/ca-install.sh` (which installs into
both the system trust store and Chrome/Firefox NSS DBs, installing
`libnss3-tools` if `certutil` is missing; non-sudo runs update per-user NSS
only) and restart browsers before checking `https://takosumi.test/` and
`https://app.takosumi.test/`.

## Constraints

- **No public exposure**: ACME stays pinned to Pebble, DNS to CoreDNS, and
  emulators to internal networks (`scripts/prove-no-public-leak.sh`).
- **Fail-closed real cloud calls**: non-emulated cloud compute runs only when a
  local fixture explicitly configures a Provider Connection; otherwise it fails
  closed.
- **Takosumi-owned fixtures only**: endpoint overrides stay inside
  `deploy/local-substrate/factories/` and local wrappers; never add Takos
  product services back into this Compose stack.
