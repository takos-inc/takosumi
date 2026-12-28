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
