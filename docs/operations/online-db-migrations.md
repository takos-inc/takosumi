# Operations: Online DB Migrations

> Scope: zero-downtime expand/backfill/contract procedures, rollback policy, and
> state-transition evidence for Takosumi's durable Accounts and control-plane
> ledgers. D1 and PostgreSQL are storage adapters over the same logical model.

This runbook defines database migration procedures for **self-host /
operator-owned Takosumi environments** and the state-transition contract for
registered release adapters. It covers the Accounts plane and control-plane
ledgers (`Workspace`, `Project`, `Capsule`, `Source`, `GitInstallPlan`,
`GitRevisionPlan`, `ProviderConnection`, `CredentialRecipe`, `ProviderBinding`,
`Secret`, `Run`, `StateVersion`, `Output`, `Runner`, `AuditEvent`, operator
settings, `RunCost`, `UsageEvent`). App-local DB migrations for installed
products live in their own product repositories.

Deploy production surfaces through this repository's entrypoint (`takos-control`
`engineering.policy.json` -> `deploy` is the shared policy source of truth):

```bash
bun run deploy
```

Schema, data, and topology mutations are `state-change` operations requiring
independent review, isolated rehearsal, and a forward-repair plan. The CLI
examples below are self-host/adapter building blocks, not raw migration
authority against the official Takosumi hosted service.

## Scope

| Store | Contains | Migration owner |
| --- | --- | --- |
| Accounts ledger | Users, sessions, Workspace membership, OIDC issuer records | Takosumi accounts plane |
| Control-plane ledger | Workspace, Project, Capsule, Source, GitInstallPlan, GitRevisionPlan, ProviderConnection, CredentialRecipe, ProviderBinding, Secret metadata, Run, StateVersion, Output, Runner, Artifact, RunCost, UsageEvent, Audit | Takosumi control plane |
| Artifact-store metadata | Opaque refs for source archives, artifacts, state, backups | Owning storage adapter; update alongside matching ledger migration |

For control-plane D1 releases, use
[Control D1 schema predeploy](./control-d1-schema-predeploy.md) rather than ad
hoc `d1 execute`: confirm the manifest digest generated from the exact OSS
commit and apply/verify staging before production.

### Boot policy

Production and staging boots never run schema migrations automatically.
PostgreSQL migrations run only through an explicit pre-deploy
`bun run db:migrate` job; service boot verifies the `storage_migrations` ledger
read-only and fails closed on pending migrations, unknown rows, checksum drift,
connection failures, or missing production database URLs.

The Accounts D1 bridge also runs zero request-time DDL: it accepts only exact
legacy v3 or exact checksummed v4 and verifies schema/ledger read-only in
`predeployed` mode. The one-time rollout order is: bridge deploy -> bounded
pre-ledger backfill -> v4 atomic apply and read-only verify -> observation
window -> exact-v4 tightening. After v4 commits, v3-only artifacts are past the
rollback cutoff.

The protected production schema is forward-only. No down-migration runner with
override flags is exposed; recover from failures using a compatible previous
artifact, forward repair, or a separate recovery procedure. Reverse SQL in the
migration catalog is retained solely for checksum compatibility and explicit
local / development / test fixture reset (the fixture reset module never
resolves database URLs or production credentials).

`TAKOSUMI_DB_AUTO_MIGRATE=true` is a local/development convenience only and is
rejected in production/staging. Unset or `false` verifies pre-deployed schema
read-only without mutating DDL.

## Gate

```bash
cd takosumi
bun run check
bun test tests/core/adapters/storage/migration-runner/mod_test.ts tests/core/adapters/storage/migration-runner/fixture_reset_test.ts
bun test tests/core/adapters/storage/drizzle/schema/schema_mirror_test.ts
```

When API contracts or dashboard code change, also run:

```bash
cd takosumi
bun test core/api/route_inventory_test.ts
bun run check:dashboard
```

## Safety classes

| Class | Use | Production rule |
| --- | --- | --- |
| `expand` | Additive table, column, or index | Deploy before code requires the new shape |
| `backfill` | Idempotent data copy or repair | Chunked, observable, resumable |
| `contract` | Remove old shape after all code stops using it | Explicit approval and verified restore plan |
| `emergency` | Incident-only repair | Incident commander approval |

Never mix `expand` and `contract` in one release. `Run`, `StateVersion`,
`Output`, and audit tables are authoritative records, not replay caches.

## Zero-downtime pattern

1. **Expand**: add nullable/defaulted columns, additive tables, or additive
   indexes.
2. Make service code compatible with both old and new shapes.
3. **Backfill**: run bounded chunks with idempotency keys or cursors.
4. Observe while dashboard, API, and queue consumers read both shapes.
5. Switch reads to the new shape.
6. **Contract**: drop the old shape only with verified backup/restore drill
   evidence and a rollback note.

## Dangerous DDL

Never run the following without explicit markers, issue/incident links, and a
forward-repair or restore plan:

- `DROP TABLE`, `DROP COLUMN`
- `ALTER TABLE ... RENAME TO`, `ALTER TABLE ... RENAME COLUMN`
- `ALTER TABLE ... ALTER COLUMN ... SET NOT NULL`
- Adding unique constraints or unique indexes

Control D1 contract migrations run only inside the durable maintenance fence
acquired by the predeploy CLI. Rebuilds from v24 onward bundle copy, drop,
rename, index recreation, and migration-ledger insert in a single D1 batch
transaction; on failure the whole batch rolls back and the fence stays active.

## Bootstrap batching

Control D1 schema bootstrap sends ensure-DDL and historical index passes in
`db.batch()` transactions rather than per-statement round trips. Groups respect
D1 limits (100,000 bytes/statement, 100 bound params/statement, 30s batch
timeout) by capping each group at 50 statements and 80,000 bytes without
splitting coupled pairs such as `DROP INDEX` + `CREATE INDEX`. Each migration's
ledger insert shares its batch so partial failures never record an unapplied
migration. Bootstrap reads `sqlite_master` and `schema_migrations` once and
issues zero statements when the schema has already converged.

## Notable additive PostgreSQL expansions

- **v114 (`ConnectionStatus` expansion)**: replaces the CHECK constraint in one
  `ALTER TABLE` to accept `pending`, `verified`, `revoked`, `expired`, and
  `error` without rewriting rows or secret blobs. No D1 migration needed.
- **v115 (`state_recovery` Run kind)**: adds `state_recovery` to `takosumi_runs`
  kind CHECK while preserving all historical kinds (`resource_operation`, etc.).
  No D1 migration needed.
- **v117 (`uninstalled` Capsule status)**: drops both the legacy inline
  `takosumi_opentofu_installations_status_check` and canonical
  `takosumi_capsules_status_check` (`IF EXISTS`) in one `ALTER TABLE` and adds
  the 7-state canonical constraint. Verify existing constraint names via
  `pg_constraint` before applying. No D1 migration needed.

Because strict migration-ledger checks reject older catalogs after any additive
migration commits, rollbacks after v114/v115/v117 deploy a fixed artifact that
retains the newer migration catalog rather than running down-migrations.

## Failure and reversal procedure

- **`expand` / `backfill`**: halt rollout, keep the expanded schema, roll back
  application code to the previous dual-compatible artifact, and forward-repair
  any bad backfill data.
- **`contract`**: confirm zero callers use the old shape, verify backup/restore
  drill evidence and staging completion; reversal after contract is limited to
  restore or forward repair.
- **`emergency`**: require incident commander approval, preserve pre-change
  evidence, apply the minimal mitigation, and file a follow-up to fold it into
  normal migrations.

## Self-host / operator execution checklist

Before production: targeted tests and typecheck green, safety class assigned,
staging rehearsal completed, backup/restore path verified, rollback commit SHA
recorded, and queue/scheduled-handler freeze need decided.

Self-host PostgreSQL:

```bash
cd takosumi
bun run cli -- accounts migrate --database-url "$TAKOSUMI_ACCOUNTS_DATABASE_URL"
```

Self-host Cloudflare D1 (Accounts plane):

```bash
cd takosumi
bun run cli -- accounts migrate-d1 plan \
  --environment staging \
  --account-id "$CLOUDFLARE_ACCOUNT_ID" \
  --database-id "$CLOUDFLARE_DATABASE_ID" \
  --source-commit "$SOURCE_COMMIT" \
  --backup-evidence-digest "$BACKUP_EVIDENCE_DIGEST"
# Verify source/catalog/target/configuration digests and private backup evidence
bun run cli -- accounts migrate-d1 apply ... \
  --confirm-source-digest "$SOURCE_DIGEST" \
  --confirm-catalog-digest "$CATALOG_DIGEST" \
  --confirm-target-digest "$TARGET_DIGEST" \
  --confirm-configuration-digest "$CONFIGURATION_DIGEST"
bun run cli -- accounts migrate-d1 verify ...
```

`plan` makes zero remote calls; `status` and `verify` are read-only. Every mode
validates the clean Git checkout and `--source-commit` before touching tokens,
bookmarks, or evidence files. Store raw backup bookmarks outside the checkout
in an owner-only `0700` directory / `0600` file and pass only the opaque digest
to `apply`.

For the Accounts D1 v3 -> v4 transition while the bridge Worker serves exact
v3, the owner CLI scans `bucket='oidc_clients' AND key > cursor` in 100-row
chunks, validates Capsule-bound `activationDigest` fields, applies conditional
updates guarded by the exact-v3 ledger/schema fence in atomic batches, confirms
zero missing rows, and commits v4 in one fenced atomic transaction. Follow the
strict order: bridge deploy -> bounded backfill -> atomic v4 -> exact-v4-only
Worker.

Post-production verification (`$TAKOSUMI_ORIGIN` is the operator origin):
- `$TAKOSUMI_ORIGIN/healthz` healthy
- OIDC discovery and JWKS served
- `GET /api/v1/workspaces` returns `401` unauthenticated
- Capsule listing and compatibility/plan read paths pass smoke checks
- Record runtime, row counts, and skipped duplicate DDL in private evidence

## Evidence

- **Public**: test/typecheck summary, PR link, shipped commit, artifact digest,
  and readback result.
- **Private**: migration run log, backup snapshot/bookmark ID and opaque digest,
  database/account IDs, and restore drill link.
