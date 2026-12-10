# Runner Mutation Detachment (Phase 2 Design Memo)

Status: design memo only (not implemented). Live staging verification is
required before implementation, and this memo does not override the
at-most-once mutation contract in [Core Spec](./core-spec.md).

## Background

In phase 1 ([runtime lifecycle section 4](./runtime-lifecycle.md)), Plan and
Apply runs in the Cloudflare composition stop on their own runner deadline
before hitting the Durable Object alarm wall. An Apply stopped by deadline
writes partial state and a completion receipt so takeover can adopt it.

The remaining gap is caller disappearance for non-deadline reasons (lease
renewal failure, isolate restart, or unexpected alarm stop). When the caller's
request aborts, the runner Durable Object cancels the container request through
the same `request.signal` (`dispatchRequest` in
`worker/src/durable/OpenTofuRunnerObject.ts`). The container SIGKILLs `tofu`,
partial state disappears with the ephemeral container disk, and without a
completion receipt takeover can only report `runner_mutation_indeterminate`.

Phase 2 aims to preserve at least partial state when the caller disconnects,
while still forbidding duplicate provider execution.

## Proposed design

1. **Decouple container requests from the caller signal.** Pass an
   `AbortController` owned by the runner Durable Object instead of
   `request.signal` for Apply and Destroy requests. Keep current behavior for
   Plan and read-only operations.
2. **Stop gracefully, then collect state on caller disconnect.** On caller
   `request.signal` abort, ask the container to stop gracefully (for example via
   a private `POST /runs/:id/interrupt` endpoint sending SIGINT to `tofu`,
   falling back to SIGKILL after a grace period). Persist any partial state to
   R2 through the existing path and record a `providerExecutionFailed`
   completion receipt. This preserves the lease invariant (`#withRunRenewal` in
   `run_engine.ts`: an executor that loses its lease stops external work) while
   retaining state.
3. **Report in-progress on duplicate dispatch.** While the record is
   `dispatched` and the detached mutation is still alive in the same isolate,
   return a retryable typed "in progress" response instead of indeterminate.
   Core takeover and the run owner poll it within `PollSchedule`. After
   completion, duplicate dispatches adopt the receipt as today.
4. **Do not extend credentials or leases.** Once the caller is gone, stop
   renewing credentials. Keep graceful stop and state persistence within 1 to 2
   minutes, well under the 15-minute Capsule lease TTL, so a successor owner can
   only adopt the receipt and cannot start another mutation on the same Capsule
   until the lease expires.

## Staging checks required before implementation

- Confirm whether a Durable Object continues awaiting an in-flight container
  fetch and writing to DO storage and R2 after the incoming request aborts.
- Confirm whether `@cloudflare/containers` `sleepAfter` keeps the container
  alive during a detached mutation fetch, or whether activity heartbeats are
  needed.
- Isolate restarts mid-mutation still lose state and remain indeterminate;
  writing directly to R2 from the container is rejected because it would expose
  R2 credentials to the container.

## Risks

- Never let a mutation run to completion without stopping after lease loss; a
  successor owner could otherwise mutate the same provider concurrently.
- Bound any new "in progress" polling strictly inside `RetrySchedule` and
  `PollSchedule` so no unbounded wait loop is introduced.
- Keep phase 2 replaceable by moving long executions out of Durable Object
  alarms (Workflow or step ledger with short alarm ticks).
