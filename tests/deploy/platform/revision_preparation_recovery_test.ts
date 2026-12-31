import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { Run } from "../../../contract/runs.ts";
import type { StoredGitInstallPlan } from "../../../core/domains/install-plans/store.ts";
import { revisionCompatibilityEvidence } from "../../../core/domains/install-plans/revision-evidence.ts";
import { D1GitInstallPlanStore } from "../../../core/domains/install-plans/d1_store.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../../core/domains/deploy-control/run_lifecycle.ts";
import { stableJsonDigest } from "../../../core/adapters/source/digest.ts";
import { CloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema,
  verifyD1OpenTofuLedgerSchemaPredeployed } from "../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { seedCapsuleModel } from "../../helpers/deploy-control/model_fixture.ts";
import { recoverExpiredRevisionCompatibility } from "../../../deploy/platform/revision-preparation-recovery.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function fixture(stale = true, ownershipEpoch = 1, managementEpoch = 1) {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  await verifyD1OpenTofuLedgerSchemaPredeployed(db);
  const control = new CloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const actor = "tsub_revision_recovery";
  const model = await seedCapsuleModel(control, {
    workspaceId: "ws_revision_recovery", sourceId: "src_revision_recovery",
    snapshotId: "snap_revision_recovery", capsuleId: "cap_revision_recovery",
    installConfigId: "cfg_revision_recovery",
    installConfig: { runnerId: "runner_profile" },
  });
  const ownerships = new D1AppOwnershipStore(db, control);
  expect(await ownerships.initializeOwnershipIfMissing({
    capsuleId: model.capsule.id, ownerAccountId: actor,
    ownershipEpoch, managementEpoch, managementState: "active",
    storageRoot: `workspaces/${model.workspace.id}/apps/${model.capsule.id}`,
  })).toBe(true);
  const executionEpoch = await control.getCapsuleExecutionAuthorityEpoch(model.capsule.id);
  expect(executionEpoch).toBeDefined();
  const nowMs = Date.now();
  const startedAt = new Date(nowMs - RUN_HEARTBEAT_STALE_MS - 5_000).toISOString();
  const plan: StoredGitInstallPlan = {
    id: "grp_0123456789abcdef", workspaceId: model.workspace.id,
    workspaceManagementAuthority: { workspaceId: model.workspace.id, managementState: "active", managementEpoch: 1 },
    createdBy: actor, actorSubject: actor, idempotencyKeyHash: "local-recovery-only",
    requestDigest: "sha256:" + "b".repeat(64), operation: "revision",
    runnerComputeProvider: "operator",
    operatorRevisionApproval: { runnerProfileId: "runner_profile",
      capsuleId: model.capsule.id, priceReviewId: "review_fixture" },
    capsuleExecutionAuthorityEpoch: executionEpoch,
    source: { name: model.source.name, url: model.source.url, ref: "main", path: "." },
    capsule: { name: model.capsule.name, environment: model.capsule.environment },
    options: {}, sourceId: model.source.id, capsuleId: model.capsule.id,
    installConfigId: model.installConfig.id, installModulePath: ".",
    sourceSnapshotId: model.snapshot.id,
    revision: { targetRef: "candidate", base: {
      capsuleStateGeneration: model.capsule.currentStateGeneration,
      installConfigId: model.installConfig.id,
      installConfigDigest: await stableJsonDigest(model.installConfig),
    } },
    phase: "analyzing_compatibility", generation: 3,
    createdAt: startedAt, updatedAt: startedAt,
  };
  const evidence = await revisionCompatibilityEvidence(plan as Parameters<typeof revisionCompatibilityEvidence>[0], model.snapshot);
  const admittedPlan: StoredGitInstallPlan = { ...plan,
    compatibilityRequestDigest: evidence.requestDigest,
    compatibilityCheckRunId: evidence.runId, compatibilityReportId: evidence.reportId };
  const plans = new D1GitInstallPlanStore(db);
  expect((await plans.create(admittedPlan, plan.workspaceManagementAuthority)).status).toBe("created");
  const heartbeatAt = stale ? nowMs - RUN_HEARTBEAT_STALE_MS - 5_000 : nowMs - 1_000;
  const run: Run = {
    id: evidence.runId, workspaceId: model.workspace.id, sourceId: model.source.id,
    capsuleId: model.capsule.id, type: "compatibility_check", status: "running",
    sourceSnapshotId: model.snapshot.id, runnerProfileId: "runner_profile",
    actorAccountId: actor, ownerCapsuleId: model.capsule.id,
    ownershipEpoch, appManagementEpoch: managementEpoch,
    sourceArchiveRef: model.snapshot.archiveRef, modulePath: ".",
    requireProviderMirror: false, heartbeatAt,
    createdBy: evidence.createdBy, createdAt: startedAt, startedAt,
  };
  expect((await control.beginCompatibilityCheckRun(run,
    plan.workspaceManagementAuthority!, "originalLeaseToken0123456789")).status).toBe("created");
  const input = {
    db, revisionId: plan.id, runId: evidence.runId, reportId: evidence.reportId,
    actor, capsuleId: model.capsule.id, workspaceId: model.workspace.id,
    sourceSnapshotId: model.snapshot.id, requestDigest: evidence.requestDigest,
    expectedGeneration: plan.generation, nowMs,
    receipt: { revisionId: plan.id, runIdSha256: hash(evidence.runId),
      actorSha256: hash(actor), appIdSha256: hash(model.capsule.id),
      terminal: true as const, taskSubmitted: true as const,
      billableProcessingMs: 50 },
  };
  return { db, control, plans, model, input };
}

test("only the exact expired lease-held revision closes as result unavailable", async () => {
  const { control, plans, model, input } = await fixture();
  const beforeCapsule = await control.getCapsule(model.capsule.id);
  const beforePlan = await plans.get(input.revisionId);
  await expect(recoverExpiredRevisionCompatibility({ ...input,
    receipt: { ...input.receipt, runIdSha256: "e".repeat(64) } })).rejects.toThrow();
  await expect(recoverExpiredRevisionCompatibility({ ...input,
    receipt: { ...input.receipt, actorSha256: "e".repeat(64) } })).rejects.toThrow();
  await expect(recoverExpiredRevisionCompatibility({ ...input,
    receipt: { ...input.receipt, appIdSha256: "e".repeat(64) } })).rejects.toThrow();
  await expect(recoverExpiredRevisionCompatibility({ ...input,
    receipt: { ...input.receipt, terminal: false as never } })).rejects.toThrow();
  await expect(recoverExpiredRevisionCompatibility({ ...input,
    receipt: { ...input.receipt, taskSubmitted: false as never } })).rejects.toThrow();
  await expect(recoverExpiredRevisionCompatibility({ ...input,
    actor: "tsub_another_account" })).rejects.toThrow();
  await expect(recoverExpiredRevisionCompatibility({ ...input,
    expectedGeneration: input.expectedGeneration + 1 })).rejects.toThrow();
  expect((await control.getCompatibilityCheckRun(input.runId))?.status).toBe("running");
  expect(await control.getCapsuleCompatibilityReport(input.reportId)).toBeUndefined();
  expect(await recoverExpiredRevisionCompatibility(input)).toEqual({
    status: "committed", runId: input.runId, reportId: input.reportId,
  });
  expect(await control.getCompatibilityCheckRun(input.runId)).toMatchObject({
    status: "failed", errorCode: "compatibility_result_unavailable",
    compatibilityReportId: input.reportId,
  });
  expect(await control.getCapsuleCompatibilityReport(input.reportId)).toMatchObject({
    id: input.reportId, level: "unsupported",
    findings: [{ code: "compatibility_result_unavailable", compatibilityImpact: "unsupported" }],
  });
  expect(await plans.get(input.revisionId)).toEqual(beforePlan);
  expect(await control.getCapsule(model.capsule.id)).toEqual(beforeCapsule);
  await expect(recoverExpiredRevisionCompatibility(input)).rejects.toThrow();
});

test("a live compatibility heartbeat cannot be closed even with a terminal physical receipt", async () => {
  const { control, input } = await fixture(false);
  await expect(recoverExpiredRevisionCompatibility(input)).rejects.toThrow();
  expect((await control.getCompatibilityCheckRun(input.runId))?.status).toBe("running");
  expect(await control.getCapsuleCompatibilityReport(input.reportId)).toBeUndefined();
});

test("the original zero ownership and management epochs are valid", async () => {
  const { control, input } = await fixture(true, 0, 0);
  expect((await control.getCompatibilityCheckRun(input.runId))?.ownershipEpoch).toBe(0);
  expect(await recoverExpiredRevisionCompatibility(input)).toMatchObject({ status: "committed" });
});

test("an active revision lease or changed ownership epoch blocks closure", async () => {
  const { db, control, input } = await fixture();
  await db.prepare("update git_install_plans set reconcile_lease_token=?, reconcile_lease_expires_at=? where id=?")
    .bind("liveReconcilerLease", new Date(input.nowMs + 60_000).toISOString(), input.revisionId).run();
  await expect(recoverExpiredRevisionCompatibility(input)).rejects.toThrow();
  await db.prepare("update git_install_plans set reconcile_lease_token=null, reconcile_lease_expires_at=null where id=?")
    .bind(input.revisionId).run();
  await db.prepare("update capsules set ownership_epoch=ownership_epoch+1 where id=?")
    .bind(input.capsuleId).run();
  await expect(recoverExpiredRevisionCompatibility(input)).rejects.toThrow();
  expect((await control.getCompatibilityCheckRun(input.runId))?.status).toBe("running");
  expect(await control.getCapsuleCompatibilityReport(input.reportId)).toBeUndefined();
});

test("a changed payer/profile or a preexisting report cannot be replaced", async () => {
  const changed = await fixture();
  await changed.db.prepare(
    "update git_install_plans set record_json=json_set(record_json, '$.runnerComputeProvider', 'customer') where id=?",
  ).bind(changed.input.revisionId).run();
  await expect(recoverExpiredRevisionCompatibility(changed.input)).rejects.toThrow();
  expect((await changed.control.getCompatibilityCheckRun(changed.input.runId))?.status).toBe("running");

  const existing = await fixture();
  await existing.control.putCapsuleCompatibilityReport({
    id: existing.input.reportId, sourceId: existing.model.source.id,
    capsuleId: existing.model.capsule.id,
    sourceSnapshotId: existing.model.snapshot.id, modulePath: ".",
    level: "unsupported", findings: [], providerPackages: [],
    rootProviderRequirements: [], resources: [], dataSources: [],
    provisioners: [], rootModuleVariables: [], rootModuleOutputs: [],
    createdAt: new Date(existing.input.nowMs - 1_000).toISOString(),
  });
  await expect(recoverExpiredRevisionCompatibility(existing.input)).rejects.toThrow();
  expect((await existing.control.getCompatibilityCheckRun(existing.input.runId))?.status).toBe("running");
});
