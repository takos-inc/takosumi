# Retired Resource State Adoption (Superseded)

> Superseded runbook from when legacy Resource Shapes owned backing Capsule
> state. Current Takosumi OSS does not run Resource-owned lifecycles or state
> adoption; do not reuse retired procedures.

## Current state handling

Current Takosumi runs Git-hosted OpenTofu/Terraform modules as Capsules,
recording `Run`, `StateVersion`, and `Output` (see
[Run model](../concepts/run-model.md) and
[State and outputs](../concepts/state-and-outputs.md)).

To adopt an existing provider object, declare standard OpenTofu `import` blocks
in the module, pin the Git source and provider lockfile, and run a normal Plan
and Apply. Never copy secrets from OpenTofu state into Outputs or manually
relocate state object keys across Capsules or Workspaces.

## Rolling back to a retained `StateVersion`

```text
GET  /api/v1/capsules/{capsuleId}/state-versions
POST /api/v1/state-versions/{stateVersionId}/rollback-plan
```

Review and apply the generated rollback Plan through the normal Run approval
flow so rollback commits a new `StateVersion` and `Output`. Stop if the target
commit is missing or the plan contains unexpected destructive changes.

## Retained Resource data

Retained Resource/Form rows are migration data only. The former `/v1`
Resource, TargetPool, and SpacePolicy HTTP families are unconditionally
retired (`404`) and have no drain flag or CLI caller. Use typed in-process
operations, a controlled database migration, or the owning external Host for
any inspection or transition; do not infer an HTTP compatibility alias from
this runbook.

## Related

- [Takosumi Core Spec](../internal/core-spec.md)
- [Run model](../concepts/run-model.md)
- [State and outputs](../concepts/state-and-outputs.md)
- [Resource migration note](../concepts/resources.md)
