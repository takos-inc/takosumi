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
