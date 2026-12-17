import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { verifyStockTransfer } from "../../helpers/deploy-control/stock_transfer.ts";
import { Decrypter, generateIdentity, identityToRecipient } from "age-encryption";
import { isolatedD1Runtime } from "../../helpers/deploy-control/d1_runtime.ts";
import { seedCapsuleModel } from "../../helpers/deploy-control/model_fixture.ts";
import { recoveryApprovalWindow, seedOperatorRecovery } from "../../helpers/deploy-control/local_operator_recovery_fixture.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { CloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { StateArtifactCrypto } from "../../../worker/src/state_crypto.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import type { D1Database, R2Bucket } from "../../../worker/src/bindings.ts";
import type { PrivateStateExportApproval } from "../../../worker/src/private-state-export.ts";

const entry = join(import.meta.dir, "private-export-fixture.ts");
const fixture = `
import { createPrivateR2StateExportOperator } from "../../../worker/src/private-state-export.ts";
import { composePrivateStateExportWorker } from "../../../worker/src/private-state-export-worker.ts";
export const Transfer = composePrivateStateExportWorker(env => createPrivateR2StateExportOperator({
    selectedTargetId: "synthetic",
    readCurrentApproval: async () => env.APPROVAL,
    openBindings: () => ({ database: env.DB, bucket: env.STATE, cryptoEnv: env })
}));
export default { fetch() { return new Response(null, { status: 404 }); } };
`;
const caller = `
export default { async fetch(request, env) {
  if (new URL(request.url).pathname === "/http") return env.TRANSFER.fetch(request);
  try {
    return new Response(await env.TRANSFER.exportState({ approvalRef: "export-one" }));
  } catch { return new Response(null, { status: 403 }); }
} };
`;

let script: string;
beforeAll(async () => {
  const built = await Bun.build({ entrypoints: [entry], files: { [entry]: fixture },
    target: "browser", format: "esm", external: ["cloudflare:workers"] });
  if (!built.success) throw Error(built.logs.map(l => l.message).join("\n"));
  script = await built.outputs[0]!.text();
});

async function transfer(bytes: Uint8Array) {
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
  const runtime = await isolatedD1Runtime({ workers: [
    { name: "caller", compatibilityDate: "2026-06-01",
      modules: [{ type: "ESModule", path: "caller.mjs", contents: caller }],
      serviceBindings: { TRANSFER: { name: "owner", entrypoint: "Transfer" } } },
    { name: "owner", compatibilityDate: "2026-06-01",
      modules: [{ type: "ESModule", path: "export-native.mjs", contents: script }],
      d1Databases: ["DB"], r2Buckets: ["STATE"],
      bindings: { TAKOSUMI_SECRET_STORE_PASSPHRASE: key, APPROVAL: approval } },
  ] }, "database-and-bucket");
  try {
    const database = await runtime.getD1Database("DB", "owner") as unknown as D1Database;
    await ensureD1OpenTofuLedgerSchema(database);
    const store = new CloudflareD1OpenTofuControlStore(database);
    await seedCapsuleModel(store, { workspaceId, capsuleId, sourceId: seeded.source.id,
      snapshotId: seeded.snapshot.id, installConfigId: seeded.installConfig.id });
    const storageRoot = (await store.getCapsuleStorageRoot(capsuleId))!;
    const stateRef = new ObjectKeyArtifactReferenceAllocator().allocate({ kind: "state", workspaceId,
      subject: { kind: "capsule", id: capsuleId }, environment, generation: 1, storageRoot });
    await store.putPlanRun(plan);
    await store.putApplyRun({ ...failed, status: "succeeded", auditEvents: [], stateVersionId });
    await store.putStateVersion({ id: stateVersionId, workspaceId, capsuleId, environment, generation: 1,
      createdByRunId: failed.id, createdAt: "2026-06-07T00:00:00.000Z", digest: sealed.contentDigest, stateRef });
    await store.patchCapsule(capsuleId, { currentStateVersionId: stateVersionId, currentStateGeneration: 1 });
    const bucket = await runtime.getR2Bucket("STATE", "owner") as unknown as Pick<R2Bucket, "put">;
    const options = { httpMetadata: { contentType: "application/octet-stream" }, customMetadata: {
      "takosumi-run-id": failed.id, "takosumi-action": "apply", "takosumi-content-digest": sealed.contentDigest,
      "takosumi-ciphertext-length": String(sealed.ciphertextLength), "takosumi-encryption-format": sealed.format,
      "takosumi-generation": "1", "takosumi-workspace-id": workspaceId, "takosumi-capsule-id": capsuleId,
      "takosumi-storage-root": storageRoot, "takosumi-environment": environment, "takosumi-logical-target-state-ref": stateRef,
    } };
    await bucket.put(stateRef, sealed.ciphertext, options);
    const request = () => runtime.dispatchFetch("https://fixture.invalid/");
    expect((await request()).status).toBe(403);
    await store.beginWorkspaceDraining(workspaceId, { workspaceId, managementState: "active", managementEpoch: 1 });
    expect((await store.freezeWorkspaceManagementIfQuiescent({ workspaceId, managementState: "draining", managementEpoch: 2 })).status).toBe("frozen");
    expect((await runtime.dispatchFetch("https://fixture.invalid/http")).status).toBe(404);
    const result = await request();
    expect(result.status).toBe(200);
    const reader = new Decrypter();
    reader.addIdentity(identity);
    const received = await reader.decrypt(new Uint8Array(await result.arrayBuffer()));
    await bucket.put(stateRef, sealed.ciphertext, { ...options, customMetadata: {
      ...options.customMetadata, "takosumi-provider-execution": "failed",
    } });
    expect((await request()).status).toBe(403);
    options.customMetadata["takosumi-storage-root"] = "apps/foreign";
    await bucket.put(stateRef, sealed.ciphertext, options);
    expect((await request()).status).toBe(403);
    return received;
  } finally { await runtime.dispose(); }
}

test("workerd transfers a frozen Apply from native D1/R2 to the approved age identity", async () => {
  if (process.env.TAKOSUMI_TEST_STOCK_TOFU === "1") return verifyStockTransfer(transfer);
  const bytes = new TextEncoder().encode(JSON.stringify({ version: 4, lineage: "980fa28a-c270-43de-a28f-294261e73003",
    serial: 1, terraform_version: "1.12.3", outputs: {}, resources: [] }));
  expect(await transfer(bytes)).toEqual(bytes);
});
