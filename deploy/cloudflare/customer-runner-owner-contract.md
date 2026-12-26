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

Set non-secret `CUSTOMER_RUNNER_IMAGE_NAME`, `CUSTOMER_RUNNER_IMAGE_DIGEST`, `CUSTOMER_RUNNER_INSTANCE`, and `CUSTOMER_RUNNER_ENABLE_INTERNET`. The Container application's named image must resolve via `ctx.container.images` to exactly that digest. Requests cannot choose image or instance. The Runner listens on port 8080. The host uses `ctx.container.start()`, `getTcpPort(8080)`, and `destroy()`; it passes no Cloudflare API token to the guest.

One durable task record is written before startup and mutation paths are fenced before forwarding. Uncertain mutations cannot be replayed. The alarm destroys the Container on ticket expiry after a DO restart as well. An unanswered Apply or Destroy is not explicitly retired before expiry.

Cloudflare's [Durable Object Container API](https://developers.cloudflare.com/containers/api/durable-object-container/) defines the lifecycle methods. [Image management](https://developers.cloudflare.com/containers/guides/image-management/) requires named digest-pinned images for the `durable_object` scheduling policy. Operator wiring and customer enrollment remain separate operator work.
