# Customer Cloudflare Runner private host contract

This optional customer-owned host runs the shared OSS Runner image. It is separate from Takosumi's `RUNNER` binding. The host Worker and owner authority must have no public route, custom domain, workers.dev subdomain, or preview URL.

## Owner authority service binding

Bind `CUSTOMER_RUNNER_OWNER` to a private customer authority Worker. At the fixed origin `https://customer-runner-owner.internal`, it must answer:

| Request | JSON request | JSON response |
| --- | --- | --- |
| `POST /v1/runner-owner/profile` | `{ profileId, nonce }` | `CustomerRunnerProfileStatus` |
| `POST /v1/runner-owner/task` | `{ invocationDigest, nonce }` | `CustomerRunnerTaskStatus` |

The profile response represents current enrollment. The task response comes from the existing Run lease and an existing, unexpired execution and spend approval. Reading this interface never creates or extends approval. It returns the canonical `ConnectionRunnerInvocation`, `approvalId`, and `expiresAt`. Both responses echo the nonce and set `enrollmentCurrent: true`. The task response also sets `leaseCurrent: true`, `executionApproved: true`, and `spendingApproved: true`. Status types are exported from `customer-runner-owner.ts`. The host rejects bodies over 16 KiB, redirects, timeouts, mismatched digests, and mismatched image or instance configuration.

## Container host service binding

Bind the host Worker at `https://customer-runner.internal` for the existing `remote_connection_runner.ts` and `remote_runner_approval.ts` clients. It accepts only `/v1/tasks/{digest}/verify`, `approval`, `open`, `relay/...`, and `retire`. Bind `CUSTOMER_RUNNER_DO` to `CustomerRunnerHostObject` with SQLite storage and a Container application with the `durable_object` scheduling policy. The private router uses `idFromName("task:" + digest)` for invocation calls and a separate profile object for verify.

Set non-secret `CUSTOMER_RUNNER_IMAGE_NAME`, `CUSTOMER_RUNNER_IMAGE_DIGEST`, `CUSTOMER_RUNNER_INSTANCE`, and `CUSTOMER_RUNNER_ENABLE_INTERNET`. The Container application's named image must resolve via `ctx.container.images` to exactly that digest. For the explicit private launch mode, also set `CUSTOMER_RUNNER_LAUNCH_AUTHORITY=private-container-host-v1` and `CUSTOMER_RUNNER_ACCOUNT_ID` to the verified 32-hex Cloudflare account. `/verify` checks the owner's nonce-bound profile proof, both launch-authority pins, the account, image name, and the actual named `ctx.container.images` reference under that account before it returns a capability. Its private reply includes the account ID and image name; the catalog's verifier matches both against its own pins. `/open` checks the image again. The task proof must carry the same mode and account. Missing or downgraded pins fail closed. Requests cannot choose image or instance. The Runner listens on port 8080. The host uses `ctx.container.start()`, `getTcpPort(8080)`, and `destroy()`; it passes no Cloudflare API token to the guest.

One durable task record is written before startup and mutation paths are fenced before forwarding. Uncertain mutations cannot be replayed. The alarm destroys the Container on ticket expiry after a DO restart as well. An unanswered Apply or Destroy is not explicitly retired before expiry.

Cloudflare's [Durable Object Container API](https://developers.cloudflare.com/containers/api/durable-object-container/) defines the lifecycle methods. [Image management](https://developers.cloudflare.com/containers/guides/image-management/) requires named digest-pinned images for the `durable_object` scheduling policy. Operator wiring and customer enrollment remain separate operator work.

## Optional Takosumi wiring for one Cloudflare customer destination

The operator may add one closed `kind: "cloudflare"` entry to the API and
RunOwner's `TAKOSUMI_CUSTOMER_RUNNERS` catalog. It pins `profileId`, the existing
`connectionId`, `ownerAccountId`, `workspaceId`, `executorId`, `imageDigest`,
the verified Cloudflare `accountId`, `imageName`, `instance`, and a dedicated
`CUSTOMER_RUNNER_*` `serviceBindingName` bound to the private Container host
Worker. The origin is fixed to `https://customer-runner.internal`; the entry
cannot set a URL, token, alternate image, or a generic Provider launcher.
Optional `launchAuthority: "private-container-host-v1"` selects the independent
private Container host as compute authority. Use it on both this catalog entry
and the owner authority's matching private pin. The default, absent mode keeps
the credential-backed `runner.oci.launch` requirement. The new mode accepts a
deployment-only Connection only when the current verified account and Workers
subdomain match and `/verify` proves the separately provisioned private host;
the credential's capabilities are never rewritten or promoted. The API offer
and actual Run each recheck this private proof. The host must have no public URL.
Optional `label`, `standardExecutorId`, `standardImageDigest`, `profileName`,
and `expiresAt` follow the same reviewed profile contract. The existing Docker
`kind: "remote"` and Takoform modes retain their separate configuration and
approval paths.

Deploy `customer-runner-authority-entry.ts` as a **separate, optional private
Service Binding target**. Give it only the same Control D1 binding and one
`TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER` JSON object with the exact
Cloudflare pin above. The authority entry does not need the Container host
Service Binding and accepts no profile or account selector from a request.
Bind the host Worker's `CUSTOMER_RUNNER_OWNER` to this authority Worker. The
Platform entrypoint does not import this module; no public route, custom
domain, workers.dev, or preview endpoint may point to either private Worker.

The API and RunOwner use the same pinned catalog. A verified Provider
Connection must prove the exact authoritative Cloudflare account; the default
mode also requires `runner.oci.launch`. The explicit private mode uses the
independently deployed host proof for launch authority. A Provider source alone
is insufficient. After a physical
Run lease is admitted, the RunOwner's host authorization writes one D1 approval
only when the exact registration, Connection revision and that Run's persisted
execution consent still match. The authority Worker only reads that approval;
withdrawal of consent, registration, Connection or lease closes the private
task. Registration itself does not approve a Run or change its deployment
destination. Supply no Cloudflare API credential to the guest Container.

## Optional link between different Cloudflare accounts

The private Service Binding arrangement above is for **one Cloudflare account**.
A successful launch there does not prove that a different account can run a job.
Connecting a Cloudflare Provider for deployments neither enrolls a Runner nor
grants permission to start Containers.

For separate accounts the repository includes a **disabled, opt-in transport**
in [customer-runner-link-entry.ts](customer-runner-link-entry.ts). The normal
Platform deployment does not install these gateways, publish the private
Workers, or select a customer from a request. The current release tooling
recognizes only the original same-account staging topology. Validate an
independently provisioned pair before enabling this transport in any release.

Use two dedicated HTTPS hostnames. Protect each entire hostname with its own
[Access Service Auth application](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
allowing only the opposite side's dedicated service token. Disable workers.dev,
preview URLs, caching, request-body logging and any authentication bypass.
Only `POST /v1/runner-link` on the pinned hostname is an HTTP receiver.
Never give either gateway a D1, R2, account API token or Container binding.

| Local gateway | Private caller of named `RunnerLinkSender` | `RUNNER_LINK_PRIVATE` for incoming requests |
| --- | --- | --- |
| Control | The Platform and RunOwner's host service binding | An authority Worker scoped to the paired customer |
| Customer | The host's `CUSTOMER_RUNNER_OWNER` binding | The customer's dedicated Container host |

The receiver validates the [Access application JWT](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)
against the pinned issuer's public keys, audience and exact service identity.
The two local origins and the private Run, account, image, approval and lease
checks above stay in effect. The control side checks the account in a successful
owner reply before releasing it to the peer. Neither gateway retries a job.
A missing submit response leaves the mutation for the existing recovery flow.
A confirmed provider failure can carry evidence for saving partial State.

### Pairing and reversal

1. Each owner independently prepares a non-secret JSON description with
   `local` (`control` or `customer`), `accountId`, `origin`, `access`,
   `peerAccountId`, `peerOrigin`, `peerAccess`, and the same random 32-hex
   `linkId`. Each Access descriptor has `issuer`, `audience`, and the allowed
   inbound service token's `clientId`. Verify both account IDs, domains and
   Access applications from the respective accounts. Keep the files private.
2. Before adding credentials, pass the two JSON strings in control, customer
   order to `runnerLinkPin` in [customer-runner-link.ts](customer-runner-link.ts).
   Both operators must verify the same result. Store that approved value as
   `RUNNER_LINK_PIN`, separately from each local `RUNNER_LINK_CONFIG` string.
   Mismatched descriptions fail before the sender uses the credential. A pin
   detects unintended configuration changes. It does not prove domain ownership.
3. Install only the outbound service token secret for `peerAccess.clientId`
   as the local Worker secret `RUNNER_LINK_SECRET`. Never put it in a URL, the
   config JSON, a log, a test, a customer catalog, or the Runner. Verify the
   actual issuer, service token claim shape, denial of browser sessions, and
   both private service bindings with a disposable test job. Require proof of
   retirement, revocation, partial-state recovery and no duplicate submission
   before opening enrollment.
4. On a mismatch, stop new admissions, keep outstanding tasks fenced, and
   reconcile submitted work against its original Run. Revoke the two service
   tokens and remove the gateway bindings and endpoints after the tasks are
   accounted for. Keep all private Workers private. Do not change execution
   destination or replay a submission as part of recovery.
