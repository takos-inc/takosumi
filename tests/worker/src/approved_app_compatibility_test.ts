import { expect, test } from "bun:test";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { seedCapsuleModel } from "../../helpers/deploy-control/model_fixture.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { createDefaultRunnerProfiles } from "../../../core/domains/deploy-control/runner_profiles.ts";
import { ensureD1OpenTofuLedgerSchema, createCloudflareD1OpenTofuControlStore } from "../../../worker/src/d1_opentofu_store.ts";
import { approvedAppCompatibility } from "../../../worker/src/approved_app_compatibility.ts";
import type { AppExecutionApproval } from "takosumi-contract/capsules";

async function fixture() {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  const store = createCloudflareD1OpenTofuControlStore(db);
  const profile = createDefaultRunnerProfiles(1)[0]!;
  const { workspace, capsule, source, snapshot } = await seedCapsuleModel(store, {
    capsuleId: "cap_deadbeef01234567", installConfig: { runnerId: profile.id }, requiredProviders: [],
  });
  await store.putRunnerProfile(profile);
  const actor = workspace.ownerUserId!;
  const now = Date.now(), stamp = new Date(now).toISOString();
  if (!await store.getWorkspaceMember(workspace.id, actor)) {
    await store.putWorkspaceMember({ id: "wm_config", workspaceId: workspace.id,
      accountId: actor, roles: ["owner"], status: "active", createdAt: stamp, updatedAt: stamp });
  }
  await new D1AppOwnershipStore(db, store).initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: actor, managementState: "active",
    storageRoot: "apps/" + capsule.id, ownershipEpoch: 0, managementEpoch: 0,
  });
  const suffix = "fedcba9876543210";
  const runId = "ccr_" + suffix;
  const leaseToken = "explicit-config-test-lease";
  const configuration = {
    targetInstallConfigId: "icfg_1111111111111111", modulePath: "deploy/app", sourceSnapshotId: snapshot.id,
    compatibilityRunId: runId, planRunId: "plan_" + suffix,
  };
  const approval: AppExecutionApproval = {
    action: "configuration", operation: "create", actor, workspaceId: workspace.id, capsuleId: capsule.id,
    workspaceManagementEpoch: 1, appManagementEpoch: 0, ownershipEpoch: 0, runnerProfileId: profile.id,
    currentStateVersionId: null, baseStateGeneration: 0, computeProvider: "operator", configuration,
    priceReviewId: "prep_" + "2".repeat(64), reviewId: "aer_" + now + "_" + "a".repeat(32) + "_" + "3".repeat(64),
  };
  const run = {
    id: runId, workspaceId: workspace.id, type: "compatibility_check", createdAt: stamp, startedAt: stamp,
    modulePath: configuration.modulePath, createdBy: "capsule-configuration-plan:" + configuration.targetInstallConfigId + ":" + suffix,
    ownerCapsuleId: capsule.id, actorAccountId: actor, sourceId: source.id, sourceSnapshotId: snapshot.id,
    sourceArchiveRef: snapshot.archiveRef, runnerProfileId: profile.id, status: "running", heartbeatAt: now,
    ownershipEpoch: 0, appManagementEpoch: 0, capsuleExecutionAuthorityEpoch: 1,
    workspaceManagementAuthority: await store.getWorkspaceManagement(workspace.id), appExecutionApproval: approval,
  };
  await db.prepare(`insert into runs (id,space_id,source_id,type,status,lease_token,heartbeat_at,run_json,created_at)
    values (?,?,?,?,?,?,?,?,?)`).bind(runId, workspace.id, source.id, run.type, run.status, leaseToken, now,
      JSON.stringify(run), stamp).run();
  const input = { workspaceId: workspace.id, runId, action: "compatibility_check", runLease: { runId, leaseToken } };
  return { db, input, run, actor, approval, capsule, source, read: () => approvedAppCompatibility(db, input, actor) };
}

test("checked configuration uses only its saved archive and the current owner and lease", async () => {
  const f = await fixture();
  expect(await f.read()).toMatchObject({ workId: f.run.id, appId: f.capsule.id,
    phase: "compatibility_check", stage: "app_operation", savedSnapshotOnly: true });
  expect(await approvedAppCompatibility(f.db, f.input, "not-owner")).toBeUndefined();
  expect(await approvedAppCompatibility(f.db, { ...f.input, runLease: { ...f.input.runLease,
    leaseToken: "another-config-lease" } }, f.actor)).toBeUndefined();
  await f.db.prepare("update runs set installation_id=? where id=?").bind(f.capsule.id, f.run.id).run();
  expect(await f.read()).toBeDefined();
  await f.db.prepare("update runs set installation_id=? where id=?").bind("other", f.run.id).run();
  expect(await f.read()).toBeUndefined();
  await f.db.prepare("update runs set installation_id=null where id=?").bind(f.run.id).run();
  for (const change of [
    { capsuleId: "other" }, { appExecutionApproval: { ...f.approval, idempotentPlanRunId: "plan_" + "0".repeat(64) } },
    { appExecutionApproval: undefined }, { appExecutionApproval: { ...f.approval, action: "rollback" } },
    { appExecutionApproval: { ...f.approval, computeProvider: "customer" } }, { sourceSnapshotId: "other" },
    { modulePath: "different" }, { ownershipEpoch: 1 }, { capsuleExecutionAuthorityEpoch: 2 },
    { createdBy: "not-a-config-coordinator" },
  ]) {
    await f.db.prepare("update runs set run_json=? where id=?").bind(JSON.stringify({ ...f.run, ...change }), f.run.id).run();
    expect(await f.read()).toBeUndefined();
  }
  await f.db.prepare("update runs set run_json=? where id=?").bind(JSON.stringify(f.run), f.run.id).run();
  expect(await f.read()).toBeDefined();
  await f.db.prepare("update workspace_members set status='suspended' where account_id=?").bind(f.actor).run();
  expect(await f.read()).toBeUndefined();
});
