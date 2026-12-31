# Dedicated shared issuer on staging

The official rehearsal issuer is `https://auth-staging.takos.jp`, served by
`takosumi-auth-staging`. This is a separate Takosumi-owned Accounts entry,
not an alias for the app Worker or a Takoserver gateway. No selector in this
runbook accepts `auth.takos.jp`, a production Worker, or a production RP.
Source capability and local tests do not prove a live issuer or launch readiness.

The entry serves identity/OIDC, the Accounts account facade and the narrow
issuer sign-in and context-confirmation portals. It does not mount the dashboard, product Core APIs,
internal runner APIs or static assets. Accounts uses the existing protected
Accounts D1. The lazy `createInProcessDeployControlSeam(env).operations()` port
uses the same physical canonical Control D1 as the existing staging app Worker.
The issuer binds only Accounts D1, Control D1 and Version metadata; it does not
receive the app's R2 buckets or execution Durable Objects. It does not create a
second Workspace, membership or billing directory. Owner billing and merge ACK
adapters remain separately configured authority; absence fails closed.

## Protected migration and activation order

Preserve the original app staging config, source and provider rollback identity.
It is a historical baseline, not a config for the dedicated issuer. Neither
database is disposable simply because its environment is staging.

1. Merge the complete reviewed issuer/Control candidate after exact-head QA and
   its portable owner gate. Publish the reviewed ordinary compatible bridge
   with the shared profile **off** using the app's owning release lane.
2. Apply and verify the additive Accounts transition using the sole Accounts
   catalog/CLI. Run Control's own reviewed migration lane separately. The
   dedicated issuer accepts only exact checksummed Accounts v5 and the current
   predeployed Control catalog. Use the current source catalog and live ledger
   readback for the exact Control head; historical version numbers in prior
   records are not an activation target. Keep request/cold-start DDL disabled.
   Publish a profile-disabled compatible bridge before any protected schema
   change and verify both schemas before enabling the dedicated issuer.
3. Create the inert dedicated Worker slot. It has no stores, secrets, issuer or
   cookies, no routes, and disabled workers.dev/previews. Existing Workers are
   never overwritten by bootstrap.
4. Independently review and activate the exact stage authority/config closure
   on that route-less slot, including stable signing material, preserved salt
   and subject secrets, and distinct downstream credentials. This does not
   attach the auth domain.
5. Independently review the topology closure, configure and read back only
   `*/1 * * * *`, then attach the exact stage domain after schema, physical
   resource and immutable Version readback. No code release changes schedules.
   Run authenticated browser/RP E2E separately; discovery or DNS/TLS alone is
   not sufficient. Production remains awaiting operator approval.
6. Before enabling real merge readiness, qualify every official product's RP
   cutover and its shared authentication boundary on the primary origin and all
   Worker/preview aliases. Legacy human credentials must not bypass account
   fences; independent operator/Run credentials keep their actual owned actor
   checks. Obtain real financial, consumer-intent and RP custody receipts under
   the original operation keys. A flag or owner-ready boolean alone does not
   establish that release/configuration/topology closure.

Shared-profile activation cannot be the first bridge artifact on a v4 database.
A v4-only source build fails closed before serving dedicated account/OIDC paths.
An additive migration can still invalidate an old strict runtime: use the
schema owner's compatibility window, not an assumed code rollback.

## Context confirmation

After both original operation-bound provider proofs, the authenticated browser
can open `/identity-merges/{operationId}/contexts`. No token or proof receipt is
placed in that URL. The page displays the server-owned plan, canonical A personal
anchor and separate retained Workspace/Organization contexts. Each original leg
must accept with its own current issuer session. The configured other provider
link performs an ordinary same-browser login rotation and resumes this exact
operation; it does not claim a new password or MFA event. Final consent is
available only after both context acceptances and under the target session.

The default source composition has a real local Control adapter but no real
financial/consumer/RP adapters. Final consent therefore remains unavailable
before reservation. A pending result is not success; the page reports completion
only when the Accounts API returns `active`. The initial supported case requires
two existing unshared personal contexts. See the [private reconciliation
contract](../internal/control-identity-reconciliation.md) for preserved IDs,
inventory refusals and reviewed recovery.

## Private target and credential custody

The owning entry is `bun run deploy -- <surface>`. The surfaces are:

- `takosumi-auth-staging-bootstrap`: creates the inert slot only.
- `takosumi-auth-staging-authority`: config/registration/secret activation with
  independent review. On a route-less slot the domain stays disabled; on an
  already served issuer the reviewed change replaces its authority in place,
  keeps the domain and retry schedule, and is read back publicly. It must keep
  the signing key, pairwise and subject secrets and session salt: every Version
  records their digest, and a served change refuses a different one. A
  predecessor from before that digest can be replaced once with an unchanged
  signing key id, and keeping its other identity secrets is an explicit review
  obligation of that change. The served public key set (key id and previous
  public keys) is kept the same way. Replacing the signing key or session salt
  of a served issuer is a separate reviewed mode of this surface; see
  [Rotating an exposed signing key or session salt](#rotating-an-exposed-signing-key-or-session-salt).
- `takosumi-auth-staging-code`: subsequent code bytes with unchanged authority
  digest, physical stores, registered clients, secret custody and topology.
- `takosumi-auth-staging-topology`: the exact dedicated domain attachment.
- `takosumi-accounts-d1-schema-staging`: guarded delegation to the existing
  Accounts migration CLI; it is not a second DDL writer.

`--contract` describes obligations without reading credentials or mutating a
provider. For the four Worker/domain surfaces, `plan` and `apply` accept exact
`--target` and `--canonical-config` paths. `apply` also takes `--confirm`; all
authority/topology steps require `--reviewer`, and code/authority take
`--secrets`. Only the authority surface accepts the rotation arguments
`--rotate-identity`, `--previous-secrets`, `--confirm-rotation`,
`--acknowledge-session-invalidation` and `--retire-previous-key`. Unknown
arguments, source overrides and environment overrides are refused. All input files are absolute physical single-link files, mode 0600,
outside Git repositories. Keep them in operator-private mode-0700 custody;
do not commit realized IDs, credentials, config or release evidence.

When the served secret values cannot be retrieved from their sealed custody,
the authority surface also has `adopt-plan` and `adopt-apply`. They read the
currently serving issuer Version, inherit each unchanged secret binding from
that exact immutable UUID through the Worker Version API, and never use the
provider's `latest` upload as an implicit source. The four identity secrets
must already be present. Only the Hosted RP client secret may be supplied as a
new stage-only value with `--new-secrets`; coordinate that value with the RP
before a login journey. The plan names every removed binding and carries a
digest of the served binding metadata. Delegated app sources, password mode,
workspace/app ownership switches and request diagnostics are kept exactly as
served even when absent from the projected template; an attempted override of
one of those values is refused. R2, execution DO bindings and the obsolete
integration-console client secret are the only allowed removals. A reviewed
confirmation and independent reviewer are required to apply. After a single
upload, any failed Version or public readback is incomplete and requires
provider history inspection, never a blind retry.

Run this mode only from a clean reviewed source whose HEAD is exactly the
remote `main` or `feature/task0150-*` branch tip, as verified by `git
ls-remote`. The legacy full-bundle path still requires merged-main ancestry.
The projected private auth config must contain the two D1 IDs proven equal to
the current platform Version and the exact current issuer key ID. Its upstream
client IDs are stage-only operator inputs. Plan and apply take
`--config`, `--canonical-config`, `--canonical-version`, `--predecessor`,
`--zone-id` and `--jwks-sha256`; `adopt-apply` adds `--confirm` and `--reviewer`.
Use `CLOUDFLARE_ACCOUNT_ID` for the existing account and the saved Wrangler
authorization. No raw Wrangler deployment is part of this mode.

If Cloudflare Access protects the staging issuer, supply its service token
through `TAKOSUMI_AUTH_STAGING_ACCESS_CLIENT_ID` and
`TAKOSUMI_AUTH_STAGING_ACCESS_CLIENT_SECRET` in the operator environment.
The release tool uses the pair for the four read-only requests to the fixed
issuer origin `https://auth-staging.takos.jp`. The probes require the expected
Worker Version, schema, discovery and JWKS, and reject redirects. With the
service token, the probes can discard a single `CF_Authorization` cookie from
Access without using it. They reject all other cookies.

The target is the closed `takosumi.auth-staging-target@v1` JSON shape defined
in `scripts/auth-staging-release.ts`. It pins the merged source, account/zone,
current canonical staging Version, exact original canonical config digest,
private secret bundle digest, expected public JWKS digest and plain variables.
The non-secret shape is tracked at `takosumi-private/auth/wrangler.staging.toml`;
the operator projects the existing staging Accounts and Control D1 IDs and
upstream OAuth client IDs into a private reviewed copy. Placeholders in Git
cannot be uploaded. Keep the issuer's existing D1 identities and signing,
subject and session secrets; an unknown value is never replaced with a guess.
Resource IDs are derived from the qualified platform config and compared with the **currently
serving** canonical staging Worker's immutable Version. Hashing two mutually
consistent caller files is not a substitute for that provider identity proof.
After the first switch, a full-bundle target may set
`canonicalStageWorker: "takosumi-auth-staging"` and pin the currently serving
issuer Version and its projected minimal config instead. That direct mode
accepts only the staging issuer, two D1 bindings and no R2/DO or product
bindings. Omitting the property retains the historical platform predecessor
proof for the first switch.

The issuer's lazy Control operations port (shared-Workspace directory and
identity reconciliation) constructs the canonical Control service, which refuses
to start in staging without a secret-store key and an Interface API guard token.
`TAKOSUMI_SECRET_STORE_PASSPHRASE` and `TAKOSUMI_DEPLOY_CONTROL_TOKEN` are therefore
required issuer secrets: random 32-byte values owned by the issuer, distinct from
every other secret. The issuer never reads or writes the platform's encrypted
secret blobs, and its in-process Interface API is not reachable over HTTP.

The Takoserver RP callback needs `GET /api/v1/account/shared-workspaces/:id/billing-organization`.
Its Workspace billing Organization follows Financial's
`takoserver.workspace-billing-organization@v1` contract. The issuer does not
create the Organization; it derives `organizationRef = "org_wb_" + the first 32
hex of SHA-256(JSON.stringify(["takoserver.workspace-billing-organization@v1",
billingAuthority, workspaceRef]))` and records that binding in Control. The RP
recomputes the same reference and creates the Organization in its own fresh
issuance. The staging target pins `TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY`
to Financial's TEST realm value `takoserver.hosted.staging-test.v1`.

The secret bundle is a JSON object containing exactly the reviewed required
binding names. Its values never appear in arguments, logs or public metadata.
Code releases reuse the exact pinned bundle rather than inheriting secrets from
an unqualified latest uploaded Version. Initial setup does not rotate existing
stage credentials. New session/identity secrets must retain their durable
custody for later releases. Private P-256 signing JWKs are imported and verified
locally before mutation; the public readback must match the expected public key
set. Downstream stage client secrets are separate random 32-byte base64url values.

The four registrations are fixed:

| Client | Exact callback |
| --- | --- |
| `takosumi-hosted-staging-v1` | `https://app-staging.takosumi.com/auth/oidc/callback` |
| `toc_takoserver_account_staging` | `https://account-staging.takoserver.com/account/callback` |
| `toc_takosumi_store_staging` | `https://store-staging.takosumi.com/account/callback` |
| `takos-workspace-staging` | `takos://oauth/callback` |

The Hosted registration remains an enabled confidential `shared-account`
client with Basic, S256 and `openid email offline_access`; its existing secret
binding is retained. The three dedicated public clients use code plus S256
PKCE with `tokenEndpointAuthMethod: none`, no client secret, and the same scopes
as their production counterparts. The old integration console callbacks are
not registered. The Server callback belongs to the Account RP; Store and
Takos each use their own callback and client ID.
The upstream Google/GitHub descriptors explicitly pin their protocol and
verification profile and `https://auth-staging.takos.jp/oauth/upstream/callback`.
Each upstream secret is an explicit, distinct `clientSecretEnv` reference in the
operator descriptor, with a bounded upstream secret-binding name. The release
secret set is derived exactly from those descriptors and the issuer/client
secrets; there are no fixed global provider credential slots or implicit fallbacks.
They require actual stage provider registration and secret custody; no production
descriptor or guessed console origin is a fallback. Optional passkeys pin the
same stage RP ID/origin and require the [bounded challenge store ports](../internal/passkey-challenge-limits.md).
The issuer and product cookies remain separate and
host-only; authenticated E2E must verify cookie attributes, current claims,
revocation, client separation and existing Workspace authority.

Schema commands are `plan`, `backup-status`, `status`, `verify`, `apply`.
The wrapper fixes environment/DB/source and forwards only canonical CLI evidence
and confirmation options. `apply` additionally requires a named independent
reviewer and `--rehearsal-digest`; the owner CLI requires private backup evidence
and exact source/catalog/target/config digests. There is no down/reset command.

## Rotating an exposed signing key or session salt

Use this when the issuer's ES256 signing key or session hash salt may have been
exposed, for example in a transcript or log. An ordinary authority release on
the served issuer refuses a different identity (`auth_staging_identity_continuity_changed`)
or a different public key set (`auth_staging_jwks_continuity_changed`). Do not
work around that by detaching the domain or the retry schedule by hand: the
rotation mode below is the only supported path.

What can rotate:

- `signing-key` (`TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK`): the new key signs every
  ID token from activation. Public JWKS keeps the previous public key for
  verification only, until a later retirement step removes it. Subjects and
  sessions do not change.
- `session-salt` (`TAKOSUMI_ACCOUNT_SESSION_HASH_SALT`): **every issuer account
  session ends at activation and every user must sign in again.** Session rows
  are found by a salted hash, so existing session cookies stop resolving. Work
  that needs the current issuer session, such as an identity merge leg, also
  needs the new sign-in. RP refresh grants (keyed by `sid`), access tokens and
  personal access tokens are not keyed by the salt. They stay valid until they expire or are revoked. The
  apply step requires `--acknowledge-session-invalidation`.
- Both in one reviewed change: `--rotate-identity signing-key,session-salt`.

The pairwise subject secret and the subject secret never rotate here
(`auth_staging_identity_rotation_subject_refused`). They derive every RP `sub`
and upstream account link, so replacing them creates a new identity rather than
rotating one.

### Preconditions

1. The served Version records `TAKOSUMI_AUTH_IDENTITY_CONTINUITY_DIGEST`. A
   predecessor from before that digest first takes an ordinary authority release
   with its current bundle (`auth_staging_identity_rotation_predecessor_unrecorded`).
2. The served Version runs the same source commit and artifact digest that the
   rotation uploads. A rotation changes identity only
   (`auth_staging_identity_only_code_changed`). First serve the merged commit
   that contains this mode through `takosumi-auth-staging-code`, using the
   served target with only `sourceCommit` changed and the served bundle.
3. The served target and the served bundle (the one the issuer runs now) are in
   private custody. The lane reads the served bundle to prove the served
   identity and to check that nothing else changes. It prints digests, never
   values.

### Prepare the new files

Keep both new files mode 0600 in private custody outside Git, like every input.

- **New bundle**: copy the served bundle and replace only the rotated values:
  a newly generated P-256 private JWK, and/or a new random 32-byte base64url
  salt. Never reuse material that appeared where the exposure happened. Every
  other value stays byte-identical
  (`auth_staging_identity_rotation_non_identity_changed`,
  `auth_staging_identity_rotation_scope_exceeded`).
- **New target**: copy the served target and edit these fields in place:
  - `secretsSha256`: the SHA-256 of the new bundle file.
  - For `signing-key`: `vars.TAKOSUMI_ACCOUNTS_ES256_KEY_ID` set to a new,
    distinct key id. `vars.TAKOSUMI_ACCOUNTS_ES256_PREVIOUS_PUBLIC_JWKS` set to
    `{"keys":[...]}` containing the served public key: the
    `kty`/`crv`/`x`/`y`/`kid`/`use`/`alg` entry that
    `https://auth-staging.takos.jp/oauth/jwks` serves now, with no `d`.
    `jwksSha256` set to the digest of the new public key set (new key plus
    previous keys). `plan` refuses a mismatch with
    `auth_staging_signing_configuration_invalid`.
  - `sourceCommit`: the commit the served Version runs (precondition 2).
    `canonicalStageVersionId` and `canonicalStageConfigSha256` name the current
    canonical staging Version, as for any release.

  Change nothing else and keep the variable order. The lane recomputes the
  served authority digest from this target with only the identity fields
  substituted. Any other difference is refused
  (`auth_staging_identity_only_authority_changed`).

### Plan, review, apply

`plan` stays local. With `--rotate-identity` it also reads both bundles and
prints an `identityRotation` block. That block contains `rotate`,
`fromContinuityDigest` (served), `toContinuityDigest` (new), `signingKey`
(`fromKid`, `toKid`, the published kids and the minimum overlap), `sessions`
(`all-invalidated` or `preserved`), the plain `statement` of consequences and
the rotation `confirmation`.

```bash
bun run deploy -- takosumi-auth-staging-authority plan \
  --target /private/auth-staging/target.rotated.json \
  --canonical-config /private/auth-staging/takosumi-staging.toml \
  --rotate-identity signing-key,session-salt \
  --secrets /private/auth-staging/secrets.rotated.json \
  --previous-secrets /private/auth-staging/secrets.served.json
```

The independent reviewer checks the plan `confirmation` and the statement.
They also check that `fromContinuityDigest` equals the served Version's
`TAKOSUMI_AUTH_IDENTITY_CONTINUITY_DIGEST` binding, and they check the kids.
The rotation confirmation has the form
`rotate-identity:<scopes>:<served digest>:<new digest>`, so approving it means
approving both digests.

```bash
CLOUDFLARE_ACCOUNT_ID=<stage account id> \
bun run deploy -- takosumi-auth-staging-authority apply \
  --target /private/auth-staging/target.rotated.json \
  --canonical-config /private/auth-staging/takosumi-staging.toml \
  --rotate-identity signing-key,session-salt \
  --secrets /private/auth-staging/secrets.rotated.json \
  --previous-secrets /private/auth-staging/secrets.served.json \
  --confirm <plan confirmation> \
  --confirm-rotation 'rotate-identity:session-salt,signing-key:sha256:<served>:sha256:<new>' \
  --reviewer '<independent reviewer>' \
  --acknowledge-session-invalidation
```

For a signing-key-only rotation, use `--rotate-identity signing-key` and omit
`--acknowledge-session-invalidation`; the lane refuses that flag without a salt
rotation. For a salt-only rotation, the key id and previous public keys stay as
served.

Before the single upload, `apply` uses only read requests. It checks these
points:

- The issuer is served.
- The served Version records exactly `fromContinuityDigest`.
- The served key id is the key the new JWKS keeps as previous, and no previous
  key that was not served is added.
- The served Version runs the same source and artifact.
- Its authority digest recomputes from the new target, with the served key id,
  previous keys, public key set and served bundle digest substituted. This
  proves that every other variable, registration, resource, secret, placement
  and schedule, and the pairwise and subject secrets, are unchanged.

After the upload, the Version must record `toContinuityDigest` before
activation. Public readback must then serve the new public key set. Otherwise
the run reports `incomplete` with `auth_staging_jwks_identity_mismatch`.

Success reports `identity-rotated-served` with both digests, the session
outcome and `signingKey.retireNotBefore`. From then on the rotated target and
bundle are the served custody: ordinary code and authority releases use them,
and the exposed bundle is refused (`auth_staging_identity_continuity_changed`).
No later step needs the exposed bundle. Rotating the key and the salt in
separate runs is also valid. Each run uses the bundle being served at that
moment as `--previous-secrets`.

### Overlap and retirement

The ES256 key signs only ID tokens, which live 300 seconds for the
shared-account clients, and the issuer never verifies its own tokens. The
previous public key therefore only lets an ID token signed just before
activation still verify at its RP. An RP that caches JWKS learns the new key id
only when it refetches; keeping the previous key does not change that.

`--retire-previous-key` removes previous public keys no sooner than 15 minutes
after the serving deployment's `created_on`. A later deployment restarts that
wait, and a missing or future timestamp is refused
(`auth_staging_previous_key_overlap_unverifiable`). **For an exposed key, retire
as soon as the minimum has passed.** While the previous key is published, a
token signed with the exposed key still verifies. An RP that cached the overlap
JWKS keeps accepting it until its cache expires, and the issuer cannot shorten
that.

The retirement target is the rotated target with
`TAKOSUMI_ACCOUNTS_ES256_PREVIOUS_PUBLIC_JWKS` removed (or reduced to the keys
being kept) and `jwksSha256` recomputed. The bundle is unchanged. The kids
given must be exactly the removed ones.

```bash
bun run deploy -- takosumi-auth-staging-authority plan \
  --target /private/auth-staging/target.retired.json \
  --canonical-config /private/auth-staging/takosumi-staging.toml \
  --retire-previous-key <previous kid>
CLOUDFLARE_ACCOUNT_ID=<stage account id> \
bun run deploy -- takosumi-auth-staging-authority apply \
  --target /private/auth-staging/target.retired.json \
  --canonical-config /private/auth-staging/takosumi-staging.toml \
  --secrets /private/auth-staging/secrets.rotated.json \
  --retire-previous-key <previous kid> \
  --confirm <plan confirmation> \
  --reviewer '<independent reviewer>'
```

Retirement recomputes the served authority digest the same way and refuses any
other change. An ordinary authority release cannot drop a published previous
key (`auth_staging_jwks_continuity_changed`). Success reports
`previous-key-retired-served`.

### Failure, reversal and related custody

Every refusal above happens before the upload and leaves the served issuer
untouched. After the upload, the usual `incomplete` report applies, and nothing
is retried. Restoring the predecessor Version re-serves the exposed key or
salt, and sessions created after a salt rotation end again. After an exposure,
repair forward with another reviewed rotation instead.

The staging platform Worker `takosumi-staging` binds the same Accounts D1, but
it is a separate RP and release surface. Changing the auth Worker's key or
session salt does not automatically change any corresponding platform binding.
Coordinate its account boundary with the serving platform Version before
rotating issuer identity. The production issuer is separately served at
`auth.takos.jp` by `takosumi-auth` under ADR 0045; its rotation and custody
are outside this staging lane.

## Readback and recovery

An upload and its activation are attempted once. Before activation, immutable
Version metadata must match the exact two D1 resources,
runtime compatibility settings, exact `fetch`/`scheduled` handlers, plain
variables and secret names. The same cached per-environment retry service is
used by consent admission and the scheduled handler; absent actual owner
readiness denies consent before reservation. The configured financial owner
remains a separate required adapter, not a fabricated ACK. The trusted owner
composition supplies `retryAuthorityContextDigest`, a nonsecret SHA256 fingerprint
of its actually qualified authority/configuration. Consent also requires a
successful scheduled heartbeat in the existing Accounts checkpoint within
120 seconds, matching that context and `TAKOSUMI_VERSION_METADATA.id`. No missing
or invalid context, readiness probe, owner-ready boolean, private retry, schedule
readback or manually invented evidence may mint that heartbeat. Login and
existing pending retry/recovery remain available when admission is refused.

[Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
may take up to 15 minutes to propagate. After topology/version changes, verify
an actual matching scheduled completion before attempting merge qualification;
a five-minute proof must never be reserved based on cron configuration alone.
Serving deployment readback requires exactly one Version at 100 percent.

The issuer's directory, token and grant paths make many sequential reads of
the Accounts D1, whose primary runs in Singapore, while callers reach the
Worker in their nearest colo. Every authority and code upload therefore sends
[targeted placement](https://developers.cloudflare.com/workers/configuration/placement/)
`region = "aws:ap-southeast-1"`, and the authority digest binds it. Before
activation, the uploaded Version must report `resources.script.placement` as
`{mode: "targeted", target: [{id, region: "aws:ap-southeast-1", type: "region"}]}`
(the shape the provider returned on 2026-10-22; the field is not in the API
reference). After activation, `GET /workers/scripts/takosumi-auth-staging/settings`
must report `{mode: "targeted", target: [id]}` with that same target id. Any
other shape stops before activation, or leaves the release incomplete rather
than ready. Placement only moves the `fetch` handler, never
RPC or named entrypoints, and it is a hint for where Cloudflare runs the Worker,
not a guarantee. The Control D1 primary is in a different location, so judge
the effect by comparing whole bootstrap and grant timings before and after
under the same conditions. Because the authority digest binds placement, an
already served issuer first takes it through the reviewed authority lane; the
code lane refuses that digest change until then. Restoring a predecessor Version
from before this change also removes the placement.

Topology readback requires the exact stage domain with previews disabled,
workers.dev/previews disabled, the exact one-minute retry schedule, and no
unrelated Worker routes. Schedule APIs use the documented `{schedules:[...]}`
response. See [Cloudflare schedules](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/schedules/methods/update/).
Cloudflare's
default service-environment label `production` in its metadata is distinct from
the selected `takosumi-auth-staging` Worker and staging origin.

Public checks use `/healthz`, `/readyz`, OIDC discovery and public JWKS. They
require the serving Version header, no application cookie on those paths, exact
issuer/endpoints, the selected public keys and exact schema readiness. The
sign-in portal and authenticated product login/refresh/logout/merge E2E are
separate requirements. Merge activation additionally needs real owner ACK and
durable retry adapters; a missing adapter is never replaced by a no-op ACK.

Pre-mutation refusal leaves the target untouched. After any attempted provider
mutation, timeout or lost acknowledgement, the entry reports `incomplete`,
retains known predecessor/uploaded identities, and does not retry. Inspect
provider Version/deployment/schedule/domain history before explicit repair. An
explicit later topology invocation can adopt an already applied exact approved
cron after readback without repeating its PUT; arbitrary schedules are refused.
A provider
rollback is usable only while its schema and authority remain compatible;
otherwise retain the schema owner's boundary and repair forward. No step
deletes a Worker, destroys data, rewrites history or switches a production route.

### Capsule owner identity on shared staging

The private `CapsuleOwnerSubject.ownerSubject` entrypoint derives the same
pairwise subject as the issuer uses at sign-in. The Platform Worker derives the
public client ID as before. Only the issuer holds its own subject key. The
entrypoint checks the installer and Capsule name against Control, and validates
both registration indexes when a client already exists. It has no HTTP handler.

The Platform binding `TAKOSUMI_CAPSULE_OWNER_SUBJECT` targets only
`takosumi-auth-staging` and the named entrypoint above. Keep the binding in
the private staging configuration for code updates. A missing or invalid
response stops an owner-pinned Plan for this issuer. An old registration
retaining the Platform issuer continues to use its original identity.
After a change of subject, create and review a new Plan. Do not rewrite
existing app data, grant a different user the initial owner role, or disable
the application's owner check.

Treat a retained registration as a separate identity until its transition is
verified. The retired application URL does not offer interactive authorization.
Changing the URL on the registration or forwarding its callback cannot prove
that the same person owns an existing application account. Confirm the deployed
client, redirect, current owner, privileges and application-side account mapping
before changing a registration. Never merge accounts by email.

In the direct shared sign-in configuration, the authorized
[app overview](../reference/api.md) checks the managed registration for
applied active and stale apps. An issuer change takes the user to the app
page. Owners can open Support from the notice. Ask for the app name and
confirm the mapping privately. Never request an authorization URL, token
or password. Reinstalling or relinking a cloud account cannot establish
that mapping. If the registration lookup fails, the app view marks the identity check as incomplete.

Authorization checks the application registration against the serving issuer.
New application codes and tokens record that issuer, and the live grant checks
it again at exchange, refresh, UserInfo and introspection. Older credentials
without an issuer still require the current registration and authority.
Account for those credentials explicitly before any issuer migration.
A transient Control lookup failure denies sign-in and refresh without removing
the registration or consuming the refresh family. Retry after recovery.
Authoritative retirement still ends access.

For the initial binding addition, publish the reviewed Platform code first.
Confirm that the staging issuer serves the expected named handler on one
version at 100 percent. Pin the exact already-serving Platform entry and
dashboard digests, and add only the named service binding. Run the owning
`takosumi-platform-staging-capsule-owner-subject` surface with
`apply --config <config> --predecessor <platform-version> --issuer-version <issuer-version> --entry-digest <entry-sha256> --dashboard-digest <dashboard-sha256>`.
Verify the activated version with `takosumi-platform-staging status`.
If activation is interrupted, consult serving history before another write.
Keep the issuer handler available until all callers have been retired.
