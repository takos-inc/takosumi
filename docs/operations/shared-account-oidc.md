# Shared-Account OIDC Rollout

Operator runbook for the opt-in shared-account OIDC configuration defined in
[shared-account OIDC](../internal/shared-account-oidc.md). Live registration,
schema migrations, secret updates, and staging/production rollout remain
separate owner-authorized operations; this document does not authorize
publishing `auth.takos.jp`.

Shared-account OIDC reuses Accounts canonical identities and existing Control
Workspace/membership storage without adding a second Workspace directory,
shared session cookie, or duplicate wallet. Initial Workspace -> Takoserver
Organization bindings stay pinned with their opaque references.

## Rollout steps

1. **Snapshot baseline**: record candidate artifact, Accounts schema/ledger
   closure, existing Control bindings, backup, and forward-repair plan in
   private evidence. Treat protected data as durable; never reset the DB.
2. **Deploy v4/v5-compatible bridge (disabled)**: deploy and verify a bridge
   build with the shared profile disabled. Because exact-v4-only builds reject
   v5, this bridge becomes the post-v5 rollback floor.
3. **Apply Accounts v5 / PostgreSQL 045**: after independent protected
   migration review and explicit approval, run the owner CLI and verify exact
   closure and preserved IDs/FKs/history. Shared mode requires `predeployed`
   schema mode (zero request-time DDL).
4. **Register exact per-environment clients**: register exact issuer, client
   IDs (for example staging `https://auth-staging.takos.jp`,
   `takosumi-hosted-staging-v1`, `takoserver-console-staging-v1`), and verified
   HTTPS callbacks without wildcards or cross-environment mixing. Keep secrets,
   private JWKs, and session salts outside public repos.
5. **Validate descriptors and enable policy**: confirm
   `profile: "shared-account"`, `enabled: true`, HTTPS redirect allowlist,
   `client_secret_basic`, identity scope allowlist, and per-client
   `clientSecretEnv`. Enable `TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY=true`
   only after exact-v5 verification with stable ES256 key, pairwise secret, and
   session hash salt.
6. **Wire real owner reconciliation**: inject the Control operations facade,
   immutable billing resolver, and owner reconciler (checking membership,
   ledger, RP grant/session, external binding, and pending billing operation
   custody; never substitute no-op ACKs). Keep merge disabled when no real
   owner adapter is configured. On partial ACK after issuer session expiry,
   retry via the trusted owner activation seam within 5 minutes (shared by
   consent and the per-minute cron) or hand off to reviewed recovery.
7. **Deploy and verify**: after full CI and independent QA, deploy via the
   owning deploy lane and verify discovery/JWKS, social login, shared canonical
   `sub` across both RPs, membership, bootstrap uniqueness, refresh
   replay/revoke, same-browser dual proof, and preserved billing intent/ledger.

## Failure handling

Never log raw request bodies, tokens, or secrets. After v5 commits, roll back
only to the v4/v5 bridge with the shared feature disabled while retaining
additive metadata and audit rows. Disabled clients are durable tombstones;
re-enabling requires registering a new versioned client ID. Production route
cutover requires separate operator approval.
