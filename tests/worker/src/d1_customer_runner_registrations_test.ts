import { expect, test } from "bun:test";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority, seedCapsuleModel } from "../../helpers/deploy-control/model_fixture.ts";
import { createDefaultRunnerProfiles } from "../../../core/domains/deploy-control/runner_profiles.ts";
import { createCloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { proposeD1CustomerRunner } from "../../../worker/src/d1_connection_runner.ts";
import { createD1CustomerRunnerRegistrationPort, currentD1CustomerRunnerEnrollment } from "../../../worker/src/d1_customer_runner_registrations.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { currentCustomerRunnerAdmission } from "../../../accounts/service/src/control/customer-runner-consent.ts";
import type { ControlPlaneOperations } from "../../../accounts/service/src/control-operations.ts";
import { StaticSecretConnectionVault } from "../../../core/adapters/vault/mod.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../core/adapters/secret-store/memory.ts";
import { referenceCredentialDriversFromEnv, REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../providers/registry.ts";
import { cloudflareOAuthDescriptorFromEnv } from "../../../providers/cloudflare/setup.ts";

test("customer Runner enrollment is pinned and does not authorize a Run", async () => {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 83 });
  const fence = await acquireControlD1MaintenanceFence(db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(db, fence, "2026-10-15T00:00:01.000Z");
  const store = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const owner = "user_test", workspaceId = "workspace_test";
  await seedCapsuleModel(store, { workspaceId, environment: "preview", requiredProviders: [] });
  const connection = { id: "conn_existing", ownerAccountId: owner, scope: "personal" as const,
    provider: "team/cloud", providerSource: "registry.example/team/cloud", displayName: "Existing cloud",
    status: "verified" as const, materialization: "secret" as const, envNames: ["CLOUD_TOKEN"],
    createdAt: "2026-12-17T00:00:00Z", updatedAt: "2026-12-17T00:00:00Z", verifiedAt: "2026-12-17T00:00:00Z",
    credentialVerification: { kind: "takosumi.credential-verification@v1" as const,
      verifierId: "team.cloud", capabilities: ["runner.oci.launch"] } };
  await store.putConnection(connection);
  const target = { connectionId: connection.id, ownerAccountId: owner, workspaceId,
    executorId: "customer.oci", imageDigest: authority.executorArtifact.digest };
  const imagePolicy = { standardExecutorId: target.executorId, standardImageDigest: target.imageDigest,
    label: "Verified image", verify: async () => ({ imageDigest: target.imageDigest, trusted: true, compatible: true }) };
  const access = async (account: string, workspace: string) => account === owner && workspace === workspaceId;
  const proposal = await proposeD1CustomerRunner(db, target, { imagePolicy, canRunInWorkspace: access });
  await store.putRunnerProfile({ ...createDefaultRunnerProfiles(1)[0]!, id: proposal.profileId,
    executorId: target.executorId, executionEvidenceAuthority: authority });
  const host = { hostOptionId: "customer-host-1", destinationLabel: "My cloud", target,
    profileId: proposal.profileId, imagePolicy, canRunInWorkspace: access };
  const port = createD1CustomerRunnerRegistrationPort(db, [host]);
  expect((await port.list("other", workspaceId)).options).toEqual([]);
  const listing = await port.list(owner, workspaceId);
  expect(listing.options).toHaveLength(1);
  const option = listing.options[0]!;
  expect(option.costOwner).toBe("customer");
  let reachable = true;
  let probes = 0;
  const verifier = { verifyBeforeRegistration: true as const, profileId: proposal.profileId,
    imageDigest: target.imageDigest, async verify() {
      probes++;
      if (!reachable) throw new Error("private host offline");
      return true;
    } };
  const privateHost = { ...host, offerVerifier: verifier };
  const privatePort = createD1CustomerRunnerRegistrationPort(db, [privateHost]);
  expect((await privatePort.list("other", workspaceId)).options).toEqual([]);
  expect((await privatePort.list(owner, "other")).options).toEqual([]);
  for (const change of [{ profileId: "oci-" + "b".repeat(64) }, { imageDigest: "sha256:" + "e".repeat(64) }]) {
    const mismatched = createD1CustomerRunnerRegistrationPort(db, [
      { ...privateHost, offerVerifier: { ...verifier, ...change } },
    ]);
    expect((await mismatched.list(owner, workspaceId)).options).toEqual([]);
  }
  expect(probes).toBe(0);
  expect((await privatePort.list(owner, workspaceId)).options).toEqual([option]);
  reachable = false;
  expect((await privatePort.list(owner, workspaceId)).options).toEqual([]);
  await expect(privatePort.register({ subject: owner, workspaceId, connectionId: connection.id,
    hostOptionId: host.hostOptionId, expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).rejects.toThrow("unavailable");
  expect((await privatePort.list(owner)).registrations).toEqual([]);
  expect(probes).toBe(3);
  reachable = true;
  await expect(port.register({ subject: owner, workspaceId, connectionId: connection.id,
    hostOptionId: host.hostOptionId, expectedConnectionRevision: `sha256:${"0".repeat(64)}`,
    acceptedCustomerComputeCost: true })).rejects.toThrow("unavailable");
  const enrolled = await privatePort.register({ subject: owner, workspaceId, connectionId: connection.id,
    hostOptionId: host.hostOptionId, expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true });
  expect(enrolled.registration.status).toBe("active");
  const listed = await privatePort.list(owner, workspaceId);
  expect(listed.registrations[0]?.status).toBe("active");
  expect(probes).toBe(5);
  reachable = false;
  const offline = await privatePort.list(owner, workspaceId);
  expect(offline.options).toEqual([]);
  expect(offline.registrations[0]?.status).toBe("unavailable");
  expect(probes).toBe(6);
  reachable = true;
  expect((await port.list(owner)).registrations).toHaveLength(1);
  expect((await currentD1CustomerRunnerEnrollment(db, host))?.id).toBe(enrolled.registration.id);
  expect(await port.customerRunnerApprovalRequired(proposal.profileId)).toBe(true);
  expect((await db.prepare("select * from connection_runner_launches").all()).results).toEqual([]);
  await store.putConnection({ ...connection, updatedAt: "2026-12-18T00:00:00Z" });
  expect((await port.list(owner, workspaceId)).options).toEqual([]);
  expect((await port.list(owner)).registrations[0]?.status).toBe("unavailable");
  expect(await currentD1CustomerRunnerEnrollment(db, host)).toBeUndefined();
  await store.putConnection(connection);
  expect((await port.list(owner)).registrations[0]?.status).toBe("active");
  await expect(port.register({ subject: owner, workspaceId, connectionId: connection.id,
    hostOptionId: host.hostOptionId, expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).rejects.toThrow("unavailable");
  expect(await port.remove({ subject: "other", id: enrolled.registration.id, expectedRevision: 1 })).toBe(false);
  expect(await port.remove({ subject: owner, id: enrolled.registration.id, expectedRevision: 1 })).toBe(true);
  expect(await port.remove({ subject: owner, id: enrolled.registration.id, expectedRevision: 1 })).toBe(false);
  expect(await currentD1CustomerRunnerEnrollment(db, host)).toBeUndefined();
  expect(await port.customerRunnerApprovalRequired(proposal.profileId)).toBe(true);
});

test("personal Cloudflare host registration stays account-scoped and follows the current owner membership", async () => {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 83 });
  const fence = await acquireControlD1MaintenanceFence(db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(db, fence, "2026-10-15T00:00:01.000Z");
  const store = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const owner = "user_test", workspaceId = "workspace_personal";
  await seedCapsuleModel(store, { workspaceId, environment: "preview", requiredProviders: [] });
  const now = "2026-12-17T00:00:00.000Z";
  const member = { id: "member_personal", accountId: owner, workspaceId,
    roles: ["owner"], status: "active", createdAt: now, updatedAt: now };
  await db.prepare(`insert into workspace_members
    (id,workspace_id,account_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?)`).bind(member.id,workspaceId,owner,"active",JSON.stringify(member),now,now).run();
  const connection = { id: "conn_personal", ownerAccountId: owner, scope: "personal" as const,
    provider: "cloudflare/cloudflare", providerSource: "registry.terraform.io/cloudflare/cloudflare",
    displayName: "My Cloudflare", status: "verified" as const, materialization: "secret" as const,
    envNames: ["CLOUDFLARE_API_TOKEN"], createdAt: now, updatedAt: now, verifiedAt: now,
    credentialVerification: { kind: "takosumi.credential-verification@v1" as const,
      verifierId: "cloudflare", capabilities: ["runner.oci.launch"] } };
  await store.putConnection(connection);
  const target = { connectionId: connection.id, ownerAccountId: owner, workspaceId,
    executorId: "customer.personal.oci", imageDigest: authority.executorArtifact.digest };
  const imagePolicy = { standardExecutorId: target.executorId, standardImageDigest: target.imageDigest,
    label: "Pinned Cloudflare image", verify: async () => ({ imageDigest: target.imageDigest,
      trusted: true, compatible: true }) };
  const access = async (account: string, workspace: string) => account === owner && workspace === workspaceId;
  const proposal = await proposeD1CustomerRunner(db, target, { imagePolicy, canRunInWorkspace: access });
  await store.putRunnerProfile({ ...createDefaultRunnerProfiles(1)[0]!, id: proposal.profileId,
    executorId: target.executorId, executionEvidenceAuthority: authority });
  const host = { registrationScope: "account" as const, hostOptionId: "personal-cloudflare",
    destinationLabel: "My Cloudflare", target, profileId: proposal.profileId,
    imagePolicy, canRunInWorkspace: access };
  const port = createD1CustomerRunnerRegistrationPort(db, [host]);
  expect((await port.list(owner)).options).toEqual([]);
  await expect(port.register({ subject: owner, connectionId: connection.id,
    hostOptionId: host.hostOptionId, expectedConnectionRevision: await stableJsonDigest(connection) as `sha256:${string}`,
    acceptedCustomerComputeCost: true })).rejects.toThrow("unavailable");
  expect(await currentD1CustomerRunnerEnrollment(db, host)).toBeUndefined();
  expect(await db.prepare("select count(*) as n from customer_runner_registrations").first()).toEqual({ n: 0 });
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 84 });
  expect((await port.list(owner, workspaceId)).options).toEqual([]);
  const option = (await port.list(owner)).options[0];
  expect(option?.connectionId).toBe(connection.id);
  await expect(port.register({ subject: owner, workspaceId, connectionId: connection.id,
    hostOptionId: host.hostOptionId, expectedConnectionRevision: option!.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).rejects.toThrow("unavailable");
  const enrolled = await port.register({ subject: owner, connectionId: connection.id,
    hostOptionId: host.hostOptionId, expectedConnectionRevision: option!.expectedConnectionRevision,
    acceptedCustomerComputeCost: true });
  expect(enrolled.registration.workspaceId).toBeUndefined();
  expect((await db.prepare("select scope_kind,workspace_id from customer_runner_registrations where id=?")
    .bind(enrolled.registration.id).first())).toEqual({ scope_kind: "account", workspace_id: workspaceId });
  expect((await port.list(owner)).registrations[0]?.status).toBe("active");
  expect((await port.list(owner, workspaceId)).registrations).toEqual([]);
  expect((await currentD1CustomerRunnerEnrollment(db, host))?.id).toBe(enrolled.registration.id);
  // A v84 enrollment must stay usable on v85 without rewriting its scope
  // or asking the user to register again. These reads check the SQL fence.
  await ensureD1OpenTofuLedgerSchema(db);
  expect((await port.list(owner)).registrations).toEqual([enrolled.registration]);
  expect((await port.list(owner, workspaceId)).registrations).toEqual([]);
  expect((await currentD1CustomerRunnerEnrollment(db, host))?.id).toBe(enrolled.registration.id);
  const operations = { runnerRegistrations: port,
    customerRunnerApprovalRequired: port.customerRunnerApprovalRequired } as unknown as ControlPlaneOperations;
  expect(await currentCustomerRunnerAdmission(operations, owner, {}, proposal.profileId))
    .toMatchObject({ kind: "required", registrationId: enrolled.registration.id });
  await expect(currentCustomerRunnerAdmission(operations, owner, { workspaceId }, proposal.profileId))
    .rejects.toThrow("unavailable");
  expect(await currentD1CustomerRunnerEnrollment(db, { ...host, registrationScope: undefined })).toBeUndefined();
  await db.prepare("delete from workspace_members where workspace_id=? and account_id=?")
    .bind(workspaceId, owner).run();
  expect((await port.list(owner)).options).toEqual([]);
  expect((await port.list(owner)).registrations[0]?.status).toBe("unavailable");
  expect(await currentD1CustomerRunnerEnrollment(db, host)).toBeUndefined();
  await expect(currentCustomerRunnerAdmission(operations, owner, {}, proposal.profileId))
    .rejects.toThrow("unavailable");
});

test("personal Cloudflare OAuth Runner enrollment survives same-scope recheck and refresh, then fails closed on verified hint changes", async () => {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 83 });
  const fence = await acquireControlD1MaintenanceFence(db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(db, fence, "2026-10-15T00:00:01.000Z");
  await ensureD1OpenTofuLedgerSchema(db);
  const store = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const owner = "user_test", workspaceId = "workspace_cloudflare_oauth_runner";
  let time = Date.now();
  const now = new Date(time).toISOString();
  await seedCapsuleModel(store, { workspaceId, environment: "preview", requiredProviders: [] });
  const member = { id: "member_cloudflare_oauth_runner", accountId: owner, workspaceId,
    roles: ["owner"], status: "active", createdAt: now, updatedAt: now };
  await db.prepare(`insert into workspace_members
    (id,workspace_id,account_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?)`).bind(member.id,workspaceId,owner,"active",JSON.stringify(member),now,now).run();

  const provider = "registry.opentofu.org/cloudflare/cloudflare";
  const accountId = "0123456789abcdef0123456789abcdef";
  const descriptor = cloudflareOAuthDescriptorFromEnv({
    TAKOSUMI_CLOUDFLARE_OAUTH_CLIENT_ID: "client-id-fixture",
    TAKOSUMI_CLOUDFLARE_OAUTH_REDIRECT_URI: "https://product.example.test/api/v1/connections/oauth/cloudflare/callback",
  })!;
  let refreshes = 0;
  const vault = new StaticSecretConnectionVault({
    store,
    crypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase: "fixture-cloudflare-runner-vault-passphrase-012345" }),
    now: () => new Date(time), newId: () => "conn_cloudflare_oauth_runner",
    credentialRecipeResolver: (id) => REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find((recipe) => recipe.id === id),
    credentialDrivers: referenceCredentialDriversFromEnv({
      TAKOSUMI_CLOUDFLARE_OAUTH_CLIENT_ID: "client-id-fixture",
      TAKOSUMI_CLOUDFLARE_OAUTH_SCOPES: "account-settings.read workers-scripts.admin offline_access",
    }),
    fetch: async (url, init) => {
      if (url === "https://dash.cloudflare.com/oauth2/token") {
        refreshes++;
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("client_id")).toBe("client-id-fixture");
        expect(body.get("refresh_token")).toBe("refresh-fixture");
        expect(body.has("client_secret")).toBe(false);
        return Response.json({ access_token: `access-renewed-${refreshes}`,
          refresh_token: `refresh-fixture-${refreshes}`, expires_in: 3600,
          scope: "account-settings.read workers-scripts.admin offline_access" });
      }
      if (url.endsWith("/user/tokens/verify")) return Response.json({ success: true, result: { status: "active" } });
      if (url.endsWith("?per_page=2")) return Response.json({ success: true, result: [{ id: accountId }] });
      if (url.endsWith("/workers/subdomain")) return Response.json({ success: true, result: { subdomain: "fixture" } });
      if (url.endsWith(accountId)) return Response.json({ success: true, result: { id: accountId } });
      throw new Error("Unexpected Cloudflare OAuth Runner fixture request");
    },
  });
  const values = descriptor.mapTokenResponse({ helperId: "cloudflare", clientId: descriptor.clientId,
    tokenResponse: { access_token: "access-original", refresh_token: "refresh-fixture", expires_in: 3600,
      scope: "account-settings.read workers-scripts.admin offline_access" },
    scopeHints: { providerSettings: { accountId } } });
  const connection = await vault.register({ ownerAccountId: owner, scope: "personal", provider,
    credentialRecipe: { id: "cloudflare", authMode: "oauth", secretPartition: "provider-credentials" },
    materialization: "oauth", scopeHints: { providerSettings: { accountId } }, values }, undefined, owner);
  expect(await vault.test(connection.id, undefined, owner)).toEqual({ status: "verified" });
  const selected = (await store.getConnection(connection.id))!;
  expect(selected.scopeHints?.providerSettings?.accountId).toBe(accountId);
  expect(selected.scopeHints?.moduleInputDefaults?.cloudflare_account_id).toBe(accountId);

  const target = { connectionId: connection.id, ownerAccountId: owner, workspaceId,
    executorId: "customer.personal.cloudflare.oci", imageDigest: authority.executorArtifact.digest };
  const imagePolicy = { standardExecutorId: target.executorId, standardImageDigest: target.imageDigest,
    label: "Pinned Cloudflare image", verify: async () => ({ imageDigest: target.imageDigest, trusted: true, compatible: true }) };
  const canRunInWorkspace = async (account: string, workspace: string) => account === owner && workspace === workspaceId;
  const proposal = await proposeD1CustomerRunner(db, target, { imagePolicy, canRunInWorkspace });
  await store.putRunnerProfile({ ...createDefaultRunnerProfiles(1)[0]!, id: proposal.profileId,
    executorId: target.executorId, executionEvidenceAuthority: authority });
  const host = { registrationScope: "account" as const, hostOptionId: "personal-cloudflare-oauth",
    destinationLabel: "My Cloudflare", target, profileId: proposal.profileId, imagePolicy, canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(db, [host]);
  const option = (await port.list(owner)).options[0]!;
  const enrollment = await port.register({ subject: owner, connectionId: connection.id,
    hostOptionId: host.hostOptionId, expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true });
  expect(enrollment.registration.status).toBe("active");
  expect(await port.customerRunnerApprovalRequired(proposal.profileId)).toBe(true);
  expect((await db.prepare("select count(*) as n from customer_runner_registrations where owner_account_id=? and status='active'")
    .bind(owner).first())).toEqual({ n: 1 });
  expect((await db.prepare("select count(*) as n from customer_runner_task_approvals").first())).toEqual({ n: 0 });

  time += 30_000;
  expect(await vault.test(connection.id, undefined, owner)).toEqual({ status: "verified" });
  expect((await port.list(owner)).registrations[0]?.status).toBe("active");
  time += 3_600_000;
  expect((await vault.mint(workspaceId, [provider], { connectionIds: [connection.id] })).env)
    .toEqual({ CLOUDFLARE_API_TOKEN: "access-renewed-1" });
  expect(refreshes).toBe(1);
  expect(await vault.test(connection.id, undefined, owner)).toEqual({ status: "verified" });
  expect((await store.getConnection(connection.id))?.scopeHints?.providerSettings?.accountId).toBe(accountId);
  expect((await port.list(owner)).registrations[0]?.status).toBe("active");
  expect((await db.prepare("select count(*) as n from customer_runner_registrations where owner_account_id=? and status='active'")
    .bind(owner).first())).toEqual({ n: 1 });
  expect((await db.prepare("select count(*) as n from customer_runner_task_approvals").first())).toEqual({ n: 0 });

  const refreshed = (await store.getConnection(connection.id))!;
  await store.putConnection({ ...refreshed,
    scopeHints: { ...refreshed.scopeHints,
      providerSettings: { ...refreshed.scopeHints?.providerSettings, accountId: "fedcba9876543210fedcba9876543210" } } });
  expect((await port.list(owner)).options).toEqual([]);
  expect((await port.list(owner)).registrations[0]?.status).toBe("unavailable");
  expect(await currentD1CustomerRunnerEnrollment(db, host)).toBeUndefined();
  expect(await port.customerRunnerApprovalRequired(proposal.profileId)).toBe(true);
});
