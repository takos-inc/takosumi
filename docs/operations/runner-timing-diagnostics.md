# Runner timing diagnostics

Successful PlanRun results may include an informational diagnostic with code
`runner_elapsed_timings` and message `runner elapsed timings (ms)`. Its `detail`
is JSON containing only finite, non-negative numeric durations from the Worker
path:

- `workerAdapterRpcMs`: the Worker adapter's runner RPC and response-body read,
  including capacity waits/retries when they occur.
- `doInputRestoreReadinessMs`: Durable Object request-body handling, input/state
  restore, and container readiness before dispatch.
- `doContainerExecutionResponseBufferMs`: container dispatch through bounded
  response buffering.
- `doPlanArtifactPersistenceMs`: Plan artifact promotion and persistence work.

These intervals are nested: `workerAdapterRpcMs` contains the Durable Object
work, and the three Durable Object intervals are sequential parts of that work.
Do not add these values together. The existing
`x-takosumi-runner-startup-seconds` response header is unchanged and overlaps
container readiness; it is not an additional interval.

A successfully completed non-destroy Plan may also include an informational
`core_plan_elapsed_timings` diagnostic. Its JSON `detail` has exactly these
finite, non-negative millisecond durations:

- `preClaimPreparationMs`: from entry to `runQueuedPlan`, before its first
  awaited read, until immediately before the running claim. It includes Run and
  prepared-input reads, profile selection, and compatibility checks. It does
  not include delivery time before the consumer enters this function.
- `claimMs`: from immediately before the running claim through its fenced CAS.
- `resolveRunEnvironmentMs`: dispatch-time environment and credential resolution.
- `providerBindingResolutionMs`: initial Plan-time binding resolution, reviewed
  binding fence, and non-secret provider configuration projection, before the
  credential broker runs.
- `credentialMintMs`: the full credential broker call. It includes the broker's
  binding re-resolution and policy checks, Vault validation and mint, any
  platform credential exchange, and post-mint evidence/policy/audit work. It is
  not a measurement of Hosted exchange alone.
- `brokerBindingResolutionMs`: the broker's second, run-scoped Provider Binding
  resolution during Plan. Apply/destroy still enforce their digest fence, which
  is not measured by this Plan-only diagnostic. This is separate from the
  initial Plan binding resolution above.
- `brokerPrePolicyMs`: the broker's pre-mint policy lookup and connection-policy
  evaluation.
- `brokerRuntimeInputsMs`: existing runtime-input descriptor and materialization
  work in the broker; no extra materializer call is made for timing.
- `vaultMintMs`: the existing Vault provider-binding mint call only.
- `credentialValidationMs`: conversion of the returned mint bundle and
  validation of its evidence against the resolved bindings and values.
- `postMintPolicyAuditMs`: the post-mint policy re-read/assertion and existing
  credential-mint audit writes.
- `dispatchPreparationMs`: Core execution dispatch, policy reads, and runner
  selection before the renewal guard starts.
- `renewalOutsideRunnerMs`: elapsed time inside the renewal guard but outside
  the `runner.plan` call; this includes its initial and final fence checks,
  renewable-credential preparation and cleanup, runner-job assembly after the
  initial check, and any pending renewal tick after the runner returns.
- `runnerPlanMs`: the complete `runner.plan` call, including the Worker adapter.

The five top-level Core intervals from `claimMs` through `runnerPlanMs` are
sequential. `providerBindingResolutionMs` and `credentialMintMs` subdivide
`resolveRunEnvironmentMs`; the six `broker*` / Vault / validation / post-mint
fields further subdivide `credentialMintMs`. Do not add nested values to their
outer values. The top-level
intervals approximate the measured claim-to-runner-return portion of the Plan;
adding `preClaimPreparationMs` approximates consumer-entry-to-runner-return.
Neither sum is a measure of delivery delay. In particular, a gap from Run
`createdAt` to `startedAt` can include both time before `runQueuedPlan` starts
and its pre-claim work, so it must not be labeled queue-only.
`workerAdapterRpcMs` is nested inside `runnerPlanMs`; subtract it rather than
adding it when locating time outside the Worker RPC. These are monotonic
durations, not timestamps. Synchronous handoff between intervals and time from
runner return to `finishedAt` are not assigned to a Core key. A single sample
can locate a stage but does not establish its cause or a latency improvement.

The Worker timing diagnostic is optional for older runner responses. Neither
timing diagnostic carries timestamps, source/input data, artifact identifiers,
provider output, or error
text. Core timings are emitted only for succeeded non-destroy Plans; Worker
timings still follow their existing successful-Plan result path. Failure
classification, retry policy, replay behavior, and runner side effects are
unchanged. These measurements partition the measured Core and Worker paths;
they do not by themselves identify a bottleneck or include time outside those
paths.

Successful create/update Plans using the direct OpenTofu root also expose two
entries in the Runner response's existing `phaseTimings` array:

- `runner_plan_prepare`: source availability/build, module and state preparation,
  input/credential/provider-policy preparation and source revision lookup, before
  the shared init/plan pipeline starts.
- `runner_plan_finalize`: reading and hashing plan artifacts, constructing
  evidence and planned outputs, and building the response after command phases.

Like the existing command entries, these include `phase`, `startedAt`,
`finishedAt` and `durationMs`. The new durations use a monotonic clock; the
timestamps are wall-clock labels. They are separate from the numeric-only
Core and Worker diagnostics above. The intervals sit inside Runner execution,
not alongside its outer Worker duration. They do not cover all transport or
serialization time. Failed Plans, Apply and Destroy omit these two entries.
Worker code deployment does not add them to an older immutable Runner image;
that image must be published and selected separately.

## Node transport observations

The optional `observeRequest` callback of `createHttpOpenTofuRunner` receives
a host-generated record for each Plan, Apply or Destroy POST. The host starts
its monotonic clock after serialization and stops when it has read the response
body. The Docker connection proof uses the same clock after its local bridge
is ready. Both include request and response transport. Neither uses a time
supplied by a job or container.

`startedAt` is the host's wall time in milliseconds and `elapsedNs` is an
integer decimal string. Preserve the raw value across phases. The event only
identifies the run, action and transport outcome. A complete response can
still be a rejected or failed job. An interrupted exchange emits `unknown`.
Reconcile any committed mutation with the original receipt. Never resubmit
or infer zero usage from a missing event.

The callback is best effort. Its failure cannot change the execution result.
The caller is responsible for durable retention and matching the attempt,
lease, work approval and resulting State before using the observation.
The Node Docker launcher's separate timing callback includes preparation,
dispatch and retirement. Its dispatch already contains the observed request.

## Node Docker request recovery

Apply PostgreSQL migration 129 before using this launcher. The nullable
`docker_request` field on the existing launch record requires no backfill.
It is specific to the Node deployment. The Worker D1 schema is unchanged.

Within a Docker dispatch the Node transport clock records one request. The
launcher writes its projected observation and integrity digest in the same
statement that retires the confirmed attempt. A different lease, duplicate
request, missing clock or incomplete exchange leaves the measurement empty.
A lost retirement acknowledgement can be reconciled by the existing
`recoverDockerRunner` operation. If the dispatch is still uncertain, keep
the hold and reconcile the execution and State. Never repeat Apply to
obtain timing.

Use `readDockerRequest` with the original trusted connection invocation.
It requires a removed container and matching, successful, lease-free records
for the run and plan. A null result is unresolved, never zero elapsed time.
Errors reading storage also require reconciliation. The integrity digest
detects drift within trusted storage. It does not authenticate a data source
or authorize spending. Separately verify the historical assignment, payer,
approval, committed State and reservation before settling a work item.
Provider failures and ambiguous completions need separate review.

## Private Cloudflare request observations

Control D1 migration 81 adds `runner_request_observations` without copying
or repricing historical runs. Keep recording off until the serving code
accepts both schema heads, the migration has been applied and verified by
the owner, and the operator has prepared the private measurement reader.
Older Workers with a maximum supported head of 80 cannot verify head 81.

With `TAKOSUMI_BILLING_REQUIRED=1` and
`TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS=1`, the container Durable Object
times the final request through response buffering. It excludes readiness,
pre-dispatch restart and subsequent artifact persistence. It writes after
successful custody. One conditional D1 statement checks the original lease
and operator-funded assignment. The table contains run and profile references,
the execution input digest, the attempt, time and conflict flag. It stores
no job body, credential, lease token or payment information.

If the conditional write throws, the container owner makes at most one
additional D1 attempt using the same observation ID, interval and original
lease. A negative acknowledgement (including lease loss or dispute) is
final for that request. Neither outcome repeats the provider command or
changes the committed result. An unresolved observation emits a generic
reconciliation warning. Check the durable record before settling.

Before Apply the private execution RPC checks that the successful Plan has
released its lease, its stored identity and status agree with the ledger,
and its observation names that Plan and has already ended (allowing 1 ms
for clock resolution). A mismatch stops admission before any provider work.
The `readClosedRunnerRequests` method requires the historical payer and a
matching Plan and Apply pair. If Output projection failed after the provider
committed State, the recorded State version must match the projection failure
and the audit history must carry the pending or completed capture marker.
Other failed operations cannot settle. It returns no usable observation for a
self-managed, disputed, incomplete or overlapping pair. An unavailable
record must hold settlement. Never replay Apply to recreate a measurement.
The host must separately retain the signed receipt and the approval. This
feature does not enable a paid service by itself.

An enforcement host may return the single reason `runner_approval_pending`
while a user reviews an unexpired quote. For an operator-funded Plan that
has never started, Core leaves the existing row queued and cancellable.
It takes no lease and issues no credentials. Stale takeovers, retries and
background drift checks do not enter this path. The private observed
Runner binding accepts `resumeRunnerPlan` only with the exact Workspace,
Plan and payer. It sends the existing Plan through the configured dispatcher.
The consumer checks admission again after claiming and before delivery.
A wake-up is neither a purchase nor Apply approval.

With request observations enabled, RunOwner uses the trusted expiry
from the quota decision as the next alarm (at most one hour ahead).
Repeated repair notifications do not consume the polling budget or bring
approval forward. An approval wake targets the same Plan and Workspace.
A wake racing a running admission check is retained until the dispatch
returns. The alarm always reruns admission, including on expiry.

The separate `takosumi-runner-next-owner` rehearsal surface is only for
the existing private Next ledger. Registration adds one SQLite class and
keeps the existing D1 and private binding. Verify both bundles and the
exact predecessor before using the reviewed one-time registration. Keep
the class on subsequent updates. Stop the preview and repair forward if
the upload outcome is uncertain. A fixed synthetic Plan can demonstrate
waiting, approval and replay with one start. Prepare only when ready to
approve within five minutes. Its synthetic observation is never billable.

### Confirming cancellation before execution

The private execution reader accepts `phase: "cancelled"` with only the
Workspace and Plan IDs. Both billing and request observation settings must
be enabled. A primary D1 read checks the recorded terminal cancellation,
the official assignment, the end of the lease, absence of a start or Apply
and absence of request observations. A positive result names the Workspace,
Plan, application, profile and cancellation time. It contains no payment or
session data. A queued Plan or a missing observation alone is insufficient.
The operator must independently match its original reservation and payer
before releasing any held amount.

### Read-only metering connection

Bind the Account meter to `PrivateRunnerObservationWorker`. Its two RPC
methods share the execution checks described above. Only the separate
`PrivateRunnerExecutionWorker` can resume an approved Plan. Both refuse HTTP.
To register only the reader on shared staging, use the reviewed predecessor
with `bun run deploy -- takosumi-platform-staging-runner-reader apply --config
"$CONFIG" --predecessor "$SERVING_VERSION"`. Check that all previous
handlers and bindings are preserved. Remove downstream callers before a
rollback. Registration leaves execution and observation settings unchanged.
