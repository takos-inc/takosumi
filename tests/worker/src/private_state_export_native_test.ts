import { closedD1Template, withD1Cleanup } from "../../helpers/closed_d1_template.ts";
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { verifyGeneratedTransfer, type AppliedFiles } from "../../helpers/deploy-control/generated_transfer.ts";
import { verifyStockTransfer, type VerifyDestination } from "../../helpers/deploy-control/stock_transfer.ts";
import { Decrypter, generateIdentity, identityToRecipient } from "age-encryption";
import { isolatedD1Runtime } from "../../helpers/deploy-control/d1_runtime.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { seedCapsuleModel } from "../../helpers/deploy-control/model_fixture.ts";
import { recoveryApprovalWindow, seedOperatorRecovery } from "../../helpers/deploy-control/local_operator_recovery_fixture.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { CloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { StateArtifactCrypto } from "../../../worker/src/state_crypto.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import type { D1Database, R2Bucket } from "../../../worker/src/bindings.ts";
import type { PrivateStateExportApproval } from "../../../worker/src/private-state-export.ts";
import { D1AccountsStore } from "../../../accounts/service/src/d1-store.ts";
import { applyD1AccountsMigrationBatch, loadD1AccountsMigrationCatalog } from "../../../accounts/service/src/d1-migrations.ts";
import { issueSyntheticExportRpCookie, syntheticExportOidc } from "../../helpers/deploy-control/synthetic_export_oidc.ts";

// Finish each response before sending more form requests over the same
// Miniflare connection. These actions include single-use grants and
// downloads, so a transport failure must never cause an automatic resend.
async function readStatus(response: { status: number; arrayBuffer(): Promise<ArrayBuffer> }) {
  await response.arrayBuffer();
  return response.status;
}

const entry = join(import.meta.dir, "private-export-fixture.ts");
const fixture = `
const fixtureOidc = ${JSON.stringify(syntheticExportOidc)};
let grantCurrent = true;
import { composePrivateWorkspaceTransfer, workspaceTransferObjectName } from "../../../worker/src/private-workspace-transfer.ts";
export const Coordinator = composePrivateWorkspaceTransfer(env => ({
  sourceId: "source-test", database: env.DB, transfers: env.TRANSFERS,
  async readCurrentApproval(ref) {
    const row = await env.DB.prepare("select approval from fixture_decisions where id=?").bind(ref).first();
    return row && JSON.parse(row.approval);
  },
  async readDestinationEvidence(input) {
    const row = await env.DB.prepare("select evidence from fixture_decisions where id=?").bind(input.evidenceDigest).first();
    return row && JSON.parse(row.evidence);
  }
}));
import platform from "../../../deploy/platform/worker.ts";
export { StateExportReviewObject } from "../../../deploy/platform/state-export-review.ts";
import { createPrivateR2StateExportOperator } from "../../../worker/src/private-state-export.ts";
import { composePrivateStateExportWorker } from "../../../worker/src/private-state-export-worker.ts";
export const Transfer = composePrivateStateExportWorker(env => createPrivateR2StateExportOperator({
    selectedTargetId: "synthetic",
    readCurrentApproval: async () => env.APPROVAL,
    openBindings: () => ({ database: env.DB, bucket: env.STATE, cryptoEnv: env })
}));
export default { async fetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/fixture/revoke-export-grant" && env.EXTERNAL_EXPORT === "true") {
    grantCurrent = false;
    return new Response(null, { status: 204 });
  }
  if (url.pathname.startsWith("/operation/")) {
    const name = await workspaceTransferObjectName("source-test", url.searchParams.has("wrong") ? "other" : env.APPROVAL.workspaceId);
    const transfer = env.TRANSFERS.get(env.TRANSFERS.idFromName(name));
    try { return Response.json(await transfer.decide(url.pathname.slice("/operation/".length))); }
    catch { return new Response(null, {status:403}); }
  }
  const sessions = { fetchSharedAuth: async () => null, authenticateSharedAuth: async () => null, resolveSharedAuthWorkspace: async () => null, async readStateExportSession(req, workspaceId, capsuleId) {
    if (req.headers.get("cookie") !== "synthetic=fixture") return null;
    return { accountId: "owner", workspaceId, capsuleId, sessionProof: "sha256:" + "e".repeat(64), expiresAt: Date.now() + 600000 };
  } };
  const common = { ...env, TAKOSUMI_CONTROL_DB: env.DB, TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
    TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account", R2_STATE: env.STATE,
    STATE_EXPORT_LIMITER: { limit: async () => ({ success: true }) } };
  const selected = env.EXTERNAL_EXPORT === "true" ? { ...common, TAKOSUMI_ENVIRONMENT: "production",
    TAKOSUMI_SHARED_AUTH_ORIGIN: fixtureOidc.origin, TAKOSUMI_SHARED_AUTH_ISSUER: fixtureOidc.issuer,
    TAKOSUMI_SHARED_AUTH_CLIENT_ID: fixtureOidc.clientId,
    TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: fixtureOidc.clientSecret,
    TAKOSUMI_SHARED_AUTH_SESSION_SECRET: fixtureOidc.sessionSecret,
    TAKOSUMI_ACCOUNTS_ISSUER: fixtureOidc.issuer, TAKOSUMI_ACCOUNTS_DB: env.ACCOUNTS_DB,
    TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed", TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED: "true",
    TAKOSUMI_FEDERATED_ASSERTION_ISSUER: { isHostedGrantCurrent: async ({ subject, sid }) =>
      grantCurrent && subject === fixtureOidc.subject && sid === fixtureOidc.sid } }
    : { ...common, TAKOSUMI_ENVIRONMENT: "staging", HOSTED: sessions,
      TAKOSUMI_SHARED_AUTH_ORIGIN: "https://fixture.invalid" };
  return await platform.fetch(request, selected) ?? new Response(null,{ status:404 });
} };
`;
const caller = `
export default { async fetch(request, env) {
  if (new URL(request.url).pathname.startsWith("/operation/") ||
      new URL(request.url).pathname === "/fixture/revoke-export-grant") return env.PAGE.fetch(request);
  if (["/account/state-export", "/.well-known/takosumi"].includes(new URL(request.url).pathname)) {
    const url = new URL(request.url);
    const origin = env.EXTERNAL_EXPORT === "true" ? "https://app.takosumi.com" : "https://fixture.invalid";
    return env.PAGE.fetch(new Request(origin + url.pathname + url.search, request));
  }
  if (new URL(request.url).pathname === "/http") return env.TRANSFER.fetch(request);
  try {
    return new Response(await env.TRANSFER.exportState({ approvalRef: "export-one" }));
  } catch { return new Response(null, { status: 403 }); }
} };
`;

const schema = closedD1Template("state-export", async directory => {
  const runtime = await isolatedD1Runtime({ modules: true, script: "export default {fetch(){return new Response(null)}}",
    compatibilityDate: "2026-06-01", d1Databases: { DB: "export-test", ACCOUNTS_DB: "export-accounts" },
    d1Persist: join(directory, "d1") });
  await withD1Cleanup(async () => {
    const db = await runtime.getD1Database("DB") as unknown as D1Database;
    await ensureD1OpenTofuLedgerSchema(db);
    const fence = await acquireControlD1MaintenanceFence(db, {
      sourceCommit: "a".repeat(40), manifestDigest: "sha256:" + "b".repeat(64),
      environment: "transfer-test", databaseRole: "in_place", releasePolicy: "in_place",
    }, "2026-12-01T00:00:00.000Z");
    await releaseControlD1MaintenanceFence(db, fence, "2026-12-01T00:01:00.000Z");
    const accountsDb = await runtime.getD1Database("ACCOUNTS_DB") as unknown as D1Database;
    for (const migration of (await loadD1AccountsMigrationCatalog()).migrations) {
      await applyD1AccountsMigrationBatch(accountsDb, migration, 1_000 + migration.version);
    }
  }, () => runtime.dispose());
});
afterAll(() => schema.close());
// Native D1 schema setup can take longer than Bun's per-hook deadline under
// concurrent workerd load. Finish the closed template before registering tests;
// case runtimes still receive isolated copies of the same current schema.
const script = await (async () => {
  const built = await Bun.build({ entrypoints: [entry], files: { [entry]: fixture },
    target: "browser", format: "esm", external: ["cloudflare:workers"] });
  if (!built.success) throw Error(built.logs.map(l => l.message).join("\n"));
  const initial = await schema.open();
  await initial.close();
  return built.outputs[0]!.text();
})().catch(async error => { await schema.close(); throw error; });

async function transfer(bytes: Uint8Array, browser: boolean | "external" = false, verify?: VerifyDestination, bundle?: AppliedFiles) {
  const external = browser === "external";
  const sessionCookie = external ? (await issueSyntheticExportRpCookie()).sessionCookie : "synthetic=fixture";
  const browserOrigin = external ? syntheticExportOidc.origin : "https://fixture.invalid";
  const identity = await generateIdentity();
  const key = "synthetic-native-state-export-fixture-key-0123456789abcdef";
  const sealed = await StateArtifactCrypto.fromEnv({ TAKOSUMI_SECRET_STORE_PASSPHRASE: key }).seal(bytes);
  const { plan, failed, seeded } = await seedOperatorRecovery();
  const workspaceId = seeded.workspace.id, capsuleId = seeded.capsule.id, environment = seeded.capsule.environment;
  const stateVersionId = "state_" + (await stableJsonDigest({ kind: "takosumi.state-version-id@v1",
    applyRunId: failed.id })).slice("sha256:".length);
  const approval: PrivateStateExportApproval = { format: "takosumi.private-worker-state-export/v1",
    purpose: "export-frozen-opentofu-state", approvalRef: "export-one", selectedTargetId: "synthetic",
    approvedOperatorId: "synthetic-operator", ageRecipient: await identityToRecipient(identity),
    workspaceId, capsuleId, environment, managementEpoch: 2, generation: 1, stateVersionId,
    createdByRunId: failed.id, sourceSnapshotId: seeded.snapshot.id, plaintextSha256: sealed.contentDigest,
    ...recoveryApprovalWindow() };
  const seed = await schema.open();
  const runtime = await isolatedD1Runtime({ d1Persist: join(seed.directory, "d1"),
    durableObjectsPersist: join(seed.directory, "objects"), workers: [
    { name: "caller", compatibilityDate: "2026-06-01",
      modules: [{ type: "ESModule", path: "caller.mjs", contents: caller }],
      bindings: { EXTERNAL_EXPORT: external ? "true" : "false" },
      serviceBindings: { PAGE: "owner", TRANSFER: { name: "owner", entrypoint: "Transfer" } } },
    { name: "owner", compatibilityDate: "2026-06-01", compatibilityFlags: ["nodejs_compat"],
      modules: [{ type: "ESModule", path: "export-native.mjs", contents: script }],
      d1Databases: { DB: "export-test", ACCOUNTS_DB: "export-accounts" }, r2Buckets: ["STATE", "R2_ARTIFACTS"],
      durableObjects: { STATE_EXPORT_REVIEWS: "StateExportReviewObject", TRANSFERS: "Coordinator" },
      bindings: { TAKOSUMI_STATE_EXPORT_TARGET: "synthetic", TAKOSUMI_SECRET_STORE_PASSPHRASE: key,
        EXTERNAL_EXPORT: external ? "true" : "false", APPROVAL: approval } },
  ] }, "database-and-bucket").catch(async error => { await seed.close(); throw error; });
  try {
    const database = await runtime.getD1Database("DB", "owner") as unknown as D1Database;
    const store = new CloudflareD1OpenTofuControlStore(database, { schemaMode: "predeployed" });
    await seedCapsuleModel(store, { workspaceId, capsuleId, sourceId: seeded.source.id,
      snapshotId: seeded.snapshot.id, installConfigId: seeded.installConfig.id });
    const storageRoot = (await store.getCapsuleStorageRoot(capsuleId))!;
    if (browser) {
      const owners = new D1AppOwnershipStore(database, store);
      expect(await owners.initializeOwnershipIfMissing({ ownerAccountId: external ? syntheticExportOidc.subject : "owner",
        ownershipEpoch: 0, managementEpoch: 0,
        managementState: "active", capsuleId, storageRoot })).toBeTrue();
      if (external) {
        const accountsDb = await runtime.getD1Database("ACCOUNTS_DB", "owner") as unknown as D1Database;
        const accounts = new D1AccountsStore(accountsDb, { schemaMode: "predeployed" });
        await accounts.saveAccount({ subject: syntheticExportOidc.subject, createdAt: Date.now(), updatedAt: Date.now() });
        await store.putWorkspaceMember({ id: "wsm_export", workspaceId, accountId: syntheticExportOidc.subject,
          status: "active", roles: ["viewer"], createdAt: seeded.workspace.createdAt,
          updatedAt: seeded.workspace.updatedAt });
      }
    }
    const stateRef = new ObjectKeyArtifactReferenceAllocator().allocate({ kind: "state", workspaceId,
      subject: { kind: "capsule", id: capsuleId }, environment, generation: 1, storageRoot });
    if (bundle) {
      const artifacts = await runtime.getR2Bucket("R2_ARTIFACTS", "owner") as unknown as Pick<R2Bucket, "put">;
      const crypto = StateArtifactCrypto.fromEnv({ TAKOSUMI_SECRET_STORE_PASSPHRASE: key });
      async function capture(name: string, value: Uint8Array, lock = false) {
        const artifact = await crypto.seal(value);
        const path = storageRoot + "/runs/" + plan.id + "/" + name;
        await artifacts.put(path + ".enc", artifact.ciphertext, {
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata: { "takosumi-plan-run-id": plan.id, "takosumi-content-digest": artifact.contentDigest,
            "takosumi-ciphertext-length": String(artifact.ciphertextLength), "takosumi-encryption-format": artifact.format,
            ...(lock ? { "takosumi-provider-lockfile": "true", "takosumi-size-bytes": String(value.length) } : {}) },
        });
        return { kind: "object-storage", ref: "r2://takos-artifacts/" + path, sizeBytes: value.length, digest: artifact.contentDigest };
      }
      const planArtifact = await capture("plan.bin", bundle.plan);
      const providerLockArtifact = await capture("provider-lockfile.hcl", bundle.lock, true);
      Object.assign(plan, { planArtifact, planDigest: planArtifact.digest, sourceDigest: await stableJsonDigest(plan.source),
        requiredProviders: ["registry.terraform.io/tako0614/takoform"], providerLockArtifact, providerLockDigest: providerLockArtifact.digest });
      Object.assign(failed.expected, { planDigest: planArtifact.digest, planArtifactDigest: planArtifact.digest,
        sourceDigest: plan.sourceDigest, providerLockDigest: providerLockArtifact.digest });
    }
    await store.putPlanRun(plan);
    await store.putApplyRun({ ...failed, status: "succeeded", auditEvents: [], stateVersionId });
    await store.putStateVersion({ id: stateVersionId, workspaceId, capsuleId, environment, generation: 1,
      createdByRunId: failed.id, createdAt: "2026-06-07T00:00:00.000Z", digest: sealed.contentDigest, stateRef });
    await store.patchCapsule(capsuleId, { currentStateVersionId: stateVersionId, currentStateGeneration: 1 });
    const bucket = await runtime.getR2Bucket("STATE", "owner") as unknown as Pick<R2Bucket, "put" | "get">;
    const options = { httpMetadata: { contentType: "application/octet-stream" }, customMetadata: {
      "takosumi-run-id": failed.id, "takosumi-action": "apply", "takosumi-content-digest": sealed.contentDigest,
      "takosumi-ciphertext-length": String(sealed.ciphertextLength), "takosumi-encryption-format": sealed.format,
      "takosumi-generation": "1", "takosumi-workspace-id": workspaceId, "takosumi-capsule-id": capsuleId,
      "takosumi-storage-root": storageRoot, "takosumi-environment": environment, "takosumi-logical-target-state-ref": stateRef,
    } };
    await bucket.put(stateRef, sealed.ciphertext, options);
    const decide = async (action: string, options: Record<string, unknown> = {}, wrongObject = false) => {
      const approvalRef = crypto.randomUUID();
      const authorization = { sourceId: "source-test", workspaceId, ownerUserId: seeded.workspace.ownerUserId,
        approvalRef, expiresAt: Date.now() + 60_000, managementEpoch: action === "drain" ? 1 : 2, action, ...options };
      await database.prepare("insert into fixture_decisions(id, approval) values (?,?)")
        .bind(approvalRef, JSON.stringify(authorization)).run();
      const response = await runtime.dispatchFetch("https://fixture.invalid/operation/" + approvalRef + (wrongObject ? "?wrong" : ""));
      if (response.status !== 200) {
        await readStatus(response);
        return null;
      }
      return await response.json() as { status: string; inventoryDigest?: string; count?: number };
    };
    const request = () => runtime.dispatchFetch("https://fixture.invalid/");
    expect(await readStatus(await request())).toBe(403);
    if (browser) {
      if (external) {
        const url = browserOrigin + "/account/state-export?workspaceId=" + workspaceId + "&capsuleId=" + capsuleId;
        expect(await readStatus(await runtime.dispatchFetch(url))).toBe(403);
        expect(await readStatus(await runtime.dispatchFetch(url, {
          headers: { "sec-fetch-site": "cross-site", cookie: sessionCookie },
        }))).toBe(403);
        const active = await runtime.dispatchFetch(url, { headers: { cookie: sessionCookie } });
        expect(active.status).toBe(409);
        const body = await active.text();
        expect(body).toContain("Before you export State");
        expect(body).toContain(`href="/apps/${encodeURIComponent(capsuleId)}#version"`);
        expect(body).not.toContain('href=""');
        expect(body).not.toContain("Recipient age public key");
        expect(body).not.toContain(sessionCookie);
      }
      const original = await runtime.dispatchFetch(browserOrigin + "/account/state-export?workspaceId=" + workspaceId +
        "&capsuleId=" + capsuleId, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded",
          origin: browserOrigin, "sec-fetch-site": "same-origin", cookie: sessionCookie },
        body: "action=review&recipient=" + approval.ageRecipient });
      expect(await readStatus(original)).toBe(409);
      expect((await store.getWorkspaceManagement(workspaceId))?.managementState).toBe("active");
    }
    await database.prepare("create table fixture_decisions(id text primary key,approval text,evidence text)").run();
    expect(await decide("drain", {}, true)).toBeNull();
    expect((await decide("drain"))?.status).toBe("started");
    expect((await decide("freeze"))?.status).toBe("frozen");
    expect(await readStatus(await runtime.dispatchFetch("https://fixture.invalid/http"))).toBe(404);
    if (browser) {
      const origin = browserOrigin;
      const address = origin + "/account/state-export?workspaceId=" + workspaceId + "&capsuleId=" + capsuleId;
      // A cross-site rejection returns before the service binding reads the
      // form. Do not put that Miniflare socket back into the client's pool.
      const post = (body: string, site = "same-origin", from = origin) => runtime.dispatchFetch(address, { method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: from, "sec-fetch-site": site,
          ...(site !== "same-origin" || from !== origin ? { connection: "close" } : {}),
          cookie: sessionCookie, "accept-language": "ja" }, body });
      const discovery = await runtime.dispatchFetch(origin + "/.well-known/takosumi?include=capabilities");
      const details = await discovery.json() as { capabilities: { extensions: string[] },
        endpoints: { extensions: Record<string, string> } };
      expect(details.capabilities.extensions).toContain("takosumi.state-export.v1");
      expect(details.endpoints.extensions["takosumi.state-export.v1"]).toBe(origin + "/account/state-export");
      const initial = await runtime.dispatchFetch(address, external ? { headers: { cookie: sessionCookie } } : {});
      expect(initial.status).toBe(200);
      expect(initial.headers.get("cache-control")).toContain("no-store");
      expect(initial.headers.get("referrer-policy")).toBe("same-origin");
      expect(initial.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(await initial.text()).toContain("Recipient age public key");
      const review = "action=review&recipient=" + approval.ageRecipient + (bundle ? "&bundle=configuration" : "");
      if (!bundle) expect(await readStatus(await post(review + "&bundle=configuration"))).toBe(409);
      expect(await readStatus(await post(review, "cross-site"))).toBe(403);
      expect(await readStatus(await post(review, "same-origin", "https://other.invalid"))).toBe(403);
      expect(await readStatus(await post(review + "x".repeat(1024)))).toBe(403);
      expect(await readStatus(await post(review + "&action=approve"))).toBe(403);
      expect(await readStatus(await post(review + "&ownerAccountId=owner"))).toBe(403);
      expect(await readStatus(await post("action=review&recipient=AGE-SECRET-KEY-1"))).toBe(400);
      expect(await readStatus(await post("action=review&recipient=age1" + "a".repeat(58)))).toBe(400);
      const requestReview = async () => {
        const response = await post(review);
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain(approval.ageRecipient);
        expect(text).toContain("受取先と State を確認");
        expect(text).toContain(bundle ? "Provider 固定情報" : "State のみ");
        expect(text).not.toContain(sealed.contentDigest);
        expect(text).not.toContain(stateRef);
        expect(text).not.toContain("sha256:");
        if (external) expect(text).not.toContain(sessionCookie);
        return /name="ref" value="([a-f0-9-]+)"/u.exec(text)![1]!;
      };
      const first = await requestReview();
      expect(await readStatus(await post(review))).toBe(409);
      expect(await readStatus(await post("action=download&ref=" + first))).toBe(403);
      expect(await readStatus(await post("action=approve&ref=" + first + "&recipient=" + approval.ageRecipient))).toBe(403);
      expect(await readStatus(await post("action=approve&ref=" + first))).toBe(200);
      expect(await (await post("action=resume")).text()).toContain("暗号化ファイルを取得");
      expect(await readStatus(await post("action=cancel&ref=" + first))).toBe(200);
      expect(await readStatus(await post("action=download&ref=" + first))).toBe(403);
      const second = await requestReview();
      expect(second).not.toBe(first);
      expect(await readStatus(await post("action=approve&ref=" + first))).toBe(403);
      expect(await readStatus(await post("action=approve&ref=" + second))).toBe(200);
      const download = await post("action=download&ref=" + second);
      expect(download.status).toBe(200);
      expect(download.headers.get("content-disposition")).toContain(bundle ? "opentofu.zip.age" : "terraform.tfstate.age");
      const encryptedExport = new Uint8Array(await download.arrayBuffer());
      expect(await readStatus(await post("action=download&ref=" + second))).toBe(403);
      if (external) {
        const third = await requestReview();
        expect(await readStatus(await post("action=approve&ref=" + third))).toBe(200);
        const membership = await store.readWorkspaceMembership(workspaceId, syntheticExportOidc.subject);
        expect(membership?.member.status).toBe("active");
        await store.putWorkspaceMember({ ...membership!.member, status: "suspended" });
        expect(await readStatus(await post("action=download&ref=" + third))).toBe(403);
        await store.putWorkspaceMember(membership!.member);
        expect(await readStatus(await post("action=resume"))).toBe(200);
        expect(await readStatus(await runtime.dispatchFetch(origin + "/fixture/revoke-export-grant"))).toBe(204);
        expect(await readStatus(await post("action=download&ref=" + third))).toBe(403);
      }
      expect((await store.getWorkspaceManagement(workspaceId))?.managementState).toBe("frozen");
      const recipient = new Decrypter();
      recipient.addIdentity(identity);
      const copy = await recipient.decrypt(encryptedExport);
      if (verify) {
        const enableDestination = await verify(copy);
        const manifest = await decide("inventory");
        expect(manifest?.count).toBe(1);
        const destination = { sourceId: "source-test", workspaceId, ownerUserId: seeded.workspace.ownerUserId,
          managementEpoch: 2, inventoryDigest: manifest!.inventoryDigest, destinationId: "stock-test" };
        const evidenceDigest = await stableJsonDigest(destination);
        expect(await decide("release", { ...destination, evidenceDigest })).toBeNull();
        expect((await store.getWorkspaceManagement(workspaceId))?.managementState).toBe("frozen");
        await database.prepare("insert into fixture_decisions(id, evidence) values (?,?)").bind(evidenceDigest, JSON.stringify({
          ...destination, evidenceDigest, sourceCredentialsRetired: true, allAppOwnersConfirmed: true,
          destinationWritesDisabled: true, planExitCode: 0,
        })).run();
        const release = await decide("release", { ...destination, evidenceDigest });
        expect(release?.status).toBe("source-retired");
        expect((await store.getWorkspaceManagement(workspaceId))?.managementState).toBe("released");
        expect((await decide("abort-drain"))?.status).toBe("conflict");
        expect((await decide("release", { ...destination, evidenceDigest }))?.status).toBe("source-retired");
        await enableDestination();
        const sourceObject = await bucket.get(stateRef);
        expect(sourceObject).not.toBeNull();
        expect(new Uint8Array(await sourceObject!.arrayBuffer())).toEqual(new Uint8Array(sealed.ciphertext));
        expect((await store.getCapsule(capsuleId))?.currentStateVersionId).toBe(stateVersionId);
        expect((await store.getWorkspaceManagement(workspaceId))?.managementState).toBe("released");
      }
      return copy;
    }
    const result = await request();
    expect(result.status).toBe(200);
    const reader = new Decrypter();
    reader.addIdentity(identity);
    const received = await reader.decrypt(new Uint8Array(await result.arrayBuffer()));
    await bucket.put(stateRef, sealed.ciphertext, { ...options, customMetadata: {
      ...options.customMetadata, "takosumi-provider-execution": "failed",
    } });
    expect(await readStatus(await request())).toBe(403);
    options.customMetadata["takosumi-storage-root"] = "apps/foreign";
    await bucket.put(stateRef, sealed.ciphertext, options);
    expect(await readStatus(await request())).toBe(403);
    return received;
  } finally { await withD1Cleanup(() => runtime.dispose(), () => seed.close()); }
}

if (process.env.TAKOSUMI_TEST_TRANSFER_MIRROR) {
  test("generated root and locked Takoform provider move through the owner form and a fresh stock OpenTofu directory", async () => {
    await verifyGeneratedTransfer(process.env.TAKOSUMI_TEST_TRANSFER_MIRROR!,
      (state, verify, artifacts) => transfer(state, true, verify, artifacts));
  });
}

test("owner reviews, cancels and downloads an encrypted State through the browser form", async () => {
  if (process.env.TAKOSUMI_TEST_STOCK_TOFU === "1") return verifyStockTransfer((bytes, verify) => transfer(bytes, true, verify));
  const bytes = new TextEncoder().encode(JSON.stringify({ version: 4, lineage: "synthetic", serial: 1, outputs: {}, resources: [] }));
  expect(await transfer(bytes, true)).toEqual(bytes);
});

test("external RP owner reviews, approves and downloads encrypted State; revoked issuer grant blocks another download", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ version: 4, lineage: "synthetic-external-rp", serial: 1,
    outputs: {}, resources: [] }));
  expect(await transfer(bytes, "external")).toEqual(bytes);
}, 20_000);

test("workerd transfers a frozen Apply from native D1/R2 to the approved age identity", async () => {
  if (process.env.TAKOSUMI_TEST_STOCK_TOFU === "1") return verifyStockTransfer(bytes => transfer(bytes));
  const bytes = new TextEncoder().encode(JSON.stringify({ version: 4, lineage: "980fa28a-c270-43de-a28f-294261e73003",
    serial: 1, terraform_version: "1.12.3", outputs: {}, resources: [] }));
  expect(await transfer(bytes)).toEqual(bytes);
});
