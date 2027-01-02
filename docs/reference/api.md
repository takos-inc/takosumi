---
outline: [2, 3]
---

# Takosumi API

The Takosumi API exposes the Git-based OpenTofu control plane, provider
connections, Runs, and Interface / InterfaceBinding authorization. Takoform is
an ordinary OpenTofu provider. External hosts own any additional API or
instance lifecycle beyond this control plane.

It is not a combined clone of Cloudflare, AWS, Kubernetes, or other vendor APIs.
External infrastructure keeps its existing providers and standard APIs.

## Your first call

1. Create an API key in the dashboard ([Creating a token](./cli.md#creating-a-token)). Choose
   **Read** to only read, or both **Read** and **Write** to change things too. Untick **Restrict
   this key to the current Workspace** so the next step lists every Workspace you can use. A
   restricted key returns only its Workspace.

   The server configuration has a setting with the same name, `TAKOSUMI_DEPLOY_CONTROL_TOKEN`,
   but that one is the operator's secret and acts on every Workspace. **Never give it to users, and
   do not use it for ordinary CLI or API calls.** Use it only on the operator's machine, for
   operator-only work such as `takosumi connections`.
2. Read the Workspaces you can use. Set `TAKOSUMI_DEPLOY_CONTROL_URL` to the origin where you
   sign in to the dashboard. API paths are `/api/v1/...` on that origin.

   ```bash
   export TAKOSUMI_DEPLOY_CONTROL_URL=https://takosumi.example.com
   export TAKOSUMI_DEPLOY_CONTROL_TOKEN=<your API key>

   curl -sS "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/workspaces" \
     -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN"
   ```

   An example response, shortened:

   ```json
   {
     "workspaces": [
       { "id": "ws_example", "handle": "alice", "displayName": "Alice", "type": "personal" }
     ],
     "returned": 1,
     "limit": 100,
     "truncated": false
   }
   ```

   Use an `id` as the `workspaceId` of other calls. One response returns at most 100; when
   there are more, it includes `nextCursor`.
3. Failures come in two shapes.
   - A missing, wrong, or expired API key returns `401` with the body `{"error":"invalid_token"}`
     and a `WWW-Authenticate` header.
   - Other failures (such as `403` for a missing permission) return JSON with `error.code`,
     `error.message`, and `error.requestId` ([Error Shape](#error-shape)). Include the
     `requestId` when you ask for help.

Some create calls require an `Idempotency-Key` header. The sections below say which ones, and
what happens when you send the same key again.

## Rule

```text
External resource has a standard API / OpenTofu provider:
  use that provider directly from a Git module (the Stack flow).

An external Host offers a Form instance:
  use that Host's own API and lifecycle contract.

One-off gap:
  use a generic connection that passes credentials as environment variables
  (--recipe generic-env --auth-mode env) with an ordinary OpenTofu module.
```

Takosumi does not ship a first-party Terraform/OpenTofu provider. Use Takoform
as an ordinary provider, and use this API, CLI, or dashboard for the supported
Git/OpenTofu control-plane operations. External providers continue to run
from ordinary Git modules (the Stack flow). Takosumi owns that Stack's Run,
state, Output, and audit records; the provider and its state still own
provider-side objects.
The Cloudflare-specific import/deploy compatibility profile is retired and is
not part of this API.

## Discovery

For sites that connect to Takosumi App, see the [required read APIs and web home](./app-client.md#minimum-api-for-a-connected-site).

Every Takosumi endpoint exposes discovery.

```http
GET /.well-known/takosumi
GET /api/v1/capabilities
```

Discovery's `endpoints.openapi` points to the operator's `GET /openapi.json`.
Reading it requires the API inventory bearer token configured for the deployment.

The CLI, dashboard, and portable clients branch on capabilities, not edition names.

Example:

```json
{
  "product": "takosumi",
  "name": "Takosumi",
  "auth": {
    "oidc": true,
    "password": false
  },
  "apiBaseUrl": "https://takosumi.example.com/api/v1",
  "api_versions": ["takosumi.dev/v1alpha1"],
  "features": {
    "stacks": true,
    "opentofu_runner": true,
    "oidc": true,
    "workload_identity": true,
    "interfaces": true
  },
  "endpoints": {
    "api": "https://takosumi.example.com/api/v1",
    "capabilities": "https://takosumi.example.com/api/v1/capabilities",
    "openapi": "https://takosumi.example.com/openapi.json",
    "oidc_issuer": "https://takosumi.example.com"
  }
}
```

Field names are case-sensitive. Most are snake_case; `apiBaseUrl` and `oidcClientId`
are camelCase. `endpoints.api` is `<origin>/api/v1`, while
`apiBaseUrl` is `<origin>/api/v1`. `features.opentofu_runner` is `true` only
when the endpoint has an OpenTofu runner configured; a composition without one,
such as the Bun + PostgreSQL reference, returns `false`.

`endpoints.oidc_issuer` is the operator-configured Accounts issuer
(`TAKOSUMI_ACCOUNTS_ISSUER`), not necessarily the request origin. Clients read
OIDC discovery from that issuer.

`oidcClientId` is the public OIDC client Takosumi Mobile uses. Every instance
returns the built-in `takosumi-mobile` client by default (redirect
`takosumi://oauth/callback`, scopes `openid profile offline_access
capsules:read capsules:write`, PKCE S256 required). Each authorization for it
shows a consent screen. An endpoint whose operator set
`TAKOSUMI_MOBILE_OIDC_BUILTIN_CLIENT=false` and no
`TAKOSUMI_MOBILE_OIDC_CLIENT_ID` omits `oidcClientId`.

## Authentication

API clients use a session cookie or bearer token depending on the endpoint.

```http
Authorization: Bearer <token>
```

Each Takosumi endpoint publishes the session / bearer token model enabled by
its operator through capabilities. Takosumi API keys are Takosumi
Accounts personal access tokens. Endpoints with their own standard signing
model, such as S3-compatible storage, use that protocol's signature instead.

### Accounts personal access tokens

The public Accounts PAT surface is listed below. Every response, including
authentication and input errors, carries `Cache-Control: no-store` and
`Pragma: no-cache`.

| Method | Path                                  | Authentication                     | Purpose                               |
| ------ | ------------------------------------- | ---------------------------------- | ------------------------------------- |
| GET    | `/api/v1/account/tokens`                  | account session                    | interactive list                       |
| GET    | `/api/v1/account/tokens/scopes`           | account session                    | current self-service scope catalog     |
| POST   | `/api/v1/account/tokens`                  | account session                    | create a PAT                           |
| POST   | `/api/v1/account/tokens/{tokenId}/revoke` | account session                    | revoke a PAT                           |
| GET    | `/api/v1/account/tokens/inventory.v1`     | account session                    | complete versioned metadata inventory  |
| GET    | `/api/v1/account/tokens/current`          | `Authorization: Bearer <PAT>` only | current authority of the presented PAT |

The scope catalog marks only core `read` / `write` and allowlisted extension
scopes explicitly declared by the same owning route through
`selfServicePatScopes` as self-service. Takosumi hosted AI `ai.models.read`, `ai.chat`,
and `ai.embeddings`, plus `resources:read`, no longer need a Workspace binding
(the catalog reports `workspaceBinding: "optional"` for every
scope). Such a token is either limited to apps with `appIds` (each must be an
app the caller owns or is a member of when the token is created, and every
app-scoped request re-checks the live role) or acts with the account's own
authority. A legacy `workspace_id`
binding is still accepted for now and becomes `400` in Phase 9.3. The extension
scopes never widen to the core account APIs (`read` / `write` routes), and a
host route that still needs a Workspace keeps refusing a token it cannot fence.
The Dashboard key card still offers only `read` / `write` until the hosted
routes accept app- or account-scoped keys.
Accounts never infers self-service authority from request scopes and never
exposes `admin` or an undeclared scope for self-service issuance.

`GET /api/v1/account/tokens/inventory.v1` does not replace the existing Dashboard
list. Its default `limit` is 50 and its hard maximum is 100. Rows are ordered
by `created_at`, then `token_id`, ascending. The response kind is
`takosumi.account-pat-inventory@v1`; its closed envelope contains only `kind`,
`tokens`, `total`, `returned`, `limit`, `truncated`, and `next_cursor`. `total`
is the complete pre-cursor count of subject-owned active and revoked PATs. One
storage statement reads that count, the exact cursor anchor, and the
`limit + 1` page. Each token contains only `token_id`, `subject`, `name`,
`prefix`, `scopes`, `workspace_id`, `created_at`, `expires_at`, `revoked_at`,
and `last_used_at`; optional metadata is `null`, and the secret is never
returned. The cursor is opaque. A malformed cursor or one whose exact
subject-owned anchor is gone returns 400 `invalid_request`.

`GET /api/v1/account/tokens/current` ignores ambient cookies,
`x-takosumi-account-session`, and query/body tokens. Accounts resolves the
presented opaque bearer across the account-session, OAuth access-token, and PAT
stores before selecting a kind. A collision, non-PAT, revoked PAT, or expired
PAT returns 401 `invalid_token`. Success kind is
`takosumi.account-pat-authority@v1`, with only `kind`, `token_id`, `subject`,
`scopes`, `workspace_id`, `expires_at`, and `workspace_role`. Generic PATs have
null Workspace fields. Workspace-bound PATs use one dedicated exact membership
SELECT: unavailable verification returns 503 `verification_unavailable`, while
an inactive or mismatched membership returns 403
`workspace_membership_inactive`. This read does not update `last_used_at`,
audit, sessions, the Control schema, or Workspace / Project / TargetPool state.

### Takosumi Mobile notification pushers

Takosumi Mobile receives this instance's own notifications (approval waits, Run
failures and so on) as standard Web Push (RFC 8030, 8291, 8292) through a push
relay. The device registers a `webpush` pusher here. The fields follow Matrix
MSC4174: `pushkey` is the subscription's `p256dh`, `data.url` the push
endpoint, and `data.auth` the subscription's `auth`. This is Takosumi's own API,
separate from the shared `contract/notification-pushers.ts` (v1 `http`
pushers) that products use for their native apps.

| Method | Path                                        | Description                                                             |
| ------ | ------------------------------------------- | ----------------------------------------------------------------------- |
| GET    | `/api/v1/account/notification-pushers`      | your pushers and `web_push_public_key` (the instance's VAPID public key) |
| POST   | `/api/v1/account/notification-pushers`      | register or update a pusher (one per account, `app_id` and `pushkey`)    |
| DELETE | `/api/v1/account/notification-pushers/{id}` | remove one of your pushers                                              |

- Authentication: an account session, a `read` PAT, or an OAuth access token
  with `capsules:read`. A credential limited to some apps or to a Workspace gets
  403 `account_wide_credential_required`. Cookie-session writes must be
  same-origin, as for every account API. Responses carry `Cache-Control: no-store`.
- In the shared-account profile (Hosted, `TAKOSUMI_SHARED_AUTH_PROFILE=shared-account`),
  the product host (`TAKOSUMI_SHARED_AUTH_ORIGIN`, the discovery `apiBaseUrl`)
  serves this API, although it mounts none of the issuer's other account
  routes.
  - Authentication is the private RP session (cookie) only, as on every other
    shared-account control route. That is the account itself, never fenced to
    apps or a Workspace.
  - A request carrying `Authorization` (PAT, OAuth) or
    `x-takosumi-account-session` gets 401
    (`{"error":{"code":"unauthenticated",...}}`); in this profile humans arrive
    only through the RP.
  - Writes must come from the product origin; otherwise they get 403
    `csrf_failed`.
  - Pushers live in that Worker's Accounts store, which the notification
    dispatcher (cron and immediate path) reads.
  - Alternate URLs (workers.dev, previews) answer 404, and so does any path
    below the prefix other than the collection and one item (a trailing `/`,
    more segments). Issuer credentials are never evaluated for them.
  - **Takosumi Mobile cannot register on this host yet.** It always sends
    `Authorization` and therefore gets 401. How a device obtains a credential
    for the management API in this profile is undecided (takos-control
    `docs/platform/takosumi-app-clients.md`, open points). Only the host's
    dashboard (the RP session) can use these routes today.
- POST body: `{"kind":"webpush","app_id":"com.takosumi","pushkey":"<p256dh>","data":{"url":"<endpoint>","auth":"<auth>"},"device_display_name":"Pixel 9","lang":"ja-JP"}`.
  `pushkey` is an uncompressed P-256 point on the curve and `auth` is 16 bytes,
  both unpadded base64url. Unknown fields are 400. A new pusher answers 201, an
  update of the same pusher 200.
- Endpoint checks: https, port 443, no userinfo, at most 1,024 characters, and
  an origin on the allowlist (400 `invalid_pusher_endpoint` with
  `details.reason`). The allowlist is exactly the origins the operator lists in
  `TAKOSUMI_NOTIFICATION_PUSH_RELAY_ORIGINS`; there is no built-in default (the
  official relay's production origin is undecided). With an empty list POST
  answers 409 `notification_relay_not_configured`. The list is checked again at
  send time: a pusher on an origin that was removed is not sent to and is
  recorded as failing. There is no MSC4174 activation step.
- At most 20 pushers per account; past that, 409 `notification_pusher_limit_reached`.
- A returned pusher never includes `data.auth`. `last_success_at`,
  `last_failure_at`, `last_failure_status` (`null` for a timeout or network
  error) and `failing` (the latest outcome was a failure) show delivery health.
- `web_push_public_key` is the public key of a pair derived with HKDF-SHA256
  (label `takosumi/web-push/vapid/v1`) from the secret-store passphrase
  (`TAKOSUMI_SECRET_STORE_PASSPHRASE`, else `TAKOSUMI_SECRET_STORE_KEY`). When
  the instance cannot send it is `null` and `web_push_unavailable_reason` says
  why: `secret_not_configured` (no passphrase; POST answers 503
  `web_push_unavailable`), `relay_not_configured` (no relay origin; POST answers
  409 `notification_relay_not_configured`) or `issuer_not_https` (the Accounts
  issuer cannot be the VAPID `sub`; POST answers 409
  `notification_issuer_not_https`; loopback http is allowed for development).
  It is `null` when sending works. Rotating the passphrase changes the key, and
  Takosumi Mobile subscribes again.
- A 404/410 deletes a pusher only while it still has the endpoint and
  `pushkey` that were sent to, so a late answer about an old subscription never
  deletes the pusher a device re-registered.

#### What is notified

The instance reads the Activity ledger (`audit_events` of every Workspace) with
a `(createdAt, id)` cursor and sends these events to registered devices.
Recipients come from the app (Capsule) owner and the accounts an event names,
never from Workspace membership. A Run started by `system:*` reaches only the
owner.

| Activity | Recipients | Opens | TTL / Urgency |
| --- | --- | --- | --- |
| `run.approval_required` (a plan waits for approval) | app owner | `/runs/{id}` | 86400 s / `high` |
| `run.failed` | who started the Run, and the app owner | `/runs/{id}` | 259200 s / `normal` |
| `run.applied` with `operation: "create"` (install finished) | who started the Run | `/apps/{id}` | 259200 s / `normal` |
| `capsule.drift_detected`, `capsule.auto_update_failed`, `capsule.auto_update_apply_failed`, `capsule.uninstall_blocked`, `interface_materialization.dead_lettered` | app owner | `/apps/{id}#attention` | 259200 s / `normal` |
| `connection.revoked` (revoked by someone other than the owner) | connection owner | `/connections` | 259200 s / `normal` |
| `app.ownership_transfer_created` | recipient | `/apps/{id}` | 259200 s / `normal` |
| `app.member_added` | added member | `/apps/{id}` | 259200 s / `normal` |
| `interface_link.approval_requested` | providing app's owner | `/apps/{id}#links` | 86400 s / `high` |

- The content is Declarative Web Push JSON
  (`{"web_push":8030,"notification":{title, body, navigate, lang, tag}}`), at most
  2,048 bytes of plaintext. `navigate` stays on the origin of the instance's
  Accounts issuer; text is Japanese for a pusher `lang` of `ja` and English
  otherwise. It carries the app name and the kind of Run only: no error text,
  secret, token or Output value. `Topic` is an HMAC (per pusher and Run/app, 32
  characters) under a key derived from the secret-store passphrase, so the relay
  cannot map it back to ids.
- One delivery row per (event, pusher), keyed idempotently. 2xx is delivered;
  404/410 delete the pusher; timeout, 408, 429 (honouring `Retry-After`) and 5xx
  are retried from 30 seconds growing to 1 hour until the TTL; other 3xx/4xx
  (403 and 413 included) are recorded as a failure of the pusher and not retried.
- Events are read up to now. `createdAt` is minted before the row commits and
  isolates can commit slightly out of order, so the cursor trails the present
  by ten minutes and the last ten minutes are read again on every run; delivery
  rows are idempotent, so nothing is sent twice. The first run starts at the
  present and never sends history; events past their TTL are never sent.
- An event dropped for being past its TTL is logged with its id and kind only
  (`own_notification_event_expired`) and counted as `expiredEvents` in the run
  result.
- An event whose recipients cannot be read (a transient failure) is parked: its
  id stays on the cursor while the cursor itself moves on, so later events are
  never held back. Later runs read parked events again by id after the ledger
  read, at most ten per run, fewest attempts first, so a slow retry never holds
  the cursor back. One still unreadable after six hours, one gone from the
  ledger, or the oldest once more than 50 are parked is given up, logged and
  counted as `skippedEvents`.
  Failed drift checks do not get one notification per Run: they share the
  app-level `Topic` of drift.
- While no account has a pusher, a run only moves the cursor to ten minutes
  before now without reading the ledger, so a device registered just now still
  receives the last ten minutes.
- The owner of a revoked Connection is never stored in public Activity. The
  revocation reads the owner before deleting the record and hands the owner and
  the revoking account to the notification hook as unstored context; nothing is
  sent when owners revoke their own Connection. Cursor re-reads have no such
  context, so this event is delivered by the immediate path only.
- Immediate path: when ActivityService stores a notified event, the delivery
  rows of that event alone are enqueued directly, leased and sent; the cursor
  is not touched. While no account has a pusher, the attempt ends after that
  check (one indexed read). The whole attempt stops after 20 seconds, each send
  after 8, and a send starts only while those 8 seconds still fit, so the
  deadline never cuts a send short and charges it as a failed attempt. Rows not
  started keep their attempt count and are sent by a catch-up run: at once if
  they were never leased, otherwise when their lease ends. Catch-up runs
  likewise start a send only while its 10-second timeout fits.
  - On Cloudflare the attempt is attached to the `waitUntil` of the invocation
    recording the event, whether a request or a Durable Object fetch/alarm. The
    entry passes `waitUntil` from `cloudflare:workers` once at startup, and
    each call attaches to the invocation running at that moment. The Hosted
    entry (`deploy/platform/entry-worker.ts`) imports it statically; the
    composed worker that local-substrate and operator deployments run
    (`deploy/platform/worker.ts`) is also imported by Bun tests and passes it
    through a dynamic import.
    The shared service is built once per isolate and cannot carry each
    invocation's `ctx` down to ActivityService; no registry or in-flight flag
    spans invocations. The invocation returns without waiting for delivery, so
    a Durable Object's fetch/alarm is never held up. With no invocation to
    attach to, nothing starts and the next cron sends the event.
  - Bun + PostgreSQL starts the same attempt in process without awaiting it.
- Catch-up path: on Cloudflare once per scheduled tick, on Bun + PostgreSQL in
  an in-process loop every 30 seconds, a run reads along the cursor, enqueues
  what the immediate path missed (including events written without
  ActivityService, such as app ownership rows) and sends due rows.
- The ledger read bounds `created_at >= cursor` explicitly. `audit_events` has
  no `(created_at, id)` index yet, so the read is a scan bounded by `LIMIT`; the
  index comes with a future Control schema migration.
- State lives in the Accounts store: PostgreSQL migration `048`
  (`notification_dispatch_cursors`, `notification_deliveries`); D1 uses the
  existing document table and needs no D1 migration.

## OpenTofu Stack API

The Stack API runs ordinary OpenTofu / Terraform modules from Git. Existing
providers run as-is in this flow. The stock composition uses the provider-neutral
`opentofu-default` execution path; an operator can explicitly select a different
capability profile without using provider names as routing authority. Known
providers only receive Credential Recipe, guided setup, and cache/mirror
conveniences. Recipe presence is not an admission tier.

The module graph follows only tracked regular files and vendored local sources
(`./` and `../`) inside the immutable SourceSnapshot. V1 does not support remote
module sources, including pinned ones, and never treats them as network-fetch
authority for `tofu init`. Scan and compatibility fail closed instead of
publishing a partial provider set; vendor dependencies in the repository tree.

An operator's mirror-only provider policy also governs credential-free
compatibility checks. Runners that lack mirror-only compatibility support stop
the check before installing providers.

Operator-installed setup recipes are discovered through:

```http
GET /api/v1/credential-recipes
```

A provider without a recipe can run without a Connection or use an explicit
generic env/file ProviderConnection according to that provider's own
documentation. Non-secret `providerConfig` and `moduleInputDefaults` may carry
endpoint, region, or ordinary module defaults; credential-shaped fields are
rejected and secret values must use ProviderConnection values/files.

Every public Takosumi JSON route is under `/api/v1`. The old `/v1` namespace is
not a public API and known retired paths fail closed with 404. OIDC/OAuth,
well-known, health/metrics, and operator-only `/internal/v1` remain separate
protocol and authority surfaces.

The session route inventory in `accounts/service/src/control-route-inventory.ts` currently contains 137
public route descriptors, listed below. Accounts compositions include the same routes in `/openapi.json` and publish their count as `x-takos-public-session-endpoint-count`. Core-only processes omit the unmounted Accounts routes. The descriptions follow the inventory's summaries,
lightly edited for readers.

### App ownership and personal resources

`GET /api/v1/apps?cursor&limit` lists the caller's owned and shared apps, with a live `role`, owner display name, app state and primary action. `projection=home` selects the Home launcher response `{ projection: "home", apps, nextCursor?, appliedQuery? }`; it keeps the same safe launcher fields and authorization checks, reads dependency facts that affect lifecycle health, and skips uninstall-admission reads for applied apps. A draft without a saved state is checked against its mutation history before discard. Connection inventory is read only for apps with bindings. Unknown projections return `400`; an absent projection keeps the legacy response. An action is a navigation hint; the destination rechecks authority before acting. Using an app does not grant management access.

On the Home projection, an owner may receive `removalIssue: "incomplete"`
when a previously applied app needs a connection to finish an interrupted
uninstall. This hint distinguishes unfinished removal from a normal connection
repair. It never authorizes deletion or reconnection. Opening this entry lets
the owner review what happened and, where available, remove it from Takosumi
without deleting cloud resources. Older summaries can omit the hint.

For `projection=home&q=...`, the server can examine up to three candidate pages in one request. Each candidate is checked against current access before matching. A response with `nextCursor` can have more matches on later pages, even when it contains no apps. The cursor is scoped to the same account, query and projection.

Each entry also includes authorized `screens` and optional `incomplete` sections. An empty `screens` array means no authorized launch screens were found; `incomplete` containing `screens` means the read was unavailable or incomplete. Home can launch from the collection without fetching every app detail again. State uses the shared status derivation; source/version history and linked-app display metadata are read only for details. Install configs are batched per page, and screen-failure reads are shared only within the request.

Home shows launch and lifecycle state. Update availability is checked on the app detail page, where version history is read, rather than scanning that history while loading the launcher.

| Method | Path | Permission |
| --- | --- | --- |
| GET | `/api/v1/capsules/{capsuleId}/members` | Owner/member; only owner sees email |
| POST | `/api/v1/capsules/{capsuleId}/members` | Owner; `{ email, consent: "connections_and_code" }`; verified account |
| DELETE | `/api/v1/capsules/{capsuleId}/members/{accountId}` | Owner or the departing member; cancels their queued/pending approval runs atomically |
| GET | `/api/v1/capsules/{capsuleId}/ownership-transfers?state=pending` | Owner or recipient; `{ ownershipTransfers: [...] }` with app and sender display names |
| GET | `/api/v1/ownership-transfers?state=pending` | Up to 50 pending transfers addressed to caller, with app and sender display names |
| POST | `/api/v1/capsules/{capsuleId}/ownership-transfers` | Owner; `{ toAccountId }`; at most 50 pending per recipient and 10 creations per sender per hour |
| POST | `/api/v1/ownership-transfers/{transferId}/accept` | Recipient; drains runs, increments ownership epoch, resets provider bindings |
| DELETE | `/api/v1/ownership-transfers/{transferId}` | Owner; cancels pending transfer |
| GET, POST | `/api/v1/connections` | Account's own personal connections and bindable operator connections; new connections belong to caller |
| GET | `/api/v1/connections?capsuleId=…&projection=labels` | The owner's or a member's own session or personal access token (including appIds-scoped ones); the connections this app can bind (the owner's verified connections, operator-provided bindable connections and the current bindings) as `{ id, provider, displayName }` only, so a member can switch among them; no values, status, scope or other details. An installed app's OAuth token gets only the connections already bound to that app. Each request reads at most one fixed-size page of the owner's connections (`owner_account_id` has no index yet) and continues with `nextCursor`; a page can hold fewer than `limit` rows because unbindable connections are skipped. Binding and credential mint (connection owner must be the app owner) remain the authority |
| POST | `/api/v1/connections/oauth/{helperId}/start` | Account credential (not Workspace-bound). The OAuth state carries no Workspace; the callback authorizes from the signed subject alone and the connection is the caller's. Without workspaceId it is a personal connection; a legacy request with workspaceId asks for a Workspace-scoped connection, which is recorded in the caller's own namespace (the named Workspace is not read). A callback with an older state that still names a Workspace mints nothing (`oauth_failed`) |
| GET | `/api/v1/connections?workspaceId=…`, `/api/v1/provider-connections?workspaceId=…` | Legacy lists: only the caller's own connections that record that Workspace (plus bindable operator connections for provider-connections); Workspace members never see other people's connections |
| POST, GET | `/api/v1/connections/{connectionId}/test`, `/revoke`, `/usage` | The connection's owner only. A Workspace-scoped connection is its owner's; being the Workspace's owner or admin grants nothing (a legacy row without a recorded owner belongs to the owner of the Workspace it records). Everyone else gets a non-disclosing `404 connection_not_found` |
| POST | `authConnectionId` on `/api/v1/sources` and `PATCH /api/v1/sources/{sourceId}` | A Source no app owns takes only the caller's own connection; an app's Source only its owner's (enforced by the Source service). Workspace membership never lends someone else's credential |
| POST | `/api/v1/source-ref-resolutions` | Account credential with write scope. Accepts `{ url, currentCommit?, metadataOnly? }` for a public HTTPS Git source. Ordinary resolution may start a Runner. `metadataOnly: true` requires an immutable `currentCommit` and a resolver that never starts a Runner; unsupported servers reject it. |
| POST | `/api/v1/install-plans` | Account credential, or a designated delegate app's token acting for its user; an install attempt (`mode: "attempt"`) or the plain install-plan body of the Workspace route (no `mode`, stops at review), never a workspace field; caller (the user, for a delegate) owns app. A malformed plain body is refused before any internal namespace is created |
| GET | `/api/v1/usage` | Account credential; caller's payer usage only. An independent meter event is attributed only when its usage span (event time ±2 hours, never before the app's creation or after it was recorded) lies inside one ownership interval delimited by accepted transfers; otherwise, or with incomplete transfer history, it stays unattributed |

The dashboard requests `GET /api/v1/usage?order=created_desc` to show the
most recent records first. The default and `order=created_asc` keep the
oldest records first. A newest-first page returns `appliedOrder: "created_desc"`.
If a host omits that field on the first page, continue in the default order.
When sending `nextCursor` as `cursor`, keep the order of the first response.
Equal timestamps use the event ID in the selected direction.
Filtering by the signed-in payer precedes pagination in both orders.

On `GET /api/v1/usage`, the optional `runQuota` describes account-wide limits
independently of the page of usage events. When a rolling run limit is full,
`runQuota.rollingSlotEstimateAt` can give the earliest whole UTC minute when
both the 24-hour and 30-day limits would allow another run, assuming no new
runs or policy changes. The timestamp is an ISO 8601 estimate. Each new run
still goes through the usual checks. The service omits the estimate if the
concurrency limit is full, a count exceeds its limit, or a full window lacks
reliable timing exclusively for this account's own runs. Clients can refresh
the counts with `GET /api/v1/usage?limit=1` without replacing visible history.

While the operator sets `TAKOSUMI_APP_OWNERSHIP_MUTATIONS=frozen`, member add/remove/leave and transfer offer/accept/cancel return `409 failed_precondition` with `details.reason: "app_ownership_mutations_frozen"` before any app is read. Member addition returns `202 { accepted: true }` for both unknown emails and verified accounts. The owner consent `connections_and_code` is retained in the audit ledger. Accepting a transfer removes all existing members and records notification recipients in the audit ledger. Member management, transfers, acceptance, cancellation and uninstall require the person's own session or a PAT with explicit scopes; installed-app OAuth access tokens are refused.

PATs may set `appIds`; effective permission is token scopes intersected with the caller's current app role. App-bound credentials cannot read account-wide personal resources. Workspace routes and claims remain compatibility surfaces. Installed-app OIDC accepts any account and always identifies the app with `takosumi.capsule_id`; only current managers receive `takosumi.app_role`. Nonmembers receive no management role.

### App management permissions

Once an app has an ownership row (`capsules.owner_account_id`), the caller's role in that app is the only management authority. A Workspace owner or admin who is not the app's owner or member cannot manage it, and an app owner or member does not need Workspace membership. People who only use an app are not members; the app's own URL and access rules decide that.

| Action (`AppAction`) | Owner | Member | Main routes |
| --- | --- | --- | --- |
| `view` | yes | yes | `GET /capsules/{id}` and its GET sub-routes; GET of that app's Runs, StateVersions, Sources, InstallConfigs and compatibility reports; reading the app's Capsule-owned Interfaces (`GET /interfaces?capsuleId=`, `GET /interfaces/{id}`) and link `candidates` |
| `change_settings` | yes | yes | `PATCH /capsules/{id}`, `configuration-plans`, `install-config-re-adoptions`, `backups`, owned Source `PATCH` and hook secret; the app's Capsule-owned Interfaces: `POST /interfaces` with a Capsule `ownerRef`, `PATCH`/`DELETE /interfaces/{id}`, `POST /interfaces/{id}/status` |
| `update` | yes | yes | `plan`, `revision-plans`, `drift-check`, owned Source `sync` and `compatibility-check`, approve/apply/cancel of ordinary Runs |
| `rollback` | yes | yes | `POST /state-versions/{id}/rollback-plan`, approval of restore Runs |
| `choose_connection` | yes | yes | `configuration-plans` with `providerBindings`; only the owner's connections and bindable operator connections can be chosen |
| `change_interface_link` | yes | yes | `PUT`/`DELETE /capsules/{id}/interface-links/{key}`; as the provider app, listing `interface-links/requests` and `approve`/`decline`; granting the app's Capsule-owned Interface to someone: `POST /interfaces/{id}/bindings` and `DELETE /interfaces/{id}/bindings/{bindingId}` |
| `uninstall` | yes | no | `DELETE /capsules/{id}`, `uninstall`, `cancel-uninstall`, `cancel-uninstall-reservation`, `abandon`, `destroy-plan`, approve/apply/cancel of destroy Runs, owned Source `DELETE` |
| `transfer_ownership` | yes | no | `ownership-transfers` |
| `manage_members` | yes | no | adding or removing `members` (a member may leave) |

Refusals are `403 app_access_denied` (no app role) or `403 app_owner_only` (owner-only action). If ownership changes between the ownership read and the role read, the request fails with `409 conflict` and should be retried. After an uninstall completes, the retained owner and members can still read the app's history.

A Source belongs to its owner app (`ownerCapsuleId`). An existing Source without an owner belongs to every live app built from it, and every one of those apps must allow the action under its own rule: the per-app decision for an app with an ownership row, the legacy Workspace decision for an app without one. Neither rule stands in for the other. Its `source_sync` Runs and compatibility reports follow the same rule. A Run whose Source was removed has no app and uses the Workspace decision.

Two options of `compatibility-check` need more than `update` on the app. `compileInstallUx` writes a config for a new app, so it needs the Workspace decision, which a credential restricted to apps never has. An `installConfigId` must be one that the caller can read with `GET /capsule-configs/{id}`.

An Interface link is approved at creation only when the requester also has `change_interface_link` on the provider app (the Workspace decision for a provider without an ownership row); otherwise it is created `pending_approval`. Links created during install (an explicit choice, or the automatic choice of a sole candidate) follow the same rule, and the person continuing the install must also be the install plan's creator, who is recorded as the approver.

A `pending_approval` link becomes active when the provider app's owner or a member (the Workspace decision for a provider without an ownership row) approves it with `POST /capsules/{providerId}/interface-links/{linkId}/approve`, and `declined` when they `decline` it. The decision is `change_interface_link` on the provider app; being the consumer app's owner or member grants nothing here. Both check that the link is still pending and current, that `expectedGeneration` matches, that both the provider and the consumer app are live (`active` or `stale`) and not scheduled for uninstall, and re-check the caller's role (including an ownership-transfer epoch change) immediately before the write. An approval grants exactly the requested permissions. Partial approval is not supported yet: when `approvedPermissions` is sent it must be the requested set (any order), otherwise `400 invalid_request` (a partial approval would leave the consumer with a lasting reapproval warning and no way to ask again short of revoking). After approval, people using the consumer app get their Bindings on their next sign-in, exactly as for a link approved at creation. Either side can revoke with `DELETE`. After a decline or an approval, the consumer can choose a provider again.

Re-pointing an existing link to a provider that would leave it `pending_approval` is refused with `409 interface_link_approval_required`, and the current link (active or pending) is kept, so the app does not lose its Interface while waiting. To ask for approval, `DELETE` the current link and choose again: the new link is created `pending_approval` and the provider app's owner or a member can approve it. A `PUT` naming the same provider returns a `pending_approval` link unchanged and does not activate it.

Credential restrictions apply before any role: an app outside a PAT's `appIds`, or an app in another Workspace than a Workspace-bound PAT or OAuth token, is refused. An installed app's own OAuth access token (issued to the app's per-install OIDC client and bound to that app) works only for that app. Another app's routes, Runs, Sources and install plans of another app, and Workspace-level routes (lists, creating `install-plans`, and so on) return `403`. Even on its own app it passes only when both the app role and the legacy Workspace decision allow the request; it cannot uninstall (including `destroy-plan`, `DELETE /capsules/{id}` and approving or applying destroy Runs), transfer ownership, manage members or choose new connections, and it never approves another app's Interface (except as described for designated apps below). It cannot list, approve or decline pending links (`interface-links/requests`, `approve`, `decline`), not even for its own app: `403 app_access_denied`. The only exception is an app currently applied from a repository and an allowed ref the operator lists in `TAKOSUMI_ACCOUNTS_DELEGATED_APP_SOURCES` (an app such as Takos that installs apps for its user). The decision is server-side: the token's bound app must be live (not disabled or scheduled for uninstall), the token's user must currently be that app's owner (a member's token never delegates; for an app without an ownership row: the token must be bound to that app's Workspace; a Workspace-bound token must never name another Workspace), its Source (whose URL cannot be changed) and the applied revision's path must match the list, and the full ref name the runner recorded on that revision's snapshot (`resolvedRef`) must match an allowed `refs/heads/…` or `refs/tags/…` entry. The ref name requested at install (`main`, `HEAD`, and so on) is not used, because `git ls-remote` matches name suffixes and a name such as `1/head` can resolve to `refs/pull/1/head`. For an install without a ref, the runner records `HEAD` as the default branch (`refs/heads/…`). Snapshots without `resolvedRef` (fetched by commit SHA, or before it was recorded) and refs outside `refs/heads/` and `refs/tags/` (such as `refs/pull/*`) never qualify, and no client claim is used. Only the owner can change what a designated app deploys (revision plans, `rollback-plan`, the Source's `defaultRef`/`defaultPath`, InstallConfig re-adoption); for an app without an ownership row, only the Workspace owner. A designated app's token may uninstall another app its user owns (for an app without an ownership row: when its user is the Workspace owner), but never uninstalls its own app, transfers ownership or manages members, and it approves an Interface link at creation only when its user has `change_interface_link` on the provider app. It approves or declines a pending link only when its user is the provider app's owner or a member, and never for a link to its own app. A non-designated app's token may create plans for its own app but cannot approve, apply or cancel Runs (that needs a session or PAT): Runs record only the person who created them (the same person as the token's user), not the client, so cancel is refused for such tokens entirely; it also cannot change the Source's connection (`authConnectionId`), create a Workspace InstallConfig through `compatibility-check`, or name another app's InstallConfig. A designated app's token acts for its user. On an app that this delegate itself installed through `POST /api/v1/install-plans` (recorded privately on the app), the user's role there (owner or member) decides and a Workspace the token may be bound to neither widens nor narrows that decision; every other app (the user's other apps, apps installed through another delegate) keeps the token's Workspace restriction and the Workspace decision as before. Workspace-level routes still need the Workspace decision within the bound Workspace. `POST /api/v1/install-plans` installs into the user's own namespace and the new app is owned by the user; before the app exists, that install attempt can be read, answered and advanced by its creator's token of the same delegate app only. Operator-registered static clients (tokens not bound to an app) are unchanged. Shared-account compositions that require current membership (`requireCurrentMembership`) also need both the app role and the Workspace decision.

Workspace-level routes (lists, Workspace settings, Workspace creation, unowned preflight Sources, Workspace connections) keep the legacy Workspace decision as compatibility surfaces until Phase 9. Lists (`/workspaces/{id}/capsules`, `runs`, `activity`, `current-state-versions`, `backups`, `usage`, `installed-apps`, `interface-materialization-failures`, `/dashboard/overview`, `/sources?workspaceId=`) omit rows of apps with an ownership row that the caller cannot view, and actions on such apps go through the per-app decision. The app's owner and active members can view it (after an uninstall completes, the owner and members on the retained ownership row still can); an owned app outside a PAT's `appIds` is not shown. `/workspaces/{id}/usage` likewise omits the usage and cost of apps the caller cannot view; a payer's own usage is `GET /api/v1/usage`.

The cursor-paged lists (`capsules`, `current-state-versions`, `runs`, `backups`, `usage`, `/dashboard/overview`, `/sources?workspaceId=`) select only visible rows in the store query (memory, Postgres, D1). However many hidden rows come first, pages fill with visible rows and paging reaches the end. `nextCursor` is the store's cursor for a visible row; ids and timestamps of hidden rows never appear in it. A row belongs to these apps: a Run to its Capsule (an older apply row without one: its plan's Capsule), else to its Source's apps; a Source to its owner app, or, while ownerless, to every live app built from it; a backup to its Capsule, or, when it names none, to every live app; a usage event to its Capsule, else to its Run's apps. A usage event whose Run is gone is hidden while the Workspace has an app with an ownership row. A row is hidden when any app it belongs to is hidden. A target without the ownership schema (before D1 v77 / Postgres v123) does not filter. A host that wires an ownership store but does not provide these filtered reads answers these lists with `503` instead of an unfiltered list.

Activity is attributed to apps by its Capsule target, Capsule ids in metadata (every `memberCapsuleIds` entry of a run group), an Interface's owner app (`ownerId`), a binding's Capsule subject (`subjectId`) and the provider app of the Interface a binding or token names, its Source (the apps built from it, or its owner app), and, when nothing else names an app, its Run (`runId`, a Run target, `metadata.runId`/`planRunId`/`applyRunId`). A backup that names no app is Workspace-wide and belongs to every live app. While the Workspace has apps with an ownership row, events whose app cannot be determined (a missing Run or Interface, a Capsule id this Workspace does not have, a lookup past the cap, no attribution) are omitted even when another reference resolves; `workspace` and `connection` events and events known to belong to no app (a Run or Source no app uses, a removed Source) keep the Workspace decision. `/dashboard/bootstrap?includeNotifications=true` is built from the caller's apps instead (see the next section). Reads: the Workspace's Capsule list and one batch ownership read first; with no owned app (every app on v75) nothing more is read. Otherwise Run, Source and Interface reads are deduplicated, run in parallel and capped at 50 per request. Workspace bulk actions (Workspace backup, Interface materialization retries) require the Workspace decision and, in addition, that the action is allowed on every app in the Workspace that has an ownership row. The bulk `plan-update` and `drift-check` are retired and answer `410` `run_group_retired` before any Workspace is read.

**During the rollout.** An app whose ownership row is not usable yet is decided by the legacy Workspace rule for that request: when the composition has no ownership store, when the schema predates D1 v77 / Postgres v123, or when the backfill has not written the app's owner yet. From the moment an ownership row exists, that app is decided per app only. Each fallback is reported as the id-free structured log `app_authorization_workspace_fallback` (`reason` is `ownership_store_unavailable`, `ownership_schema_unavailable` or `capsule_not_backfilled`), aggregated per isolate at most once every five minutes. Each decision reads the ownership row once, and the role resolution reads it again when a row exists. The ownership store's existing schema check is reused; on a pre-v77 D1 its "no schema" result is trusted for 60 seconds, so decisions do not probe on every request.

### App reads without a Workspace

These routes replace the Workspace-addressed reads. They never read Workspace membership: an app-addressed route uses the per-app decision above (`view` for reads, `update` for a retry), and an account route covers exactly the apps the caller owns or is a member of. Credential limits still apply first: a PAT's `appIds` narrows the apps, an installed app's own OAuth token covers only its own app (and keeps the per-app decision's other limits), and a legacy Workspace-scoped PAT without `appIds` cannot use an account route (`403 app_access_denied`). The Workspace-addressed routes remain as compatibility surfaces.

| Method | Path | Permission and result |
| --- | --- | --- |
| GET | `/api/v1/install-plans?open=1` | Account credential (session, or a PAT without `workspaceId`/`appIds`). The caller's own open install attempts and unfinished non-attempt installs in every internal namespace, newest first, at most 20, as `{ installPlans: [...] }` (same shape as the Workspace route). Attempts are their creator's work: an app member does not see the owner's attempts. `open=1` (or `true`) is required |
| GET | `/api/v1/install-plans?open=1&includeFailed=1[&cursor=…]` | Explicit account recovery read. Includes the caller's failed pre-Capsule installs alongside open attempts. Returns at most 20 per page as `{ installPlans, includeFailed: true, nextCursor? }`; echo the opaque `nextCursor` to continue. The list is read-only; a failed row's `userAction` tells the caller to restart after checking the current plan. Invalid cursors are rejected. |
| GET | `/api/v1/activity?cursor&limit` | Activity of the apps the caller owns or is a member of, newest first (`limit` 1–100, default 50), as `{ events, nextCursor? }` |
| GET | `/api/v1/capsules/{capsuleId}/activity?cursor&limit` | `view` on the app. That app's Activity in the same shape |
| GET | `/api/v1/capsules/{capsuleId}/backups?cursor&limit` | `view`. Backups taken of this app (`capsuleId` recorded on the backup), newest first. Workspace-wide backups name no app and are not listed |
| GET | `/api/v1/capsules/{capsuleId}/interface-materialization-failures?limit` | `view`. The app's value-free dead-lettered Interface materializations (`limit` 1–100), as `{ failures }` |
| POST | `/api/v1/capsules/{capsuleId}/interface-materialization-failures/{intentId}/retries` | `update`. Same body and digest/state CAS as the Workspace route; a failure of another app is `404` |
| GET | `/api/v1/sources?capsuleId=` | `view`. The Source the app is built from, as `{ sources }` (an ownerless pre-claim Source also needs `view` on every app built from it). Cannot be combined with `workspaceId` |
| GET | `/api/v1/capsule-configs?capsuleId=` | `view`. The app's current InstallConfig, as `{ installConfigs }`. Cannot be combined with `workspaceId` |
| GET | `/api/v1/provider-connections` | Account credential. The caller's own Provider Connections (Source git connections excluded) and release-owned bindable operator connections, as `{ providerConnections }`. `projection=release-owned` returns only the release-owned ones (no durable read) |
| GET | `/api/v1/provider-connections?capsuleId=&projection=release-owned` | `view`. The release-owned bindable connections for that app. The app's connection choices are `GET /api/v1/connections?capsuleId=&projection=labels` |
| GET | `/api/v1/ui-surfaces?cursor&limit&capsuleId` | Launcher UI surfaces (`interface.ui.surface` v1, `Resolved`) of the apps in scope that are `active` or `stale`, as `{ interfaces, nextCursor? }`. The caller's exact current Principal Binding with `ui.open` is still required. Pages walk the apps in id order (`limit` 1–50 apps, default 20); `capsuleId` narrows to one app. An installed app's own token covers its own app; an operator-designated delegate app's token (Takos) covers its user's apps under the per-app decision, decided only for the apps a page returns (a page decides at most four times `limit` apps and then continues with `nextCursor`). `incomplete: true` means the caller manages more apps than one account read enumerates (2000) |

Activity events are stored per internal partition (the frozen namespace each app records into). A page is read from the partitions of the apps in scope (at most 96 per request) and filtered event by event with the attribution rule above. An event is shown only when every app it belongs to is in scope, so an Interface link event never reveals the other side to someone who cannot view that app. Events whose app cannot be determined and events that belong to no app (`workspace` and `connection` events, a Run or Source no app uses) are not shown. One request scans at most four store pages and spends one shared budget of 50 Run, Source and Interface reads across all of them; it stops before an event it could not afford to attribute, so the next page continues there instead of dropping it. A page can therefore hold fewer than `limit` events, even none, and still carry `nextCursor`. The next page continues after the last row the request examined, on the `(createdAt, id)` keyset; that row can be one the caller cannot see, so the cursor is sealed: AES-256-GCM over the keyset under a key derived with HKDF-SHA256 from the secret-store passphrase (`TAKOSUMI_SECRET_STORE_PASSPHRASE`, else `TAKOSUMI_SECRET_STORE_KEY`; label `takosumi/activity-cursor/v1`), with the version prefix `ac1.`. The sealed keyset is padded to a fixed size, and the cursor is bound to the read (`/api/v1/activity` or one app's Activity) and to the caller's account. Clients only echo it back. Any other cursor returns `400` (an unsealed keyset including one issued before sealing, a tampered token, or one issued for another read, another account, or another passphrase), and the client starts again from the newest page; rotating the passphrase invalidates outstanding cursors. Only on a server without a passphrase of at least 32 bytes, a request that passes a sealed cursor, or a page that would need a `nextCursor`, is `503`; a page that holds everything still reads. One request reads at most 96 internal partitions; when the caller's apps span more, or the caller manages more apps than one account read enumerates (2000), the response carries `incomplete: true`. Apps reach the account Activity while their owner and members can list them, so an uninstalled app's history is read through `GET /api/v1/capsules/{capsuleId}/activity` by its retained owner and members.

The Interface API (`/api/v1/interfaces…`) also works without a Workspace:

- An installed app's own OAuth token (bound to its app, with or without a Workspace) is a runtime principal. Without a Workspace it calls `GET /api/v1/interfaces` with no `workspaceId` (`permission` is still required; `capsuleId` narrows to one provider app; a `workspaceId` is `400`). The result holds only Interfaces with the token's exact current Principal Binding for that permission, paged by `limit` and `cursor` with `nextCursor`, and a Binding counts only as evidence of the token's own app: it was materialized from an active Interface link of that app, or it sits on an Interface that app owns. (The app's pairwise subject is visible to providers it calls, and anyone who may write Bindings in some partition, including another tenant of a shared legacy partition, can bind any subject there, so a manual Binding on an Interface the app does not own is not evidence.) `GET /api/v1/interfaces/{id}`, its `bindings` and `POST /api/v1/interfaces/{id}/token` apply the same rule: an Interface without acceptable evidence is `404`, and runtime principals never mutate. A runtime principal without a Workspace that is not bound to an app is refused. A token issued this way is minted for the Interface's own partition. A Workspace-bound runtime token keeps its Workspace fence.
- An account session or PAT without a Workspace restriction may list one app's Interfaces with `GET /api/v1/interfaces?capsuleId=` (`view` on the app; only that app's Capsule-owned Interfaces). `workspaceId` and `capsuleId` cannot be combined, and a request with neither is `400`.
- On the bundled Accounts host (self-host), a Capsule-owned Interface addressed by id is decided per app for an account caller without a Workspace restriction once the app has an ownership row (`view` to read, `change_settings` to change Interfaces and Bindings); an app without an ownership row keeps the Workspace decision, and Workspace-owned Interfaces keep it as well. A PAT with `appIds` reaches only its apps' Interfaces and never holds Workspace authority there.
- On both the self-host and the platform Worker, every change to a Capsule-owned Interface by an account caller is decided per app once the app has an ownership row, also with a Workspace-bound credential (which must still name the Interface's own partition): `POST /api/v1/interfaces` with a Capsule `ownerRef`, `PATCH`, `DELETE` and `/status` need `change_settings`; Binding create and revoke need `change_interface_link`. The Interface link routes served by Core (`GET …/interface-links/{key}/candidates`, `PUT` and `DELETE …/interface-links/{key}`, which the self-host answers before Accounts) decide like the Accounts link routes: `view` / `change_interface_link` on the consumer app for every account caller, the provider app may revoke a link that points at it, and a new link is approved at creation only when the caller also has `change_interface_link` on the provider app (otherwise `pending_approval`); that provider check is repeated inside the pre-write fence, so a caller who loses the provider app in between creates a `pending_approval` link (a re-point keeps the current link). On both hosts the candidates, and the provider `PUT` accepts, leave out a `private` Interface whose app the caller cannot `view`, and for a PAT with `appIds` every provider outside those apps; selecting one is `412`, like a provider that is not available. Workspace membership alone no longer changes another person's app, so a co-tenant of a shared legacy partition cannot create, repoint, retire, bind or link an app's Interface. A PAT with `appIds` never holds Workspace authority and reaches only its apps (on the platform Worker from the introspected `app_ids`), also when it issues an Interface token: only for a Capsule-owned Interface of one of its apps. Reads with a Workspace-bound credential, Workspace-owned Interfaces, apps without an ownership row and service principals keep the Workspace decision.
- Each Capsule-owned Interface and each Binding on one records `metadata.createdUnder`, the authority it was written under: `app` (an owner or member), `operator` (the host's deploy-control authority, including a host service token, and the legacy Output migration) or `workspace` (Workspace membership only, for an app that had no ownership row then). It names a kind of authority, never an account. Only materialized records and records written under `app` or `operator` are the app's own: an app-bound runtime token's Workspace-free evidence on an Interface the app owns needs both the Interface and the Binding to be its own, so an Interface or Binding a co-tenant wrote before the app had an ownership row, or a manual record from before writes were recorded, is never its evidence. `GET /api/v1/interfaces?capsuleId=…&needsReview=true` (`view`) lists the app's Interfaces that wait for the owner's review because the Interface or one of its current Bindings is not the app's own; the owner deletes them or recreates them as the app.
- On the platform Worker, a shared-account (Hosted) session's `capsuleId` listing is decided through the same shared-auth control dispatch the dashboard uses. Account callers still need a Workspace for id-addressed Interface routes until platform extension authorization moves to apps, except a PAT on the shared sign-in profile.
- On the platform Worker with the shared sign-in profile, a PAT (where the operator enabled API keys) and an installed app's own OAuth token may call `GET /api/v1/interfaces`, `GET /api/v1/interfaces/{id}`, `GET …/bindings` and `POST …/token`, and nothing else of the Interface API. The PAT names the app that owns the Interface with `?capsuleId=` on each of them (`view` on that app; the token route also needs `write`; no `capsuleId` is `400`, a `workspaceId` is `403`). The app's token names neither a Workspace nor itself and follows the runtime principal rule above, also when a Workspace is recorded on it. See [Shared account authentication](https://github.com/takos-inc/takosumi/blob/main/docs/operations/shared-account-authentication.md#interface-api-callers).

Platform extension routes are decided by account and app as well:

- A route that declares `appContext` (`query-required` or `query-optional`) may be called with `?capsuleId=` naming one app. The platform checks the caller's live role on that app (owner or member) and the handler receives `x-takosumi-platform-capsule-id` and `x-takosumi-platform-app-role` (`capsuleId` and `appRole` on the typed context). Only account sessions and personal access tokens get a role. A PAT with `appIds` may name only those apps, and a Workspace-bound credential reaches only apps in its Workspace. A credential bound to one app (an installed app's own token, a delegate app's token, an Interface OAuth token, a Run credential) may name only its own app and gets no role. A PAT gets a role only with the core scope Accounts' per-app decision requires: `read` to read, `write` for any method other than GET, HEAD and OPTIONS (`admin` covers both); extension-only scopes never confer one. Operator service tokens and OAuth tokens not bound to an app cannot name an app. A shared-account (Hosted) session must also pass the same shared-auth app view the dashboard uses.
- For account sessions and unrestricted personal access tokens the authenticated account is forwarded as `x-takosumi-platform-account-id` (`accountId` on the typed context). PATs with `appIds`, Workspace-bound PATs, OAuth tokens (whose subject may be pairwise), Interface, Run and operator credentials carry none.
- `workspaceContext` and `x-takosumi-platform-workspace-id` remain, until stage 9B, only as the compatibility selector Hosted uses for its billing tenant. A session or a PAT without a Workspace binding may name with `?workspaceId=` only a Workspace its account owns, and the forwarded role is `owner`; for these credentials Workspace membership no longer qualifies. A Workspace-bound PAT or OAuth token still names only its own Workspace, with the member role its introspection reports. The decision is made in-process and never calls the legacy `/api/v1/workspaces/{id}` routes. A PAT with `appIds`, or without a `read` (or `admin`) scope, cannot name a Workspace (as the Accounts route decided before). A shared-account (Hosted) session keeps the shared-auth decision. Every use that receives a Workspace is still recorded as `legacy_workspace_route`.

`GET /api/v1/dashboard/bootstrap` no longer includes the Workspace inventory unless `includeWorkspaces=true` is passed. With `includeNotifications=true` the feed is the newest page of `GET /api/v1/activity` (at most 60 events) under the bootstrap's optional-projection deadline; each entry carries the compact event, `capsuleId` when the event names its app, and `workspaceHandle` set to the event's internal partition id for compatibility. A host without the app-ownership read ports, or a legacy Workspace-scoped credential, still gets the Workspace feed.

### Account views

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/v1/views/workspaces.v1` | Read the account Workspace inventory projection |

### Legacy Workspace routes {#legacy-workspace-routes}

Workspace is being replaced by per-app ownership and removed in stages. These uses are deprecated:

- `/api/v1/workspaces/*`, `/api/v1/projects/*`, `/api/v1/views/workspaces.v1`
- connections, sources, capsule-configs, provider-connections and dashboard selected by `?workspaceId=`, and connection create, connection OAuth start and Source create selected by a `workspaceId` body field
- `/api/v1/dashboard/bootstrap` with `includeWorkspaces=true` (the Workspace inventory is no longer returned by default)
- `/api/v1/account/shared-workspaces*`, `/api/v1/billing*` (responses are not marked), `/api/v1/interfaces*` when a Workspace is selected (by `?workspaceId=`, the `x-takosumi-platform-workspace-id` header, a `workspaceId` body field, or implicitly by a Workspace-bound credential), platform extension routes that receive a Workspace, `workspace_id` on `/oauth/authorize`, and personal access tokens created with `workspace_id`

Their responses carry `Deprecation: @1793145600` (RFC 9745) and `Link: <…>; rel="deprecation"` pointing here, plus a `rel="successor-version"` link when a replacement route exists today and is a concrete URI (templated replacements such as `/api/v1/capsules/{capsuleId}/runs` are listed in the table below, never sent as a link), and `Sunset` (RFC 8594) once the operator schedules removal (`TAKOSUMI_LEGACY_WORKSPACE_SUNSET`). Status and body are unchanged. Clients may identify themselves with `Takosumi-Client: <name>/<version>`. The server records each authenticated use as the structured log `legacy_workspace_route`, and each compatibility `takosumi.workspace_id` claim placed in an ID token, userinfo or introspection response (and each use of a personal access token bound only to a Workspace, whether introspected or presented directly) as `legacy_workspace_claim_emitted`. Neither contains an account, Workspace or token id; the only identifier is the registered OAuth client id, which identifies an app integration or installation, not a person.

| Deprecated | Replacement |
| --- | --- |
| `GET /api/v1/workspaces`, `GET /api/v1/workspaces/{workspaceId}/capsules`, `GET /api/v1/workspaces/{workspaceId}/installed-apps`, `GET /api/v1/views/workspaces.v1` | `GET /api/v1/apps` |
| `POST /api/v1/workspaces/{workspaceId}/install-plans` | `POST /api/v1/install-plans` |
| `GET /api/v1/workspaces/{workspaceId}/members` | `GET /api/v1/capsules/{capsuleId}/members` |
| `GET /api/v1/workspaces/{workspaceId}/runs` | `GET /api/v1/capsules/{capsuleId}/runs` |
| `GET /api/v1/workspaces/{workspaceId}/usage`, `GET /api/v1/workspaces/{workspaceId}/billing` | `GET /api/v1/usage` |
| `POST /api/v1/workspaces/{workspaceId}/source-ref-resolutions/stable-semver` | `POST /api/v1/source-ref-resolutions` |
| `POST /api/v1/workspaces/{workspaceId}/backups` | `POST /api/v1/capsules/{capsuleId}/backups` |
| `POST /api/v1/workspaces/{workspaceId}/plan-update` / `drift-check` (retired, `410` `run_group_retired`) | `POST /api/v1/capsules/{capsuleId}/plan` / `drift-check` |
| `/api/v1/connections` selected by `workspaceId` | `/api/v1/connections` without `workspaceId` (personal connections) |

Replacements for the remaining routes are added as their APIs land.

Behaviour that changes during the migration:

- An installed app's own OAuth token without a Workspace uses only Interfaces it has evidence for: a Binding materialized from an active Interface link of that app, or a Binding on an Interface the app owns. It no longer reaches Workspace-owned Interfaces, or another app's Interfaces that someone bound to the app's subject by hand; connect those with an Interface link instead. Naming a `workspaceId` on its discovery is `400`.
- Changes to a Capsule-owned Interface (create, update, retire, status, Binding create and revoke) and to the app's Interface links need the app's owner or a member, even with a Workspace-bound credential. A Workspace member outside the app can still read it with a Workspace credential and manages Workspace-owned Interfaces as before.
- Interfaces and Bindings written for an app before it had an ownership row, by someone who was only a Workspace member, are not the app's evidence once the row exists; `GET /api/v1/interfaces?capsuleId=…&needsReview=true` lists them (and legacy manual records) for the owner to delete or recreate.

### Workspaces

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/v1/workspaces` | List caller Workspaces |
| POST | `/api/v1/workspaces` | Create a Workspace |
| GET | `/api/v1/workspaces/{workspaceId}` | Read a Workspace |
| PATCH | `/api/v1/workspaces/{workspaceId}` | Update a Workspace |
| DELETE | `/api/v1/workspaces/{workspaceId}` | Delete an empty Workspace as its owner; never destroys cloud resources. Returns 409 while Capsules, Sources, in-flight Runs, usage evidence, or retained backups remain |
| GET | `/api/v1/workspaces/{workspaceId}/members` | List Workspace members |
| POST | `/api/v1/workspaces/{workspaceId}/members` | Add a Workspace member |
| PATCH | `/api/v1/workspaces/{workspaceId}/members/{subject}` | Change a Workspace member role |
| DELETE | `/api/v1/workspaces/{workspaceId}/members/{subject}` | Remove a Workspace member |
| GET | `/api/v1/workspaces/{workspaceId}/installed-apps` | Read value-free installed-app summaries for store matching |
| GET | `/api/v1/workspaces/{workspaceId}/ui-surfaces` | List authorized Workspace UI surface Interfaces |
| GET | `/api/v1/workspaces/{workspaceId}/activity` | List Workspace Activity |
| GET | `/api/v1/workspaces/{workspaceId}/interface-materialization-failures` | List Interface materialization failures, which contain no secret values |
| POST | `/api/v1/workspaces/{workspaceId}/interface-materialization-failures/{intentId}/retries` | Retry one exact Interface materialization failure |
| GET | `/api/v1/workspaces/{workspaceId}/usage` | List Workspace usage |
| GET | `/api/v1/workspaces/{workspaceId}/billing` | Read the owner's account billing state for this Workspace |
| GET | `/api/v1/workspaces/{workspaceId}/backups` | List Workspace partial control exports |
| POST | `/api/v1/workspaces/{workspaceId}/backups` | Create a Workspace partial control export |
| POST | `/api/v1/workspaces/{workspaceId}/plan-update` | Retired: answers `410` `run_group_retired` |
| POST | `/api/v1/workspaces/{workspaceId}/drift-check` | Retired: answers `410` `run_group_retired` |

Each member list row carries the membership fields plus `displayName` when the
account has one. `email` is returned only when the caller is an active owner or
admin of that Workspace, and never for an address the identity provider marked
unverified. Members and viewers do not receive other members' email addresses.
Add, role change, and remove responses carry neither field.

`GET /api/v1/workspaces/{workspaceId}/installed-apps` has no query parameters. With
Workspace read access, it returns `{ installedApps: [...], complete: boolean }`, excluding destroyed apps.
Each row has `capsuleId`, `name`, optional `displayName` (`{ja,en}`) and `iconUrl`, a light
Capsule-derived `state`, and `installedFrom: {url,path,matchable?}`. The display URL contains no
credentials, query, or fragment; `path` is the executable module's repository-relative directory.
When removing a query or other content prevents exact comparison, the row includes
`matchable: false` and is excluded from installed-app matching. Its app ID and summary are
still returned. Never-applied apps do not match. If one app's config or source cannot be read,
that row is omitted while the others remain. `complete: false` means that discovery could not
finish, for example after a bulk config read failure or the bounded Source page limit.
Returned matches remain useful; an unmatched listing cannot be assumed uninstalled.
Matching ignores ref but preserves query as part
of executable source identity. The store uses normalized Git URL and module to show the installed
count, Open, and Install another. Installing another copy creates an independent app with separate
data and settings.

### Projects and Capsules

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/v1/workspaces/{workspaceId}/projects` | List Workspace Projects |
| POST | `/api/v1/workspaces/{workspaceId}/projects` | Create a Project |
| GET | `/api/v1/projects/{projectId}` | Read a Project |
| GET | `/api/v1/workspaces/{workspaceId}/capsules` | List Workspace Capsules |
| GET | `/api/v1/capsules/{capsuleId}` | Read a Capsule |
| GET | `/api/v1/capsules/{capsuleId}/install-config-re-adoption-context?revisionPlanId={id}` | Read re-adoption inputs bound to an existing target revision |
| GET | `/api/v1/capsules/{capsuleId}/install-config-re-adoption-context?target=current` | Read the active owner's protected input descriptors for the applied revision |
| POST | `/api/v1/capsules/{capsuleId}/install-config-re-adoptions` | Re-adopt a Capsule to the latest InstallConfig in its repository, conditional on its current binding |
| PATCH | `/api/v1/capsules/{capsuleId}` | Update a Capsule |
| DELETE | `/api/v1/capsules/{capsuleId}` | Schedule deletion of an applied Capsule after a grace period; `?immediate=true` creates a destroy Plan only, which still needs review and Apply |
| POST | `/api/v1/capsules/{capsuleId}/uninstall` | Schedule a two-stage uninstall: keep resources and data through the grace period, then export and destroy |
| POST | `/api/v1/capsules/{capsuleId}/uninstall-review` | Read the current owner-only deletion and execution-cost review without changing the app |
| POST | `/api/v1/capsules/{capsuleId}/cancel-uninstall` | Cancel a scheduled uninstall during its grace period |
| POST | `/api/v1/capsules/{capsuleId}/cancel-uninstall-reservation` | Cancel the specified uninstall reservation |
| GET | `/api/v1/capsules/{capsuleId}/app` | Read the server-computed installed-app view: state, primary action, problems, screens, version and uninstall terms |
| GET | `/api/v1/capsules/{capsuleId}/runs` | List the Capsule's Runs newest first with a keyset cursor |
| GET | `/api/v1/capsules/{capsuleId}/outputs` | Read the Capsule's current public Output projection |
| GET | `/api/v1/capsules/{capsuleId}/current-resource-inventory` | Read the Capsule's current recorded OpenTofu resource inventory |
| GET | `/api/v1/capsules/{capsuleId}/usage-summary` | Read the Capsule's showback usage aggregate |
| GET | `/api/v1/capsules/{capsuleId}/state-versions` | List Capsule StateVersions |
| GET | `/api/v1/capsules/{capsuleId}/provider-bindings` | Read Capsule ProviderBinding selections |
| GET | `/api/v1/workspaces/{workspaceId}/current-state-versions` | List current StateVersions for Workspace Capsules |
| GET | `/api/v1/capsule-configs` | List Capsule creation configs visible to the caller (`capsuleId=` returns the app's own; see App reads without a Workspace) |
| GET | `/api/v1/capsule-configs/{capsuleConfigId}` | Read a Capsule creation config |
| POST | `/api/v1/capsules/{capsuleId}/plan` | Create a Capsule plan Run |
| POST | `/api/v1/capsules/{capsuleId}/plan-review` | Read the exact Plan execution offer for an applied app on a registered customer destination without creating a Run |
| POST | `/api/v1/capsules/{capsuleId}/configuration-plans` | Adopt a new desired configuration and provider binding in one step, and return an OpenTofu Plan for review only |
| POST | `/api/v1/capsules/{capsuleId}/destroy-plan` | Create a Capsule destroy plan Run |
| POST | `/api/v1/capsules/{capsuleId}/drift-check` | Create a Capsule drift check Run |
| GET | `/api/v1/capsules/{capsuleId}/backups` | List backups taken of the app |
| POST | `/api/v1/capsules/{capsuleId}/backups` | Create a Capsule Backup |

To retry an initial install, include `requireInitialState: true` in the body of
`POST /api/v1/capsules/{capsuleId}/plan`. The server checks that the app has
generation 0 and no current StateVersion before preparation and when saving
the Plan. If the condition no longer holds, it returns `409` without creating
a Plan Run.

For an applied app using a currently registered customer-owned execution
destination, `POST /api/v1/capsules/{capsuleId}/plan-review` accepts exactly the
empty JSON object `{}` used by the ordinary Plan request. It requires the
current owner's account session and returns a no-store execution offer without
starting a Run. The matching review ID can be sent on one `POST /plan` with the
same body. A changed owner, destination, registration, connection or app state
invalidates the review; the ordinary Plan still performs its own authorization.

Before offering a metered retry, the web client requests a review with
`POST /api/v1/capsules/{capsuleId}/retry-initial-plan-review`. It uses the same
`compatibilityReportId` and `Idempotency-Key` as the intended retry. This read
cannot start or resume a Run. It returns the execution offer, a null offer for
an unmetered destination, or the previously accepted Plan ID. The owner can approve the
displayed destination by sending the matching
`X-Takosumi-Execution-Approval` header with the retry. Changed terms require a
new review.

To recover an initial install retry whose response was lost, send the reviewed
`compatibilityReportId` and an `Idempotency-Key` to the Accounts route
`POST /api/v1/capsules/{capsuleId}/retry-initial-plan`. The same caller, app,
key and report recover the saved Plan. Reusing the key with a different report
returns 409. The server checks both the initial state and current report
before preparing and when saving a new Plan. A control service without this
operation returns 501. Apply requires a separate explicit action.

`GET /api/v1/capsules/{capsuleId}/install-config-re-adoption-context?revisionPlanId={id}`
requires `change_settings` and the existing designated-delegate owner check.
It accepts one exact, nonempty `revisionPlanId` of at most 256 characters. Its
read-only `installConfigReAdoptionContext` binds the existing revision's exact
snapshot/module/ref/commit and current config/state, and returns the existing
opaque `authorityGuard`, base InstallConfig ID and declared non-secret
`source.kind=user` inputs. It creates no Run, scan or preview InstallConfig.
Each `currentValue` is `present` (with a safe `value`), `unset` or `unavailable`.
Never submit `unavailable` as an empty value or unset, or confirm a context with
`blockedReason`. The POST's `reviewedUserVariables` is a complete replacement:
include optional values explicitly to keep them. A changed target or current
authority returns 409 and requires rereading.

When updating an existing app, `revision_protected_input_required` ends
preparation before the OpenTofu Plan. Read the context using that
`revisionPlanId`. To replace values on the running version, request
`target=current` as the current app owner. This follows the applied Plan even
after an update that reused an older configuration. The server returns
`moduleSecretInputs` as labels and field names only. When
`moduleSecretInputRequired` is true the owner must supply the full set.

Send the same locator in the re-adoption POST body, either `revisionPlanId`
or `target` set to `current`. A fresh idempotency key identifies each
change. Use `moduleSecretValues` for the complete replacement set and keep
those values out of `reviewedUserVariables`. A retry of the same submission
must repeat the original values. A conflicting retry returns 409. The
server resolves the matching compatibility report from the approved
revision or the applied Plan and preserves the app's execution destination.
The response never returns the stored values. Review a new Plan for the
saved snapshot before applying changes.

Normally a Capsule can rebind only when `runtimeSafety` is `safe` or no decisive
Run exists. A narrow recovery exception applies when provider Apply succeeded and
committed the current `StateVersion` and `Output` before a terminal `post_apply`
lifecycle action failed. The GET `authorityGuard` internally binds a value-free
proof combining the decisive failed ApplyRun, StateVersion, and Output IDs with
each full-row digest, generation, and domain-separated evidence digest. The same
proof is sealed into the immutable derived target's private receipt and is never
exposed in public Capsule, InstallConfig, or HTTP responses.

Under this exception, every store re-verifies inside the same pointer/epoch CAS
that the latest decisive candidate is that exact failed create/update Apply,
along with the exact Run / StateVersion / Output rows, whole current/target
InstallConfig JSON, whole Capsule JSON, and absence of any `queued` or `running`
Plan or Apply (computed/reviewable Plans are superseded by epoch advancement).
Receipt/row drift, uncertain provider outcome, persisted partial state with
`providerApplySucceeded=false`, destroy/restore, or any newer safety candidate
returns 409. Success updates only `installConfigId`, `updatedAt`, and
`epoch + 1`, preserving `status=error`, state/output pointers, generation, and
`runtimeSafety=unknown` without dispatching a Plan or provider call. Old Plans
are rejected under the new epoch; only a fresh Plan reading the target
InstallConfig and its successful Apply return the Capsule to `active` / `safe`.

`AppView.latestRun.revisionPlanId` is a value-free locator only when the current
failed revision Plan has one exact saved coordinator link, not authorization or
re-adoption authority. It differs from the existing pre-Plan preparation/stall
`progress.revisionPlanId`. Re-adoption removes the stale hint; the existing Run
`origin.kind=revision/ref` supports normal revision retry. Until the app applies
its saved repository settings, `version.savedReAdoption` identifies the ref and
commit of the reviewed snapshot. The revision coordinator uses that exact
snapshot when the requested ref matches, even if the branch has moved.
Review and Apply use the ordinary Plan.

For a removed app, `version.reinstall` carries the Git URL, exact commit,
source subtree and relative module path when the retained history can identify
the last applied version. It prefills a new install review. The former
connections and inputs are not carried forward.

`GET /api/v1/capsules/{capsuleId}/app` returns one view of an installed app.
The control plane computes `state` and `primaryAction` from the Capsule, this
Capsule's newest plan/apply Run, the revision and install coordinators, its
ProviderConnections and its screen materialization ledger. It does not rely on
a window of Workspace-wide Runs.

- `state`: `installing` / `installed` / `updating` / `needs_attention` /
  `stopped` / `uninstall_scheduled` / `uninstalling` / `uninstalled`
- `viewerRole`: the authorized browser session's `owner` or `member` role on
  this app. `null` covers Workspace-only access, destroyed apps and other
  credentials. Older servers omit this field. Each action checks authorization when requested.
- `primaryAction`: `open` / `view_resources` / `review` / `retry` /
  `retry_screen` / `fix_connection` / `fix_interface_link` / `continue_install` /
  `cancel_uninstall` / `uninstall_now` / `reinstall` / `none` (`review_interface_link` is a problem card's own action and never the `primaryAction`)
- `problems[].code` follows the priority in `CAPSULE_APP_PROBLEM_CODES`.
  The codes are `connection_unavailable`, `uninstall_failed`, `uninstall_blocked`,
  `policy_blocked`, `run_failed`, `capsule_error`, `install_incomplete`,
  `interface_link_unavailable`, `screen_unavailable`, `interface_link_degraded`,
  `interface_link_unset`, `drift_detected`, `interface_link_approval_pending`,
  `uninstall_scheduled` and `oidc_issuer_mismatch`.

The first error takes precedence over warnings such as `interface_link_degraded`,
`interface_link_unset` and `uninstall_scheduled`. A provider app shows an
incoming `interface_link_approval_pending` request as `info`. It has its own
`review_interface_link` action and never decides the primary action.

On deployments with an explicitly configured app sign-in issuer, a confirmed
`oidc_issuer_mismatch` means that a live, applied app's managed login
registration still points to a different issuer. When this is the primary
error, the view reports `needs_attention` with primary action `none`.
The authorized Home summary includes `signInIssue: "issuer_changed"` in
that case. The tile leads to the explanation while the app page retains
the already authorized screens. A failed registration read adds `identity`
to `incomplete` and does not establish a mismatch. Neither response adds a
client ID, issuer URL, account identity or credential. Viewing this notice
does not edit the registration, change owners or start a Run.

For an owner, `uninstall.undispatchedDestroyRunId` identifies a failed
destroy attempt that the server verified stopped before provider dispatch.
This is only a hint for disconnecting the app from Takosumi. Earlier changes
may have reached the provider. It never permits another cloud operation.
The dashboard sends the ID as `expectedUndispatchedDestroyRunId` alongside
the reviewed state version, generation, configuration and update time to
`POST /api/v1/capsules/{id}/force-remove`. The service checks ownership,
the exact latest attempt, the original approved plan and the absence of
an active apply again. Keep the app if any check fails. Successful removal
retires access and links, preserves the stored state and run history and
does not confirm that cloud resources or charges ended.

The view also lists every launchable screen (`screens`), the adopted version and
the newest snapshot of the same ref (`version.current`, `version.latest`,
`updateAvailable`, `stale`, `autoUpdate`; see
[After a failed update](#after-a-failed-update)), in-progress work (`progress`), the
newest Run (`latestRun`) and the uninstall terms (`uninstall.mode`, the
`graceDays` that apply before anything is scheduled, and
`scheduled.deleteAfter` once scheduled). `links.uses` lists outgoing links and
`links.usedBy` lists incoming links. `links.offerUnavailable: true` means that other
apps cannot use the features this app offers yet, for example because nothing proves
that the offered address belongs to the app. The app's own screens still work.
`uninstall.impact.usedBy` identifies consumers
affected by removal. Removing a provider leaves consumer apps in place and never
selects a replacement automatically. The view carries no secret, no Output value
and no Interface input other than a screen's checked launch URL. Parts that a
supporting read could not load are named in `incomplete`.
When a screen declares native phone apps in `document.clients`, only what passes
the checks appears in `screens[].clients`: `preferred`; `ios` with `verified`,
`trustedClientId`, `target`, `name`, `appStoreId`, `bundleId`, `open`,
`universalLink` and `storeUrl`; `android` with `verified`, `trustedClientId`,
`target`, `name`, `package`, `open`, `appLink` and `storeUrl`. `verified` is true
only when the declared bundle id or package and the link templates match a native
app the operator trusts (`TAKOSUMI_ACCOUNTS_TRUSTED_NATIVE_CLIENTS`); `name` and
`appStoreId` then come from that registration. `target` is where the links really
go (`package`, `scheme`, `host`). Consumers never open an unverified app
automatically: they show `target` and ask first, and label an unverified app
without `name` neutrally (such as "Unverified app"), never with the screen's
`title`. `preferred` is `"native"` only when at least one OS has a verified app
and the declaration does not say `"web"`, and `"web"` otherwise; `"native"`
applies only to a verified app. Links are the templates with `{origin}` and
`{url}` already filled in from that screen's URL, and `storeUrl` is used only when it is
tied to the declared id; otherwise it is built from `appStoreId` or `package`. How to declare them is
in [Show your app on the home screen](../getting-started/home-launcher.md#declare-your-phone-app).
`progress.revisionPreparing` is true only while an install or revision
coordinator has not yet created its Plan Run (an install attempt only for a
never-applied app, and not once it has stalled). `progress.installPlanId` names
the install attempt that created the app; `continue_install` advances it with
`POST /api/v1/install-plans/{installPlanId}/reconcile`. Attempts written before
management authority was persisted can never advance and are not named. While
the attempt waits for its creator's input, `progress.installPlanAwaitingInput`
is `viewer` (the caller started it) or `other`, and reconciling does not
advance it. Before a revision coordinator creates its Plan Run,
`progress.revisionPlanId` is returned to the caller who started it. Once
preparation stalls, all app viewers receive the ID. A caller with app update
permission can continue the same coordinator with
`POST /api/v1/revision-plans/{revisionPlanId}/reconcile`. A revision
coordinator counts only while the state generation and InstallConfig it
started from are still the Capsule's current ones; after another change was
applied, or a settings change rebound the Capsule (which keeps the
generation), its reconcile can only fail, so it is neither preparing nor
named. Any Workspace member
may reconcile these; the Plan Run they create records the coordinator itself
(`git-install-plan:<id>` / `git-revision-plan:<id>`) as its actor, not the
member who advanced it. While a revision coordinator for the same Capsule is
still preparing its Plan (the same rule as `progress.revisionPreparing`: no Plan
Run yet, not stalled, management authority recorded, based on the current
generation and InstallConfig), another `POST /api/v1/capsules/{capsuleId}/revision-plans` is
refused with 409 (`details.reason: "revision_in_progress"`,
`details.revisionPlanId`); an exact Idempotency-Key replay is still answered.
Configuration changes (`configuration-plans`) and configuration re-adoption
(`install-config-re-adoptions`) are refused with 409
(`details.reason: "capsule_install_config_rebind_busy"`) under that same rule
only.
An uninstall record counts only while the Capsule is `uninstalled`, or while it
is `error` after a provider-reached teardown failure and its newest Run is still
a removal. A recorded `blockedReason` yields `uninstall_blocked` in either
phase. `cancel_uninstall`, `uninstall.mode` and `scheduled.cancellable` follow
the cancel and schedule commands' own admission rules.

`GET /api/v1/capsules/{capsuleId}/runs` pages newest first with `limit`
(default 50, at most 100) and `cursor`; repeat `type` to filter by Run type.
Provide one `planRunId` to list only Apply Runs that reference that plan,
including failed attempts. This filter can be combined with `type`.

### Interface links

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET | `/api/v1/capsules/{capsuleId}/interface-links/{requirementKey}/candidates` | Read matching providers and the current link generation |
| PUT | `/api/v1/capsules/{capsuleId}/interface-links/{requirementKey}` | Select a provider with generation CAS |
| DELETE | `/api/v1/capsules/{capsuleId}/interface-links/{requirementKey}` | Unlink as a consumer or provider manager |
| GET | `/api/v1/capsules/{capsuleId}/interface-links/requests` | Read links waiting for this (provider) app's approval |
| POST | `/api/v1/capsules/{capsuleId}/interface-links/{linkId}/approve` | Approve a pending link as the provider's owner or member (generation CAS) |
| POST | `/api/v1/capsules/{capsuleId}/interface-links/{linkId}/decline` | Decline a pending link as the provider's owner or member (generation CAS) |

The candidate response is `{ candidates: [{interfaceId,providerCapsuleId,providerCapsuleName,interfaceName}], generation }`.
`generation` is the latest record for this consumer and requirement key, or 0 when none
exists. PUT takes `{ interfaceId, expectedGeneration }`; DELETE takes `{ expectedGeneration }`.
Candidates are `Resolved` Interfaces owned by another Capsule in the same Workspace.
Workspace-owned and operator-owned Interfaces are not link providers.
Both return `{ link: InterfaceLink }` on success. Selecting a provider needs no Plan. It
prepares the new provider's Binding before revoking the old provider's Binding.

An InterfaceLink records the consumer Capsule and requirement key, exact type/version,
requested and approved permissions, selected provider Interface and Capsule, `state`,
`selection`, and `generation`. `state` is `pending_approval|active|declined|revoked`;
`selection` is `explicit|auto_single`. Uninstalling a provider does not rewrite the choice
or state: the app read computes its health. Only active links authorize runtime use.
Interface values and credentials do not enter OpenTofu. An absent link does not prevent
OIDC sign-in; it creates no Binding for that link.

The pending list `GET .../interface-links/requests` requires `change_interface_link` on the provider app and returns
`{ requests: [{ linkId, generation, consumerApp: { capsuleId, name, displayName?, iconUrl? }, requirementKey,
providerInterfaceId, interfaceType, interfaceVersion, requestedPermissions, requestedByDisplayName?, createdAt }] }`,
which is value-free (names, permission names and timestamps only). `requestedByDisplayName` is the requester's display name only, never an email address or account id (it is omitted when the account has none, or when it equals or looks like an email address or account id). `approve` takes `{ expectedGeneration, approvedPermissions? }`
and `decline` takes `{ expectedGeneration }`; both require provider write access and return `{ link: InterfaceLink }`.
An approved link carries `approval.kind: "provider_approved"`; a declined link carries `declined: { declinedBy, declinedAt }`.
A link that is no longer pending or a generation mismatch is 409; a provider or consumer that is not live (including scheduled for uninstall or removed) is 412.
Activity records `interface_link.approval_requested` when a pending link is created and `interface_link.approved` / `interface_link.declined` when it is decided, with ids, permission names and type/version only.

GET requires consumer read access; PUT requires consumer write access; DELETE also permits
provider write access. Insufficient access returns 403, invalid input 400, a generation conflict 409,
and an unavailable provider 412. An approval policy port owns the decision; the current
Workspace composition approves same-Workspace links immediately.

Storage uses D1 `interface_links` (migration v76 `d1_interface_links`) and PostgreSQL
`takosumi_interface_links` (migration v122 `runtime_interfaces.links.create`). These are
additive schema changes and store no credentials. This change has not applied production
DDL or rolled out to production. Production application requires separate approval and
verification.

### Sources

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/v1/sources` | List Sources visible to the caller (`workspaceId=`, or `capsuleId=` for the app's Source) |
| POST | `/api/v1/sources` | Create a Source |
| GET | `/api/v1/sources/{sourceId}` | Read a Source |
| PATCH | `/api/v1/sources/{sourceId}` | Update Source metadata |
| DELETE | `/api/v1/sources/{sourceId}` | Retire an unreferenced Source and its owned archives, then invalidate its webhook bearer. Returns 409 while tracked, in flight, or awaiting safe cleanup |
| POST | `/api/v1/sources/{sourceId}/hook-secret/rotate` | Rotate the webhook bearer and return the new one once; the old bearer stops working immediately |
| POST | `/api/v1/sources/{sourceId}/sync` | Create a Source sync Run (observe by default; manual_plan for an explicit reviewed update) |
| GET | `/api/v1/sources/{sourceId}/snapshots` | List SourceSnapshots |
| GET | `/api/v1/sources/{sourceId}/snapshots/{sourceSnapshotId}/install-modules` | List install module directories and provider requirements scanned from one SourceSnapshot tree |

Call the public hook-secret rotation API without a body. Any nonempty body returns
`413 request_too_large` without changing the secret.

Source deletion uses archive custody when the Source is owned, retiring, or has snapshot/sync history.
It deletes archives first, then atomically removes snapshots and the Source with `source.retired`
Activity. Failed cleanup keeps the rows for retry. Only pristine unowned Sources use `source.deleted`.
| POST | `/api/v1/workspaces/{workspaceId}/source-ref-resolutions/stable-semver` | Resolve the highest public stable SemVer Git tag |
| POST | `/api/v1/sources/{sourceId}/compatibility-check` | Create a Compatibility Report |
| GET | `/api/v1/compatibility-reports/{reportId}` | Read a Compatibility Report |

Source deletion uses archive custody when the Source is owned, retiring, or has snapshot/sync history.
It deletes archives first, then atomically removes snapshots and the Source with `source.retired`
Activity. Failed cleanup keeps the rows for retry. Only pristine unowned Sources use `source.deleted`.

### Git install plans

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/v1/workspaces/{workspaceId}/install-plans` | Create or replay an idempotent Git install plan or install attempt |
| GET | `/api/v1/workspaces/{workspaceId}/install-plans` | List the caller's unfinished installs (`open=1`) |
| GET | `/api/v1/install-plans/runner-preference` | Read the signed-in account's execution settings and current offers |
| PUT | `/api/v1/install-plans/runner-preference` | Save the signed-in account's Runner choice |
| GET | `/api/v1/workspaces/{workspaceId}/install-plans/runner-preference` | Read execution settings and offers for this Workspace |
| PUT | `/api/v1/workspaces/{workspaceId}/install-plans/runner-preference` | Save the signed-in user's Runner choice in this Workspace |
| GET | `/api/v1/runner-registrations?workspaceId=…` | List the caller's registrations and host-approved options for verified existing connections |
| POST | `/api/v1/runner-registrations` | Register one approved execution destination without starting a Run |
| DELETE | `/api/v1/runner-registrations/{registrationId}` | Remove a registration with its current revision |
| GET | `/api/v1/install-plans/{installPlanId}` | Read an install plan without advancing it |
| PATCH | `/api/v1/install-plans/{installPlanId}` | Answer an install attempt that is waiting for input (generation CAS) |
| DELETE | `/api/v1/install-plans/{installPlanId}` | Discard an install attempt, or an install plan before it recorded its app |
| POST | `/api/v1/install-plans/{installPlanId}/reconcile` | Explicitly advance an install plan toward a reviewable Run |

To display the execution destination and its status, use GET on the matching
`runner-preference` path. This read returns the same settings fields as an
open listing with profiles and an empty `installPlans` array. It does not
load installation history, quote past attempts or authorize execution.
The client checks the current selection and terms again when the user acts.

On the installation page, append `?selection=current` to read only the
saved destination in that scope and its current terms. A custom image also
requires the associated standard image to pass the same checks. An absent
or unavailable choice never selects a substitute. The server accepts no
profile ID in this selector. Settings use the full list without the query.
Both reads recheck access after pricing and return `Cache-Control: no-store`.

For an account credential, add `&runnerProfiles=1` to the open install
plan listing to request `runnerProfileIds`. This settings view includes attempts
from the caller's personal namespaces. Use the Workspace route for its own
execution settings and price reviews. The ordinary account listing returns
the creator's unfinished attempts across namespaces without requesting a quote.
For a signed-in account session,
`defaultRunnerAvailable: false` means that new installs cannot use the default.
Keep the default disabled and let the user select an available profile or retry
discovery. Omission makes no assertion. The server rechecks availability on
creation, and existing receipts retain their original assignment. The optional
`runnerConnectionNames` map gives the existing connection label for an
offered account-scoped OCI profile. The optional `operatorRunnerProfileIds`
lists the connection profiles using service-provided compute. This is a
display hint only. It cannot authorize spending or change who pays.
For connections with reviewed image variants,
`runnerImages` maps each offered ID to `{standardProfileId, digest, label}`.
The standard profile references itself. Group variants by standard ID, never
by a display name. The dashboard lists the connection once and exposes the
image choice in its advanced settings. Saving a choice sends only the opaque
profile ID. A withdrawn choice requires an explicit change in settings.
Only active, available profiles are returned. Ordinary listings skip discovery. If the catalog is
unavailable, the list of attempts still works and the field is omitted.

Account > Runner settings controls new installations across devices using
the same account session identity. The legacy Workspace route keeps a
separate choice per account and Workspace. The installation screen links to
settings when a profile is unavailable. No credential or spending approval
is stored in the preference.

An account preference can select a registered destination confined to the
new app's own personal Workspace. It does not broaden the registration to
other Workspaces. The server resolves that namespace, checks ownership and
the current registration, and returns `customerExecutionRegistration` for
the selected customer-funded profile. This preview contains the profile,
preference revision, registration and connection IDs and revisions. It
grants no permission to run. A null value blocks execution until repaired.
Older servers omit the field and require the original scoped registration read.
The client rechecks the preview when the user acts and never supplies a
Workspace ID to the account install endpoint. The server verifies both the
saved preference and the original scoped grant before execution.

Runner registration uses an existing Provider Connection only when the operator
has published a compatible launch option with a pinned OCI image. A Provider
entry by itself does not imply it can start containers. POST supplies the exact
`connectionId`, `hostOptionId`, current `expectedConnectionRevision`, optional
`workspaceId`, and `acceptedCustomerComputeCost: true`. It cannot submit a URL,
image or executor ID. The server rechecks ownership, current Workspace access,
Connection verification and the host option before recording an execution
profile. Registration does not select it for an app, start a Run, or approve
that Run's expenditure. If no trusted registration port is installed, the
route returns 503 rather than inventing an available Runner.

A signed-in session requesting `open=1&runnerProfiles=1` receives
`runnerPreference: {revision, runnerProfileId}` on D1 v80 or PostgreSQL v126.
Revision zero means there is no saved choice. PUT to the matching collection's
`runner-preference` path with `{expectedRevision, runnerProfileId}`. Use
`null` to restore the service default. A successful PUT advances the revision.
HTTP 409 requires a fresh read. An unconfirmed write must be reconciled by
reading the settings before trying another change. A previous schema omits
the preference, retaining browser-local selection. Once synchronization is
available the owner can explicitly adopt an existing browser choice.

After a Runner refusal, Retry reads the current settings without creating an attempt.
A withdrawn profile keeps Install disabled. Retry can recover a saved
non-default profile from the current account or Workspace, even when browser
storage is unavailable. It shows the
profile and known compute provider before Install. The dashboard rechecks
the revision, ID and compute provider on Install and submits the explicit
ID. A changed or unavailable selection requires another review. Recovery
alone never starts an installation or selects the service default.

For a new attempt, an explicit `options.runnerProfileId` takes precedence.
If omitted, the account session uses the saved choice or the configured
default. The server resolves that choice after checking for an idempotent
retry, then pins the selected ID in the new attempt. A saved profile cannot
arm automatic Apply. The server checks the catalog
before accepting a new choice. An unavailable selected profile or missing
service default returns HTTP 400 `runner_profile_unavailable` before a new
attempt is recorded. Matching retries can still recover their original
attempt. The Run owner checks the selected profile
and provider policy at execution. Selecting a profile does not provide a
Runner URL, access to credentials or approval to spend.

The dashboard names the destination on app actions and does not repeat its price.
A person accepts Takoserver's unit prices and monthly limit in the Takoserver
contract. The review fields below still carry the current offer: the client
echoes them so the server can check that the contract, destination and remaining
limit have not changed, and the caps stay enforced. Another client must make sure
the person has accepted the destination's price before it sends an
acknowledgment. If a review changes, show the current destination and wait for
the person to act again. Never resubmit automatically.

An operator-backed first install can opt in to one combined execution
review. A ready `runnerExecutionReviews[runnerProfileId]` may offer
`totalInstallMaximumMicros: 200000`. Preparation is capped at $0.10 and Plan
plus Apply at another $0.10 (total at most $0.20, excluding app hosting). When
the person installs, the client sends the same value inside the existing
POST `executionReview` acknowledgment. The server verifies the two current
Host offers and stores their different stage price identities privately. The
POST response and subsequent exact Plan GET include
`totalInstallMaximumMicros: 200000` only for an accepted combined consent.
At the input sheet, `planExecutionPreapproved: true` means the present Plan
offer still matches that consent; the creator's explicit `PATCH` with
`continue: true` may then omit `planExecutionReview`. This starts only the
reviewable Plan. A missing marker with a ready `planExecutionReview` means
the current price needs a fresh explicit second-stage acknowledgment. A
changed quote without one returns 409 `paid_install_budget_changed` before
Capsule or Plan creation. Payment, connection and permission failures remain
blocked with their existing status codes. Older POSTs without the opt-in
retain the second review requirement. Keyed replay returns the original
consent and Plan; it cannot upgrade an older attempt. Apply and Destroy retain
their own explicit Run controls. The initial quote is a spending cap, not a
reservation guaranteeing funds at the later stage.

For a newly accepted combined consent, `executionReview.createWhenReady: true`
may request one bounded first creation for an operator-reviewed, fixed Git
commit and module. The Host must return a private create scope at the initial
POST; without it the request returns 409 `automatic_create_unavailable` and
starts no attempt. After Source sync, the ordinary input GET returns
`canCreateInBackground: true` only for the current owner session when the
snapshot commit, module, selected deployment Connection, allowed resource
types/count, and saved price still match. An explicitly chosen Connection is
eligible when it is the same approved Connection; a different or multiple
destination is not. No required or sensitive inputs, supplied variable values,
or Interface overrides may enter this continuation. By default the creator
sends the ordinary input-confirming `PATCH {continue:true,installWhenReady:true}`.
The server alone attaches the exact source snapshot and private create scope
to that Plan Run. The Run owner rechecks the actual Plan before Apply; absence
of that proof keeps the ordinary review path. A read or a previous approval
cannot add a combined budget to an older attempt.

A prepared install with no combined budget can qualify for the same checks
on its remaining work. The input sheet returns `preparedCreateReviewId`,
`canInstallInBackground: true` and a ready `planExecutionReview`. No payment
is authorized by reading the sheet. The remaining Plan and Apply are capped at
$0.10 together, excluding hosting. Show the destination and the conditions for
continuing in the background. After the creator clicks
Install, recheck the same generation, offer and selected connections.
Send `expectedGeneration`, `continue: true`, `installWhenReady: true`,
`preparedCreateReviewId` and the explicit `planExecutionReview` in one PATCH.
Include `allowInstallerMcp: true` only for the disclosed offer below.
The Host verifies the release and connection again. It does not repeat
preparation. A changed offer or a stale click grants no permission to
continue. With additional input, use ordinary Plan review. An interrupted
command is recovered by reading the same attempt, never by automatic replay.

A reviewed release may request access for the installer to invoke this app
through MCP. Show this next to Install before accepting a click. For the
initial combined POST, the trusted release configuration must mark the exact
source with `installerMcp: true`. Send `executionReview.allowInstallerMcp: true`
with `createWhenReady`. For a prepared offer, recheck `preparedInstallerMcp: true`
and the same `preparedCreateReviewId` before sending the top-level PATCH flag.
A missing or unexpected acknowledgement on a reviewed creation request fails
closed. The server checks the compiled endpoint, owner and permission against
the reviewed release. A listing, link, status read or older receipt grants no
access. External OAuth clients still require separate authorization.

For a fixed release with conditional resources, a Host can separately review
the exact count of declared blocks by type. Compatibility must match this
inventory, even for disabled options. The Run receives only the narrower
creation allowlist and maximum. An actual Plan that includes an unapproved
resource, a change or a deletion cannot apply in the background.

For an eligible new Store install the same explicit action can also set
`executionReview.completeInBackground: true`. This requires `createWhenReady`
and its combined price consent. Only a new, authenticated insert can schedule
preparation. A replay with the same key, an older approval, a link or a status
read can never schedule it. A server with this capability can finish the
zero-input handoff under the original owner's active grant without a second
browser command. The service rechecks the grant, membership, management
epoch, execution destination, current pricing, release and deployment
connection. The work stops for additional input, uncertain results or changed
authority. A successful manual intervention ends the original continuation.

While `backgroundPreparation` is `"active"` or `"unknown"`, observe this
attempt via GET only. `"active"` means the service accepted preparation and
the tab can close. `"unknown"` means the owner could not confirm the handoff
or its status. Neither status permits the client to resubmit, confirm inputs
or reconcile. After the service hands off the Plan, `backgroundInstall`
describes its progress. Otherwise use the returned user action and let the
person decide how to continue. A stopped preparation cannot authorize a new
attempt. No grants, credentials or private approval details are returned.
The hosted preparation window is twelve minutes from the initial insert,
including the handoff. The two execution limits stay unchanged. If the owner
cannot report its result, wait through the final 30-second coordinator lease
before allowing manual recovery. An interrupted command cannot be retried by
the alarm. Its recovery wake-up only clears the outstanding authorization.

An install plan created with `mode: "attempt"` is owned end to end by the
coordinator. It syncs the Source, scans modules, analyzes compatibility and
matches Provider Connections itself, and pauses in the non-terminal
`awaiting_input` phase whenever it needs the user (several module candidates,
missing connections, required settings, a name collision). A reviewed
first creation can continue through an unchanged zero-input step under
the original click. All other attempts pause before creating the Capsule. `userAction` names the single next step (`wait`,
`choose_module`, `provide_inputs`, `review_run`, `retry` or `none`); a
requirement with exactly one eligible connection is selected automatically.
Only the member who started the attempt may `PATCH` or `DELETE` it. The new
app's first owner is the person who started the install, also
when a Workspace admin who is not the Workspace's owner uses a Workspace route;
provider bindings and the Source `authConnectionId` accept only that person's
connections, and install candidates list only rows that record that person as
owner. The Workspace's other owner/admin people join the new app as members only
when its owner is the Workspace's owner; an admin's install is the admin's alone.
Claiming an ownerless Source (a reviewed preflight Source or one a prior
coordinator recorded) also requires its Git connection to be the installer's.
Before its app exists, an install in the creator's own namespace (the
Workspace-less route) is the creator's: the creator's account credential (not a
PAT with `appIds` or an installed app's own token, and not a shared-account
composition that requires current membership) reads and advances it without a
Workspace decision. An install started through a shared Workspace's route keeps
the Workspace decision, so someone who left that Workspace cannot finish it. Before the app exists only its creator answers (`PATCH`) or reconciles a plan; a Workspace owner or another admin may read it but never advance it. If
the app was committed before the plan recorded it (a lost acknowledgement), the
app decides. Workspace-less install idempotency is per account: a key also
replays a plan the account created in another personal namespace it owns
(archived ones included). `PATCH`
uses `expectedGeneration` as a CAS fence, and only the confirming
`continue: true` request carries variable values, which go straight into the
atomic initial creation and are never stored. Once a confirming request has
started creation (with or without variables) a Capsule may exist, so when the
outcome cannot be confirmed only the same values may be sent again and an
already committed Capsule is adopted first. `DELETE` first makes sure no lease
holder is working on the attempt, then abandons the never-applied Capsule it
created and records the terminal `discarded` phase; if the abandonment stops,
the attempt is left `failed` (`install_attempt_discard_incomplete`) and another
`DELETE` finishes it. It is refused once the app is applying or applied, and
for a plan that is not an attempt once it recorded its app (409
`install_plan_not_attempt`). Its dedicated Source is retired, polling and sync admission stop,
and archives and snapshot rows are removed. The same DELETE or the daily sweep resumes
an interrupted retirement.

An install plan created without `mode` (not an attempt) also checks, right
before it creates the Capsule, that no live app uses its name in the same
Workspace and environment. If one does, the plan ends `failed` with
`capsule_name_conflict` instead of retrying. When the initial Capsule creation
is refused with `failed_precondition` (`capsule_initial_authority_conflict`),
for example because an app with the same name committed after that check, the
plan does not retry either: if this plan's own deterministic Capsule already
exists (its commit acknowledgement was lost), it is adopted and the plan moves
on; a name collision ends it with `capsule_name_conflict`; anything else ends
it `failed` with code and reason `capsule_initial_authority_conflict`. An
attempt still returns to its input sheet. A plan that is not an attempt can be
discarded by the member who started it, with `DELETE` and its
`expectedGeneration`, while it has not recorded its Capsule (`syncing_source`
through `creating_capsule`, or `failed` there). The DELETE body is UTF-8 JSON
`{ expectedGeneration }`, limited to 16 KiB. An empty or whitespace-only body may
instead use the `expectedGeneration` query parameter; combining a nonblank JSON
body with the query is rejected. An oversized body returns `413 request_too_large`
without changing the plan. The discard first makes sure no
lease holder works on it, abandons a never-applied Capsule left by a lost
acknowledgement exactly as for an attempt, and records `discarded`
(`install_plan_discarded`). Such plans are also listed by `open=1`. They never
expire, and a drain settles only plans that were never claimed, so this
`DELETE` is how a stopped plan stops blocking Workspace management.

For a new app, a direct input sheet may include `canInstallInBackground: true`.
Only the creator's current, unrestricted browser session can opt in. Include
`installWhenReady: true` with the explicit `continue: true` confirmation and
`expectedGeneration`. Without a valid initial creation offer from the
combined or prepared flow, a Plan cannot automatically add resources. Omit the
flag for a preview. A read, retry, saved link or edited field cannot opt in.
Clients should treat the outcome of an interrupted request as unknown and
read the same attempt before deciding what to do.

When the Run service takes ownership, the direct response includes
`backgroundInstall`. The coordinator's `reviewable` phase and `review_run`
action point to the exact Plan. Use `backgroundInstall.stage` to display
progress.

| Stage | Next action |
| --- | --- |
| `preparing` | The Plan or its continuation is pending. The browser may close. |
| `review` | Read the changes and costs. Use the normal Run controls to approve or apply where appropriate. |
| `installing` | Follow `applyRunId`. Do not submit another Apply. |
| `complete` | The original Apply and its committed StateVersion match. Read the app for authorized launch options. |
| `failed` | Inspect this Plan or the identified Apply and offer recovery. |

By default only a verified, zero-cost initial Plan with no external resource
changes, additional grants or commands and no required approval can continue
unattended. A separate, explicitly opted-in first creation may add only the
reviewed resource types and count for the pinned deployment connection and
snapshot described above. Existing resources cannot be changed, moved, imported
or deleted under that permission. An unverified change always requires review.
For a stable Store entry, the dashboard checks the currently resolved version
tag and commit against the operator review before starting the paid attempt.
A changed tag or commit stops this click before preparation. The user can then
review the latest release through the ordinary install flow. A Store response
cannot confer creation authority or choose an executable revision.
Use `GET /api/v1/install-plans/{installPlanId}?summary=0` for status only.
This skips settings and connection enrichment. No status read advances a Run.

#### Return from execution settings before installing

Once the source has been inspected, a first install waiting for input can
keep its approved source snapshot when the installer selects the same
customer-funded execution destination again. Returning from settings only
refreshes the available choice. The Install action sends a fresh
`customerExecutionConsent` for the current preference revision with
`continue: true` and the displayed generation on the same plan.

The original preparation receipt is immutable. The installer, Workspace,
registration, connection, revisions and selected profile must still match.
A lost reply cannot replace the recorded decision. A later selection change
blocks new work on that decision. The rule does not extend paid approvals,
delegate access or the life of an expired attempt.

#### Follow a compatibility check that is already running

On a customer destination the check runs outside the HTTP request, so it
continues when the client disconnects. While it runs, install and revision
plan responses carry `compatibilityCheckStarted: true`. Keep reading the plan
or sending reconcile with a pause between requests; neither launches the check
again. An interrupted check is recorded as failed about one minute after the
interruption at the latest, and is never repeated on its own. An install then offers `canRetryInspection`. An update ends with
`diagnostic.code: "revision_compatibility_check_failed"`, and a new update can
be requested.

#### Recheck a saved source after an interrupted inspection

A signed-in installer may see `installPlan.canRetryInspection` on a failed
first install. The source was fetched successfully, the compatibility check
failed, and no app was created. To retry on the same registered customer
destination, send a single PATCH to the same plan with exactly
`expectedGeneration`, `retryInspection: true` and the current
`customerExecutionConsent`. This action uses the customer's cloud. Do not
send variables, `continue`, a different module, or a creation approval.

The server checks the original Workspace admission, installer, source,
snapshot, module, base configuration, failed Run and report, registration
and connection. If the installer selected the same destination again,
the consent must cover the current preference revision. The old generation
cannot start more work. Read the same plan after a conflict or lost response.

The accepted attempt returns to `compiling_install`. Reconcile the same ID
until it reaches its next user action. The previous report is retained and a
new inspection has its own Run ID. No Git fetch, app creation, Plan or Apply
is authorized by this request. This option is unavailable for revisions,
an expired attempt, and execution billed by the operator.

Once an attempt has created its Capsule and reached `planning` or `reviewable`,
GET and the open-attempt list normally include `reviewSummary`. Direct reads
omit it while background preparation is pending or when `summary=0` is requested. It reconstructs the
module path, app name, environment, committed Provider Binding connection IDs
and display labels, Interface choices, and setting names and set markers from
the stored InstallConfig and BindingSet. A setting `value` appears only for a
non-sensitive input in an accepted repository install UX. Generic OpenTofu
variables and sensitive settings expose only `sensitive: true` and `set`, never
their values. Historical automatic Provider Connection selection cannot be
recovered from a committed binding, so its `autoSelected` is `null`. These
reads do not advance Plan or Apply.

For `userAction.kind: "provide_inputs"`, each connection row matches the
analyzed provider source, including its registry. If runtime bindings require
an exact provider release, the coordinator excludes connections declaring an
incompatible runtime input protocol. The row carries the exact
`runtimeInputProviderVersion` and marks `incompatibleConnectionsHidden` when
it excluded any connections. A connection with no declaration remains a manual
choice and cannot establish runtime input support. Confirmation rechecks the
live candidates before creation. Recovery of an already submitted creation
keeps its frozen bindings.

For `userAction.kind: "provide_inputs"`, `interfaces` lists each `requirementKey`, exact
type/version, permissions, value-free candidates, `choice`, and `autoSelected`. No candidates
allows later. One is selected automatically only if it is not private and is not also a
candidate for another requirement. Private providers, duplicates, and several candidates
require an explicit provider or later choice. PATCH
`interfaceLinks` replaces the complete answer list with entries shaped as
`{requirementKey,choice:{kind:"interface",interfaceId}}` or
`{requirementKey,choice:{kind:"later"}}`. The selected provider ID lives in this answer,
not the manifest. Immediately after Capsule creation, it becomes a pinned InterfaceLink
and is never resolved again from the candidate set.

To confirm displayed choices, send
`observedInterfaces: [{requirementKey,candidateIds}]` together with `continue: true`.
An explicit `interfaceLinks` answer takes precedence for that requirement. The server
compares the echoed candidate IDs with the current candidate set, so a set that changed
after the sheet opened is accepted when it still matches at submission time.
Different sets return 409 `interface_candidate_unavailable`. An omitted observation uses
the captured sheet-open candidate set instead.
The response's `installPlan.implicitInterfaceKeys` identifies implicit answers stored in
`options.interfaceLinks`, including a sole-candidate auto-selection or “configure later”,
so a restarted attempt can distinguish them from explicit choices. These observations contain
IDs only, are never stored in `options`, and grant no authority.
When Control D1 has not installed the Interface link store (schema before v76),
the install sheet offers no candidates, returns `linkStoreUnavailable: true` with
guidance, and saves no selection. Choosing “configure later” proceeds without
attempting to create a link. An explicit choice of a pre-v76 candidate is refused
before Capsule creation.

Attempts carry `expiresAt` only until their Capsule exists; an attempt with a
Capsule never expires. GET and the open listing never write: an expired
attempt (`install_attempt_expired`) or one whose management epoch changed
while it waited (`workspace_management_changed`) is reported through
`invalidated` and `userAction: retry`, and cleaned up only by its creator's
`DELETE` or by a creator `PATCH` that finds it invalid (409
`install_attempt_invalid`). `awaiting_input` holds no lease and no execution
authority, so it does not block Workspace management, and neither does an
unleased attempt that expired before its Capsule existed, since it can no
longer advance; every write that advances an attempt re-checks the original
admission in the same statement.

Idempotency: the request digest covers variable names but never their values,
so reusing an Idempotency-Key with different values replays the first record
(200) instead of returning a conflict. Use a new key for new values.

### Git revision plans

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/v1/capsules/{capsuleId}/revision-plans` | Create or replay an idempotent Git revision plan |
| GET | `/api/v1/revision-plans/{revisionPlanId}` | Read a Git revision plan without advancing it |
| POST | `/api/v1/revision-plans/{revisionPlanId}/reconcile` | Advance a Git revision plan toward a reviewable Run |

When the target is the applied version itself (the same ref, path, and commit)
and that state came from a successful Apply on a Capsule that is not `error`,
there is nothing to update. A provider failure that persisted state, or a
restored or recovered state, is planned again for the same ref. Otherwise the
coordinator ends with `phase: "failed"`,
`diagnostic.code: "revision_already_current"`, and `nextAction: "none"`. For an
app pinned to a commit, asking for that commit answers without syncing the
Source; a branch or tag answers the same after a sync finds the commit
unchanged. The same commit under a different ref (pinning a branch's commit,
for example) changes what the app follows and is planned as usual. A sync of
an app-owned Source is requested for the account that created the revision,
which is also the actor of its Plan Run. Refusals that reconciling again cannot
change, such as a refusal for that account (`app_access_denied`), an inactive
Source, or an invalid ref, end as `failed` with that reason as
`diagnostic.code`. A refusal while an ownership transfer drains the app's
management is temporary and stays retryable with
`reason: "app_management_draining"`. A retryable failure returns 202 with
`diagnostic.code: "revision_plan_reconcile_retryable"`, the step
(`planCreationStage`), and the owner's error classification (`controllerCode`,
`reason`); exception text is never returned.

### Runs and StateVersions

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/v1/workspaces/{workspaceId}/runs` | List Workspace Runs |
| GET | `/api/v1/runs/{runId}` | Read a Run |
| POST | `/api/v1/runs/{runId}/approve` | Approve a Run |
| POST | `/api/v1/runs/{runId}/apply` | Apply a reviewed Run |
| POST | `/api/v1/runs/{runId}/cancel` | Cancel a Run |
| GET | `/api/v1/runs/{runId}/logs` | Read Run logs |
| GET | `/api/v1/runs/{runId}/events` | Read Run events |
| GET | `/api/v1/runs/{runId}/cost` | Read Run cost projection |
| GET | `/api/v1/run-groups/{runGroupId}` | Read a RunGroup created before the retirement, only when every member app is viewable through its own ownership row; otherwise `404`, the same as a missing group |
| POST | `/api/v1/run-groups/{runGroupId}/approve` | Retired: answers `410` `run_group_retired` |
| GET | `/api/v1/state-versions/{stateVersionId}` | Read a StateVersion projection |
| POST | `/api/v1/state-versions/{stateVersionId}/rollback-plan` | Create a StateVersion rollback plan |
| POST | `/api/v1/state-versions/{stateVersionId}/rollback-plan-if-current` | Create a recovery plan only while the selected state is current |
| POST | `/api/v1/state-versions/{stateVersionId}/rollback-plan-if-current-review` | Review the current partial state from one failed first Apply without creating a Plan |

A rollback Plan takes the saved Snapshot and module path from the selected
StateVersion. When repository settings have changed, it uses the verified
historical non-secret inputs with the app's current connections and policies.
Unverifiable inputs or incompatible runtime declarations return 409 before
dispatch. Creating the Plan still requires a separate review and Apply.
Newer unapplied repository settings continue to require their own review.

To retry a failed first Apply that saved partial state, use the Accounts
`rollback-plan-if-current` route. If that StateVersion has been replaced,
the request returns 409 without creating a Plan. Replaying the same
already-started request with its `Idempotency-Key` returns its original Plan.
A control service without this recovery condition returns 501. Use
`rollback-plan` to select a StateVersion from history.
The session-only `rollback-plan-if-current-review` route accepts no body and
requires `Idempotency-Key: install-retry:<failed Apply Run id>`. It checks the
current partial StateVersion and that Apply's persisted failure evidence before
returning `{executionReview}` or `{existingPlanRunId}` with `Cache-Control:
no-store`. An unmetered destination returns `{executionReview:null}`. A paid
review is confirmed on `rollback-plan-if-current` with the same key and
`X-Takosumi-Execution-Approval: confirm:<reviewId>`; planning still never
applies the result. State recovered by a separate recovery Run keeps its
existing manual route.

A plan Run that policy blocked or that requires approval carries
`policyReasons`: `{ code, layer, provider?, resourceType? }` items whose `code`
and `layer` come from a closed set (for example `provider_not_allowed` /
`provider`, `approval_required_change` / `action`). The prose reasons are not
returned; a reason this build does not recognize stays as `unclassified`.

A plan Run created by a version change (automatic updates included), a
rollback to an earlier StateVersion, a configuration change or a Workspace
update carries `origin` (`{ kind: "revision", ref }`,
`{ kind: "rollback", stateVersionId }`, `{ kind: "configuration" }` or
`{ kind: "update" }`), so a client retrying a failed change plans the same
change again instead of the Source's default ref.

### Credentials

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/v1/connections` | List Connections |
| POST | `/api/v1/connections` | Create a write-only credential Connection |
| POST | `/api/v1/connections/{connectionId}/test` | Verify a Connection |
| GET | `/api/v1/connections/{connectionId}/usage` | Read provider-reported usage and headroom for a Connection |
| POST | `/api/v1/connections/{connectionId}/revoke` | Revoke a Connection |
| POST | `/api/v1/connections/oauth/{helperId}/start` | Start an installed credential OAuth helper |
| GET | `/api/v1/connections/oauth/{helperId}/callback` | Complete an installed credential OAuth helper |
| POST | `/api/v1/connections/takoform-v1/login/start` | Start a Takoform v1 Direct Login session for a public HTTPS Host |
| POST | `/api/v1/connections/takoform-v1/login/poll` | Poll a Takoform v1 Direct Login session and register the verified Connection |
| GET | `/api/v1/provider-connections` | List the caller's own and release-owned bindable ProviderConnections; `capsuleId=&projection=release-owned` for one app; `workspaceId=` is the legacy list: only the caller's own connections recording that Workspace plus bindable operator connections (never other members' connections) |
| GET | `/api/v1/credential-recipes` | List optional guided Credential Recipes |

### Dashboard projections

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/v1/dashboard/bootstrap` | Read the dashboard session bootstrap projection |
| GET | `/api/v1/dashboard/overview` | Read the dashboard Workspace overview projection |

Webhook secret recovery, old-secret invalidation, and lost-response handling are described in
[Sources and Capsules](../concepts/sources.md). The equivalent service-internal route is
`POST /internal/v1/sources/{sourceId}/hook-secret/rotate`.

Capsule deletion requires Workspace owner/admin authority and a write scope
(`write` or `admin` for an API key, `capsules:write` for OAuth). By default, `DELETE /api/v1/capsules/{capsuleId}` schedules
deletion of an applied Capsule and returns `202 {capsule,graceDays}`. The operator
setting `TAKOSUMI_UNINSTALL_GRACE_DAYS` controls the grace period (7 days by
default in OSS); while it is pending, cancel it with
`POST /api/v1/capsules/{capsuleId}/cancel-uninstall`. Retrying after destruction
returns `200 {capsule,alreadyDeleted:true}`. A Capsule that has never been applied
keeps the existing immediate abandonment behavior.

To cancel only the reservation shown to the caller, send
`{"expectedUninstallId":"<reservation-id>"}` to
`POST /api/v1/capsules/{capsuleId}/cancel-uninstall-reservation`.
Read the ID from `uninstall.id` on the Capsule or `uninstall.scheduled.id`
in the app view. If the reservation changed, the API returns `409` with
`capsule_uninstall_reservation_changed` and keeps the current reservation.

To create the legacy immediate destroy Plan, explicitly call
`DELETE /api/v1/capsules/{capsuleId}?immediate=true`. It returns `202 {run}` and
creates a Plan only. Destruction still requires an owner to review and approve the
Plan, then apply that Run. `immediate=false` has the same meaning as the default;
other values return `400`. `POST .../uninstall` and `POST .../destroy-plan` remain
available.

For an applied app, you can retry an interrupted request using the same `Idempotency-Key` (1–256 bytes). A retry by the same caller for the same app reuses the saved Plan. Use a new key for a new uninstall attempt.

The Web client can name the execution destination in its one danger
dialog by first calling `POST /api/v1/capsules/{capsuleId}/uninstall-review`
with no query and `{action:"uninstall"|"remove-now",expectedStateVersionId,
expectedStateGeneration,graceDays?}`. The expected state must be applied and
current. For a scheduled deletion, include the current Host `graceDays`; for
immediate deletion, omit it and send the same `Idempotency-Key` on the review
and deletion requests. This preview is owner-session-only and read-only. It
returns `{executionReview:null}` for verified unmetered execution, a current
opaque `executionReview` for paid execution, or `{existingPlanRunId}` when the
exact immediate keyed Plan already exists. It does not resume that Plan.
Present the deletion effect and the returned execution destination in
the same danger dialog. Only after the person confirms, send the matching
`DELETE /api/v1/capsules/{capsuleId}` or
`DELETE /api/v1/capsules/{capsuleId}?immediate=true` once, with
`X-Takosumi-Execution-Approval: confirm:<reviewId>` when a paid review was
returned. The server recomputes current ownership, state, grace, runner,
funding and price. A changed or unreadable review stops without deletion;
read again and ask anew. A preview response is never permission to send an
unreviewed paid mutation. Scheduling authorizes later automatic delete-only
teardown after grace; the Web immediate-removal flow proceeds through its
policy-passed destroy Plan and Apply. Both can permanently delete provider
resources. Older servers without this preview keep their existing guarded
execution-review flow and may need a second dialog.

This changes the DELETE response contract. At release cutover, the old implicit
immediate-Plan meaning of DELETE ends; there is no implicit legacy fallback. The
existing POST uninstall and destroy-plan routes are the migration bridge. Clients
that need deletion without a grace period can add `immediate=true` before cutover.
Compatibility operation lasts only while the old artifact is in service.

`POST /api/v1/capsules/{capsuleId}/uninstall` moves an applied Capsule to
`uninstalled` and destroys nothing before `uninstall.scheduledDestroyAt`. The
grace period is the operator setting `TAKOSUMI_UNINSTALL_GRACE_DAYS` (OSS
default 7 days). During the grace period the provider resources and their data
remain, billing continues, sign-in through a Takosumi OIDC client pauses (the
client is kept, so a cancel resumes it), and every plan or apply other than teardown is
refused with `capsule_uninstalled`. `cancel-uninstall` returns the Capsule to
its previous status. Once due, the control plane attempts one Capsule-scoped
export, records the outcome (`exported`, `failed`, or `skipped`) in
`uninstall.preDestroyExport`, and then creates an ordinary destroy plan. Only a
plan whose known changes are all deletions is approved by the system and
applied; from then on the uninstall normally cannot be cancelled. A plan that
is not delete-only or not verifiable, a plan the owner cancelled, or a teardown
refused or failed before reaching the provider stops with
`uninstall.blockedReason` for the owner to cancel or delete immediately. A
teardown that fails after reaching the provider ends in `error`, like any
failed destroy.
`destroy-plan` creates an immediate destroy plan.
When saved app settings have not been applied, the destroy plan takes its
explicit module input mapping from the applied settings. If the saved history
cannot verify that mapping, the request returns `409 failed_precondition` with
`details.reason: "destroy_applied_variables_unproven"`.
When the server cannot prove that the replacement matches the applied account and settings, it returns
`409 failed_precondition` with `details.reason: "destroy_connection_recovery_unproven"`.
When the cause can be determined, `details.connectionRecoveryFailure` contains
`replacement_unverified`, `bindings_mismatch`, or `applied_evidence_unavailable`.
`bindings_mismatch` compares the complete applied binding configuration.

Create a Capsule through the Git install-plan coordinator. It pins the exact
SourceSnapshot and successful compatibility declaration, creates the complete
initial authority atomically, and returns a Plan Run for review. The public
Workspace Capsule collection is GET-only.

Creating a Git install plan requires `Idempotency-Key`. Replaying the same
normalized request in the same Workspace and actor scope returns the same
record; reusing the key for different input returns 409. Its public projection
contains only bounded references to the Source, immutable SourceSnapshot,
DB-owned InstallConfig, Capsule, and canonical Plan Run. Private variable values
supplied at creation remain only in non-public coordinator state until the
atomic initial-authority commit, are never projected, and are removed from the
coordinator immediately after that commit. Credentials, tokens, and Output
values are rejected. Reconciliation ends at the canonical Plan Run. Approval
and Apply belong to the Run service, including when it continues a confirmed
initial install. There is no install-plan Apply route.

`POST /api/v1/capsules/{capsuleId}/configuration-plans` accepts the closed
body `{variablePatch:{set,remove},providerBindings,interfaceBlueprints,expected:{authorityGuard}}`.
It patches only the private current InstallConfig, resolves value-free provider
bindings, and seals an immutable successor while preserving the existing
source, module, policy, runner, lifecycle, output, Interface, runtime, and
provenance authority. The InstallConfig pointer, ProviderBindingSet, pending
Interface intents, and execution-authority epoch are changed under one CAS;
the endpoint then creates a review-only OpenTofu Plan and never starts Apply.
For a repository-manifest Capsule, only exact manifest user-input declarations
authorize the patch. For a generic OpenTofu Capsule, the route rechecks the
stored variable-contract digest against the successful compatibility
declaration for the exact SourceSnapshot and uses only those declared
names/basic types/default markers; it never infers a latest Snapshot or
manifest.

The first completed request returns 201. If the insert-only successor or exact
authority CAS committed but its acknowledgement was lost before the canonical
Plan became durable, retry completes the remaining work and still returns
`201` with `replayed:false`. Once the canonical Plan is durable, an ordinary
identical same-key replay (including a lost Plan acknowledgement) returns `200`
with `replayed:true`, the same target, and the same durable `planRunId`; it does
not create another Plan row. Reusing the key for different input conflicts with
409. The route rejects reserved redaction sentinels, invalid variable
patches/removals, stale authority guards, destroyed/disabled Capsules, and
in-flight revision work.

Public `PATCH /api/v1/capsule-configs/{id}` and
`PUT /api/v1/capsules/{id}/provider-bindings` are retired for every row,
including unmarked legacy rows. After authenticating and authorizing the
Workspace, both return `405 Method Not Allowed` with `Allow: GET`. Configuration
Plan or the dedicated re-adoption operation is the only deployment-intent
mutation authority for an existing Capsule.

The create body selects provider connections by the exact module-local tuple
from the scan, not by a provider-source-only map:

```json
{
  "source": {
    "name": "sample-app",
    "url": "https://git.example.test/apps/sample-app.git",
    "ref": "main",
    "path": "infra"
  },
  "capsule": { "name": "sample-app", "environment": "production" },
  "options": {
    "modulePath": "deploy/selected",
    "providerBindings": [
      {
        "provider": "registry.terraform.io/tako0614/takoform",
        "moduleLocalName": "takoform",
        "connectionId": "conn_takoform"
      }
    ]
  },
  "preflight": {
    "sourceId": "src_exact",
    "sourceSnapshotId": "snap_exact",
    "compatibilityCheckRunId": "run_compatibility_exact",
    "compatibilityReportId": "report_exact",
    "installConfigId": "cfg_exact"
  }
}
```

`source.path` is the Git subtree to sync; `options.modulePath` is an
archive-relative module discovered by that snapshot's tree scan. Each
`providerBindings` `provider` / `moduleLocalName` / optional `childAlias` must
exactly match a requirement tuple for the selected module. `connectionId` is
only a reference to an existing Connection.
`preflight` pins the successful, ready compatibility declaration for that exact
SourceSnapshot and module. Dashboard and smoke installs use this create-only
coordinator; they do not create a Capsule and fill in bindings through a later
public PUT.

Creating a Git revision plan also requires `Idempotency-Key` and accepts only
`{ "ref": "<git-ref>" }`. Creation returns 201, replaying the same normalized
request under the same key returns 200, and reusing the key for different input
returns 409. It fences the existing Capsule, Source,
InstallConfig, and state generation; it does not patch the Source default ref or
path. Reconciliation creates deterministic SourceSyncRun, SourceSnapshot,
compatibility, and Plan Run evidence so a lost acknowledgement adopts the same
canonical mutation. An unconfirmed mutation returns 202 with
`nextAction: "reconcile"`; a reviewable Run returns `nextAction: "review_run"`
and stops. State rollback remains the
separate `POST /api/v1/state-versions/{stateVersionId}/rollback-plan` flow.

For this Accounts endpoint, send an `Idempotency-Key` of at most 256 bytes
to recover from an uncertain response. An authorized caller who repeats the
key for the same StateVersion receives the original Plan. If the queued
Plan's inputs have changed, the request is refused. Retain the key for that
request, and use a fresh key to start a new rollback. Approval and apply are
separate operations. Callers that omit the key retain the original
one-request creation behavior.

Creating or reconciling a revision plan does not change what the Capsule
tracks. Only a successful apply that advances `currentStateVersionId` adopts
the Plan Run's SourceSnapshot as the Capsule's tracking authority.
`GET /api/v1/capsules/{capsuleId}` exposes that non-secret derived value as
`adoptedSourceRevision: { sourceSnapshotId, ref, path, resolvedCommit }`; it is
absent before the first successful apply.

Interactive clients such as the Dashboard read Workspaces through bounded
pages. `limit` is capped at 100, `cursor` is the opaque token returned by the
previous page, and `order` is either `created_asc` or `updated_desc`. Passing
the current Workspace as `selectedWorkspaceId` pins that authorized Workspace
to the first response even when it falls outside the ordinary page;
`pinnedWorkspaceId` identifies the extra row. The ordinary page still contains
at most `limit` rows and the full response at most `limit + 1`.

```http
GET /api/v1/workspaces?limit=50&order=updated_desc&selectedWorkspaceId=ws_current
GET /api/v1/workspaces?limit=50&order=updated_desc&cursor=<opaque>
```

The response contains `workspaces`, `returned`, `limit`, `truncated`, and
optional `nextCursor` / `pinnedWorkspaceId`. Only management operations that
need an exact count request `includeTotal=true`; ordinary interactive reads
omit it so D1/Postgres complete with a `limit + 1` probe and no extra
`count(*)`. The queryless `GET /api/v1/workspaces` is also a bounded page in
`created_asc` order with a maximum of 100 rows. Clients that genuinely need all
authorized Workspaces must follow `nextCursor`.

Account-wide migration and discovery clients use the separate read-only
projection:

```http
GET /api/v1/views/workspaces.v1?limit=100&cursor=<opaque>
```

This route derives its subject only from the authenticated account session and
always requests active membership rows in `created_asc` order with archived
Workspaces included and an exact `total` counted before cursor filtering. The
default and hard maximum `limit` are 100; the only accepted query keys are
`limit` and `cursor`. A Workspace-scoped session, PAT, or OAuth credential is
rejected with 403, and the route performs no personal-Workspace bootstrap or
other writes. `GET /api/v1/workspaces` does not create or
repair a personal Workspace either; the internal personal namespace is created
only by writes that need it, such as a Workspace-less install. The response `kind` is
`takosumi.account-workspace-inventory@v1` and contains `workspaces`, `total`,
`returned`, `limit`, `truncated`, and an optional opaque `nextCursor`.

The Dashboard reads launcher Interfaces authorized with `ui.open` for the
exact Principal derived from the current account session through one
account-session API request. Optional `capsuleId` is only an owner filter and
does not influence the authorization principal. The response contains only
authorized Interfaces and never exposes InterfaceBinding records.

```http
GET /api/v1/workspaces/{workspaceId}/ui-surfaces?limit=100
GET /api/v1/workspaces/{workspaceId}/ui-surfaces?capsuleId={capsuleId}&limit=50
GET /api/v1/workspaces/{workspaceId}/ui-surfaces?cursor=<opaque>&limit=100
```

The response contains `interfaces` and an optional `nextCursor`. The read
defaults to 100 rows and clamps larger limits to 100. Authorization is resolved
with a bounded current-Principal Binding query; listing never reconciles or
writes Interface lifecycle state. Individual invocation and token issuance
still revalidate the exact Interface and Binding immediately before use.

A Run is one operation ledger entry. Its `type` is one of `source_sync`,
`compatibility_check`, `plan`, `apply`, `destroy_plan`, `destroy_apply`,
`drift_check`, `backup`, or `restore`. Plan and Apply are separate Runs, and the
Apply Run is linked to the reviewed Plan Run by `planRunId`.

A Capsule that builds from a Git checkout can declare an optional `sourceBuild`
at creation time. This is not Store metadata; it is a Capsule setting that the
user explicitly approves.

```json
{
  "sourceBuild": {
    "commands": [
      { "argv": ["bun", "install", "--frozen-lockfile"] },
      { "argv": ["bun", "run", "build"], "workingDirectory": "web" }
    ],
    "outputs": ["web/dist/index.js"]
  }
}
```

Each command is an argv array, not a shell string. `workingDirectory` and
`outputs` are limited to relative paths inside the Git checkout, and no
provider credential is passed to the build phase. When `sourceBuild` is not
set, the OpenTofu module resolves its artifact as usual from a release
artifact URL/digest, a provider, or a data source.

Public hostnames, DNS, and application endpoints belong to the ordinary
OpenTofu module and provider in the Git checkout. Takosumi neither synthesizes
nor reserves Capsule hostnames; `public_endpoint` metadata only projects an
applied Output into the UI.

A Run stores:

```text
source snapshot
OpenTofu version
provider lock digest
ProviderBinding
injected env metadata, not values
plan/apply result
state version
outputs
logs
actor
audit evidence
```

`Source.defaultRef` accepts a branch, tag, or commit. When `Source.autoSync` is
enabled, the scheduler or source webhook syncs both the Source default address
and each ref/path lane adopted by a current Capsule StateVersion. The resolved
commit is stored as a `SourceSnapshot`. An active Capsule becomes `stale`
when the new snapshot is on its adopted ref/path lane and differs from its
currently applied snapshot. Another lane never stales it or rewrites the Source
default. Ordinary update plans also select the latest snapshot on the adopted
lane. From there, a per-app plan (`POST /api/v1/capsules/{capsuleId}/plan`,
or the opt-in scheduled stale auto-plan) creates a reviewable plan, and apply
follows the normal Run approval path. Takosumi does not choose or fetch application artifacts outside
the OpenTofu module.

An explicit update review first syncs the Source, then pins the immutable
`SourceSnapshot` produced by that request into compatibility checking and the
plan. A client must not accept an older pre-existing snapshot as the result of a
new sync request. The session API supports an explicit intent:

```http
POST /api/v1/sources/{sourceId}/sync
Content-Type: application/json

{ "intent": "manual_plan" }
```

`observe` (the default) is for webhook and scheduled observation and may
evaluate Capsule auto-update when the Capsule opted in. `manual_plan` prepares
a user-reviewed plan and does not independently start another auto-update
plan/apply. Continue only after the returned SourceSyncRun is `succeeded` and
its `sourceSnapshotId` is present in the Source snapshot list.

#### After a failed update

A failed apply can change some resources before it stops. Takosumi then saves
that partial state as a StateVersion and `currentStateVersionId` names it, but
the version the app runs is still the one of the last successful apply.
`adoptedSourceRevision` and `version.current` keep naming that version. The app
view adds `version.lastChangeFailed: true` and `version.current.appliedAt`, and
`version.latest` follows the ref of the failed update, so `updateAvailable`
stays true until an update succeeds. In one app's StateVersion reads,
`applyFailed: true` marks a state saved by an apply that did not finish. It is
not a version to go back to.

## OIDC / Workload Identity

See [shared account and Workspace](./shared-account.md) for the explicitly
enabled first-party profile. Shared identity does not replace current Workspace
membership or the billing owner's authorization.

Takosumi Accounts exposes the standard issuer surface for registered OIDC
clients.

```http
GET  /.well-known/openid-configuration
GET  /oauth/jwks
GET  /oauth/authorize
POST /oauth/token
```

A standalone ServiceAccount/workload-federation API is not part of the current
public surface. Core does not expose fixed AWS, GCP, or Kubernetes federation
routes or credential kinds. A future workload-identity surface must use generic
OIDC principals, Resource Credential/Policy, or explicit Credential Recipe
pre-run actions and ship only with matching implementation and discovery.
Operator/hosted service may add Enterprise SSO, SCIM, and commercial audit export through
that generic seam.

Takosumi does not infer or register an Accounts OIDC client from Git metadata,
provider output, product identity, hostname convention, or an arbitrary provider
call. Provider runtime-binding remains read-only and has no registration
authority; the Takosumi-owned generic Accounts capability implementation owns
final Apply activation. A reviewed repository manifest may request the generic `identity.oidc`
capability only with exactly one paired `http.endpoint`. Read-only Plan requires
the exact Plan-known canonical HTTPS endpoint and pins exactly four non-secret
delivery values: `accountsUrl`, `issuerUrl`, `clientId`, and `redirectUri`.
`accountsUrl` is the origin of the Takosumi API and can differ from the issuer;
see [the manifest reference](repository-manifest.md).
Takosumi may register the Capsule-bound client idempotently only during final
Apply revalidation; no ProviderBinding, private descriptor, owner-subject
variable, provider fallback, or client secret belongs to this lane.
Already-registered Capsule clients revalidate the current Capsule,
InstallConfig, accepted repository provenance, Workspace membership, and scopes
on every use; invalid terminal bindings are revoked best-effort. Accounts tokens
and Interface invocations continue to validate both scope and Workspace.
Consumers must encrypt token material in their secret store and never place it
in OpenTofu state or Outputs.

Accounts schema updates are additive protected migrations, with separate
promotion order per storage backend. On PostgreSQL, apply migration 043
(nullable `activation_digest` and NOT VALID shape check) followed by migration
044 (validating the check) before promoting the feature Worker. On Cloudflare
D1, verify exact-v3 ledger/schema closure first and deploy the v3/v4 feature
bridge (which accepts exact legacy v3 or checksummed v4 with zero request-time
DDL), retain owner-private backup and status evidence, run the bounded
pre-ledger backfill, execute atomic v4 apply and read-only verify, and after
the observation window deploy the exact-v4-only Worker. A v3-only Worker must never
remain live after v4 commits; the feature bridge is the compatible rollback
floor.

The optional `workspace_id` selector on `GET /oauth/authorize` lets a Principal
with multiple Workspaces choose the token's authority scope. Accounts
revalidates live membership immediately before issuing the authorization code
and, for a Capsule-owned client, also verifies the Capsule's owning Workspace.
Duplicate, empty, control-character, oversized, or unauthorized values are
rejected. The resulting access token records only the verified Workspace and
role.

A static composition OIDC client may likewise request a Workspace-bound token by
supplying `workspace_id`. For this Capsule-free client, the ID token and UserInfo
responses emit `takosumi.workspace_id` and the current `takosumi.role`, and omit
`capsule_id`. UserInfo emits exactly one `workspace_memberships` entry:
`[workspace_id]`. Capsule-owned clients continue to include their verified
`capsule_id` in `takosumi`. If membership is revoked or suspended, UserInfo and
refresh are rejected fail-closed.

## Error Shape

Failures return structured errors.

```json
{
  "error": {
    "code": "capability_not_available",
    "message": "compat.example.v1 is not enabled for this endpoint",
    "requestId": "req_123"
  }
}
```

Secret values, temporary credentials, and internal adapter credentials are never
included in errors.

The exception is a failed bearer check. A missing, wrong, or expired API key returns `401`
with the body `{"error":"invalid_token"}` and a `WWW-Authenticate: Bearer error="invalid_token"`
header. OIDC and OAuth endpoints return the standard `{ error, error_description }`.

## Versioning

The current API version is `takosumi.dev/v1alpha1`.

```text
v1alpha1:
  breaking changes are allowed. Update docs and conformance together.

v1beta1:
  core shape is fixed. Upgrade and conversion guidance required.

v1:
  backward compatibility maintained. No field removals.
```

OSS / Operator / hosted-service differences are represented by capabilities, not API
version.
