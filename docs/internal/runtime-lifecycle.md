# Runtime Lifecycle Invariants (Alarms, Polls, Edge Routing)

This note summarizes four runtime invariants and the type/structural mechanisms
that make them hard to violate.

## 1. Alarm re-arm code must carry an upper bound and a ledger

Authoritative source: [`core/shared/lifecycle/schedule.ts`](../../core/shared/lifecycle/schedule.ts)

- `RetrySchedule`: failure retries. Returns `exhausted` at `maxAttempts`, which
  callers must handle explicitly because of the discriminated union type.
- `PollSchedule`: normal waiting while a peer settles. Does not consume failure
  attempts, but always terminates at `deadlineMs`.

Both require `minDelayMs`, `maxDelayMs`, and jitter (`jitter: "none"` does not
exist in the type).

Why both exist: previously `OpenTofuRunOwnerObject` re-dispatched after 1 second
for both ledger read failures and `queued` runs without incrementing attempts,
creating a permanent 1 Hz loop. Separating failure retry from normal polling in
the type system eliminates that defect.

At deadline expiry, the run owner marks its record terminal and clears the
alarm; the scheduled run repair sweep picks up any non-terminal Run so work is
never lost.

## 2. Periodic sweeps must never read all rows and truncate

`repairStaleOpenTofuRuns` (`deploy/platform/worker.ts`) fetches candidate Runs
first and performs keyed lookups for only their referenced Workspaces. Reading
all Workspaces and keeping the first 100 permanently starves Workspaces past
index 100 and scales reads without bound. `OpenTofuRunRepairOperations.workspaces`
exposes only `listWorkspacesByIds`, chunked at 90 IDs per query to stay below
Cloudflare D1's 100 bound-parameter limit.

Per-app periodic sweeps (stale auto-plan and drift checks) and ordinary repairs
use persistent sweep cursors and an upper-bound key in `OpenTofuControlStore`.
Periodic sweeps reserve one page of `active` and `stale` Capsules on the
`active_capsules` lane and evaluate each app independently without listing
Workspaces or creating RunGroups. The upper key is fixed at sweep start and
updated on wrap so continuous inserts cannot prevent a pass from finishing.
Bounded page selection and cursor updates commit atomically (PostgreSQL row lock
or D1 transactional batch) without holding locks during external I/O. If a
worker crashes after advancing the cursor, the next sweep retries that target;
existing owner, admission, and idempotency fences remain the authority.

Each Capsule in a page is handled independently: `stale` Capsules get an update
Plan only when no unfinished update Plan exists; `active` Capsules get a drift
check. Inactive management states are skipped. Per-tick caps (25) and opt-in
flags (`TAKOSUMI_AUTO_PLAN_STALE_CAPSULES`, `TAKOSUMI_DRIFT_CHECK_ENABLED`)
still apply; if both are off, no page is reserved.

## 3. Edge path gates derive from the route inventory

Authoritative source: [`core/api/edge_public_paths.ts`](../../core/api/edge_public_paths.ts)

Because the host worker routes requests before constructing the service, it
needs static path matchers. Hand-written matchers previously drifted from
mounted routes and caused 404 mismatches.

Matchers are now derived from `ROUTE_FAMILIES`:

- `EDGE_EXPOSURE_BY_FAMILY` is typed as `Record<RouteFamilyId, EdgeExposure>`,
  so adding a route family without setting its exposure is a type error.
- Matchers generate from declared endpoint paths.
- `tests/core/api/edge_public_paths_test.ts` walks the mounted Hono router and
  fails if any path is unclassified.

Historical Resource/Form Host paths unconditionally return `404` at the OSS
edge. Physical table drops (PostgreSQL v110 / D1 v66) fail closed if rows
remain; operators must export and record explicit disposition out of band before
re-running the empty-state migration.

## 4. External execution stops on its own deadline before the host wall

Authoritative sources: [`worker/src/durable/OpenTofuRunOwnerObject.ts`](../../worker/src/durable/OpenTofuRunOwnerObject.ts)
(`RUN_OWNER_DISPATCH_BUDGET_MS`), [`runner/lib/run_deadline.ts`](../../runner/lib/run_deadline.ts)

In the Cloudflare composition, the run owner awaits dispatch inside a Durable
Object alarm with a 15-minute wall time. If inner timeouts exceed the outer
wall, the platform kills the alarm first, aborting `tofu` with SIGKILL and
losing partial state on the container's ephemeral disk, which forces takeover to
report `runner_mutation_indeterminate`.

Invariant: **pass the deadline explicitly from the wall-aware component down to
the component that can stop `tofu` deterministically, with strictly tighter
deadlines at each inner layer.**

- The run owner passes `alarmStart + 13 min` as `deadlineAt`, leaving 2 minutes
  to persist partial state, completion receipt, and ledger commit. Controller
  retries defer to the next alarm with a fresh deadline.
- Core treats `RunExecutionControl.deadlineAt` opaquely and forwards it to the
  adapter for Plan, Apply, Destroy, and `post_apply` / `pre_destroy` release
  activation.
- The runner Durable Object forwards the remaining time as a relative header
  outside the run body (so takeover retries with a new deadline keep the same
  mutation identity). If remaining time is below the minimum floor (5 minutes
  for Plan/Apply/Destroy, 60 seconds for release), it releases preparation and
  returns retryable `503` without failing the Run.
- The container caps every command to `min(commandTimeout, remainingRunTime)`
  and sends SIGINT before SIGKILL when hitting the run deadline. An apply
  stopped by deadline enters the existing `providerExecutionFailure` path and
  saves partial state, tagging the result with `runDeadlineExceeded`. The
  adapter maps that to `run_deadline_exceeded` on Plan and attaches a warning
  diagnostic while preserving the original failure code on Apply and Destroy.

When no deadline header is present, every layer keeps legacy behavior so
mixed-version rollouts stay compatible. Plans whose `tofu show -json` output
cannot be parsed always fail and are never auto-applied (an empty resource list
means no changes). Runs needing more than ~13 minutes require moving execution
out of Durable Object alarms (see
[runner mutation detachment](./runner-mutation-detachment-design.md)).

## Test harness

`tests/helpers/lifecycle/virtual_alarm_clock.ts` drives alarms deterministically
and fails tests that exceed `maxDispatches` or re-arm below `minDelayMs`,
proving that alarm loops actually terminate.
