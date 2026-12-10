# Source Polling and Archive Retirement

Source polling and archive retirement run automatically from the platform
Worker's existing `*/5 * * * *` scheduled tick (dedicated hourly `0 * * * *` /
`5 * * * *` and daily `15 3 * * *` crons also remain compatible).

Both jobs claim runs via a single conditional `INSERT` in `audit_events` under
the reserved internal scope `__source_maintenance__` (no new DDL), enforcing at
least 1 hour between polling runs and 24 hours between retirement sweeps. Claim
markers record start time, not success; failures in one job never block the
other or subsequent Run repair (`source_maintenance_schedule_failed` logs
marker write failures).

Set `TAKOSUMI_SOURCE_RETIREMENT_SWEEP_ENABLED=0` (Worker or Node/PostgreSQL) to
pause automatic archive retirement without affecting Source polling.
Node/PostgreSQL sweeps 60 seconds after boot and every 24 hours thereafter.

## Retirement eligibility and execution

- **App-owned Sources**: eligible only when the owning app is `destroyed`.
- **Legacy ownerless Sources**: never swept purely by age; require an explicit
  operator `retiringAt` mark. Exception: deterministic install-plan Sources
  with `createdByInstallPlanId` whose creator plan is discarded, non-attempt
  failed, or >24 hours past attempt expiry (and Source age >24 hours) with zero
  referencing Capsules. Non-terminal install plans always protect their Source.
- **Destroy Apply**: never deletes archives inline; the sweeper reclaims them.

Before deleting objects, the sweeper checks foreign references and custody
across the Source prefix, deleting up to 32 objects per page and up to 32 pages
(1,024 objects) or 5 seconds per invocation, checkpointing progress in Source
JSON so later ticks resume safely. Active references from another Source block
deletion; terminal ledger deletion and `source.retired` Activity commit
atomically only after object cleanup completes.

Before production retirement, verify backups, run dry-run inventory (snapshot
count, distinct archives, total bytes), get independent review, and obtain
operator approval.

## Hourly polling rollout behavior

The first tick without a start marker claims immediately and processes up to 5
due `active` / `autoSync` Sources by default (configurable via positive integer
`TAKOSUMI_SCHEDULED_SOURCE_POLL_BATCH`, defaulting to 5), ordered oldest last
attempt first, deduplicated per Source lane. Verify start Activity, Run
outcomes, and backlog before raising the batch limit. Retirement uses its own
24-hour marker and 25-Source budget independently.
