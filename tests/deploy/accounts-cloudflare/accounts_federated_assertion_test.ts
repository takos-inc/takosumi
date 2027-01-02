import { expect, test } from "bun:test";
import { D1AccountsStore } from "../../../accounts/service/src/d1-store.ts";
import { applyD1AccountsMigrationBatch, loadD1AccountsMigrationCatalog } from "../../../accounts/service/src/d1-migrations.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { AUTH_STAGING_CLIENTS, AUTH_STAGING_ISSUER, AUTH_STAGING_WORKER } from "../../../deploy/accounts-cloudflare/src/auth-target.ts";
import { isHostedGrantCurrent, isStagingAccountAllowed, issueHostedFederatedAssertion, revokeHostedGrantForSession } from "../../../deploy/accounts-cloudflare/src/accounts-federated-assertion.ts";

test("private issuer signs only a current Hosted RP grant for the fixed staging Host audience", async () => {
  const db = new SqliteFakeD1();
  for (const migration of (await loadD1AccountsMigrationCatalog()).migrations.filter((item) => item.version <= 5)) {
    await applyD1AccountsMigrationBatch(db, migration, Date.now());
  }
  const now = Date.now();
  const subject = "tsub_federated_fixture";
  const sid = `hsid_${"a".repeat(43)}`;
  const hostedClientId = AUTH_STAGING_CLIENTS[0].clientId;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const store = new D1AccountsStore(db, { schemaMode: "predeployed", sessionHashSalt: "fixture-session-salt" });
  await store.saveAccount({ subject, displayName: "Fixture", email: "fixture@example.test", createdAt: now, updatedAt: now });
  await store.saveHostedOidcGrant({ sid, issuer: AUTH_STAGING_ISSUER, clientId: hostedClientId, subject,
    issuerSessionId: "sha256:" + "a".repeat(43), scope: "openid email offline_access", authTime: Math.floor(now / 1000),
    createdAt: now, absoluteExpiresAt: now + 60_000, identityGeneration: 0 });
  const otherSid = `hsid_${"b".repeat(43)}`;
  const otherBrowser = "sha256:" + "b".repeat(43);
  await store.saveHostedOidcGrant({ sid: otherSid, issuer: AUTH_STAGING_ISSUER, clientId: hostedClientId, subject,
    issuerSessionId: otherBrowser, scope: "openid email offline_access", authTime: Math.floor(now / 1000),
    createdAt: now, absoluteExpiresAt: now + 60_000, identityGeneration: 0 });
  const env = {
    TAKOSUMI_ENVIRONMENT: "staging", TAKOSUMI_AUTH_WORKER_NAME: AUTH_STAGING_WORKER,
    TAKOSUMI_ACCOUNTS_ISSUER: AUTH_STAGING_ISSUER, TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed",
    TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed", TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY: "true",
    TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY: "takoserver.hosted.staging-test.v1",
    TAKOSUMI_ACCOUNTS_CLIENTS: JSON.stringify(AUTH_STAGING_CLIENTS.map((client) => "clientSecretEnv" in client
      ? { ...client, allowedScopes: ["openid", "email", "offline_access"], tokenEndpointAuthMethod: "client_secret_basic", enabled: true, profile: "shared-account" }
      : { ...client, tokenEndpointAuthMethod: "none", enabled: true })),
    TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS: JSON.stringify([
      { providerId: "google", protocol: "oidc", verificationProfile: "google-oidc", clientSecretEnv: "TAKOSUMI_ACCOUNTS_UPSTREAM_GOOGLE_CLIENT_SECRET", redirectUri: `${AUTH_STAGING_ISSUER}/oauth/upstream/callback` },
      { providerId: "github", protocol: "oauth2", verificationProfile: "github-oauth", clientSecretEnv: "TAKOSUMI_ACCOUNTS_UPSTREAM_GITHUB_CLIENT_SECRET", redirectUri: `${AUTH_STAGING_ISSUER}/oauth/upstream/callback` },
    ]),
    TAKOSUMI_ACCOUNTS_DB: db, TAKOSUMI_ACCOUNT_SESSION_HASH_SALT: "fixture-session-salt",
    TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK: JSON.stringify(privateJwk), TAKOSUMI_ACCOUNTS_ES256_KEY_ID: "fixture-stage-key",
  } as Parameters<typeof issueHostedFederatedAssertion>[0];
  const input = { subject, sid, audience: "https://api-staging.takoserver.com" };
  let schemaBatches = 0;
  const originalBatch = db.batch.bind(db);
  db.batch = async (statements) => {
    schemaBatches++;
    return await originalBatch(statements);
  };
  expect(await isHostedGrantCurrent(env, { subject, sid })).toBe(true);
  expect(schemaBatches).toBe(1);
  const missingLedgerEnv = { ...env, TAKOSUMI_ACCOUNTS_DB: new SqliteFakeD1() };
  expect(await isHostedGrantCurrent(missingLedgerEnv, { subject, sid })).toBe(false);
  const assertion = await issueHostedFederatedAssertion(env, input);
  expect(typeof assertion).toBe("string");
  const parts = assertion!.split(".");
  expect(parts).toHaveLength(3);
  const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  expect(header).toEqual({ alg: "ES256", typ: "JWT", kid: "fixture-stage-key" });
  expect(Object.keys(claims).sort()).toEqual(["aud", "exp", "iat", "iss", "jti", "sid", "sub"]);
  expect(claims).toMatchObject({ iss: AUTH_STAGING_ISSUER, aud: input.audience, sub: subject, sid });
  expect(claims.exp - claims.iat).toBe(60);
  expect(claims.jti).toMatch(/^[a-f0-9-]{36}$/u);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey,
    Buffer.from(parts[2]!, "base64url"), new TextEncoder().encode(`${parts[0]}.${parts[1]}`))).toBe(true);

  for (const patch of [
    { audience: "https://api.takoserver.com" }, { subject: "tsub_other" }, { sid: `hsid_${"c".repeat(43)}` },
  ]) expect(await issueHostedFederatedAssertion(env, { ...input, ...patch })).toBeUndefined();
  const closed = {
    ...env, TAKOSUMI_ACCOUNTS_PLATFORM_ACCESS: "closed",
    TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST: "fixture@example.test,second@example.test",
    TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST_REQUIRE_VERIFIED: "true",
  };
  // Before the operator closes access this grant is valid. An email string
  // alone, including an invited address, is insufficient in the closed pool.
  expect(await isHostedGrantCurrent(closed, { subject, sid })).toBe(false);
  expect(await issueHostedFederatedAssertion(closed, input)).toBeUndefined();
  expect(await isStagingAccountAllowed(closed, { subject })).toBe(false);
  const original = (await store.findAccount(subject))!;
  await store.saveAccount({ ...original, emailVerified: true, updatedAt: now + 1 });
  // The schema gate still runs. Account, session and revocation decisions
  // should each observe one current snapshot, never cached approval.
  const prepare = db.prepare.bind(db);
  let decisions = 0;
  db.prepare = (query) => {
    if (/\bfrom\s+takosumi_accounts_documents\b/iu.test(query) &&
        !query.includes("WHERE bucket = 'oidc_clients'")) decisions++;
    return prepare(query);
  };
  try {
    expect(await isHostedGrantCurrent(closed, { subject, sid })).toBe(true);
    expect(decisions).toBe(1);
    decisions = 0;
    expect(await isStagingAccountAllowed(closed, { subject })).toBe(true);
    expect(decisions).toBe(1);
  } finally {
    db.prepare = prepare;
  }
  const grant = (await store.findHostedOidcGrant(sid))!;
  const put = (bucket: string, key: string, value: unknown) => db.prepare(
    "INSERT OR REPLACE INTO takosumi_accounts_documents (bucket, key, document, updated_at) VALUES (?, ?, ?, 0)",
  ).bind(bucket, key, JSON.stringify(value)).run();
  const ref = { subject, sid };
  // Session and client revocation are row markers even when the JSON is null.
  // A pending identity merge, alias or suspension also blocks direct access.
  for (const [bucket, key, value, blocksDirect] of [
    ["hosted_oidc_revoked_sessions", grant.issuerSessionId, null, false],
    ["hosted_oidc_revoked_clients", hostedClientId, null, false],
    ["authentication_generations", subject, { generation: 1 }, false],
    ["authentication_generations", subject, { generation: false }, false],
    ["identity_merge_locks", subject, { operationId: "pending" }, true],
    ["canonical_accounts", subject, { targetSubject: "tsub_different" }, true],
  ] as const) {
    await put(bucket, key, value);
    expect(await isHostedGrantCurrent(closed, ref)).toBe(false);
    expect(await isStagingAccountAllowed(closed, { subject })).toBe(!blocksDirect);
    await db.prepare("DELETE FROM takosumi_accounts_documents WHERE bucket = ? AND key = ?").bind(bucket, key).run();
    expect(await isHostedGrantCurrent(closed, ref)).toBe(true);
  }
  const invited = (await store.findAccount(subject))!;
  for (const patch of [{ disabledAt: now }, { disabledAt: null }, { subject: "tsub_other" }]) {
    await put("accounts", subject, { ...invited, ...patch });
    expect(await isHostedGrantCurrent(closed, ref)).toBe(false);
    expect(await isStagingAccountAllowed(closed, { subject })).toBe(false);
  }
  await put("accounts", subject, invited);
  await put("identity_merge_locks", subject, { operationId: "completed" });
  await put("identity_merge_operations", "completed", { status: "active" });
  expect(await isHostedGrantCurrent(closed, ref)).toBe(true);
  expect(await isStagingAccountAllowed(closed, { subject })).toBe(true);
  for (const patch of [
    { sid: otherSid }, { subject: "tsub_other" }, { issuer: "https://other.example.test" },
    { clientId: "other" }, { issuerSessionId: "" }, { scope: "email" },
    { authTime: null }, { absoluteExpiresAt: now - 1 }, { revokedAt: now },
  ]) {
    await put("hosted_oidc_grants", sid, { ...grant, ...patch });
    expect(await isHostedGrantCurrent(closed, ref)).toBe(false);
  }
  await put("hosted_oidc_grants", sid, grant);
  expect(await isHostedGrantCurrent(closed, ref)).toBe(true);
  expect(await isStagingAccountAllowed(env, { subject })).toBe(false);
  expect(await isStagingAccountAllowed({ ...closed, TAKOSUMI_ENVIRONMENT: "production" }, { subject })).toBe(false);
  expect(await isStagingAccountAllowed({ ...closed, TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST_REQUIRE_VERIFIED: "false" }, { subject })).toBe(false);
  expect(await isStagingAccountAllowed(closed, { subject: "tsub_missing" })).toBe(false);
  expect(await isStagingAccountAllowed(closed, input)).toBe(false);
  expect(typeof await issueHostedFederatedAssertion(closed, input)).toBe("string");
  const noInvite = { ...closed, TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST: "second@example.test" };
  for (const allowed of ["", "*", "second@example.test"]) {
    const restricted = { ...closed, TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST: allowed };
    expect(await isHostedGrantCurrent(restricted, { subject, sid })).toBe(false);
    expect(await isStagingAccountAllowed(restricted, { subject })).toBe(false);
    expect(await issueHostedFederatedAssertion(restricted, input)).toBeUndefined();
  }
  expect((await store.findHostedOidcGrant(sid))?.revokedAt).toBeUndefined();
  expect(await revokeHostedGrantForSession(noInvite, { subject: "tsub_other", sid })).toBe(false);
  expect(await revokeHostedGrantForSession(noInvite, { subject, sid })).toBe(true);
  expect((await store.findHostedOidcGrant(sid))?.revokedAt).toBeDefined();
  // The sign-out ends the whole session of this browser, and no other one.
  expect(await store.isHostedOidcSessionRevoked(grant.issuerSessionId)).toBe(true);
  expect(await store.isHostedOidcSessionRevoked(otherBrowser)).toBe(false);
  expect(await isHostedGrantCurrent(closed, { subject, sid: otherSid })).toBe(true);
  expect(await revokeHostedGrantForSession(env, { subject: "tsub_other", sid })).toBe(false);
  expect(await revokeHostedGrantForSession(env, { subject, sid })).toBe(true);
  expect(await revokeHostedGrantForSession(env, { subject, sid })).toBe(true);
  expect(await isHostedGrantCurrent(env, { subject, sid })).toBe(false);
  expect(await isHostedGrantCurrent(env, { subject, sid: otherSid })).toBe(true);
  expect(await issueHostedFederatedAssertion(env, input)).toBeUndefined();
});
