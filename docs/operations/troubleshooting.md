# Operations: Troubleshooting Playbook

> Scope: common production failure scenarios and operator triage procedures
> keyed by Run `status` / `errorCode` and runner phase (`source`, `plan`,
> `apply`, `destroy`).

The authoritative control-plane model is [`../internal/core-spec.md`](../internal/core-spec.md).
Inspect Runs via dashboard Activity or `GET /api/v1/runs/:runId` and
`GET /api/v1/runs/:runId/logs`.

## Quick reference

| Scenario | Primary signal | First action |
| --- | --- | --- |
| `source_sync` fails | Run `failed` with Git error in source phase | Check Source URL/ref and Git auth Connection status |
| Plan blocked by policy | `policyStatus: deny` or `warn` | Inspect plan JSON policy evaluation (provider/resource allowlist, scope, egress) |
| Apply rejected by plan validation | Plan digest, source snapshot, compatibility report, or state generation mismatch | Create a new Plan (Apply runs only against an exact saved Plan) |
| Legacy saved plan fails preparation check | PlanRun missing `executionInputsDigest` | Do not synthesize inputs; generate a new Plan from current Source and bindings |
| Plan rejected with `dependency_retired` | Capsule still carries legacy Dependency edge or snapshot | Migrate to explicit app inputs, clean legacy edges via reviewed maintenance, and re-plan |
| Near-limit legacy saved plan rejected pre-apply | Runner DO returns `artifact_size_limit_exceeded` | Create a new Plan; pre-fix PlanRuns recorded ciphertext size in `planArtifact.sizeBytes` |
| Plan blocked by compatibility report | `compatibility_report_module_path_mismatch` | Re-run compatibility check for the InstallConfig's exact `modulePath` |
| Stuck waiting for approval | Run `waiting_approval` | Escalate to approver; destroys always use `destroy_plan -> approval -> destroy_apply` |
| Same Capsule Run stuck queued | Waiting on lease / Run stays `queued` | Check lease holder in configured lease adapter; wait for fenced takeover if expired |
| Provider credential rejected | Provider error during plan/apply | Test the Connection; rotate/reconnect if revoked or expired |
| Unknown provider not runnable | Compatibility finding or missing Provider Connection | Check CredentialRecipe, ProviderConnection status, runner allowlist, and egress policy |
| Runner fails to start | Dispatch timeout or runner infrastructure error | Check selected RunnerProfile, executor adapter, pool capacity, and DLQ |
| Slow install or deploy | Phase timings show slow `source_clone`, `tofu_init`, or `tofu_apply` | Isolate Git snapshot reuse, provider cache, and provider API latency (run-scoped Cloudflare containers are discarded after completion) |
| Cloudflare Plan/Apply stops around 13 minutes | Plan fails with `run_deadline_exceeded`; Apply/Destroy attaches warning diagnostic and saves partial StateVersion if post-provider | See [Cloudflare Run execution time limit](#cloudflare-run-execution-time-limit) below |

## Triage workflow

1. **Identify the Run**: inspect `status`, `errorCode`, and `policyStatus` via
   Activity or `GET /api/v1/runs/:runId`.
2. **Isolate the phase**: check logs (`GET /api/v1/runs/:runId/logs`). Because
   source phases receive only Git credentials and plan/apply receive only
   provider credentials, the phase narrows credential failures immediately.
3. **Re-plan on validation drift**: Apply only executes an exact saved Plan.
   Digest or state-generation mismatches mean state moved; create a fresh Plan.
   Rollback likewise creates and approves a normal Plan from a retained
   StateVersion.
4. **Read phase timings**: separate `source_clone`, `tofu_init`, and
   `tofu_apply`. Run-scoped Cloudflare containers are destroyed on completion;
   do not treat keepalive settings as a cold-start fix. For the Cloudflare
   Container reference adapter, check `TAKOSUMI_RUNNER_KEEPALIVE_SECONDS`,
   `TAKOSUMI_RUNNER_CAPACITY_RETRY_ATTEMPTS`,
   `TAKOSUMI_RUNNER_CAPACITY_RETRY_BASE_MS`, and `max_instances`. App build,
   image, and migration performance belong in the app repository or OpenTofu
   module.

## When public API reads hang

Separate Run execution time from HTTP GET latency. `GET /api/v1/runs/:runId`
passes through Accounts authentication, Control Run read, and Workspace
authorization and does not wait on runner or coordinator completion.

Exact Run GET requests share a 5-second request-local budget from auth through
projection; on expiry they return `503 feature_unavailable` with
`Cache-Control: no-store` and do not start downstream dispatch or cleanup.

Use the bounded read-only `probe:request-latency` tool against staging or a
local loopback fixture (never production). Pass tokens via an owner-only `0600`
file inside a `0700` directory outside the checkout, never via argv or env:

```bash
bun run probe:request-latency -- \
  --environment staging \
  --url https://app-staging.takosumi.com \
  --path /api/v1/runs/<finished-run-id> \
  --token-file /absolute/private/staging/account-token \
  --samples 12 --timeout-ms 130000 --interval-ms 250
```

Allowed paths are `/.well-known/takosumi`, `/.well-known/openid-configuration`,
`/api/v1/views/workspaces.v1`, and `/api/v1/runs/:runId`. Queries, redirects,
OAuth/logout, and internal APIs are refused. Add `--progress` to emit live
client phase transitions (`headers` / `body` milestones plus `probeId`) to
stderr so stalled requests can be correlated with Worker HTTP events via
`x-takosumi-request-probe-id` and `cfRay` without recording tokens, bodies, or
Run IDs.

Each stdout JSON line reports `startedAt`, `finishedAt`, `probeId`, `cfRay`,
cumulative `milestones` (`dnsMs`, `tcpMs`, `tlsMs`, `headersMs`, `bodyMs`),
allowlisted `serverTiming` (`tk_accounts_init`, `tk_control_auth`,
`tk_control_init`, `tk_control_dispatch`), and `outcome` / `phase` / `status`.
Keep raw probe outputs and tails in operator-private storage. Never confuse a
canceled Durable Object alarm with a hung HTTP GET.

### Staging request-phase diagnostics

Setting `TAKOSUMI_REQUEST_PHASE_DIAGNOSTICS = "true"` in staging
(`TAKOSUMI_ENVIRONMENT = "staging"` only; ignored in production) emits
value-free `request_phase` logs (`started`, `fulfilled`, `rejected`, and a
single 2-second `pending` notice) keyed by route template, `probeId`, and
`cfRay` across OIDC token, Accounts init, shared-workspace billing, and exact
Run GET phases (`oidc_token_*`, `issuer_schema`, `accounts_init`, `allowlist`,
`shared_workspace_*`, `control_auth`, `control_init`, `control_dispatch`,
`run_get_*`). Never resend non-idempotent POST or billing-binding GET requests
purely for diagnostics, and never treat diagnostic logs as modifying auth or
timeouts.

## Cloudflare Run execution time limit

In the Cloudflare reference composition (`deploy/platform`), each Plan, Apply,
or Destroy runs inside one `OpenTofuRunOwnerObject` Durable Object alarm with a
15-minute Cloudflare wall time. To avoid ungraceful alarm kills, deadlines
tighten at each inner layer:

1. **Run owner** passes `alarmStart + 13 min` as `deadlineAt`, leaving 2 minutes
   to save partial state, completion receipts, and ledger commits. Retries defer
   to the next alarm with a fresh deadline.
2. **Core** forwards `RunExecutionControl.deadlineAt` opaquely to the adapter
   for Plan, Apply, Destroy, and `post_apply` / `pre_destroy` actions.
3. **Adapter** sends `x-takosumi-run-deadline-at` to the runner Durable Object.
4. **Runner Durable Object** sends remaining relative milliseconds in
   `x-takosumi-runner-budget-ms` to the container. If remaining budget is below
   the minimum floor (5 minutes for Plan/Apply/Destroy, 60 seconds for release
   commands), it returns retryable `503` (`runner_run_deadline_exceeded`) before
   touching any provider so Core requeues the Run (except `post_apply`, which
   records an undispatched lifecycle failure because Apply already ran).
5. **Container** bounds every command to `min(commandTimeout, remainingBudget)`
   and sends SIGINT (up to 30s or 1/4 remaining grace) before SIGKILL on run
   deadline expiry so OpenTofu can flush partial state cleanly.

An Apply stopped by the run deadline persists partial state to R2 with a
completion receipt and commits as `failed` (`providerExecutionFailure`).
Duplicate takeover dispatches adopt the receipt without re-running providers.
Inspect `code: run_deadline_exceeded` (primary failure code on Plan; warning
diagnostic alongside the original failure code on Apply/Destroy).

Plans whose `tofu show -json` output cannot be parsed always fail and are never
auto-applied. **Runs exceeding ~13 minutes cannot complete on the Cloudflare
alarm-based composition** (there is no knob to extend the 15-minute alarm wall;
see [runner mutation detachment](../internal/runner-mutation-detachment-design.md)).
The Bun + PostgreSQL composition (`deploy/node-postgres`) has no alarm limit and
remains bounded only by `maxRunSeconds`.

### Handling `runner_mutation_indeterminate`

`runner_mutation_indeterminate` means Takosumi could not confirm whether an
external mutation completed (for example after a runner crash or lost receipt).
Before re-applying or destroying:

- Preserve the original Run, diagnostics, StateVersion, runner durable claim,
  and any private Run files / key custody (see
  [private-run-files.md](../internal/private-run-files.md#retention-boundary)).
- Reconcile the recorded Operation ID with the upstream provider or Host
  operator directly.
- Never mask indeterminate state by fabricating receipts, adopting same-named
  resources, or assuming a fresh Plan proves safety.

## Escalation

- State or secret anomalies (generation mismatch, decryption failure): follow
  [secret-rotation-policy.md](./secret-rotation-policy.md) and
  [disaster-recovery.md](./disaster-recovery.md).
- Platform-wide outage: follow [incident-response.md](./incident-response.md).

## Related documents

- [Core Specification](../internal/core-spec.md)
- [Incident Response](./incident-response.md)
- [Rollback SOP](./rollback-sop.md)
- [Secret Rotation Policy](./secret-rotation-policy.md)
