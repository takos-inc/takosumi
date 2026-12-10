# Operations: Incident Response Runbook

> Scope: post-SEV declaration response workflow, war room setup, mitigation
> priorities, communications, RCA template, and postmortem cadence for Takosumi
> operated environments.

SEV definitions, paging paths, and escalation live in
[On-call and SEV Policy](./oncall.md#sev-classification). This runbook covers
execution once an incident is triggered.

## Trigger

Open an incident when:

- SEV-1 or SEV-2 is declared
- Tenant data exposure, data loss, or secret exposure is suspected
- A deploy rollback fails with ongoing user impact
- A configured service SLO breach occurs and cannot be confirmed as a false
  positive
- An authenticated user report contradicts monitoring with unknown blast radius

When unsure, open the incident; close confirmed false positives as alert-tuning
actions rather than full postmortems.

## War room setup

The incident commander opens `#inc-YYYYMMDD-short-slug` within the configured
SEV response target and pins:

```text
SEV: SEV-<1|2|3>
State: detecting | acknowledged | mitigating | monitoring | resolved
Start: YYYY-MM-DD HH:mm TZ
Incident commander:
Primary on-call:
Comms owner:
Affected services:
Affected failure domains:
Known user/tenant impact:
Current mitigation owner:
Next update due:
```

Within the initial response window, decide SEV and scope, user impact, whether
to freeze writes/deploys/background jobs, mitigation candidates, and initial
communication time.

## Lifecycle

| State | Entry condition | Exit condition |
| --- | --- | --- |
| `detecting` | Alert or report received | IC confirms SEV and scope |
| `acknowledged` | Confirmed real incident | Mitigation owner assigned and acting |
| `mitigating` | Active mitigation in progress | Recovery signal observed or mitigation switched |
| `monitoring` | User impact stopped; watching for recurrence | Configured observation window green |
| `resolved` | Impact cleared and follow-up owners assigned | Handed off to postmortem / action tracking |

## Initial response window

1. Acknowledge the page, open the war room, declare initial SEV/scope, and
   freeze non-essential deploys to affected services.
2. Assign incident commander, mitigation owner, investigation owner, and
   communications owner.
3. Gather signals: HTTP 5xx/latency, deploy/rollback metrics, runner adapter
   health and stale queued Runs, database/DO/object-storage status, recent
   CredentialRecipe/allowlist/egress/connection changes, and recent deploys or
   secret rotations.
4. Pick the lowest-risk mitigation and record the decision before executing.

## Mitigation priority

Prefer reversible actions in order:

1. Halt new writes or deploys on the affected path
2. Roll back to the last known healthy platform version
3. Shift traffic away from degraded runtime or failure domain
4. Disable the affected feature flag or integration
5. Drain or restart affected runner queues, adapters, or pools
6. Rotate or revoke suspected compromised credentials
7. Ship a forward fix (allowed in SEV-1 only when rollback is impossible or a
   small reviewed fix is clearly faster; record reviewer and rollback plan)

## Affected-user communications and evidence

Initial notice targets, update cadence, and channels follow operator policy
(and hosted SLA/status contributions where applicable). Include user impact and
next update time; never include raw stack traces, secret names, provider
account IDs, private links, or unconfirmed root causes. Record synthetic alert,
ack, update, and postmortem references in private operator evidence.

## Timeline format

```text
HH:mm TZ - actor - event - evidence/link - decision/next action
```

## RCA template

Use for SEV-1 and qualifying SEV-2 incidents:

```md
# Incident RCA: <title>

## Summary
- SEV / Start / End / Duration / Affected services / Impact

## Detection
- How detected / Detection time / Ack time / Detection gap

## Timeline
| Time | Actor | Event | Evidence | Decision |
| ---- | ----- | ----- | -------- | -------- |

## Root Cause
- What failed / Why it failed / Why existing controls did not prevent it

## Mitigation and Recovery
- Actions / Rollback or forward-fix details / Recovery signal / TTR

## Customer Communication
- Initial update / Cadence / Final update

## Action Items
| Action | Owner | Due | Severity | Verification |
| ------ | ----- | --- | -------- | ------------ |

## Classification Review
- SEV accuracy / Alert changes / Runbook changes
```

## Postmortem cadence and closure

| Incident | Draft/review policy | Action review |
| --- | --- | --- |
| SEV-1 | Operator-configured mandatory timeline | Until critical actions close |
| SEV-2 with material user impact | Operator-configured impact timeline | Configured follow-up cadence |
| SEV-2 rollback failure / data risk | Operator-configured elevated-risk timeline | Until elevated-risk actions close |
| SEV-3 | When policy or recurrence requires | Normal backlog |

Postmortems are blameless and focus on system fixes; every action item carries
one owner, a due date, and a verification method.

Closure checklist: state `resolved`, two consecutive green observation windows,
deploy freeze lifted or explicitly extended, final user update sent, RCA owner
assigned, action items filed, and monitoring/runbook gaps logged. Never close a
SEV-1 without an RCA owner and postmortem date.
