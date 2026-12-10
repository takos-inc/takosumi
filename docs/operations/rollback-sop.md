# Rollback SOP

> Scope: rollback triggers, immutable version / StateVersion rollback paths,
> one-click reverts, verification criteria, and staging rehearsal evidence.

> **Parent workflow**: Rollback activates during
> [Incident Response](./incident-response.md). If rollback fails or cannot
> restore service within RTO, escalate to
> [Disaster Recovery](./disaster-recovery.md).

| Field | Value |
| --- | --- |
| Last reviewed | 2026-07-22 |
| Owner | Release owner / on-call owner |
| Scope | Takosumi platform and Capsule rollback SOP |

## When to roll back

Start a rollback assessment immediately on:

- Failures in authentication, account access, source sync, plan/apply, or
  runner execution
- Cross-tenant data exposure risk
- Destructive migration or data integrity risk
- Continued SLO breach after initial mitigation
- Failed production deploy with indeterminate serving state

A forward fix is allowed only when rollback is impossible or a small reviewed
fix is clearly faster; record reviewer, risk, and fallback path.

## Fast path

1. Freeze affected platform deploys, Source releases, or Capsule applies.
2. Identify current and last-known-good platform version IDs, commit SHAs, and
   immutable artifact digests.
3. Confirm the previous artifact is retained and compatible with the current
   database schema.
4. Execute the owning rollback path below.
5. Verify login, Git source reads, Run status, and affected user workflows.
6. Communicate mitigation status per Incident Response and record operator,
   timestamps, commands, before/after version IDs, smoke outputs, and follow-up
   owner in private evidence.

## Rollback paths

| Surface | Primary rollback | Evidence |
| --- | --- | --- |
| Takosumi platform deployment | Redeploy previous immutable build/version via the deployment adapter | Host version ID, route, smoke result |
| Capsule state rollback | Generate a rollback Plan from a retained `StateVersion`, review, approve, and apply normally (creates a new Run, `StateVersion`, `Output`, and `AuditEvent`; no parallel rollback ledger) | `capsuleId`, target `StateVersion` ID, plan/apply Run IDs, resulting `StateVersion` |
| Source release | Revert commit/PR in the source repository followed by normal sync, plan, and apply | Revert PR URL, commit SHA, SourceSnapshot ID |
| DB / ledger migration | Forward-repair via expand/backfill by default; restore only when explicitly declared safer | Migration ID, backup ID, repair/restore plan |

Always target an explicit immutable version ID, digest, tag, or commit SHA;
never rely on mutable tags like `latest`.

## One-click revert (code-only regressions)

1. Use the deployment adapter's immutable rollback or `git revert <sha>`.
2. Keep the revert PR minimal and link the incident/release record.
3. Run required checks and promote to staging first (unless an active SEV
   requires an emergency production fix).
4. Retain the original release branch for RCA.

## Verification

Rollback completes only when production routes serve the expected previous
version, health and logs confirm recovery, affected user workflows pass,
rollback Run / StateVersion / Output / AuditEvent evidence exists, and user
communications are settled. Escalate to [Disaster Recovery](./disaster-recovery.md)
if the rollback target is unhealthy or recovery exceeds RTO.

## Staging rehearsal

Operator platform readiness requires a staging rollback rehearsal recording
candidate commit SHA, previous healthy version ID, rollback command, post-rollback
smoke outputs, elapsed recovery time, and runbook/automation gaps.

### Runner Profile cutover / rollback drill

Rehearse Runner Profile transitions in staging or a fresh replica using a
scratch Capsule, known-good `StateVersion`, and normal Plan -> Approve -> Apply
flows (never mutating `InstallConfig` directly or targeting production):

1. Read back non-production target, Capsule owner, commit, source/target
   `RunnerProfile`, and known-good `StateVersion`.
2. Plan, review, approve, and apply the target profile; verify terminal success
   and readiness.
3. Generate a rollback Plan targeting the known-good `StateVersion` and source
   profile; review, approve, and apply.
4. Read back ownership, generation, Run provenance, public Output digest,
   readiness, and recovery duration; save immutable evidence outside the repo
   without raw tokens, outputs, or logs.

Fail closed on production targets, identical profiles, lineage/Output drift, or
incomplete readback. OIDC clients, domains, data namespaces, and
InterfaceBinding continuity require separate readback evidence.

## Extension readiness

Hosted/commercial GA drills and private evidence layouts belong to host-owned
readiness contributions and runbooks; OSS validates only generic
`release-promotion`, `rollback`, and `release-note` evidence shapes.
