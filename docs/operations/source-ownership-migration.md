# Source Ownership Backfill and Split

Operator-only runbook; this document does not authorize staging or production
execution. Before starting, pause automatic retirement via
`TAKOSUMI_SOURCE_RETIREMENT_SWEEP_ENABLED=0` (see
[Source maintenance](./source-maintenance.md)) and record recoverable Control
DB + archive backups, release commit SHA, schema version, and operator.

Run with the Control schema maintenance fence **off** (an active fence blocks
reads and commits with `503 control_schema_maintenance_active`). Safety relies
on per-group CAS in a single DB batch (re-verifying observed rows and counts,
returning `conflict` on drift), blocking on active Runs/leases (`blocked`), and
matching the reviewed dry-run `reportDigest`.

Comparison guards group up to 100 observed rows into a <=2 MB UTF-8 JSON bind
value (falling back to direct physical-column `IS` binds when a row exceeds 2 MB
re-encoded) and write snapshots, SourceSyncRuns, and moved PlanRun references in
multi-row statements (<=100 bound parameters each) inside one atomic transaction.

## D1 archive inventory query

Save outputs to operator-private storage (on PostgreSQL, query
`takosumi_sources`, `takosumi_source_snapshots`, and `takosumi_runs` JSONB
columns equivalently):

```sql
WITH refs AS (
  SELECT source_id, json_extract(record_json, '$.archiveRef') AS archive_ref
    FROM source_snapshots
  UNION ALL
  SELECT source_id, json_extract(run_json, '$.archiveRef') AS archive_ref
    FROM runs WHERE type = 'source_sync'
)
SELECT s.id AS source_id,
       (SELECT COUNT(*) FROM source_snapshots ss WHERE ss.source_id = s.id) AS snapshot_count,
       (SELECT COUNT(DISTINCT archive_ref) FROM refs r WHERE r.source_id = s.id) AS archive_count,
       (SELECT COALESCE(SUM(json_extract(ss.record_json, '$.archiveSizeBytes')), 0)
          FROM source_snapshots ss WHERE ss.source_id = s.id) AS snapshot_archive_bytes
FROM sources s ORDER BY snapshot_count DESC, s.id;
```

## D1 HTTP operator flow

Use `scripts/operator-source-ownership.ts` with `--inventory` to prepare one
group per GET in Source ID order and collect `preparedAt` and `reportDigest`.
Compatibility reports update only identifiers (Source, Capsule, SourceSnapshot)
and accept only the three known `providers_json` shapes (current
`{ providerPackages, rootProviderRequirements }` plus the two historical flat
array shapes); corrupt or unknown shapes block that group with
`source_ownership_migration_compatibility_report_unreadable`.

Legacy reports with `source_id IS NULL` stay untouched when all referencing apps
belong to the same group (`legacy_unscoped_report_kept`), and block with
`compatibility_report_unscoped_shared` if shared across groups.

- **Retire**: marks ownerless orphan / all-destroyed Sources (>24h old, zero
  non-terminal plans) without copying archives.
- **Split**: copies archives create-only with checksum/readback verification
  (blocking with `source_archive_missing` if missing). Each split Source gets a
  fresh webhook verifier hash (`webhookReregistrationRequired`); fetch the new
  secret via the secret rotation API and re-register Git webhooks. Rehearse
  split + full re-plan on staging before independent production review.

## Node / PostgreSQL metadata-only backfill

Reads `TAKOSUMI_ACCOUNTS_DATABASE_URL` from the environment without printing
it, runs zero DDL/migrations, handles only single-app active ownerless Sources,
and rejects split/retire/archive-copy groups:

```sh
bun scripts/operator-source-ownership-postgres.ts --source-id src_EXAMPLE > reviewed-source.json
# Complete backup, independent dry-run review, and operator approval first:
bun scripts/operator-source-ownership-postgres.ts --source-id src_EXAMPLE --apply reviewed-source.json
```

`--apply` re-prepares with the reviewed `preparedAt` and aborts if the group
drifted.
