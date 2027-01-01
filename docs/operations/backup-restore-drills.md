# Operations: Backup and Restore Drills

> Scope: backup/restore drill cadence, isolated restore verification,
> production simulations, evidence records, and failure escalation for Takosumi
> operated environments.

## Current OSS status: export only

`GET/POST /api/v1/workspaces/:workspaceId/backups` and Capsule backup routes
produce a **partial control-ledger export** (`bundleVersion: 3`, excluding
retired `dependencies`, `outputSharesGranted`, and `outputSharesReceived`
sections; state/service-data manifests remain `bundleVersion: 1`). OSS ships no
importer for this format, and does not mount:

- `/api/v1/workspaces/:workspaceId/backups/:backupId/restores`
- `/internal/v1/workspaces/:workspaceId/backups/:backupId/restores`
- dashboard restore actions

`--backup-restore-rehearsal` fails closed (including dry-run). Restore Runs
never replay control exports and record
`warningReason=retired_backup_sections_ignored` in Activity. The export omits
Projects, individual Runs, Interfaces/InterfaceBindings, Accounts/OIDC ledgers,
secret envelopes, raw outputs, and service-owned data bytes.

Do not treat this export as a production backup, restore point, or DR evidence.
Production recovery uses database and object-store backups owned by the
selected persistence adapter plus a separately verified operator restore
procedure.

## Local isolated control and State drill

The reference PostgreSQL composition's backup and separate Compose-project
restore commands are in [Backup and recovery](../self-host/backup-restore.md).
Use the operator's actual database and artifact-store backup mechanisms for a
deployment. Stop writers or obtain an adapter-supported consistent snapshot;
record one cut point for the database and every referenced object. Restore the
database into an empty, separate project and copy the matching encrypted State
objects to its own empty artifact root. Supply the original secret partition
keys through the operator vault. Keep the restored issuer and callbacks
isolated, and leave its runners and external mutations paused while checking
the ledger. Do not start an old database snapshot against newer object bytes
without verifying every referenced digest and generation.

Run the portable synthetic drill from the repository root. Set
`TAKOSUMI_TEST_RUNNER_TMPDIR` to a private temporary directory on local storage.

```bash
bun test --isolate tests/deploy/node-postgres/src/isolated-backup-restore-drill_test.ts
```

It creates a PostgreSQL-dialect PGlite database and an encrypted file State
object, writes a recovered StateVersion and a suspended Workspace member,
copies the database snapshot and ciphertext through backup files into a fresh
target, and reads them through new store instances. It checks Workspace,
Project, Source, Capsule, Run, StateVersion, State digest/serial, execution
epoch, stale-State rejection, idempotent recovery replay, and continued denial
of the suspended member. Missing ciphertext and a different key fail closed.
The test uses no tenant data, provider, external service, or live PostgreSQL.

For an operated environment, additionally verify the complete table/row
inventory, Accounts session and revocation rows, source archives, plan and
output objects, secret partition availability, audit chain, billing authority
owned by its service, and a restore-specific authenticated read. Verify
zero skipped critical references, no outbound runner dispatch, and a read-only
application smoke before opening traffic. Record the actual RTO/RPO and
reversal point in the private drill record below. A PGlite pass alone is not
production recovery evidence.

## Restoring a historical Control D1 database

A database rollback can reinstate a suspended member, revoked connection,
old execution approval or former app owner. The in-database maintenance row
rolls back too. Keep serving traffic, private RPC, schedules and task
dispatch off the candidate until independent authority and object-store
checks have passed.

1. Inventory every reader and writer of the affected database. Stop new
   admissions and drain in-flight jobs and callbacks. Preserve a reversal
   point and an independent, current, write-frozen authority reference.
   If the latest authorized state cannot be established, keep the hold.
2. Prefer a new isolated database with no serving bindings. For an incident
   involving an attached database, maintain the stop outside D1. The
   alternative entries `deploy/platform/control-recovery-hold.ts` and
   `deploy/accounts-cloudflare/src/control-recovery-hold.ts` reject HTTP,
   scheduled work and private calls. Platform Durable Objects preserve
   pending payloads and re-arm alarms for 60 seconds later. These modules
   are inert until deployed by the owner. Verify the actual export list,
   every binding and an authenticated denial before any in-place restore.
   The native test covers a Platform with no Container attachment. Do not
   use it as proof for a Worker with a bound Container. Cover independent
   readers such as the customer execution authority separately.
3. From a protected operator shell, use the following commands against
   the frozen reference and the isolated candidate. Supply the values
   through the environment. Use the prefix `TAKOSUMI_CONTROL_RESTORE_`
   for every name in the table. Keep identifiers, credentials and command
   output in private storage. Confirm the database names and UUIDs with
   the owner's inventory and the actual bindings.

   | Command | Required environment suffixes |
   | --- | --- |
   | `bun scripts/check-control-restore.ts capture` | `CF_ACCOUNT_ID`, `CF_API_TOKEN`, `REFERENCE_DB_UUID`, `REFERENCE_DB_NAME` |
   | `bun scripts/check-control-restore.ts verify` | All capture inputs plus `CANDIDATE_DB_UUID`, `CANDIDATE_DB_NAME`, `REFERENCE_DIGEST` |

   Capture only from the independently retained reference. Store the
   resulting digest outside both databases and pin it before the restore.
   Never refresh the reference from a candidate to make a mismatch pass.
   Use a credential scoped to the two verification targets and their
   required metadata and SQL reads. The verifier rejects equal UUIDs and
   checks both metadata records. Only its fixed read queries may run.
4. A nonzero exit keeps the hold. `authority_mismatch` requires reconciling
   the affected grants, ownership, execution and billing bindings from
   independent records. `state_reconciliation_required` means only State
   pointers or generations differ. Check the encrypted objects, keys,
   lineage and digests before selecting a generation. For a stale or
   unreadable reference, return to the operator's incident procedure.
   Recheck after any authorized repair or reversal.
5. `matched` confirms agreement for the inspected categories. It never
   releases a hold. Separately verify issuer grants and revocations,
   outstanding Runs and approvals, artifacts, audit continuity, and the
   billing service's ledger and processor receipts. Check that a replay
   cannot duplicate execution or payment. Only then consider a separately
   authorized return to service.

For the production v79 to v85 window, follow
[its exact restore procedure](./control-d1-restore-v79-v85.md).

Local checks use synthetic records and do not contact Cloudflare.

```sh
bun test --isolate tests/scripts/control_restore_authority_test.ts tests/scripts/check_control_restore_test.ts
bun test --isolate tests/deploy/platform/control_recovery_hold_native_test.ts
```

## Target readiness scope

Operator-owned backup/restore layers:

1. **Control backup** (persistence adapter): Workspace, Project, Capsule,
   Source, ProviderConnection metadata, CredentialRecipe, ProviderBinding,
   Secret metadata, policy, compatibility reports, Run, StateVersion, Output,
   artifact manifest, quota/showback ledger, AuditEvent ledger, and Accounts
   public metadata (OIDC discovery/JWKS).
2. **Service-data backup** (optional, Capsule-owned): application data created
   by Capsules that declare a supported snapshot adapter or export command.
   Generic service-data restore is not implemented.

Official hosted billing and payment processor records belong to private
commercial systems outside the OSS backup contract. Raw secrets remain in an
operator vault outside source repositories.

## Cadence

Operator policy defines drill cadence, retention windows, and missed-run
thresholds. Missing a configured drill blocks only state transitions or release
surfaces that rely on that restore capability until fresh evidence or platform
owner sign-off is recorded.

| Drill | Frequency | Environment | Required evidence | Owner |
| --- | --- | --- | --- | --- |
| Control ledger restore | Operator-configured | Staging / isolated target | Row counts and state/output pointer inventory | Platform owner |
| Service-data restore sample | Configured when enabled | Staging / isolated target | Restore transcript, smoke result, RTO/RPO sample | Platform on-call |
| Production restore simulation | Operator-configured | Shadow / isolated target | Dry-run transcript, backup freshness, key access check | Platform owner + secondary on-call |
| Backup inventory audit | Operator-configured | Operated environments | Backup age, chain head, key availability, retention | Storage owner |
| Emergency restore tabletop | Operator-configured | Non-live / tabletop | Timeline, decision log, role assignment, runbook gaps | Incident commander pool |

## Control backup restore minimum

1. Select the latest staging operator backup from the same release train
   (never the OSS `BackupRecord` export).
2. Restore into an isolated target with a non-production issuer URL.
3. Verify row counts across all control/accounts tables, `StateVersion` and
   `Output` ref/digest parity against object storage, CredentialRecipe /
   ProviderConnection / ProviderBinding parity, Capsule listing, quota/showback
   reads without external callbacks, and OIDC discovery/JWKS serving.
4. Record RTO/RPO samples and tear down the isolated target.

## Scheduled isolated restore

Select a consistent (non-writing) staging backup, record backup ID, timestamp,
schema version, audit chain head (if enabled), and secret partition ID, restore
into a fresh isolated target (never overwrite active staging), verify zero
skipped critical records, audit-chain integrity, Run/StateVersion/Output lists,
one Capsule route/Interface check, one read-only compatibility/plan check, and
an empty/paused runner queue. Record RTO/RPO and destroy the target.

## Production restore simulation

- **Allowed**: inspect backup metadata and retention, verify break-glass key
  access with incident commander approval, run restore tools in dry-run /
  validate-only mode, or restore a sanitized sample into an isolated recovery
  account.
- **Forbidden**: overwriting live production storage, replaying production
  writes to staging, exposing tenant data in public docs/tickets, or bypassing
  break-glass approval.

## Evidence record

Store private drill records in the operator vault or incident system (never
commit tenant IDs, provider account IDs, raw object keys, or secret material to
public docs):

```text
date:
drill type:
environment:
operator:
backup id:
backup timestamp:
schema version:
audit chain head:
restore target:
RTO sample:
RPO sample:
smoke checks:
result: pass | fail
follow-up actions:
```

## Failure handling and follow-up

- **SEV-2**: latest backup exceeds RPO target, restore fails before audit-chain
  verification, required restore key unavailable, missing backup inventory, or
  missed-run threshold exceeded.
- **SEV-1**: suspected production data loss, no usable production backup,
  restore tooling corrupted recovery target, or secret partition unreadable with
  approved keys.

Failed drills require an action item with a single owner and due date.
Recurring failures require a postmortem under
[Incident Response](./incident-response.md) even without user impact.
