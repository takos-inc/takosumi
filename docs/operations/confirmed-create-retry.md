# Recover an interrupted first create in shared staging

This procedure applies only to the shared staging service when a provider accepted
a create, the first Apply saved State generation 1, and the host subsequently
confirmed the same resources. It does not grant permission to operate the app.
The operator controls the private State bucket. The app owner still requests a
new review and approves any work at the existing destination.

## Before authorizing a working copy

1. Check the original failed Apply, its immutable State digest, active owner and
   management epochs. Verify that no mutation is unresolved and that the host
   independently associates every affected UID with the original organization,
   name, type, specification, provider operation, physical resource and charge
   assignment. Verify the host's confirmed generation and output. Record the
   authenticated readback in private operator storage. Stop if any check fails.
2. Inspect the encrypted Plan report in the same trust boundary. For every
   proposed replacement require `replace_because_tainted`, a confirmed UID equal
   to the State and host receipts, no changed immutable arguments and no
   replacement paths. Verify the set of addresses and UIDs exactly. Never log
   State, variables, provider credentials, approval contents or operator keys.
3. Cancel that pending review without applying it. Re-read its cancellation
   event from the primary ledger. Use its exact ID to derive the idempotent
   successor for the same owner and State. Review the execution destination and
   price again. An old execution approval cannot be reused.

If the follow-up review terminates with a runner refusal before it saves
a Plan, check the terminal failure, reconcile the execution and any remaining
reservation, and verify that no Apply started. Keep the original replacement
report. Issue a fresh decision for the next review, keyed to the rejected
predecessor. An incomplete, ambiguous or executing Run cannot be retried here.

## Operator custody and dispatch

The only input is a sealed operator decision in the reserved
`operator/confirmed-creates/v1/<successor-plan-id>.json.enc` namespace of the
private State bucket. Only the operator may write that prefix. Never grant
bucket access to a guest, provider, tenant import or untrusted uploader.
Do not use this procedure with a tenant-writable bucket. There is no public
upload, query parameter, override in a Run request or operator HTTP route.
The authority is the operator's bucket write following independent verification.
Encryption protects the decision in storage. The evidence digest is a reference
to that verification, not a new source of provider truth.

Use the checks in `worker/src/confirmed-create-retry.ts` with the canonical
State key and the existing artifact encryption boundary. Bind the decision to
the previous and successor Plans, deployment, actor, ownership and execution
epochs, snapshot, compatibility report, destination, failed Apply, original
digest, exact targets, corrected digest and a short validity window. Record
the approval and its object version before use. Refuse to overwrite an unrelated
decision. Keep the original immutable State and its pointer unchanged.

The relay checks the ledger on the primary database. It reconstructs a private
working copy only for the named Plan. It removes the selected taint markers
and advances the native serial once per removed marker. Other bytes, including
large numbers and secrets, remain intact. Indexed or deposed instances,
additional taints and ambiguous encodings fail closed. The ordinary path uses
the ledger State. Without the decision its older serial cannot satisfy the
saved Plan generated from the corrected copy.

The guest checks the exact bytes it receives. For a verified working copy
the relay first matches every prior State descriptor to the original ledger
record, then changes the digest only in the outgoing guest request. The
ledger and the admission and retry records keep the original digest. A
mismatched descriptor or an altered upload stops execution.

## Applying and reversing

Re-read the authoritative provider receipts before enabling Apply. Require
each protected address to be a no-op with the same before and after UID.
Check all other changes against the expected remaining creates. Refuse deletes,
replacements, moves, imports, unverifiable changes and any unreviewed work.
Only then may the operator bind the recorded decision to the exact new Plan
and saved artifact digests. The relay verifies the change set independently
before provider dispatch. Existing execution approval, pricing, State and
lease checks still apply.

Revoke an unused decision by removing only its operator object. After a
dispatch has started, never assume that revocation reversed it. Reconcile the
durable execution receipt, State generation, resource UIDs and host operations
before considering any follow-up. Verify the new State and app independently.
On an unknown outcome retain the recovery evidence and hold subsequent work.
Do not rewrite a failed Run, infer a success from a name or retry a mutation
whose outcome is unknown. Keep the host and authorization evidence outside the
source repository.
