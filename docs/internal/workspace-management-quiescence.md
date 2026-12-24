# Workspace Management Quiescence (Internal Design)

Status: internal implementation design for local management quiescence prior to
custody transfer. This does not expose a public quiescence or transfer API;
[Core Spec](./core-spec.md) remains the authoritative contract. Management
transfer is separate from deleting cloud resources, ending supply contracts, or
migrating app users.

## Owned state

Existing Workspace rows carry private `management_state` and `management_epoch`
columns. No public Workspace JSON field, shared host lease, or global registry
is added.

```text
active -> draining -> frozen -> released
            `- explicit abort -> active
```

- Existing and newly created Workspaces start at `active` with `management_epoch = 1`.
- `active -> draining` and abort `draining -> active` increment `management_epoch`
  so admissions, approvals, queues, or coordinators captured before quiescence
  cannot resume under a later epoch.
- Advancing to `frozen` and `released` uses strict state + epoch CAS.
- `released` is terminal; login, credential refresh, and schedulers never reopen it.
- Capsule `executionAuthorityEpoch` is untouched because it binds OIDC
  activations and runtime grants.
- Routine Workspace upserts and personal bootstrap must never overwrite
  `management_state` or `management_epoch`.

## Separating new admissions from convergence

| Operation | Behavior while `draining` |
| --- | --- |
| New Plan, Apply, Restore, approval, SourceSync, auto-update, config edit, rebind, initial authority | Rejected. Reading an existing idempotent result is allowed without creating missing follow-up work. |
| Never-claimed queued Runs, approvals, Restores, SourceSyncs, Git coordinators | Never started; terminated cleanly with existing terminal states to clear blockers. |
| Previously claimed queued retries | Distinguished from never-claimed queues; never re-dispatched, remain blockers until reconciled. |
| Already-running Runs | Allowed only to heartbeat, commit results/state, and run existing finalizers under the same Run and valid lease. |
| Stale-running Runs | Heartbeat expiry does not imply executor completion; normal execution takeover stops, limiting recovery to adopting existing results and finalizers. |
| Successful SourceSync | May record Snapshot and stale indicator, but must not create follow-up auto-update Plans. |
| Git install/revision coordinators | Reject new creation and claims; allow only finalizing an active lease and ACK reconciliation via canonical evidence. |
| Interface materialization, billing, runtime-secret retirement | Converge existing durable work items without adding any generic bypass flag. |

## Single persistence boundary

The deploy-control store owns management state; HTTP pre-checks are never the
authority.

- **PostgreSQL**: lock the Workspace row first inside the transaction that checks
  admission and writes Runs, inputs, members, Connections, or freeze state.
- **D1**: enforce state + epoch predicates inside atomic batches or conditional
  SQL statements so losing a race aborts the entire batch with no partial rows.
- **Memory**: check and mutate synchronously in one critical section shared with
  the Git install-plans store.

## Bound operations

- **Workspace settings and membership**: capture `(management_state, management_epoch)`
  before async authorization/preparation and validate both the epoch and exact
  active owner/admin actor snapshot inside the final store write. Member listing
  is strictly read-only.
- **Provider Connections (register, re-verify, revoke)**: bind Connection row
  and encrypted secret blob writes in one atomic command guarded by the captured
  management tuple and actor snapshot (including OAuth flows carrying the tuple
  in HMAC-signed state). Explicit expiration (`pending/verified -> expired`) is
  a monotonic CAS on the exact row and never mutates secrets or config.
- **Git coordinators, Plans, Applies, Restores, and exports**: pass the captured
  management authority through private internal arguments all the way to the
  store boundary so an epoch change mid-request fails closed.

## `frozen` preconditions

`freezeWorkspaceManagementIfQuiescent` checks the full Workspace scope (never
just the latest Run or first page) via `EXISTS` predicates inside one atomic
store boundary. Advancing `draining -> frozen` is blocked while any of the
following remain:

- Running Runs, previously claimed queued Runs, post-dispatch failed/indeterminate
  Runs, or unresolved Restores.
- Unresolved Git coordinator leases or unacknowledged side effects.
- Pending, leased, or dead-letter Interface materialization intents.
- Pending billing capture or runtime-secret retirement markers on terminal Runs
  (evaluated in `auditEvents` array order so a newer `pending` after an older
  `completed` still blocks).

Terminal billing and runtime-secret finalizers CAS against the full Run snapshot
read before external I/O so delayed responses cannot erase newer completed
markers.

## Private operator decisions

`runWorkspaceTransfer` in `core/domains/deploy-control/workspace_transfer.ts` accepts
one opaque approval reference. Its qualified owner must authenticate the holder,
check current operator authority and whole-Workspace consent, and bind an expiry,
source instance, Workspace owner, Workspace ID and exact management epoch to one
action. The app owner export page has no such authority. The private Worker
factory `composePrivateWorkspaceTransfer` requires the existing predeployed D1
ledger and a dedicated, persistent namespace. The object name is derived by
`workspaceTransferObjectName` from the source and Workspace. Wrong-object RPCs
are refused. No public handler, deployment, issuer or external verifier is enabled.

1. Use `drain` with the current active epoch. Use the returned draining epoch
   for `freeze` after settling blockers. A blocked attempt never implies completion.
   An explicit `abort-drain` advances the epoch again. Work queued before the
   stop cannot borrow the new epoch. The abort is unavailable after freeze.
2. Use `inventory` after freeze. The digest covers all pages, including pending
   and destroyed Capsules, their current StateVersion and applied Plan when present.
   Keep source and destination writes stopped. Copy data using separate per-app
   owner approvals and verify the destination configuration and providers.
3. The operator must independently verify all owners' consent, effective removal
   of source write credentials, destination write exclusion and a zero-change
   destination plan. `readDestinationEvidence` must return the actual evidence
   bound to the exact inventory, destination and proof digest. Echoing the
   requested values or trusting caller-provided flags is insufficient.
4. Use `release` only with that verified evidence. An immutable destination pin
   is committed before retiring the source. Reconcile an unknown outcome with the
   same inventory, destination and evidence. Missing pins on an already released
   Workspace, changed evidence or a different destination require investigation.
   Keep the decision storage with the ledger across recovery and migrations.
5. Only a confirmed `source-retired` result for the exact intended target permits
   the destination operator to consider enabling its writer. The command does
   not issue credentials or execute Apply. After freeze, failed checks leave
   writes disabled. Repair the problem and retry without reopening the source.

## Operational limits

- Schema changes are strictly additive forward-only migrations (see
  [online DB migrations](../operations/online-db-migrations.md)).
- Quiescence requires coordinated runtime versions; older workers cannot remain
  active writers while quiescence is enabled.
- `frozen` proves only cooperative local quiescence in the source Takosumi
  instance. Revoking old upstream credentials, re-authorizing at the destination,
  running a fresh Plan at the destination, and verifying no external writers
  remain are separate operator steps.
