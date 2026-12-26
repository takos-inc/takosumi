import { expect, test } from "bun:test";
import { D1AccountsStore } from "../../../accounts/service/src/d1-store.ts";
import { applyD1AccountsMigrationBatch, loadD1AccountsMigrationCatalog } from "../../../accounts/service/src/d1-migrations.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import {
  AUTH_PRODUCTION_CLIENTS, AUTH_PRODUCTION_ISSUER, AUTH_PRODUCTION_WORKER,
  AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY, AUTH_STAGING_CLIENTS, AUTH_STAGING_ISSUER,
} from "../../../deploy/accounts-cloudflare/src/auth-target.ts";
import {
  isHostedGrantCurrent, issueHostedFederatedAssertion, revokeHostedGrantForSession,
} from "../../../deploy/accounts-cloudflare/src/accounts-federated-assertion.ts";

test("production issuer accepts only its canonical Hosted grant and production API audience", async () => {
  const db = new SqliteFakeD1();
  for (const migration of (await loadD1AccountsMigrationCatalog()).migrations.filter((item) => item.version <= 5)) {
    await applyD1AccountsMigrationBatch(db, migration, Date.now());
  }
  const now = Date.now();
  const subject = "tsub_production_fixture", sid = `hsid_${"d".repeat(43)}`;
  const store = new D1AccountsStore(db, { schemaMode: "predeployed", sessionHashSalt: "fixture-production-session-salt" });
  await store.saveAccount({ subject, displayName: "Production Fixture", createdAt: now, updatedAt: now });
  await store.saveHostedOidcGrant({ sid, issuer: AUTH_PRODUCTION_ISSUER,
    clientId: AUTH_PRODUCTION_CLIENTS[0].clientId, subject,
    issuerSessionId: "sha256:" + "d".repeat(43), scope: "openid email offline_access",
    authTime: Math.floor(now / 1000), createdAt: now, absoluteExpiresAt: now + 60_000,
    identityGeneration: 0 });
  const stageSid = `hsid_${"e".repeat(43)}`;
  await store.saveHostedOidcGrant({ sid: stageSid, issuer: AUTH_STAGING_ISSUER,
    clientId: AUTH_STAGING_CLIENTS[0].clientId, subject,
    issuerSessionId: "sha256:" + "e".repeat(43), scope: "openid email offline_access",
    authTime: Math.floor(now / 1000), createdAt: now, absoluteExpiresAt: now + 60_000,
    identityGeneration: 0 });
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const env = {
    TAKOSUMI_ENVIRONMENT: "production", TAKOSUMI_AUTH_WORKER_NAME: AUTH_PRODUCTION_WORKER,
    TAKOSUMI_ACCOUNTS_ISSUER: AUTH_PRODUCTION_ISSUER,
    TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed", TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
    TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY: "true",
    TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY: AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY,
    TAKOSUMI_ACCOUNTS_CLIENTS: JSON.stringify(AUTH_PRODUCTION_CLIENTS.map((client) => "clientSecretEnv" in client
      ? { ...client, allowedScopes: ["email", "offline_access", "openid"], tokenEndpointAuthMethod: "client_secret_basic", enabled: true, profile: "shared-account" }
      : { ...client, tokenEndpointAuthMethod: "none", enabled: true })),
    TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS: JSON.stringify([
      { providerId: "google", protocol: "oidc", verificationProfile: "google-oidc", clientSecretEnv: "TAKOSUMI_ACCOUNTS_UPSTREAM_GOOGLE_CLIENT_SECRET", redirectUri: `${AUTH_PRODUCTION_ISSUER}/oauth/upstream/callback` },
    ]),
    TAKOSUMI_ACCOUNTS_DB: db, TAKOSUMI_ACCOUNT_SESSION_HASH_SALT: "fixture-production-session-salt",
    TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK: JSON.stringify(privateJwk), TAKOSUMI_ACCOUNTS_ES256_KEY_ID: "fixture-production-key",
  } as Parameters<typeof issueHostedFederatedAssertion>[0];
  const ref = { subject, sid }, audience = "https://api.takoserver.com";
  expect(await isHostedGrantCurrent(env, ref)).toBe(true);
  expect(await isHostedGrantCurrent(env, { subject, sid: stageSid })).toBe(false);
  const statusOnly = { ...env, TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK: undefined };
  expect(await isHostedGrantCurrent(statusOnly, ref)).toBe(true);
  expect(await issueHostedFederatedAssertion(statusOnly, { ...ref, audience })).toBeUndefined();
  const assertion = await issueHostedFederatedAssertion(env, { ...ref, audience });
  expect(typeof assertion).toBe("string");
  const parts = assertion!.split(".");
  expect(parts).toHaveLength(3);
  const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  expect(header).toEqual({ alg: "ES256", typ: "JWT", kid: "fixture-production-key" });
  expect(Object.keys(claims).sort()).toEqual(["aud", "exp", "iat", "iss", "jti", "sid", "sub"]);
  expect(claims).toMatchObject({ iss: AUTH_PRODUCTION_ISSUER, aud: audience, sub: subject, sid });
  expect(claims.exp - claims.iat).toBe(60);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey,
    Buffer.from(parts[2]!, "base64url"), new TextEncoder().encode(`${parts[0]}.${parts[1]}`))).toBe(true);
  expect(await issueHostedFederatedAssertion(env, { ...ref, audience: "https://api-staging.takoserver.com" })).toBeUndefined();
  expect(await isHostedGrantCurrent({ ...env, TAKOSUMI_ACCOUNTS_ISSUER: AUTH_STAGING_ISSUER }, ref)).toBe(false);
  expect(await revokeHostedGrantForSession(env, { subject: "tsub_other", sid })).toBe(false);
  expect(await revokeHostedGrantForSession(env, ref)).toBe(true);
  expect(await isHostedGrantCurrent(env, ref)).toBe(false);
});
