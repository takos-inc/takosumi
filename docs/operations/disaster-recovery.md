# Operations: Disaster Recovery Plan

> Scope: disaster recovery targets, failover modes, pre-flight checklist,
> failover execution, cutback criteria, and simulation cadence for Takosumi
> operated environments.

DR activates from [Incident Response](./incident-response.md) when the active
environment cannot recover within RTO, control-plane storage is corrupted or
unavailable, or a substrate/provider outage blocks recovery. It builds on
[Backup and Restore Drills](./backup-restore-drills.md). Always restore the
verified persistence-adapter control/state backup first, then reattach optional
service-data backups for supported Capsules. Never use the partial OSS
`BackupRecord` export as a DR source.

## Targets

| Target | Value | Meaning |
| --- | --- | --- |
| RTO | Operator-defined | DR declaration to critical-path recovery |
| RPO | Operator-defined | Maximum committed control-plane data loss window |
| Detection/ack | On-call policy-defined | Outage detection to operator acknowledgment |
| Affected-user update | Comms policy-defined | Initial notice after incident declaration |

Missing RTO/RPO targets in simulations blocks state transitions or release
surfaces that depend on that recovery capability without halting unrelated
routine artifact releases.

## Terminology and modes

- **Workspace**: user/team isolation boundary for Projects, Capsules,
  ProviderConnections, Secrets, StateVersions, Outputs, and AuditEvents.
- **Quota/showback ledger**: operator-selected OSS `disabled`/`showback`
  records (official hosted billing records live in private commercial systems).
- **Cloud account**: customer/workspace provider account accessed via
  ProviderConnections and restored through connection/secret/policy state.

| Mode | Use when | Data source | Risk |
| --- | --- | --- | --- |
| Same-environment recovery | Isolated service or storage failure | Adapter replica or verified backup | Shared failure domain |
| Isolated recovery-target shift | Environment or provider failure-domain outage | Latest verified isolated backup/replica | Routing propagation and adapter parity |

## DR declaration

Declare DR (with incident commander approval, or joint primary + secondary
on-call approval if IC is unavailable) when:

- Active environment is down with no in-RTO recovery path
- Control-plane storage is unavailable or corrupted
- No safe in-place rollback exists for a production-wide failure
- Security incident requires isolating the active environment
- Provider/adapter outage blocks deploy, auth, or source access

## Pre-flight checklist

1. Freeze production deploys and background mutation jobs.
2. Confirm latest backup/replica timestamp satisfies RPO (or record explicit
   acceptance of impact).
3. Verify access to the recovery target, secret partition keys, DNS/routing,
   artifact registry, and observability.
4. Assign restore, routing, verification, and communications owners.
5. Record the go/no-go decision in the incident timeline.

## Recovery-target failover procedure

1. **Prepare target**: deploy reviewed realized configuration using verified
   persistence/runner adapters without mutating live primary storage.
2. **Restore control plane**: follow verified persistence-adapter backup and
   artifact-inventory procedures; verify audit chain before enabling writes;
   confirm secret partition decryption without exposing values.
3. **Reattach service data**: confirm critical Workspace/Project/Capsule
   inventory, restore opted-in service-data backups, and verify `StateVersion`,
   `Output`, `CredentialRecipe`, `ProviderConnection`, `ProviderBinding`, and
   executor policy parity.
4. **Start runtime**: bring up platform service, queues, Run lease coordinator,
   and runner pool; confirm healthy endpoints and plan dispatch readiness.
5. **Smoke-test critical paths**: login/session, Git read, compatibility check /
   plan resolve, one known Capsule route or Interface, and quota/showback read.
6. **Shift routing**: update DNS/routing via approved procedure; watch 5xx,
   latency, and auth errors.
7. **Monitor**: maintain deploy freeze for two green observation windows and
   publish user update with any residual risk.

## Return to primary

Cut back to primary as a separate change window only after root cause is fixed
or isolated, primary data is reconciled from the recovery target (or primary is
rebuilt from it), audit chains and control records match, critical-path smokes
pass, and the incident commander approves.

## Completion criteria and simulation cadence

Recovery completes only when 5xx/latency are within SLO, compatibility/plan and
Git reads succeed, runner health is green, audit chain verifies, RPO/RTO are
recorded, user updates are sent, and follow-up actions are filed.

Run non-live DR simulations and tabletops on the operator-configured cadence
and record private evidence under the same rules as
[Backup and Restore Drills](./backup-restore-drills.md).
