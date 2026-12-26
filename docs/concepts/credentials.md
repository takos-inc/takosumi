# Credentials

Takosumi **stores credentials write-only, hands them over only while a Run is executing,
and keeps only their names in the record**. Everything on this page rests on those three
properties.

## Connection

Credentials live in a Connection, not in a `.env` file or a manifest. A stored value is
write-only, and **there is no path that reads it back after creation**. It is never shown
again on screen or through the API, so a lost value is replaced by creating a new
Connection.

```bash
takosumi connections create \
  --workspace ws_example \
  --provider registry.opentofu.org/example/example \
  --recipe generic-env \
  --auth-mode env \
  --secret-partition provider-credentials \
  --values-file ./provider-credentials.json
```

| Option | Meaning |
| --- | --- |
| `--provider` | The provider's source address |
| `--recipe` | The id of the Credential Recipe to use, including the generic `generic-env` |
| `--auth-mode` | `env` (injected as environment variables), and other modes |
| `--secret-partition` | The partition the secret is stored in |
| `--values-file` | JSON of environment variable names and values |
| `--files-file` | JSON of credentials passed as files |
| `--workspace` | The Workspace this belongs to |
| `--scope` | `workspace` or `operator`; when omitted, `workspace` if `--workspace` is given and `operator` otherwise |
| `--expires-at` | When it expires |

Without `--workspace`, the Connection is operator-scoped, and by default it cannot back a
Capsule's provider assignment.

`--provider` is the fully qualified address, starting with the hostname. Short forms such
as `example/example` are rejected. If your module's `required_providers` says
`example/example`, the default registry is filled in and it matches the same provider as
`registry.opentofu.org/example/example`, so create the Connection with that form.

`--recipe`, `--auth-mode`, and `--secret-partition` are always required. When Takosumi has
no knowledge of which environment variables a given provider needs, choose
`--recipe generic-env` and `--auth-mode env`. The names you write in `--values-file` are
then used as they are.

Through the API this is `POST /api/v1/connections`. The `/api/v1/provider-connections`
path is **read-only** and returns the list visible from a Workspace; it does not create
anything.

Verify a Connection with `/test`. To take one out of service, use `/revoke` rather than
deleting it. A revoked Connection cannot be used by later Runs, and the records of past
Runs remain.

Takoform v1 Direct Login exchanges a Host credential and can connect to a Core-only or
free Host without billing. Open the Host's verification page and confirm the code
shown in Takosumi. Takosumi preserves the Host's query and fragment and does not
append the code to that URL. If a popup is blocked, use the verification link.
Login and federated auto-connect do not request, purchase,
select, or renew an Allowance. A Host integration that sells metered use must obtain
separate approval with the organization Principal, payment method, currency, spending
cap, exact Host origin, and charge rights. A trusted server-only resolver supplies
`approvedAllowance` when Direct Login is polled; browser fields cannot supply it.
The ID can then be attached while creating or reconnecting a Connection.
Before writing it, Core reads the same Host's Discovery, `/me`, Allowance, and optional
Offering revision; mismatches fail. The Host still checks charge permission on each
Resource operation. A purchase screen and approval authority belong to the Host
integration, not this OSS login route.

An operator can set `requiresWorkspaceAllowance: true` for a Host in
`TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS`. Choose the Workspace that owns the
approved spending limit. The same rule applies when entering the Host URL
manually. Direct Login checks the current approval before saving a
Workspace connection. An existing personal connection or a connection
in another Workspace cannot supply this approval. This option cannot be
combined with automatic sign-in. Other Hosts keep their normal login flow.

The connection form lists the Host addresses that require approval.
If the shared service offers account billing, you can review the selected
Workspace's plan and spending limit in a new tab before connecting.
Return to the form after approval. Opening the review does not start a
purchase or retry the connection.

For some supported providers, a Connection can keep renewing a short-lived credential while
a Run is executing (credential renewal during a Run). To use it, explicitly choose that
Connection when setting up the Capsule's provider assignment. It works only when the
Connection can issue a temporary credential with an enforced expiry; otherwise the Run fails. A catalog or Recipe entry
alone does not enable it, and Takosumi does not switch an existing static Connection or assignment
automatically.

The required provider version depends on the provider. For example, renewal through
`TAKOFORM_TOKEN_FILE` requires version 1.0.0 or later of the Takoform v1 providers
(`takos-inc/edge` / `takos-inc/takoform`), or version 4.1.0 or later within major 4 of the
legacy `tako0614/takoform` Terraform provider. Support does not carry over automatically
to another major. This floor applies only to that provider; it is not a minimum
version for providers across Takosumi.

## How far the values travel

Values reach the runner sandbox only while a Run is executing, and they are gone when it
ends. How they are handed over is decided by the Connection, either as environment
variables or as files.

In both cases you **specify the variable names or file names yourself**, following your
module's `required_providers` and the provider's own documentation. The provider name does
not imply which credentials get filled in.

What stays in the Run is which environment variable names were injected. The values do
not.

## Rules for variable names

The JSON given to `--values-file` maps environment variable names to string values. A name
has to be an uppercase environment variable identifier: an uppercase letter or `_` first,
then uppercase letters, digits, and `_`.

```text
^[A-Z_][A-Z0-9_]*$
```

Names the runner uses itself cannot be overridden. Creation fails with
`invalid_argument` for `PATH`, `HOME`, `TMPDIR`, `TEMP`, `TMP`, `PWD`, `OLDPWD`, `SHELL`,
`USER`, `LOGNAME`, `HOSTNAME`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`,
`GIT_ASKPASS`, `SSH_AUTH_SOCK`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, the
git control names `GIT_ALLOW_PROTOCOL`, `GIT_EDITOR`, `GIT_EXTERNAL_DIFF`, `GIT_PAGER`,
`GIT_PROXY_COMMAND`, `GIT_SEQUENCE_EDITOR`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSL_CAINFO`,
`GIT_SSL_NO_VERIFY`, and `GIT_TERMINAL_PROMPT`, and for any name beginning with `TAKOSUMI_`,
`TF_`, `OPENTOFU_`, `NODE_`, `NPM_`, `BUN_`, `LD_`, `DYLD_`, or `GIT_CONFIG`. The same rule applies when you pass credentials as files and also announce their
location through an environment variable (`envName`).

## Without an assignment, a Run does not start

If a provider your module requires has no Connection assigned to it, that Run fails before
OpenTofu is started. A Connection with similar settings is never substituted.

The reasoning is in the Run's `providerResolutions`, one entry per provider.

To inspect `providerResolutions`, read Credential Recipes, and submit configuration plans below,
set `$TAKOSUMI_DEPLOY_CONTROL_TOKEN` to a [token you created](../reference/cli.md#creating-a-token)
with `read` and `write`.

```bash
curl -s "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/runs/run_example" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN"
```

| `status` | Meaning |
| --- | --- |
| `resolved_provider_connection` | The Connection to use has been decided |
| `blocked_missing_connection` | No Connection is assigned to that provider |

A resolved entry carries `evidence` with the provider name, the id of the chosen
Connection, and the environment variable names that will be injected
(`requiredEnvNames`). A blocked entry carries the provider name and why it stopped
(`reason`). Neither contains credential values.

## A Credential Recipe is a convenience

An operator can supply Credential Recipes. A Recipe is a **convenience** that saves you
from naming the environment variables yourself.

```bash
curl -s "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/credential-recipes" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN"
```

A provider with no Recipe runs just as well once you create a generic env or file
Connection for it. A renewable capability listed in the reference catalog does not opt a
Recipe or Connection in by itself. Actual renewal during a Run is enabled only by an
explicit renewal descriptor on a run-issued Credential Recipe. It also requires selecting
the corresponding Connection and meeting that provider's version requirement.

## Generate connection settings from an OpenTofu schema

An operator can add a guided form without writing dashboard code. The snapshot
tool only reads JSON from stdin: it does not install or execute a provider, use
the Docker socket, or depend on providers bundled in a Runner image. Collect
[`tofu providers schema -json`](https://opentofu.org/docs/cli/commands/providers/schema/)
without credentials from an operator-approved isolated runner. First resolve
the provider from the module's `required_providers` and `.terraform.lock.hcl`;
verify the exact source and version selected by OpenTofu. The schema's own
format version describes its structure and cannot establish the provider
package version. Do not run an unreviewed provider on a workstation or give it
account credentials, host mounts, or unrestricted network access.

```bash
bun scripts/provider-config-snapshot.ts registry.example.com/team/cloud 2.1.0 \
  < schema.json > recipes/provider-schemas/cloud-2.1.0.json
```

Schema collection and presentation are separate from provider distribution.
OpenTofu resolves providers on demand from each module's declared requirements
and lock file; a Runner image must not need a pre-bundled provider mirror.
Collect a candidate only after the exact locked package has been acquired and
verified, inside the approved isolated provider execution environment. Keep
that environment offline while the provider runs. Supply the source and exact
version recorded in the module lock when filtering its schema. The snapshot
tool checks that the schema contains that source and emits only safe scalar
input metadata; the arguments do not attest to the provider binary or replace
lock-file verification. Review the candidate before copying it into
`recipes/provider-schemas/`.

Review the snapshot, then add a selection under the auth mode's
`presentation` in `recipes/providers/*.yaml`. Keep the recipe's credential
delivery rules separate. Use an existing recipe driver for the auth mode or
register an implementation before enabling it.

```yaml
provider_schema:
  snapshot: cloud-2.1.0.json
  source: registry.example.com/team/cloud
  version: "2.1.0"
  public_fields: [region, replicas, enabled]
  require: [region]
  labels:
    region: { en: Region, ja: リージョン }
```

Only select settings safe to expose in connection metadata and generated
OpenTofu configuration. The importer excludes sensitive, write-only, computed,
deprecated and complex attributes. A provider can omit a sensitivity marker,
so each public field still needs review. Optional inputs can be made mandatory
by the deployment profile. Blank optional fields are omitted. Numbers and
booleans retain their JSON types. Token, OAuth and file handling remain the
recipe's responsibility. No environment names are inferred from field names.

Run `bun run credential-recipes:assets` and `bun run credential-recipes:check`.
The snapshot records a reviewed version for form generation. It does not
authorize a provider release or prove compatibility with other releases.
The Takoform 5.0.0 example uses a source candidate and additionally requires
Space and the remote intent store slot for this deployment profile.

## Keep non-secret settings out

Non-secret values such as an endpoint or a region belong in module variables or in
`providerConfig`, not in a Connection. Writing a credential-shaped field there (a token,
a password, or a private key) **is rejected**.

## Reuse a connection for an OCI Runner

A host may register a connection-backed execution profile with
`createConnectionRunner` in `core/domains/deploy-control/mod.ts`. Use the
returned `profileId` for a non-default profile and register the returned
adapter under the target's distinct `executorId`. Pin the approved OCI digest
in the profile's immutable `runnerArtifact` for a direct Runner or
`executorArtifact` for the Worker relay described below. The host selects
the latter through `imageArtifact` in trusted code. The profile ID includes
the connection revision, owner, Workspace, compute provider, executor and
image. Use `computeProvider: "operator"` for service-provided compute even
when the connection belongs to an individual account. Existing customer
targets retain their assignment when this field is omitted. A replaced
connection requires a fresh choice. Deployment ProviderBindings remain
independent. An execution profile alone never injects a cloud credential into
the module.

To offer reviewed images under one destination, register a separate
executor and immutable profile per image on the same connection. Set
`host.imagePolicy` on the standard and custom registrations to the same
`standardExecutorId` and `standardImageDigest`. Give each image a short
public `label`. The host's `verify(target)` must consult its own trusted
review records for the exact image digest and return `{imageDigest, trusted,
compatible}`. Check provenance and job, State and artifact compatibility
before approval. A failed or withdrawn review blocks discovery and execution.
Use per-profile evidence authorities for distinct images. The Worker always
pins the controller and relay to the release. Only an explicitly enabled,
nondefault customer profile with an independently enrolled launch verifier
and an approved image may pin a different executor digest. The live D1
binding must match that profile at registration and dispatch. No user-supplied image reference,
tag or label can authorize execution. See the Docker review procedure in
`deploy/node-postgres/README.md` for the local adapter.

Only a trusted verification driver that proves container launch permission
may attest `runner.oci.launch`. The reference drivers do not assert this for
ordinary deployment accounts. A host must provide live access checks, a
per-operation execution and spending decision, and a single-run OCI launcher.
The launcher must validate the Run lease, caller, connection revision and
approval together at launch, deduplicate the operation and clean up even on
cancellation or lost responses. It resolves the credential inside its vault.
It must establish the actual image and isolation before returning the launch
receipt and must keep the launch credential outside the guest. Plan, Apply
and Destroy use independent admissions. A customer profile does not grant a
paid official Runner entitlement.

### Connection Runners on a Worker with Control D1

Use the [Control D1 rollout](https://github.com/takos-inc/takosumi/blob/main/docs/operations/control-d1-schema-predeploy.md)
before enabling a connection launcher. The API and RunOwner both require
the same trusted host code and reviewed profile. A Provider connection by
itself does not enable container launches.

1. For customer compute with an ordinary deployment credential, call
   [proposeD1CustomerRunner](../../worker/src/d1_connection_runner.ts)
   once with the managed v82 database, target, Workspace access check and
   reviewed image policy. This returns only the canonical target and its
   profile ID. Review the proposal on the task host and the Worker. Keep
   that approved pair fixed across restarts. Never regenerate it at boot.
   Pass the same approved pair, profile template, endpoint, private client,
   receipt context and policy callbacks to
   [customerRunnerComposition](../../worker/src/customer_runner_registration.ts)
   in both Worker entrypoints. This constructs the host composition using
   the deployed controller and relay digests. Explicit enablement in step 2
   is still required. For credentials already verified for OCI launch, use
   [d1ConnectionRunnerComposition](../../worker/src/d1_connection_runner.ts)
   with approved targets, immutable profile templates and launcher adapters
   to resolve the current profile IDs. Review and pin the resulting profiles.
   Keep the ordinary default executor separate. On this Worker the release
   pins the controller and Runner relay to the Worker bundle. Set the target
   image digest to the immutable `executorArtifact` (OCI image), never the
   relay digest. Direct Docker hosts use their own Runner artifact pin.
2. Supply the pinned profiles in `TAKOSUMI_RUNNER_HOST_COMPOSITION.profiles`.
   In the same host code, supply `connectionRunners` with the corresponding
   target and host for each distinct executor. Do not also register that
   executor in `executors`. Enable only approved IDs in
   `TAKOSUMI_ENABLED_RUNNER_PROFILES`. A changed connection needs a fresh
   review and a new profile ID. Never select it as the default.
3. The host checks current Workspace access for the connection owner and
   authorizes the actual requester, operation, cost and target. It returns
   a unique approval ID and an absolute expiry in milliseconds.
   D1 consumes the approval and Run atomically before the launcher is called.
   After startup and before dispatch, Core refreshes access and image trust.
   A primary D1 read verifies the original claim, current lease, heartbeat,
   connection, ownership and maintenance state. A rejected dispatch still
   consumes the claim. A claim is not evidence that a container ran. On an uncertain result,
   reconcile by Run ID with the launcher and committed State. Never delete
   the claim or repeat a mutation to obtain a receipt.

#### Keeping receipts on the platform RunOwner

For the platform entrypoint, a trusted host can supply the same reviewed
registrations to the API and RunOwner through the code-only
`TAKOSUMI_CUSTOMER_RUNNERS` array. Supply the fields accepted by
`customerRunnerComposition` above, omitting `remote.contextForRun`.
Keep the exact enabled profile IDs. Do not also supply
`TAKOSUMI_RUNNER_HOST_COMPOSITION`. A text binding or a deployment
credential cannot provide these callbacks.

The API can list the verified targets. Only a running RunOwner for the
matching Workspace and Run can ask the host for launch approval and open
the private receipt store. The existing D1 claim and live lease checks
still apply. After eviction, reopen the same RunOwner to reconcile a lost
reply. The relay has its own key prefix and cannot reschedule the owner's
alarm. Keep the old receipt location for already claimed Runs during a
change of storage. A missing receipt never authorizes re-execution.

#### Using the encrypted relay with an isolated task

Set the D1 registration's `host.withIsolatedRunner` to
[`connectionContainerLauncher(env, driver)`](../../worker/src/connection_container_runner.ts).
The trusted host provides two operations.

- `contextForRun(runId)` returns durable, operator-controlled storage for
  that Run's mutation receipts. Reopen the same storage after an interruption.
- `withTask(invocation, control, approval, use)` opens one isolated task,
  verifies its actual image and identity, and calls `use(receipt, transport)`.
  Keep the launch credential, D1 claim and lease on the host. Retire the
  task after confirmed completion. Reconcile unknown outcomes against
  the original task and storage before cleanup.

Only the private HTTP transport carries Runner requests. On a local
Docker host, [`dockerRunnerTransport(containerId)`](../../deploy/node-postgres/src/docker-runner-transport.ts)
uses the exact full container ID with the local daemon. The Bun guest must
serve the standard Runner protocol on loopback port 8080. No published port
is needed. The pipe limits each body to 50 MiB. Cancelling the CLI does not
prove that the guest stopped. The driver owns termination and recovery.

The relay verifies readiness and the D1 claim before uploading inputs.
It seals the actual Plan in the operator artifact bucket and restores it
for the next task. State uses the existing encrypted version allocation.
A customer task cannot substitute an external Plan reference. A remote
host still needs an authenticated private channel and explicit launch
authorization. Registering this adapter alone creates neither.

Use the exact function returned by `connectionContainerLauncher` for both
service compositions. RunOwner associates its read-only recovery capability
with that function. When reopening a claimed Apply or Destroy, it checks
the original D1 invocation and reads the same Run's durable context and
encrypted objects. It will not launch a task to reconstruct missing output.
Retain the original image and connection registration until outstanding
operations have settled. To disable all launchers on a v82 host while
preserving the hold on outstanding claims, supply `connectionRunners: []`.
Omitting the registry entirely selects the legacy service without D1 launch
lookup, which also supports pre-v82 databases.

#### Private Docker host for customer tasks

Use [remoteConnectionLauncher](../../worker/src/remote_connection_runner.ts)
as the D1 registration's `withIsolatedRunner` for customer compute. Pass an
operator-controlled HTTPS origin, a dedicated [Worker mTLS binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/mtls/),
the reviewed profile ID and the same durable `contextForRun` described above.
Never take an origin, client certificate or Runner image from an install form.
The stock Worker does not register a remote host.

To reuse an ordinary verified deployment connection, spread the result of
`enrolledRemoteConnection(env, { origin, client, profileId, imageDigest, contextForRun })`
into the private registration host alongside `imagePolicy`, `canRunInWorkspace`
and `authorize`. Supply an `enrolled()` callback on the task server that checks
current approval for its exact profile and image. The profile ID covers the
owner, workspace, executor, image and connection revision. Rotation requires
a new registration. Startup validates local pins without contacting the host.
Discovery and launch require a fresh challenge response over mutual TLS.
No launch capability is added to the stored deployment credential. Removing
approval blocks new jobs while keeping recovery of prior results separate.

On the customer machine, use [createRunnerTaskServer](../../deploy/node-postgres/src/runner-task-host.ts)
with Node HTTPS and a persistent, private SQLite database. Protect the server
key and trust only the dedicated client CA and exact SHA-256 leaf fingerprint.
Pin the same origin, profile and immutable local Docker image. Use a positive
capacity and a `permitted` callback that checks each invocation digest and
ticket against the host's own approval. The mTLS peer alone cannot approve
a job. Bind the listener only on the intended private network. Never expose
the Docker socket. Guests have no host mounts or published ports. By default
they have no network access. For this offline profile, supply a source
snapshot and a separately prepared, reviewed read-only mirror. The
standard images contain no providers. Native registry acquisition needs
an execution profile with isolated access to the registry and its
download endpoints.

To keep a single source of approval on the customer machine, set the
platform registration's `authorize` to `"task-owner"`. Supply `enrolled` and
`lookupApproval(invocationDigest)` instead of `permitted` to the task server.
The lookup returns a previously approved `{ invocation, approval }` or
`undefined`. The owner must obtain execution and spending consent for that
exact operation independently. It must never issue approval in response to
the lookup itself. Use a unique nonsecret approval ID (1–128 letters,
digits, periods, underscores or hyphens, starting with a letter or digit)
and an absolute expiry in milliseconds.

The Worker sends the digest of the complete invocation and a fresh nonce
to the registered endpoint over mutual TLS. The task server checks the
stored invocation, image, profile, consent and expiry before answering.
It reads the decision again before opening the container and forwarding
the job. Withdrawal blocks further dispatch. A lookup consumes neither a
D1 claim nor a local task slot. Keep the original decision available
through the approved task window, including preparation and submission.

For a dedicated single-endpoint profile the host can set
`egress: { hostname, gatewayImage }`. Bind the exact hostname and reviewed
HAProxy image digest to the host's approval for this profile. Changes require
a new review. Never accept either value from the guest. The host resolves the
name once per task, rejects private answers and pins one public IPv4 address.
The task has its own internal Docker bridge in isolated gateway mode. A
separate HAProxy container checks the TLS ClientHello server name and
forwards to that fixed address on port 443. TLS verification stays in
the provider. This policy cannot inspect encrypted HTTP headers, paths,
account IDs or permissions. Use a scoped credential and explicitly review
the risk of endpoints sharing an address. Direct Git checkout and access to
additional registry hosts are outside this profile.

Keep the guest's writable tmpfs non-executable. For provider binaries use
[the unpacked mirror image](https://github.com/takos-inc/takosumi/blob/main/runner/Dockerfile.readonly-mirror) built
offline with an operator-prepared linux/amd64 image containing the approved
mirror as `RUNNER_IMAGE`. Verify the
resulting single-platform image digest and provider lockfile before launch.
Mirror-only initialization can link executables from the read-only image.
Allow for one additional container and two Docker networks per active task.
Use Docker Engine with support for isolated internal bridge networks.

One host owns the database and Docker namespace. Each Run and approval can
reserve capacity only once. Before restarting the listener, use
`reconcileRunnerTasks(database, settled)` in an exclusive maintenance period.
The `settled` callback must confirm durable completion of the same invocation,
Run and operation from independent operator records. Return false if unsure.
A submitted mutation with no confirmed outcome keeps its slot. An interrupted
removal can be completed only after the exact container identity matches or
Docker confirms absence. Investigate an unknown identity without deleting
the claim or launching the Run again. Reconciliation removes the task
before its gateway and verifies owned network IDs before releasing capacity.
Preserve the database across restarts.

The adapter does not create an OCI host, provision a connection or assign
a billing policy. The launcher owns isolated execution, live permission
checks, termination and cleanup. Keep launch credentials out of the guest.

## Running one module against different credentials

Modules carry no credentials. Which Connection is used is decided by the Capsule's
ProviderBinding. Create a development Capsule and a production Capsule from the same
module, and assign each its own Connection. That is how environments are separated in
Takosumi.

For an existing Capsule, review an assignment change as one Configuration Plan
instead of issuing a direct PUT. First read the Capsule's `authorityGuard` and
the current ProviderBindingSet, then submit the complete post-change binding and
Interface selections in one request.

```bash
curl -s "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/capsules/cap_example" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN" > capsule.json
curl -s "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/capsules/cap_example/provider-bindings" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN" > bindings.json
curl -X POST "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/capsules/cap_example/configuration-plans" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN" \
  -H "idempotency-key: $CONFIGURATION_CHANGE_ID" \
  -H 'content-type: application/json' \
  -d @configuration-plan.json
```

`configuration-plan.json` contains `variablePatch`, the complete resulting
`providerBindings` and `interfaceBlueprints`, and the Capsule GET value as
`expected.authorityGuard`. Review and approve the returned `planRunId` before
applying it. Public ProviderBinding PUT is `405` (`Allow: GET`) for every row.

## Interface tokens work differently

The token used to call an Interface is issued separately from a Connection. It is minted
per request, lives for a very short time, and has no refresh token. Do not build anything
that keeps one around (see [Interfaces](./interfaces.md)).

## Related

- [Run model](./run-model.md)
- [Sources and Capsules](./sources.md)
