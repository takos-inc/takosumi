# Copy one frozen StateVersion to standard OpenTofu

This command is for the self-hosted Postgres and encrypted local file adapter.
It reads one current Capsule in a frozen Workspace. It never changes the ledger,
switches writers, runs a provider, or changes deployed resources. There is no HTTP route.

## Before copying

1. Obtain explicit authorization from the owner for the target and the recipient of the
   **complete plaintext state**, including any secrets. The local Unix operator controls
   the approval directory. Processes sharing that UID share its authority. The command
   cannot verify an external owner's consent or identify a database by its label alone.
2. Stop admissions, settle outstanding work and freeze the Workspace through the existing
   management lifecycle. Keep the source frozen and the destination offline. Coordinate
   with other operators to prevent a concurrent release or change of writer.
3. Use the original database, artifact directory and partitioned keys from the
   [local operator configuration](local-state-recovery.md). Set a dedicated
   `TAKOSUMI_OPERATOR_STATE_EXPORT_APPROVAL_DIR` outside checkouts, absolute, mode 0700,
   owned by the operator, with no writable-by-others or symlink ancestors.
   Set `TAKOSUMI_OPERATOR_STATE_EXPORT_TARGET_ID` to the independently verified target label.
4. In that directory prepare `<case-id>.export.json` as a single-link regular file,
   mode 0400 or 0600. Use only these fields.

| Fields | Required values |
| --- | --- |
| format, purpose | `takosumi.local-operator-state-export/v1`, `export-frozen-opentofu-state` |
| caseId, selectedTargetId, approvedOperatorId | Case basename without suffix, selected label, `local-unix-account:<uid>` |
| workspaceId, managementEpoch | Frozen Workspace ID and exact integer epoch |
| capsuleId, environment, generation | Current Capsule, environment and positive integer generation |
| stateVersionId, createdByRunId, sourceSnapshotId | Exact current version, its writer and the underlying Plan snapshot |
| plaintextSha256 | Current StateVersion digest including the `sha256:` prefix |
| commandTimestamp, expiresAt | UTC ISO timestamps with milliseconds bounding the approval window |

Run `bun --no-env-file scripts/operator-state-export.ts --case <case-id>`.
The destination is fixed at `<case-id>.export.tfstate` beside the approval, mode 0600.
Existing destinations are refused. Revoke the approval after use. Protect the directory
against backup, sync and indexing. After an interruption inspect it privately for a
completed file or a leftover temporary file before retrying.

## Verify before changing writers

Use a private empty destination with the same generated root, module paths, inputs,
provider lockfile and OpenTofu version. State alone does not include that configuration,
database contents or stored objects. Verify the file digest privately. With a local backend,
place it as `terraform.tfstate` without overwriting any file. Initialize in isolation,
then run `tofu state list` and `tofu plan -refresh=false -input=false -detailed-exitcode`.
Keep all output private. Exit 2 indicates changes and 1 indicates failure. Stop on either.
Exit 0 only checks the supplied configuration against saved state. Independently verify
the real target and drift before enabling a writer. Never enable both writers.
If verification fails, keep the source frozen, isolate the copy and reconcile any writes
before deciding which side may resume.

For a synthetic rehearsal with the built-in terraform_data resource, run
`TAKOSUMI_TEST_STOCK_TOFU=1 bun --no-env-file test tests/scripts/local-operator-state-export_test.ts`
with a trusted tofu binary on PATH. This uses an in-memory ledger and temporary files.

## Browser export from a frozen Workspace

The platform staging composition can advertise `takosumi.state-export.v1`.
Open the app's **Version** section as its owner and choose **Export OpenTofu State**.
Enter a verified age X25519 recipient public key. Check the app, Workspace,
environment, generation and full public key before approving. The download is
`terraform.tfstate.age`. Decrypt privately at the destination and follow the
OpenTofu checks above. Anyone with the matching private key can read secrets in
the file. Cancellation cannot recall a file already released.

Only one review per owner and app is active at a time. Resume it from the same
login or cancel it before starting another. The review expires within five
minutes or when the session expires, whichever comes first. This page never
initiates a freeze or resumes a writer. An active Workspace requires separate
operator coordination. Follow the [Workspace transfer procedure](../internal/workspace-management-quiescence.md#private-operator-decisions) for the stop, inventory and final release.

The browser route requires a predeployed Control D1 schema, the original
R2_STATE and encryption keys, a verified `TAKOSUMI_STATE_EXPORT_TARGET`, a
dedicated `STATE_EXPORT_REVIEWS` namespace for `StateExportReviewObject` and
a `STATE_EXPORT_LIMITER` rate limiter. Never share this namespace with another
object role. The limiter keys separate review and download attempts per account.
The alarm clears temporary reviews and decisions after expiry. Keep any durable
audit separately without session proofs, recipient keys or State.

The shared-account login mode determines how the owner proves identity.

- In the external OIDC composition, the route is closed by default. It requires
  explicit opt-in, the matching origin, issuer and client, the current issuer
  grant and a predeployed Accounts database. The browser must use its original
  authenticated session. On opening the page, the owner sees a freeze notice
  before entering a recipient key if writes have not stopped. Each decision
  verifies the live account, Workspace membership and app scope again.
  Consumption checks the ownership epoch, storage root and frozen generation
  before and after the one-use decision. Loss of a required check denies the
  transfer. A lost download may need a fresh review.
- The staging composition with a Hosted service uses its
  `readStateExportSession` binding. The external OIDC route never falls back to
  that service, a bearer token or a caller-supplied account.

See [staging registration and rollback](platform-worker-deploy.md#staging-state-export).
No part of the export procedure changes a deployment or enables the production route.

## Include the applied configuration

When the artifacts bucket is available, the owner can select **Include applied
configuration and provider lockfile** before reviewing the recipient. The
selection is part of the approval. State-only downloads retain their original
format. A configuration request produces `opentofu.zip.age`. Decrypt it privately
with the recipient's age identity and extract into an empty, access-restricted
directory. Treat the entire directory as sensitive. Reviewed configuration
can include literal values and private source code.

The ZIP includes the current `terraform.tfstate`, the applied root and supported
local module configuration, the exact `.terraform.lock.hcl` when providers were
used, and `takosumi-source.json` with the Git commit, snapshot, paths and source
archive digest. The optional generated root uses the same `./module` layout as
the runner. A restore follows the original producing Plan. The Worker checks
the Apply guard, SourceSnapshot, encrypted Plan and separate encrypted provider
lock object. It refuses a changed lock or a missing artifact. It never exports
the saved Plan binary, its embedded previous states, a provider executable,
the runner's credential delivery or private input file store.

The reader accepts current scoped R2 Plan references and the saved Plan ZIP
layout verified with OpenTofu 1.12.3. It limits Plan bytes to 24 MiB, lockfile
bytes to 1 MiB, and selected configuration and lock entries to 8 MiB total.
Only local descendant modules with portable filenames and OpenTofu or Terraform
configuration extensions are supported. External modules, build products,
untracked files, templates, external variables and credentials require separate
review. An unavailable bundle never silently falls back to State alone.

Restore additional files from the exact reviewed source revision and verify
their integrity. Review all code before running any provider or external program.
Use trusted provider packages for the destination platform and run
`tofu init -backend=false -lockfile=readonly` in isolation. If a required package
or checksum is unavailable, stop. Re-establish connection credentials separately
and follow the zero-change and single-writer checks above.

For a synthetic integration test set `TAKOSUMI_TEST_TRANSFER_MIRROR` to an
absolute offline filesystem mirror containing the trusted
`registry.terraform.io/tako0614/takoform` 4.0.0 test package for the local OS
and architecture. Run the native test command below. This exercises rootgen,
Plan capture, the browser form, encrypted transfer, read-only lock initialization
and a destination-only update of a built-in resource. It does not verify
registry publication or deployment to a live Host.

## Private Worker transfer from D1 and R2

An owner can compose a named Service Binding using `composePrivateStateExportWorker`
in `worker/src/private-state-export-worker.ts` and `createPrivateR2StateExportOperator`
in `worker/src/private-state-export.ts`. No default Worker exposes it. Its HTTP
handler returns 404. The only RPC input to `exportState` is `{ approvalRef }`.

The owner supplies a fixed target, a read-only view of the selected R2 bucket,
the existing D1 ledger and the original encryption configuration. Only predeployed
schemas are accepted. Supply a trusted `readCurrentApproval` lookup bound to the
authenticated operator and the owner-approved recipient. Verify current membership,
scope, consent and revocation on every lookup. Possession of a reference alone
is insufficient. Limit issuance and reads per owner and record the action without
recording the State or capability. A recovery approval cannot authorize export.

For a signed-in owner, call `exportOwnedState` in `worker/src/owned-state-export.ts`
from the trusted gateway. Pass the original session through the private identity
channel and supply a revocation-aware `readCurrentConsent` lookup. This path
rechecks the current Workspace membership and session proof, the persisted
Capsule owner, ownership epoch and storage root, and the same approval before
returning the encrypted file. An absent ownership record is a refusal. A transfer
to a different owner and back invalidates the old consent. Workspace administrator
status alone grants no access. Keep the session proof and the consent record
private. Never reconstruct them from browser-supplied fields.

The session reader receives a fresh bodyless GET at `/account/state-export` on
the configured origin with the original Cookie, Origin and Sec-Fetch-Site.
It returns `accountId`, `workspaceId`, `capsuleId`, `sessionProof` and `expiresAt`
(milliseconds), or null. The consent binds the proof, owner ID and ownership
epoch to one approval. The gateway is responsible for explicit confirmation,
request forgery protection, receipt storage, rate limits and revocation.
The private `createStateExportConsentStore` adapter in
`worker/src/state-export-consent.ts` accepts transactional Durable Object storage.
Keep the target and reference on the same object across restarts. A trusted
confirmation handler calls `recordConfirmedConsent` only after the owner has
approved the exact frozen State and recipient. Supply its `readCurrentConsent`
and `release` to `exportOwnedState`. The authenticated cancellation handler uses
`revoke` on the exact record. A stale cancellation cannot cancel another consent.

The first committed release or revocation wins. The remaining decision contains
a digest and timestamp. A released decision means delivery was authorized and
may have happened, even if a network response was lost. It never proves receipt.
Use fresh explicit consent and a fresh reference to try again. Never reissue an
old reference. The operator must set retention and cleanup for abandoned approvals
and decision records and rate-limit new requests. No object namespace is enabled by default.

Use the exact fields in `PrivateStateExportApproval`. Bind the current epoch, version,
generation, writer, source snapshot, digest, time window, target and recipient.
Obtain the native age X25519 public recipient from its owner over an authenticated
channel. Keep the age identity at the destination. Only the age ciphertext crosses
the RPC boundary. The recipient must verify the decrypted file against the separately
approved digest before the OpenTofu checks above. A successful copy leaves the
Workspace frozen. No writer switch or approval service is installed by this adapter.

Run `TAKOSUMI_TEST_STOCK_TOFU=1 bun --no-env-file test tests/worker/src/private_state_export_native_test.ts`
for a local rehearsal with synthetic approvals, native workerd D1, R2, Durable
Objects and a separate local OpenTofu directory. It tests the operator stop,
the owner's download, a failed release without evidence and a verified release.
Only the local built-in terraform_data fixture receives a destination Apply,
after source retirement. The test checks that the source object, current version
and local source file are unchanged. It makes no remote changes.
