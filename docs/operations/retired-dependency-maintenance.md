# Operator Maintenance for Retired Dependency Rows

`Dependency` and `OutputShare` are retired. Any consumer Capsule with leftover
legacy Dependency rows stops with `dependency_retired` before compatibility
check or Run creation (covering normal plans, drift checks, destroy plans, and
scheduled uninstall teardowns). Workspace RunGroups are also retired (`410`
`run_group_retired`). No public API or CLI deletes these rows; database
operators run this one-time maintenance directly.

## Preparation

1. Identify the target database, Workspace (`ws_REPLACE`), and consumer Capsule
   (`cap_REPLACE`). Quiesce API writers, schedulers, and queue consumers and
   confirm no Run is in progress.
2. Take a full adapter-native database backup and verify restore steps (the
   partial OSS control export omits legacy Dependency rows). Keep backup files
   out of public repos, tickets, and logs.
3. Inspect the matching rows, migrate the consumer Capsule to explicit inputs
   (or confirm teardown inputs for destroy), and review exact target IDs before
   deleting. Never loosen `WHERE` clauses if a row's Workspace does not match.

## D1

```sql
SELECT id, space_id, producer_installation_id, consumer_installation_id
FROM installation_dependencies
WHERE consumer_installation_id = 'cap_REPLACE'
ORDER BY id;
```

Delete reviewed rows one ID at a time and verify `deleted_rows = 1`:

```sql
DELETE FROM installation_dependencies
WHERE id = 'dep_REPLACE'
  AND space_id = 'ws_REPLACE'
  AND consumer_installation_id = 'cap_REPLACE';
SELECT changes() AS deleted_rows;
```

## PostgreSQL

```sql
SELECT id, space_id, producer_installation_id, consumer_installation_id
FROM takosumi_installation_dependencies
WHERE consumer_installation_id = 'cap_REPLACE'
ORDER BY id;
```

Delete inside a transaction and `COMMIT` only when `RETURNING` matches the
exact reviewed row (otherwise `ROLLBACK`):

```sql
BEGIN;
DELETE FROM takosumi_installation_dependencies
WHERE id = 'dep_REPLACE'
  AND space_id = 'ws_REPLACE'
  AND consumer_installation_id = 'cap_REPLACE'
RETURNING id, space_id, producer_installation_id, consumer_installation_id;
```

## Verification and recovery

Re-run the initial `SELECT` to confirm 0 remaining rows. Keep historical
`dependency_snapshots` and `output_shares` tables and prior PlanRun / Run /
StateVersion / Output history untouched.

Restart writers and create a fresh Plan or destroy Plan for the Capsule (old
PlanRuns pinned to retired dependency snapshots remain unappliable). To resume
a blocked scheduled uninstall, cancel it via
`POST /api/v1/capsules/{id}/cancel-uninstall` and re-schedule via
`POST /api/v1/capsules/{id}/uninstall` rather than editing database markers.

Record deleted IDs, counts, and backup references in private operator logs. If
reversal is needed after commit and before any new Apply, restore the backup
while writers are stopped; after a new Apply, use forward repair.
