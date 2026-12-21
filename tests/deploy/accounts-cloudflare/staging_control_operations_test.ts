import { expect, test } from "bun:test";
import { resolveCapsuleOwnerSubject } from "../../../deploy/accounts-cloudflare/src/capsule-owner-subject.ts";
import { derivePairwiseSubject } from "../../../accounts/service/src/subject.ts";
import { derivePublicOidcClientId } from "../../../deploy/shared/runtime-composition/accounts_oidc_client_registration.ts";
import { applyD1AccountsMigrationBatch, loadD1AccountsMigrationCatalog } from "../../../accounts/service/src/d1-migrations.ts";
import { CloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { authStagingControlOperations, authStagingOwnerBundle, type AuthStagingEnv } from "../../../deploy/accounts-cloudflare/src/staging-owner-bundle.ts";
import { AUTH_STAGING_CLIENTS, AUTH_STAGING_CONTROL_SECRETS, AUTH_STAGING_ISSUER, AUTH_STAGING_WORKER } from "../../../deploy/accounts-cloudflare/src/staging-target.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { ensurePersonalWorkspaceForAccount } from "../../../accounts/service/src/control-personal-workspace.ts";
import { createWorkspaceBillingBootstrapResolver } from "../../../accounts/service/src/workspace-billing-bootstrap.ts";
import { createDerivedWorkspaceBillingEnrollment, workspaceBillingOrganizationRef } from "../../../accounts/service/src/workspace-billing-organization.ts";
import { AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY } from "../../../deploy/accounts-cloudflare/src/staging-target.ts";

// The live issuer answered every shared-Workspace directory call with 503:
// its released secret set could not construct the in-process Control
// service. Build the environment from exactly the released contract.
async function issuerEnv(controlSecrets: boolean) {
  const accounts = new SqliteFakeD1();
  for (const migration of (await loadD1AccountsMigrationCatalog()).migrations) {
    if (migration.version > 5) break;
    await applyD1AccountsMigrationBatch(accounts, migration, 1_000 + migration.version);
  }
  const control = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(control);
  // A released in-place fence, as the staging Control D1 carries after its schema apply.
  const fence = await acquireControlD1MaintenanceFence(control as never, {
    sourceCommit: "c".repeat(40), manifestDigest: `sha256:${"d".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-20T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(control as never, fence, "2026-10-20T00:00:01.000Z");
  return {
    TAKOSUMI_ENVIRONMENT: "staging", TAKOSUMI_AUTH_WORKER_NAME: AUTH_STAGING_WORKER, TAKOSUMI_ACCOUNTS_ISSUER: AUTH_STAGING_ISSUER,
    TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed", TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed", TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY: "true", TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY: "takoserver.hosted.staging-test.v1",
    TAKOSUMI_ACCOUNTS_CLIENTS: JSON.stringify(AUTH_STAGING_CLIENTS.map((client) => ({ ...client, allowedScopes: ["openid", "email", "offline_access"], tokenEndpointAuthMethod: "client_secret_basic", enabled: true, profile: "shared-account" }))),
    TAKOSUMI_ACCOUNTS_DB: accounts, TAKOSUMI_CONTROL_DB: control,
    TAKOSUMI_ACCOUNT_SESSION_HASH_SALT: Buffer.alloc(32, 1).toString("base64url"),
    TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET: Buffer.alloc(32, 2).toString("base64url"),
    TAKOSUMI_ACCOUNTS_SUBJECT_SECRET: Buffer.alloc(32, 3).toString("base64url"),
    ...(controlSecrets ? Object.fromEntries(AUTH_STAGING_CONTROL_SECRETS.map((name, index) => [name, Buffer.alloc(32, 10 + index).toString("base64url")])) : {}),
    TAKOSUMI_VERSION_METADATA: { id: "control-operations-test" },
    R2_ARTIFACTS: {}, R2_SOURCE: {}, R2_STATE: {}, R2_BACKUPS: {}, COORDINATION: {}, RUN_OWNER: {}, RUNNER: {},
  };
}

test("the released issuer secret set constructs the in-process Control operations", async () => {
  const operations = await authStagingControlOperations(await issuerEnv(true) as never);
  expect(typeof operations.workspaces).toBe("object");
});

test("without the control-operation secrets the Control service refuses to start", async () => {
  await expect(authStagingControlOperations(await issuerEnv(false) as never)).rejects.toThrow("secret-store encryption key missing");
});

test("a personal Workspace resolves to its derived billing Organization through the real Control binding", async () => {
  const operations = await authStagingControlOperations(await issuerEnv(true) as never);
  const account = { subject: "acct_billing_fixture", email: "owner@example.test", displayName: "Owner" };
  const workspace = await ensurePersonalWorkspaceForAccount({ account: account as never, operations });
  const resolve = createWorkspaceBillingBootstrapResolver({
    operations, billingAuthority: AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY,
    enrollment: createDerivedWorkspaceBillingEnrollment(AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY),
  });
  const input = { workspaceId: workspace.id, canonicalAccountId: account.subject, assertCurrentGrant: async () => true };
  const first = await resolve(input);
  expect(Object.keys(first!).sort()).toEqual(["organizationId", "workspaceId", "workspaceRef"]);
  expect(first!.workspaceId).toBe(workspace.id);
  expect(first!.organizationId).toBe(await workspaceBillingOrganizationRef(AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY, first!.workspaceRef));
  // The stored binding answers the next resolution without another enrollment.
  expect(await resolve(input)).toEqual(first);
});

test("the private issuer derives the login subject only for the canonical installer and matching public client", async () => {
  const fixture = await issuerEnv(true);
  const env = {
    ...fixture,
    TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS: JSON.stringify([
      { providerId: "google", protocol: "oidc", verificationProfile: "google-oidc", clientSecretEnv: "TAKOSUMI_ACCOUNTS_UPSTREAM_GOOGLE_CLIENT_SECRET", redirectUri: `${AUTH_STAGING_ISSUER}/oauth/upstream/callback` },
      { providerId: "github", protocol: "oauth2", verificationProfile: "github-oauth", clientSecretEnv: "TAKOSUMI_ACCOUNTS_UPSTREAM_GITHUB_CLIENT_SECRET", redirectUri: `${AUTH_STAGING_ISSUER}/oauth/upstream/callback` },
    ]),
  } as unknown as AuthStagingEnv;
  const control = new CloudflareD1OpenTofuControlStore(fixture.TAKOSUMI_CONTROL_DB);
  const capsule = await control.putCapsule({
    id: "cap_example", name: "Example", slug: "example", workspaceId: "ws_example", projectId: "prj_example",
    sourceId: "source_example", installConfigId: "config_example", installingPrincipalId: "tsub_installer",
    status: "pending", environment: "staging", currentStateGeneration: 0,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  });
  const clientId = await derivePublicOidcClientId("fixture", [capsule.id]);
  const input = { capsuleId: capsule.id, capsuleName: capsule.name, clientId, installingPrincipalId: "tsub_installer", issuer: AUTH_STAGING_ISSUER };
  const expected = await derivePairwiseSubject({
    secret: fixture.TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET, takosumiSubject: "tsub_installer",
    clientId: `${capsule.name}:${capsule.id}:${clientId}`,
  });
  const denied = async (value: unknown, target = env) => {
    await expect(resolveCapsuleOwnerSubject(target, value)).rejects.toThrow("capsule_owner_subject_unavailable");
  };
  expect(await resolveCapsuleOwnerSubject(env, input)).toBe(expected);
  await denied(input, { ...env, TAKOSUMI_ENVIRONMENT: "production" });
  await denied(input, { ...env, TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET: " " });
  for (const change of [
    { issuer: "https://auth.takos.jp" }, { capsuleName: "Other" }, { capsuleId: "cap_missing" },
    { installingPrincipalId: "tsub_other" }, { clientId: "tko_short" }, { clientId: `tko_${"x".repeat(43)}` },
    { extra: true }, { capsuleName: 123 },
  ]) await denied({ ...input, ...change });
  await denied(null);
  const store = authStagingOwnerBundle(env).store;
  expect(await store.findOidcClient(clientId)).toBeUndefined();
  const registration = {
    clientId, capsuleId: capsule.id, namespacePath: "identity.oidc", issuerUrl: input.issuer,
    activationDigest: `sha256:${"a".repeat(64)}`,
    redirectUris: ["https://example.test/callback"], allowedScopes: ["openid"], subjectMode: "pairwise",
    tokenEndpointAuthMethod: "none", createdAt: 1, updatedAt: 1,
  } as const;
  await store.saveOidcClient({ ...registration, capsuleId: "cap_foreign" });
  await denied(input);
  await store.revokeOidcClient(clientId);
  await store.saveOidcClient({ ...registration, issuerUrl: "https://auth.takos.jp" });
  await denied(input);
  await store.revokeOidcClient(clientId);
  await store.saveOidcClient(registration);
  expect(await resolveCapsuleOwnerSubject(env, input)).toBe(expected);
  await denied({ ...input, clientId: await derivePublicOidcClientId("fixture", ["other"]) });
  await control.putCapsule({ ...capsule, status: "destroyed" });
  await denied(input);
});
