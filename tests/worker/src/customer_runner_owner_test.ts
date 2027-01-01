import { expect, test, spyOn } from "bun:test";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { ensureD1OpenTofuLedgerSchema, createCloudflareD1OpenTofuControlStore } from "../../../worker/src/d1_opentofu_store.ts";
import { createCustomerRunnerOwnerHandler, type CustomerRunnerApprovedTask } from "../../../worker/src/customer_runner_owner.ts";
import { createDefaultRunnerProfiles } from "../../../core/domains/deploy-control/runner_profiles.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { createConnectionRunner } from "../../../core/domains/deploy-control/connection_runner.ts";
import { bindOwnedCompatibility } from "../../../worker/src/run_owner_compatibility.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId, deterministicPlanRunId } from "../../../core/domains/install-plans/source-reservation.ts";
import { seedCapsuleModel, FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority, type SeedCapsuleModelOptions } from "../../helpers/deploy-control/model_fixture.ts";
import type { ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { readCurrentCustomerRunnerProfile, readCurrentCustomerRunnerTask } from "../../../deploy/cloudflare/customer-runner-owner.ts";
import customerRunnerAuthority from "../../../deploy/cloudflare/customer-runner-authority-entry.ts";
import { cloudflareCustomerRunnerAuthorityFor, customerRunnerRegistrationsFor } from "../../../worker/src/customer_runner_env.ts";
import { ownerRunnerComposition } from "../../../worker/src/customer_runner_registration.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";
import { currentD1CustomerRunnerEnrollment } from "../../../worker/src/d1_customer_runner_registrations.ts";
import { validateCloudflareContainerConnection, validateCloudflarePrivateContainerHostConnection } from "../../../providers/cloudflare/container-launch.ts";
import { createD1CustomerRunnerRegistrationPort } from "../../../worker/src/d1_customer_runner_registrations.ts";
import { readD1CustomerRunnerApprovedTask, writeD1CustomerRunnerApproval } from "../../../worker/src/d1_customer_runner_approval.ts";
import { remoteRunnerDelegatedApproval } from "../../../worker/src/remote_runner_approval.ts";
import { DatabaseSync } from "node:sqlite";
import { runnerTaskHandler } from "../../../deploy/node-postgres/src/runner-task-host.ts";
import { createRunnerTaskApprovalStore } from "../../../deploy/node-postgres/src/runner-task-approvals.ts";
import { claimD1ConnectionLaunch, d1ConnectionRunnerComposition } from "../../../worker/src/d1_connection_runner.ts";
import { proposeD1CustomerRunner } from "../../../worker/src/d1_connection_runner.ts";
import { withD1CustomerRunnerEnrollment } from "../../../worker/src/d1_customer_runner_registrations.ts";
import { revisionCompatibilityEvidence, revisionSourceEvidence } from "../../../core/domains/install-plans/revision-evidence.ts";
import { D1GitInstallPlanStore } from "../../../core/domains/install-plans/d1_store.ts";
import { GIT_INSTALL_PLAN_RECONCILE_LEASE_MS } from "../../../core/domains/install-plans/store.ts";
import type { D1Database, D1PreparedStatement } from "../../../worker/src/bindings.ts";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { createHash } from "node:crypto";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { OpenTofuController } from "../../../core/domains/deploy-control/mod.ts";
import { SourcesService } from "../../../core/domains/sources/mod.ts";
import { createCustomerRunnerHost, type CustomerRunnerHostContext,
  type CustomerRunnerHostEnv } from "../../../deploy/cloudflare/customer-runner-host.ts";
import type { ContainerHostContext } from "../../../worker/src/connection_run_relay.ts";
import { remoteConnectionLauncher } from "../../../worker/src/remote_connection_runner.ts";

test("registered customer app review admits one exact retry Plan without a Git coordinator", async () => {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_cf_authority", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const capsule = f.seeded.capsule;
  await new D1AppOwnershipStore(f.db, f.store).initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: owner, ownershipEpoch: 1,
    managementState: "active", managementEpoch: 0, storageRoot: `apps/${capsule.id}`,
  });
  const host = { hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner, workspaceId)).options[0]!;
  const registration = (await port.register({ subject: owner, workspaceId,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const management = await f.store.getWorkspaceManagement(workspaceId);
  const physical = await f.db.prepare("select execution_authority_epoch from capsules where id=?")
    .bind(capsule.id).first<{ execution_authority_epoch: number }>();
  const planRunId = `plan_${"9".repeat(64)}`;
  const appExecutionApproval = { reviewId: `aer_${Date.now()}_${"a".repeat(32)}_${"b".repeat(64)}`,
    action: "retry-initial", operation: "create", actor: owner, workspaceId,
    idempotentPlanRunId: planRunId,
    workspaceManagementEpoch: management!.managementEpoch,
    capsuleId: capsule.id, ownershipEpoch: 1, appManagementEpoch: 0,
    runnerProfileId: f.profileId, baseStateGeneration: 0, currentStateVersionId: null,
    computeProvider: "customer", registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision };
  const plan = { id: planRunId, type: "plan", status: "running", workspaceId,
    workspaceManagementAuthority: management, capsuleId: capsule.id, createdBy: owner,
    operation: "create", runnerProfileId: f.profileId, ownershipEpoch: 1,
    appManagementEpoch: 0, baseStateGeneration: 0, capsuleCurrentStateVersionId: null,
    sourceDigest: `sha256:${"1".repeat(64)}`, variablesDigest: `sha256:${"2".repeat(64)}`,
    policyDecisionDigest: `sha256:${"3".repeat(64)}`,
    capsuleExecutionAuthorityEpoch: physical!.execution_authority_epoch,
    runnerAssignment: { runnerProfileId: f.profileId, executorId: target.executorId,
      selfManaged: true, connectionBacked: true, appExecutionApproval } };
  const leaseToken = "lease_app_retry_once";
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(planRunId, workspaceId, capsule.id, "plan", "running",
      leaseToken, Date.now(), JSON.stringify(plan)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    runId: planRunId, planRunId, requestedBy: owner, phase: "plan" };
  const control = { runLease: { runId: planRunId, leaseToken } };
  const issued = await writeD1CustomerRunnerApproval(f.options, host, invocation, control);
  expect(issued.spendingApproved).toBe(true);
  const reader = readD1CustomerRunnerApprovedTask(f.options, host);
  expect(await reader(await stableJsonDigest(invocation))).toBeDefined();
  const check = await claimD1ConnectionLaunch(f.db, invocation, control, issued, host.hostOptionId);
  await check();
  const succeeded = { ...plan, status: "succeeded", policy: { status: "passed" },
    planDigest: `sha256:${"4".repeat(64)}`,
    planArtifact: { kind: "runner-local", ref: "opaque", digest: `sha256:${"5".repeat(64)}` } };
  await f.db.prepare("update runs set status='succeeded',run_json=? where id=?")
    .bind(JSON.stringify(succeeded),planRunId).run();
  const applyRunId = "apply_app_retry_once";
  const apply = { id: applyRunId, type: "apply", status: "running", workspaceId,
    workspaceManagementAuthority: management, capsuleId: capsule.id, createdBy: owner,
    operation: "create", runnerProfileId: f.profileId, planRunId,
    expected: { planRunId, capsuleId: capsule.id, runnerProfileId: f.profileId,
      sourceDigest: succeeded.sourceDigest, variablesDigest: succeeded.variablesDigest,
      policyDecisionDigest: succeeded.policyDecisionDigest, planDigest: succeeded.planDigest,
      planArtifactDigest: succeeded.planArtifact.digest, currentStateVersionId: null,
      capsuleExecutionAuthorityEpoch: succeeded.capsuleExecutionAuthorityEpoch } };
  const applyLease = "lease_app_apply_once";
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(applyRunId,workspaceId,capsule.id,"apply","running",
      applyLease,Date.now(),JSON.stringify(apply)).run();
  const applyInvocation = { ...invocation, phase: "apply" as const, runId: applyRunId };
  const applyControl = { runLease: { runId: applyRunId, leaseToken: applyLease } };
  const applyApproval = await writeD1CustomerRunnerApproval(f.options, host, applyInvocation, applyControl);
  // The Runner host ends the task when this expires, so it must outlast an
  // Apply or Destroy of several minutes, not just the launch.
  expect(applyApproval.expiresAt - Date.now()).toBeGreaterThan(9 * 60_000);
  expect((await reader(await stableJsonDigest(applyInvocation)))?.approval.approvalId).toBe(applyApproval.approvalId);
  const checkApply = await claimD1ConnectionLaunch(f.db, applyInvocation, applyControl,
    applyApproval, host.hostOptionId);
  await checkApply();
  await f.db.prepare("update customer_runner_registrations set revision=revision+1 where id=?")
    .bind(registration.id).run();
  expect(await reader(await stableJsonDigest(applyInvocation))).toBeUndefined();
  await expect(checkApply()).rejects.toThrow("not admitted");
  await f.db.prepare("update customer_runner_registrations set revision=? where id=?")
    .bind(registration.revision,registration.id).run();
  await f.db.prepare("update workspace_members set status='revoked' where account_id=? and workspace_id=?")
    .bind(owner,workspaceId).run();
  expect(await reader(await stableJsonDigest(applyInvocation))).toBeUndefined();
  await expect(checkApply()).rejects.toThrow("not admitted");
  await f.db.prepare("update workspace_members set status='active' where account_id=? and workspace_id=?")
    .bind(owner,workspaceId).run();
  const copiedPlanId = `plan_${"e".repeat(64)}`;
  const copiedPlan = { ...plan, id: copiedPlanId };
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(copiedPlanId,workspaceId,capsule.id,"plan","running",
      "lease_app_retry_copy",Date.now(),JSON.stringify(copiedPlan)).run();
  await expect(writeD1CustomerRunnerApproval(f.options, host,
    { ...invocation, runId: copiedPlanId, planRunId: copiedPlanId },
    { runLease: { runId: copiedPlanId, leaseToken: "lease_app_retry_copy" } }))
    .rejects.toThrow("unavailable");
  await f.db.prepare("update capsules set management_epoch=management_epoch+1 where id=?")
    .bind(capsule.id).run();
  expect(await reader(await stableJsonDigest(applyInvocation))).toBeUndefined();
  await expect(checkApply()).rejects.toThrow("not admitted");
  await f.db.prepare("update capsules set management_epoch=0 where id=?").bind(capsule.id).run();
  const stateId = "state_app_update_1";
  await f.db.prepare(`insert into state_versions
    (id,space_id,installation_id,environment,generation,object_key,digest,created_by_run_id,created_at)
    values (?,?,?,?,?,?,?,?,?)`).bind(stateId,workspaceId,capsule.id,capsule.environment,1,
      "state/synthetic",`sha256:${"a".repeat(64)}`,applyRunId,time).run();
  await f.db.prepare(`update capsules set status='active',current_state_generation=1,
    current_state_version_id=?,record_json=json_set(record_json,'$.status','active',
      '$.currentStateGeneration',1,'$.currentStateVersionId',?) where id=?`)
    .bind(stateId,stateId,capsule.id).run();
  const updatePlanId = `plan_${"f".repeat(64)}`;
  const updateReview = { ...appExecutionApproval, idempotentPlanRunId: undefined,
    reviewId: `aer_${Date.now()}_${"c".repeat(32)}_${"f".repeat(64)}`,
    action: "plan", operation: "update", baseStateGeneration: 1,
    currentStateVersionId: stateId };
  const updatePlan = { ...plan, id: updatePlanId, operation: "update",
    baseStateGeneration: 1, capsuleCurrentStateVersionId: stateId,
    runnerAssignment: { ...plan.runnerAssignment, appExecutionApproval: updateReview } };
  const updateLease = "lease_app_update_once";
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(updatePlanId,workspaceId,capsule.id,"plan","running",
      updateLease,Date.now(),JSON.stringify(updatePlan)).run();
  const updateInvocation = { ...invocation, runId: updatePlanId, planRunId: updatePlanId };
  const updateControl = { runLease: { runId: updatePlanId, leaseToken: updateLease } };
  const updateApproval = await writeD1CustomerRunnerApproval(f.options, host,
    updateInvocation, updateControl);
  const checkUpdate = await claimD1ConnectionLaunch(f.db, updateInvocation,
    updateControl, updateApproval, host.hostOptionId);
  await checkUpdate();
  await f.db.prepare("delete from state_versions where id=?").bind(stateId).run();
  expect(await reader(await stableJsonDigest(updateInvocation))).toBeUndefined();
  await expect(checkUpdate()).rejects.toThrow("not admitted");
});

const owner = "owner_1", workspaceId = "workspace_owner_1";
const accountId = "a".repeat(32), subdomain = "customer";
const time = "2026-12-17T00:00:00Z";
const connection = {
  id: "conn_cf_customer", ownerAccountId: owner, scope: "personal" as const,
  provider: "cloudflare/cloudflare", providerSource: "registry.opentofu.org/cloudflare/cloudflare",
  displayName: "Customer Cloudflare", status: "verified" as const, materialization: "secret" as const,
  envNames: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
  createdAt: time, updatedAt: time, verifiedAt: time,
  scopeHints: { providerSettings: { accountId, workersSubdomain: subdomain },
    moduleInputDefaults: { cloudflare_account_id: accountId, cloudflare_workers_subdomain: subdomain } },
  credentialVerification: { kind: "takosumi.credential-verification@v1" as const,
    verifierId: "cloudflare/containers-launch@v1",
    capabilities: ["cloudflare.account-workers-subdomain.v1", "runner.oci.launch"] },
};
const target = { connectionId: connection.id, ownerAccountId: owner, workspaceId,
  executorId: "cloudflare.customer", imageDigest: authority.executorArtifact.digest };

test("configuration compatibility uses one registered app review without a Git plan", async () => {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_cf_authority", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const capsule = f.seeded.capsule, source = f.seeded.source, snapshot = f.seeded.snapshot;
  await new D1AppOwnershipStore(f.db, f.store).initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: owner, ownershipEpoch: 1,
    managementState: "active", managementEpoch: 0, storageRoot: `apps/${capsule.id}`,
  });
  await f.db.prepare("update sources set record_json=? where id=?")
    .bind(JSON.stringify({ ...source, ownerCapsuleId: capsule.id }), source.id).run();
  const archiveRef = `apps/${capsule.id}/source.tar.zst`;
  const archiveDigest = `sha256:${"3".repeat(64)}`;
  await f.db.prepare("update source_snapshots set record_json=? where id=?")
    .bind(JSON.stringify({ ...snapshot, archiveRef, archiveDigest }), snapshot.id).run();
  const targetConfigId = "icfg_aaaaaaaaaaaaaaaa";
  await f.store.putInstallConfig({ ...f.seeded.installConfig, id: targetConfigId });
  const host = { hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner, workspaceId)).options[0]!;
  const registration = (await port.register({ subject: owner, workspaceId,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const runId = "ccr_0123456789abcdef", planId = "plan_0123456789abcdef";
  const physical = await f.db.prepare("select execution_authority_epoch from capsules where id=?")
    .bind(capsule.id).first<{ execution_authority_epoch: number }>();
  const appExecutionApproval = { reviewId: `aer_${Date.now()}_${"a".repeat(32)}_${"b".repeat(64)}`,
    action: "configuration", operation: "create", actor: owner, workspaceId,
    workspaceManagementEpoch: (await f.store.getWorkspaceManagement(workspaceId))!.managementEpoch,
    capsuleId: capsule.id, ownershipEpoch: 1, appManagementEpoch: 0,
    runnerProfileId: f.profileId, baseStateGeneration: 0, currentStateVersionId: null,
    computeProvider: "customer", registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision,
    configuration: { targetInstallConfigId: targetConfigId, sourceSnapshotId: snapshot.id,
      modulePath: ".", compatibilityRunId: runId, planRunId: planId } };
  const run = { id: runId, type: "compatibility_check", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    sourceId: source.id, sourceSnapshotId: snapshot.id, runnerProfileId: f.profileId,
    actorAccountId: owner, ownerCapsuleId: capsule.id,
    ownershipEpoch: 1, appManagementEpoch: 0,
    capsuleExecutionAuthorityEpoch: physical!.execution_authority_epoch,
    sourceArchiveRef: archiveRef, modulePath: ".", requireProviderMirror: false,
    allowedProviders: [], createdBy: `capsule-configuration-plan:${targetConfigId}:${runId.slice(4)}`,
    appExecutionApproval };
  const leaseToken = "lease_configuration_compat";
  await f.db.prepare(`insert into runs(id,space_id,source_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, workspaceId, source.id, "compatibility_check", "running",
      leaseToken, Date.now(), JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    runId, planRunId: runId, requestedBy: owner, phase: "compatibility_check",
    sourceId: source.id, sourceSnapshotId: snapshot.id, sourceArchiveRef: archiveRef,
    sourceArchiveDigest: archiveDigest, modulePath: ".", requireProviderMirror: false,
    allowedProviders: [], ownershipEpoch: 1, appManagementEpoch: 0 };
  const control = { runLease: { runId, leaseToken } };
  const issued = await writeD1CustomerRunnerApproval(f.options, host, invocation, control);
  expect(issued.executionApproved).toBe(true);
  const reader = readD1CustomerRunnerApprovedTask(f.options, host);
  expect(await reader(await stableJsonDigest(invocation))).toBeDefined();
  const check = await claimD1ConnectionLaunch(f.db, invocation, control, issued, host.hostOptionId);
  await check();
  await f.db.prepare("update runs set installation_id=? where id=?")
    .bind(capsule.id,runId).run();
  expect(await reader(await stableJsonDigest(invocation))).toBeDefined();
  await check();
  await f.db.prepare("update runs set status='succeeded',run_json=? where id=?")
    .bind(JSON.stringify({ ...run, status: "succeeded" }),runId).run();
  await f.db.prepare("update capsules set install_config_id=?,record_json=json_set(record_json,'$.installConfigId',?) where id=?")
    .bind(targetConfigId,targetConfigId,capsule.id).run();
  const plan = { id: planId, type: "plan", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId: capsule.id, createdBy: owner, operation: "create", runnerProfileId: f.profileId,
    ownershipEpoch: 1, appManagementEpoch: 0, baseStateGeneration: 0,
    capsuleCurrentStateVersionId: null,
    capsuleExecutionAuthorityEpoch: physical!.execution_authority_epoch,
    sourceSnapshotId: snapshot.id, source: { kind: "git", modulePath: "." },
    origin: { kind: "configuration" },
    runnerAssignment: { runnerProfileId: f.profileId, executorId: target.executorId,
      selfManaged: true, connectionBacked: true, appExecutionApproval } };
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(planId,workspaceId,capsule.id,"plan","running",
      "lease_configuration_plan",Date.now(),JSON.stringify(plan)).run();
  const planInvocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    runId: planId, planRunId: planId, requestedBy: owner, phase: "plan" };
  const planControl = { runLease: { runId: planId, leaseToken: "lease_configuration_plan" } };
  const planApproval = await writeD1CustomerRunnerApproval(f.options, host, planInvocation, planControl);
  expect((await reader(await stableJsonDigest(planInvocation)))?.approval.approvalId)
    .toBe(planApproval.approvalId);
  const planCheck = await claimD1ConnectionLaunch(f.db, planInvocation, planControl,
    planApproval, host.hostOptionId);
  await planCheck();
  await f.db.prepare("update capsules set execution_authority_epoch=execution_authority_epoch+1 where id=?")
    .bind(capsule.id).run();
  expect(await reader(await stableJsonDigest(planInvocation))).toBeUndefined();
  await expect(planCheck()).rejects.toThrow("not admitted");
});

test("scheduled uninstall review is bound to its one reservation and cancellation revokes the launch", async () => {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_cf_authority", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const capsule = f.seeded.capsule;
  await new D1AppOwnershipStore(f.db, f.store).initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: owner, ownershipEpoch: 1,
    managementState: "active", managementEpoch: 0, storageRoot: `apps/${capsule.id}`,
  });
  const host = { hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner, workspaceId)).options[0]!;
  const registration = (await port.register({ subject: owner, workspaceId,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const planRunId = `plan_${"d".repeat(64)}`, uninstallId = "uninstall_app_once";
  const physical = await f.db.prepare("select execution_authority_epoch from capsules where id=?")
    .bind(capsule.id).first<{ execution_authority_epoch: number }>();
  const appExecutionApproval = { reviewId: `aer_${Date.now()}_${"c".repeat(32)}_${"d".repeat(64)}`,
    action: "uninstall", operation: "destroy", actor: owner, workspaceId,
    workspaceManagementEpoch: (await f.store.getWorkspaceManagement(workspaceId))!.managementEpoch,
    capsuleId: capsule.id, ownershipEpoch: 1, appManagementEpoch: 0,
    runnerProfileId: f.profileId, baseStateGeneration: 0, currentStateVersionId: null,
    computeProvider: "customer", registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision };
  const uninstall = { id: uninstallId, revision: 1, phase: "scheduled",
    requester: { subject: owner, appExecutionApproval }, destroyPlanRunId: planRunId };
  await f.db.prepare(`update capsules set status='uninstalled',
    record_json=json_set(record_json,'$.status','uninstalled','$.uninstall',json(?)) where id=?`)
    .bind(JSON.stringify(uninstall),capsule.id).run();
  const plan = { id: planRunId, type: "destroy_plan", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId: capsule.id, createdBy: owner, operation: "destroy", runnerProfileId: f.profileId,
    ownershipEpoch: 1, appManagementEpoch: 0, baseStateGeneration: 0,
    capsuleCurrentStateVersionId: null,
    capsuleExecutionAuthorityEpoch: physical!.execution_authority_epoch,
    sourceDigest: `sha256:${"1".repeat(64)}`, variablesDigest: `sha256:${"2".repeat(64)}`,
    policyDecisionDigest: `sha256:${"3".repeat(64)}`,
    origin: { kind: "scheduled_uninstall", uninstallId },
    runnerAssignment: { runnerProfileId: f.profileId, executorId: target.executorId,
      selfManaged: true, connectionBacked: true, appExecutionApproval } };
  const leaseToken = "lease_app_uninstall_once";
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(planRunId,workspaceId,capsule.id,"destroy_plan","running",
      leaseToken,Date.now(),JSON.stringify(plan)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    runId: planRunId, planRunId, requestedBy: owner, phase: "plan" };
  const control = { runLease: { runId: planRunId, leaseToken } };
  const issued = await writeD1CustomerRunnerApproval(f.options, host, invocation, control);
  const reader = readD1CustomerRunnerApprovedTask(f.options, host);
  expect(await reader(await stableJsonDigest(invocation))).toBeDefined();
  const check = await claimD1ConnectionLaunch(f.db, invocation, control, issued, host.hostOptionId);
  await check();
  // The dashboard records its review on the Plan, never on the destroy Run.
  const succeeded = { ...plan, status: "succeeded", policy: { status: "passed" },
    requiresApproval: true, approval: { approvedBy: owner, approvedAt: Date.now() },
    planDigest: `sha256:${"4".repeat(64)}`,
    planArtifact: { kind: "runner-local", ref: "opaque", digest: `sha256:${"5".repeat(64)}` } };
  await f.db.prepare("update runs set status='succeeded',run_json=? where id=?")
    .bind(JSON.stringify(succeeded),planRunId).run();
  await f.db.prepare("update capsules set record_json=json_set(record_json,'$.uninstall.phase','destroying') where id=?")
    .bind(capsule.id).run();
  const destroyRunId = "destroy_app_uninstall_once";
  const destroy = { id: destroyRunId, type: "destroy_apply", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId: capsule.id, createdBy: owner, operation: "destroy",
    runnerProfileId: f.profileId, planRunId,
    expected: { planRunId, capsuleId: capsule.id, runnerProfileId: f.profileId,
      sourceDigest: succeeded.sourceDigest, variablesDigest: succeeded.variablesDigest,
      policyDecisionDigest: succeeded.policyDecisionDigest, planDigest: succeeded.planDigest,
      planArtifactDigest: succeeded.planArtifact.digest, currentStateVersionId: null,
      capsuleExecutionAuthorityEpoch: succeeded.capsuleExecutionAuthorityEpoch } };
  const destroyLease = "lease_app_destroy_once";
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(destroyRunId,workspaceId,capsule.id,"destroy_apply","running",
      destroyLease,Date.now(),JSON.stringify(destroy)).run();
  const destroyInvocation = { ...invocation, runId: destroyRunId, phase: "destroy" as const };
  const destroyControl = { runLease: { runId: destroyRunId, leaseToken: destroyLease } };
  const { approval: _approval, ...unapproved } = succeeded;
  const setPlan = (value: object) => f.db.prepare("update runs set run_json=? where id=?")
    .bind(JSON.stringify(value),planRunId).run();
  await setPlan(unapproved);
  await expect(writeD1CustomerRunnerApproval(f.options, host, destroyInvocation, destroyControl))
    .rejects.toThrow("approval unavailable");
  await setPlan(succeeded);
  const destroyApproval = await writeD1CustomerRunnerApproval(f.options, host,
    destroyInvocation, destroyControl);
  const checkDestroy = await claimD1ConnectionLaunch(f.db, destroyInvocation,
    destroyControl, destroyApproval, host.hostOptionId);
  await checkDestroy();
  await f.db.prepare(`update capsules set record_json=json_set(record_json,'$.uninstall.phase','cancelled') where id=?`)
    .bind(capsule.id).run();
  expect(await reader(await stableJsonDigest(destroyInvocation))).toBeUndefined();
  await expect(checkDestroy()).rejects.toThrow("not admitted");
});

test("private Cloudflare owner profile accepts verified deployment account only with explicit host authority", async () => {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_cf_authority", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const deploymentOnly = { ...connection, credentialVerification: {
    ...connection.credentialVerification,
    capabilities: ["cloudflare.account-workers-subdomain.v1"],
  } };
  await f.store.putConnection(deploymentOnly);
  const revision = await stableJsonDigest(deploymentOnly);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision })).slice(7);
  await f.store.putRunnerProfile({ ...createDefaultRunnerProfiles(1)[0]!, id: profileId,
    executorId: target.executorId, executionEvidenceAuthority: authority });
  const pin = { kind: "cloudflare", profileId, connectionId: connection.id,
    ownerAccountId: owner, workspaceId, executorId: target.executorId,
    imageDigest: target.imageDigest, accountId, imageName: "CustomerRunner",
    instance: "lite", serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST",
    launchAuthority: "private-container-host-v1" };
  expect(validateCloudflarePrivateContainerHostConnection(
    await f.store.getConnection(connection.id),accountId)).toMatchObject({ ok: true });
  const pinned = cloudflareCustomerRunnerAuthorityFor({ TAKOSUMI_CONTROL_DB: f.db,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(pin) });
  expect(pinned.options.launchAuthority).toBe("private-container-host-v1");
  expect(await pinned.options.imagePolicy.verify(target)).toMatchObject({ trusted: true });
  expect(await pinned.options.canRunInWorkspace(owner,workspaceId)).toBe(true);
  expect((await proposeD1CustomerRunner(f.db,target,pinned.host)).profileId).toBe(profileId);
  const profile = (raw: object) => {
    const parsed = cloudflareCustomerRunnerAuthorityFor({ TAKOSUMI_CONTROL_DB: f.db,
      TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(raw) });
    const handler = createCustomerRunnerOwnerHandler({ ...parsed.options,
      readApprovedTask: async () => undefined });
    return handler(new Request("https://customer-runner-owner.internal/v1/runner-owner/profile", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId, nonce: crypto.randomUUID() }),
    }));
  };
  const current = await profile(pin);
  expect(current.status).toBe(200);
  expect(await current.json()).toMatchObject({ profileId,
    launchAuthority: "private-container-host-v1", accountId });
  expect((await profile({ ...pin, launchAuthority: undefined })).status).toBe(403);
  expect((await profile({ ...pin, accountId: "b".repeat(32) })).status).toBe(403);
  await f.store.putConnection({ ...deploymentOnly, displayName: "Changed after review" });
  expect((await profile(pin)).status).toBe(403);
});

async function fixture(seed: SeedCapsuleModelOptions = {}, throughMigrationVersion?: number) {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, throughMigrationVersion === undefined
    ? {} : { throughMigrationVersion });
  const store = createCloudflareD1OpenTofuControlStore(db,
    throughMigrationVersion === undefined ? {} : { schemaMode: "predeployed" });
  const seeded = await seedCapsuleModel(store, { workspaceId, requiredProviders: [], ...seed });
  await store.putConnection(connection);
  const revision = await stableJsonDigest(connection);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision })).slice(7);
  await store.putRunnerProfile({ ...createDefaultRunnerProfiles(1)[0]!, id: profileId,
    executorId: target.executorId, executionEvidenceAuthority: authority });
  const approvals = new Map<string, CustomerRunnerApprovedTask>();
  const options = { db, target, profileId, accountId, imageName: "CustomerRunner",
    instance: "lite" as const,
    imagePolicy: { standardExecutorId: target.executorId,
      standardImageDigest: target.imageDigest, label: "Customer Cloudflare",
      verify: async () => ({ imageDigest: target.imageDigest, trusted: true, compatible: true }) },
    canRunInWorkspace: async (account: string, workspace: string) => account === owner && workspace === workspaceId,
    readApprovedTask: async (digest: string) => approvals.get(digest),
  };
  const query = (path: "profile" | "task", value: object, handle = createCustomerRunnerOwnerHandler(options)) =>
    handle(new Request(`https://customer-runner-owner.internal/v1/runner-owner/${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
    }));
  return { db, store, seeded, profileId, approvals, options, query };
}

test("private customer owner reads a pre-approved SourceSync from current D1 authority", async () => {
  const f = await fixture();
  const planId = "gip_0123456789abcdef", runId = "ssr_owner_1";
  const sourceId = deterministicInstallSourceId(planId);
  const capsuleId = deterministicInitialCapsuleId(planId);
  const url = "https://example.test/app.git", archiveRef = "apps/cap_1/sources/src_1/snapshots/snap_1/source.tar.zst";
  const source = { id: sourceId, workspaceId, ownerCapsuleId: capsuleId,
    createdByInstallPlanId: planId, status: "active", url };
  const plan = { id: planId, workspaceId, workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    actorSubject: owner, createdBy: owner,
    operation: "install", mode: "attempt", phase: "syncing_source", sourceId,
    source: { url, ref: "main", path: "." }, options: { runnerProfileId: f.profileId },
    expiresAt: new Date(Date.now()+60_000).toISOString() };
  const run = { id: runId, kind: "source_sync", status: "running", workspaceId, sourceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    runnerProfileId: f.profileId, actorAccountId: owner, url, ref: "main", path: ".", archiveRef };
  await f.db.prepare(`insert into sources(id,space_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?)`).bind(sourceId, workspaceId, "active", JSON.stringify(source), time, time).run();
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, owner, "hash", "digest", "syncing_source", 1,
      JSON.stringify(plan), time, time).run();
  await f.db.prepare(`insert into runs(id,space_id,source_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, workspaceId, sourceId, "source_sync", "running",
      "lease_current", Date.now(), JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: await stableJsonDigest(connection), capsuleId, runId, planRunId: runId,
    requestedBy: owner, phase: "source_sync", sourceId, sourceUrl: url,
    sourceRef: "main", sourcePath: ".", sourceArchiveRef: archiveRef };
  const approval = { executionApproved: true, spendingApproved: true,
    approvalId: "approved_current", expiresAt: Date.now()+60_000 };
  const digest = await stableJsonDigest(invocation);
  f.approvals.set(digest, { invocation, approval, leaseToken: "lease_current" });
  const nonce = crypto.randomUUID();
  expect((await f.query("profile", { profileId: f.profileId, nonce })).status).toBe(200);
  const response = await f.query("task", { invocationDigest: digest, nonce });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ nonce, leaseCurrent: true,
    invocationDigest: digest, invocation, executionApproved: true, spendingApproved: true,
    imageName: "CustomerRunner", instance: "lite" });
  const binding = { fetch: createCustomerRunnerOwnerHandler(f.options) };
  expect(await readCurrentCustomerRunnerProfile(binding, f.profileId)).toMatchObject({
    profileId: f.profileId, enrollmentCurrent: true,
  });
  expect(await readCurrentCustomerRunnerTask(binding, digest)).toMatchObject({
    invocationDigest: digest, invocation, leaseCurrent: true,
  });
  expect((await f.query("task", { invocationDigest: "sha256:"+"0".repeat(64), nonce })).status).toBe(403);
  expect((await f.query("profile", { profileId: f.profileId, nonce },
    createCustomerRunnerOwnerHandler({ ...f.options, readApprovedTask: undefined }))).status).toBe(503);
  f.approvals.delete(digest);
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(403);
  f.approvals.set(digest, { invocation, approval: { ...approval, spendingApproved: false }, leaseToken: "lease_current" });
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(403);
  f.approvals.set(digest, { invocation, approval, leaseToken: "lease_current" });
  await f.db.prepare("update runs set lease_token='successor' where id=?").bind(runId).run();
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(403);
  await f.db.prepare("update runs set lease_token='lease_current' where id=?").bind(runId).run();
  await f.db.prepare("insert into connection_runner_launches(run_id,approval_digest,invocation_digest) values (?,?,?)")
    .bind(runId, "sha256:"+"4".repeat(64), digest).run();
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(403);
  await f.db.prepare("update connections set status='revoked' where id=?").bind(connection.id).run();
  expect((await f.query("profile", { profileId: f.profileId, nonce })).status).toBe(403);
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(403);
});

test("customer owner mints one SourceSync approval only from explicit persisted Run consent", async () => {
  const f = await fixture({}, 83);
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_cf_authority", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const host = { hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner, workspaceId)).options[0]!;
  const registration = (await port.register({ subject: owner, workspaceId,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const planId = "gip_1122334455667788", runId = "ssr_approval_test";
  const sourceId = deterministicInstallSourceId(planId), capsuleId = deterministicInitialCapsuleId(planId);
  const url = "https://example.test/app.git";
  const archiveRef = `apps/${capsuleId}/sources/${sourceId}/snapshots/${runId}/source.tar.zst`;
  const source = { id: sourceId, workspaceId, ownerCapsuleId: capsuleId,
    createdByInstallPlanId: planId, status: "active", url };
  const consent = { phase: "source_preparation", scope: "account", actorAccountId: owner,
    workspaceId, runnerProfileId: f.profileId, registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision };
  const plan = { id: planId, workspaceId, workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    actorSubject: owner, createdBy: owner,
    operation: "install", mode: "attempt", phase: "syncing_source", sourceId,
    source: { url, ref: "main", path: "." }, options: { runnerProfileId: f.profileId },
    customerPreparationConsent: consent, expiresAt: new Date(Date.now()+60_000).toISOString() };
  const run = { id: runId, kind: "source_sync", status: "running", workspaceId, sourceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    runnerProfileId: f.profileId, actorAccountId: owner, url, ref: "main", path: ".", archiveRef };
  await f.db.prepare(`insert into sources(id,space_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?)`).bind(sourceId, workspaceId, "active", JSON.stringify(source), time, time).run();
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, owner, "hash", "digest", "syncing_source", 1,
      JSON.stringify(plan), time, time).run();
  const leaseToken = "lease_approved_once";
  await f.db.prepare(`insert into runs(id,space_id,source_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, workspaceId, sourceId, "source_sync", "running",
      leaseToken, Date.now(), JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId, runId, planRunId: runId,
    requestedBy: owner, phase: "source_sync", sourceId, sourceUrl: url,
    sourceRef: "main", sourcePath: ".", sourceArchiveRef: archiveRef };
  const control = { runLease: { runId, leaseToken } };
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, customerPreparationConsent: undefined }),planId).run();
  await expect(writeD1CustomerRunnerApproval(f.options, host, invocation, control)).rejects.toThrow("unavailable");
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify(plan),planId).run();
  const cloudflarePin = { kind: "cloudflare", profileId: f.profileId,
    connectionId: connection.id, ownerAccountId: owner, workspaceId,
    executorId: target.executorId, imageDigest: target.imageDigest, accountId,
    imageName: "CustomerRunner", instance: "lite",
    serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST", label: "Customer Cloudflare" };
  const primarySessions: string[] = [];
  const sessionDb = Object.assign(Object.create(f.db) as typeof f.db, {
    withSession(constraint: string) {
      primarySessions.push(constraint);
      return f.db;
    },
  });
  const mainEnv = { TAKOSUMI_CONTROL_DB: sessionDb,
    TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST: authority.controllerArtifact.digest,
    TAKOSUMI_RUNNER_ARTIFACT_DIGEST: authority.runnerArtifact.digest,
    TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST: authority.executorArtifact.digest,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([cloudflarePin]),
    CUSTOMER_RUNNER_CLOUD_HOST: { fetch: async () => new Response(null, { status: 503 }) },
  } as unknown as CloudflareWorkerEnv;
  const receiptStorage = {
    get: async (key: string) => key === "run"
      ? { kind: "takosumi.opentofu-run-owner@v1", workspaceId, runId, status: "running" }
      : undefined,
    sync: async () => {}, transaction: async (callback: (store: unknown) => unknown) => callback({}),
  } as unknown as Parameters<typeof ownerRunnerComposition>[2];
  const composed = ownerRunnerComposition(mainEnv, customerRunnerRegistrationsFor(mainEnv), receiptStorage);
  expect(primarySessions).toEqual([]);
  const issued = await composed.connectionRunners![0]!.host.authorize(invocation, control);
  expect(issued.executionApproved && issued.spendingApproved).toBe(true);
  expect(primarySessions).toContain("first-primary");
  const afterFirstAuthorization = primarySessions.length;
  expect((await composed.connectionRunners![0]!.host.authorize(invocation, control)).approvalId)
    .toBe(issued.approvalId);
  expect(primarySessions.length).toBeGreaterThan(afterFirstAuthorization);
  expect(JSON.stringify((await f.db.prepare("select * from customer_runner_task_approvals").all()).results))
    .not.toContain(leaseToken);
  expect((await writeD1CustomerRunnerApproval(f.options, host, invocation, control)).approvalId)
    .toBe(issued.approvalId);
  const reader = readD1CustomerRunnerApprovedTask(f.options, host);
  const invocationDigest = await stableJsonDigest(invocation);
  expect((await reader(invocationDigest))?.approval.approvalId).toBe(issued.approvalId);
  const handler = createCustomerRunnerOwnerHandler({ ...f.options, readApprovedTask: reader });
  expect((await f.query("task", { invocationDigest, nonce: crypto.randomUUID() }, handler)).status).toBe(200);
  const nodeDb = new DatabaseSync(":memory:");
  try {
    const local = createRunnerTaskApprovalStore(nodeDb);
    local.enroll(f.profileId,target.imageDigest);
    const nodeHost = runnerTaskHandler({ database: nodeDb, profileId: f.profileId,
      imageDigest: target.imageDigest, capacity: 1,
      enrolled: async () => local.isEnrolled(f.profileId,target.imageDigest),
      lookupApproval: digest => local.lookupApproval(digest,{ profileId:f.profileId,imageDigest:target.imageDigest }),
      delegatedApproval: { target: { connectionId: connection.id,
        connectionRevision: option.expectedConnectionRevision, ownerAccountId: owner,
        workspaceId, executorId: target.executorId }, approve: input => local.approve(input) },
    });
    let loseImportReply = true;
    const authorize = remoteRunnerDelegatedApproval({ origin: "https://runner.invalid",
      client: { async fetch(request) {
        const result = await nodeHost(request);
        if (loseImportReply && new URL(request.url).pathname.endsWith("/approve")) {
          loseImportReply = false;
          throw Error("lost import reply");
        }
        return result;
      } } },f.options,host);
    await expect(authorize(invocation,control)).rejects.toThrow("lost import reply");
    expect((await authorize(invocation,control)).approvalId).toBe(issued.approvalId);
    await f.db.prepare("update git_install_plans set record_json=? where id=?")
      .bind(JSON.stringify({ ...plan, customerPreparationConsent: undefined }),planId).run();
    await expect(authorize(invocation,control)).rejects.toThrow("approval unavailable");
    await f.db.prepare("update git_install_plans set record_json=? where id=?")
      .bind(JSON.stringify(plan),planId).run();
  } finally { nodeDb.close(); }
  const authorityEnv = { TAKOSUMI_CONTROL_DB: f.db,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(cloudflarePin) };
  const queryAuthority = () => customerRunnerAuthority.fetch(new Request(
    `https://customer-runner-owner.internal/v1/runner-owner/task`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ invocationDigest, nonce: crypto.randomUUID() }),
    }), authorityEnv);
  const ownerAuthority = cloudflareCustomerRunnerAuthorityFor(authorityEnv);
  expect(validateCloudflareContainerConnection(await f.store.getConnection(connection.id), accountId)).toMatchObject({ ok: true });
  expect(await ownerAuthority.options.imagePolicy.verify(target)).toMatchObject({ trusted: true, compatible: true });
  expect(await ownerAuthority.options.canRunInWorkspace(owner, workspaceId)).toBe(true);
  expect(await currentD1CustomerRunnerEnrollment(f.db, ownerAuthority.host)).toMatchObject({ id: registration.id });
  expect(await readD1CustomerRunnerApprovedTask(ownerAuthority.options, ownerAuthority.host)(invocationDigest)).toBeDefined();
  expect((await queryAuthority()).status).toBe(200);
  const wrongAccountEnv = { ...authorityEnv,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify({ ...cloudflarePin,
      accountId: "b".repeat(32) }) };
  expect((await customerRunnerAuthority.fetch(new Request(
    "https://customer-runner-owner.internal/v1/runner-owner/profile", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId: f.profileId, nonce: crypto.randomUUID() }),
    }), wrongAccountEnv)).status).toBe(403);
  expect((await customerRunnerAuthority.fetch(new Request("https://untrusted.example/v1/runner-owner/task"), authorityEnv)).status).toBe(404);
  expect((await customerRunnerAuthority.fetch(new Request("https://customer-runner-owner.internal/v1/runner-owner/task"),
    { TAKOSUMI_CONTROL_DB: f.db })).status).toBe(503);
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, customerPreparationConsent: undefined }),planId).run();
  expect(await reader(invocationDigest)).toBeUndefined();
  expect((await queryAuthority()).status).toBe(403);
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify(plan),planId).run();
  await f.db.prepare("update runs set lease_token='revoked' where id=?").bind(runId).run();
  expect(await reader(invocationDigest)).toBeUndefined();
  await f.db.prepare("update runs set lease_token=? where id=?").bind(leaseToken,runId).run();
  expect(await port.remove({ subject: owner, id: registration.id, expectedRevision: 1 })).toBe(true);
  expect(await reader(invocationDigest)).toBeUndefined();
  expect((await queryAuthority()).status).toBe(403);
});

test("private customer owner refuses an app Run after owner or lease change", async () => {
  const f = await fixture();
  const capsule = f.seeded.capsule;
  const owners = new D1AppOwnershipStore(f.db, f.store);
  await owners.initializeOwnershipIfMissing({ capsuleId: capsule.id, ownerAccountId: owner,
    ownershipEpoch: 1, managementState: "active", managementEpoch: 0,
    storageRoot: "apps/"+capsule.id });
  const runId = "plan_owner_1";
  const run = { id: runId, type: "plan", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId: capsule.id, createdBy: owner, runnerProfileId: f.profileId,
    ownershipEpoch: 1, appManagementEpoch: 0,
    runnerAssignment: { runnerProfileId: f.profileId, executorId: target.executorId,
      selfManaged: true, connectionBacked: true } };
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, workspaceId, capsule.id, "plan", "running",
      "lease_plan", Date.now(), JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: await stableJsonDigest(connection), capsuleId: capsule.id,
    runId, planRunId: runId, requestedBy: owner, phase: "plan" };
  const approval = { executionApproved: true, spendingApproved: true,
    approvalId: "approved_plan", expiresAt: Date.now()+60_000 };
  const digest = await stableJsonDigest(invocation);
  f.approvals.set(digest, { invocation, approval, leaseToken: "lease_plan" });
  const nonce = crypto.randomUUID();
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(200);
  await f.db.prepare("update capsules set owner_account_id='different' where id=?").bind(capsule.id).run();
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(403);
  await f.db.prepare("update capsules set owner_account_id=? where id=?").bind(owner, capsule.id).run();
  await f.db.prepare("update runs set heartbeat_at=1 where id=?").bind(runId).run();
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(403);
});

test("customer app Plan needs the second explicit Plan/Apply consent", async () => {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_account_runner", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const host = { registrationScope: "account" as const, hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner)).options[0]!;
  const registration = (await port.register({ subject: owner,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const capsule = f.seeded.capsule;
  const owners = new D1AppOwnershipStore(f.db, f.store);
  await owners.initializeOwnershipIfMissing({ capsuleId: capsule.id, ownerAccountId: owner,
    ownershipEpoch: 1, managementState: "active", managementEpoch: 0,
    storageRoot: "apps/"+capsule.id });
  const planId = "gip_abcdef0123456789", runId = "plan_customer_once";
  const consent = { phase: "plan_apply", scope: "account", actorAccountId: owner,
    workspaceId, runnerProfileId: f.profileId, registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    planRunId: runId, confirmedGeneration: 1 };
  const plan = { id: planId, workspaceId, workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    actorSubject: owner, createdBy: owner,
    operation: "install", mode: "attempt", phase: "planning", generation: 2,
    capsuleId: capsule.id, options: { runnerProfileId: f.profileId },
    expiresAt: new Date(Date.now()+60_000).toISOString() };
  const run = { id: runId, type: "plan", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId: capsule.id, createdBy: owner, runnerProfileId: f.profileId,
    initialInstall: { attemptId: planId }, ownershipEpoch: 1, appManagementEpoch: 0,
    runnerAssignment: { runnerProfileId: f.profileId, executorId: target.executorId,
      selfManaged: true, connectionBacked: true } };
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, owner, "hash", "digest", "planning", 2,
      JSON.stringify(plan), time, time).run();
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, workspaceId, capsule.id, "plan", "running",
      "lease_plan_once", Date.now(), JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    runId, planRunId: runId, requestedBy: owner, phase: "plan" };
  const control = { runLease: { runId, leaseToken: "lease_plan_once" } };
  await expect(writeD1CustomerRunnerApproval(f.options, host, invocation, control)).rejects.toThrow("unavailable");
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, customerPlanApplyConsent: { ...consent, preferenceScope: "account" } }),planId).run();
  await expect(writeD1CustomerRunnerApproval(f.options, host, invocation, control)).rejects.toThrow("unavailable");
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, customerPlanApplyConsent: consent }),planId).run();
  const approval = await writeD1CustomerRunnerApproval(f.options, host, invocation, control);
  expect(approval.spendingApproved).toBe(true);
  let opened = false, authorized = false;
  const candidate = withD1CustomerRunnerEnrollment(f.db,host,{
    target, trustedProfileId:f.profileId,
    profile: { ...createDefaultRunnerProfiles(1)[0]!, executionEvidenceAuthority:authority },
    host: { imagePolicy:f.options.imagePolicy,canRunInWorkspace:f.options.canRunInWorkspace,
      authorize: async () => {
        authorized = true;
        await f.db.prepare("update git_install_plans set record_json=? where id=?")
          .bind(JSON.stringify(plan),planId).run();
        return approval;
      },
      async withIsolatedRunner() { opened=true; throw Error("must not open"); } },
  });
  const composed = await d1ConnectionRunnerComposition(f.db,[candidate]);
  const runner = composed.executors!.get(target.executorId)!;
  await expect(runner.plan({ planRun:run, runnerProfile:composed.profiles[0]! } as never,control))
    .rejects.toThrow("not admitted");
  expect(authorized).toBe(true);
  expect(opened).toBe(false);
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, customerPlanApplyConsent:consent }),planId).run();
  const checkClaim = await claimD1ConnectionLaunch(f.db, invocation, control, approval, host.hostOptionId);
  await checkClaim();
  await expect(claimD1ConnectionLaunch(f.db, invocation, control, approval, host.hostOptionId))
    .rejects.toThrow("not admitted");
  const reader = readD1CustomerRunnerApprovedTask(f.options, host);
  expect((await reader(await stableJsonDigest(invocation)))?.approval.approvalId).toBe(approval.approvalId);
  expect(await port.remove({ subject: owner, id: registration.id, expectedRevision: 1 })).toBe(true);
  const successor = await port.register({ subject: owner,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true });
  expect(successor.registration.id).not.toBe(registration.id);
  await expect(checkClaim()).rejects.toThrow("not admitted");
  expect(await reader(await stableJsonDigest(invocation))).toBeUndefined();
  await f.db.prepare("update git_install_plans set phase='failed' where id=?").bind(planId).run();
  expect(await reader(await stableJsonDigest(invocation))).toBeUndefined();
});

test("personal Workspace registration may use only its owner's current account preference for a first install", async () => {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_personal_account_preference", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const host = { hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner, workspaceId)).options[0]!;
  const registration = (await port.register({ subject: owner, workspaceId,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const capsule = f.seeded.capsule;
  await new D1AppOwnershipStore(f.db, f.store).initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: owner, ownershipEpoch: 1,
    managementState: "active", managementEpoch: 0,
    storageRoot: `apps/${capsule.id}`,
  });
  const planId = "gip_personal_account_preference", runId = "plan_personal_account_preference";
  const consent = { phase: "plan_apply", scope: "workspace", preferenceScope: "account",
    actorAccountId: owner, workspaceId, runnerProfileId: f.profileId,
    runnerPreferenceRevision: 1, registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    planRunId: runId, confirmedGeneration: 1 };
  const plan = { id: planId, workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    actorSubject: owner, createdBy: owner, operation: "install", mode: "attempt",
    phase: "planning", generation: 2, capsuleId: capsule.id,
    options: { runnerProfileId: f.profileId }, customerPlanApplyConsent: consent,
    expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const run = { id: runId, type: "plan", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId: capsule.id, createdBy: owner, runnerProfileId: f.profileId,
    initialInstall: { attemptId: planId }, ownershipEpoch: 1, appManagementEpoch: 0,
    runnerAssignment: { runnerProfileId: f.profileId, executorId: target.executorId,
      selfManaged: true, connectionBacked: true } };
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, owner, "hash", "digest", "planning", 2,
      JSON.stringify(plan), time, time).run();
  const leaseToken = "lease_personal_account_preference";
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, workspaceId, capsule.id, "plan", "running",
      leaseToken, Date.now(), JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    runId, planRunId: runId, requestedBy: owner, phase: "plan" };
  const control = { runLease: { runId, leaseToken } };
  const writePlan = (value: object) => f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify(value), planId).run();
  const rejected = () => expect(writeD1CustomerRunnerApproval(f.options, host, invocation, control))
    .rejects.toThrow("unavailable");
  await rejected(); // No saved account preference is not implicit consent.
  await f.db.prepare(`insert into install_runner_preferences
    (actor_subject,scope_key,revision,runner_profile_id) values (?,?,?,?)`)
    .bind(owner, "account", 1, f.profileId).run();
  await writePlan({ ...plan, customerPlanApplyConsent: { ...consent, scope: "account" } });
  await rejected(); // The registration is still Workspace-scoped.
  await writePlan({ ...plan, customerPlanApplyConsent: { ...consent, actorAccountId: "other" } });
  await rejected();
  await writePlan({ ...plan, customerPlanApplyConsent: { ...consent, workspaceId: "other_workspace" } });
  await rejected();
  await writePlan({ ...plan, customerPlanApplyConsent: { ...consent, registrationRevision: 2 } });
  await rejected();
  await writePlan({ ...plan, customerPlanApplyConsent: { ...consent, runnerPreferenceRevision: undefined } });
  await rejected();
  await writePlan({ ...plan, delegateCapsuleId: "delegate_other" });
  await rejected();
  await writePlan(plan);
  await f.db.prepare("update install_runner_preferences set revision=2 where actor_subject=? and scope_key='account'")
    .bind(owner).run();
  await rejected();
  await f.db.prepare("update install_runner_preferences set revision=1,runner_profile_id='different' where actor_subject=? and scope_key='account'")
    .bind(owner).run();
  await rejected();
  await f.db.prepare("update install_runner_preferences set runner_profile_id=? where actor_subject=? and scope_key='account'")
    .bind(f.profileId, owner).run();
  await f.db.prepare(`update workspace_members set status='suspended',
    record_json=json_set(record_json,'$.status','suspended') where workspace_id=? and account_id=?`)
    .bind(workspaceId, owner).run();
  await rejected();
  await f.db.prepare(`update workspace_members set status='active',
    record_json=json_set(record_json,'$.status','active') where workspace_id=? and account_id=?`)
    .bind(workspaceId, owner).run();
  await f.db.prepare("update workspaces set record_json=json_set(record_json,'$.ownerUserId','other') where id=?")
    .bind(workspaceId).run();
  await rejected();
  await f.db.prepare("update workspaces set record_json=json_set(record_json,'$.ownerUserId',?) where id=?")
    .bind(owner, workspaceId).run();
  const approved = await writeD1CustomerRunnerApproval(f.options, host, invocation, control);
  expect(approved.spendingApproved).toBe(true);
  const reader = readD1CustomerRunnerApprovedTask(f.options, host);
  const invocationDigest = await stableJsonDigest(invocation);
  expect(await reader(invocationDigest)).toBeDefined();
  await f.db.prepare("update install_runner_preferences set revision=2 where actor_subject=? and scope_key='account'")
    .bind(owner).run();
  expect(await reader(invocationDigest)).toBeUndefined();
  await f.db.prepare("update install_runner_preferences set revision=1 where actor_subject=? and scope_key='account'")
    .bind(owner).run();
  expect(await reader(invocationDigest)).toBeDefined();
  await f.store.putWorkspace({ ...f.seeded.workspace, id: "workspace_earlier_personal",
    handle: "earlier-personal", ownerUserId: owner,
    createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z" });
  await f.db.prepare("update workspaces set management_state='frozen' where id='workspace_earlier_personal'").run();
  expect(await reader(invocationDigest)).toBeUndefined();
  await f.db.prepare("update workspaces set record_json=json_set(record_json,'$.archivedAt',?) where id='workspace_earlier_personal'")
    .bind("2026-12-17T00:00:00.000Z").run();
  expect(await reader(invocationDigest)).toBeDefined();
  await port.remove({ subject: owner, id: registration.id, expectedRevision: registration.revision });
  expect(await reader(invocationDigest)).toBeUndefined();
});

test("first-install SourceSync keeps Workspace enrollment while checking the account preference", async () => {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_preparation_account_preference", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const host = { hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner, workspaceId)).options[0]!;
  const registration = (await port.register({ subject: owner, workspaceId,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const planId = "gip_9876543210abcdef", runId = "ssr_personal_preference";
  const sourceId = deterministicInstallSourceId(planId), capsuleId = deterministicInitialCapsuleId(planId);
  const url = "https://example.test/account-preference.git";
  const archiveRef = `apps/${capsuleId}/sources/${sourceId}/snapshots/${runId}/source.tar.zst`;
  const consent = { phase: "source_preparation", scope: "workspace", preferenceScope: "account",
    actorAccountId: owner, workspaceId, runnerProfileId: f.profileId,
    runnerPreferenceRevision: 8, registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision };
  const plan = { id: planId, workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    actorSubject: owner, createdBy: owner, operation: "install", mode: "attempt",
    phase: "syncing_source", sourceId, source: { url, ref: "main", path: "." },
    options: { runnerProfileId: f.profileId }, customerPreparationConsent: consent,
    expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const run = { id: runId, kind: "source_sync", status: "running", workspaceId, sourceId,
    coordinatorPlanId: planId, workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    runnerProfileId: f.profileId, actorAccountId: owner, url, ref: "main", path: ".", archiveRef };
  const source = { id: sourceId, workspaceId, ownerCapsuleId: capsuleId,
    createdByInstallPlanId: planId, status: "active", url };
  await f.db.prepare(`insert into sources(id,space_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?)`).bind(sourceId, workspaceId, "active", JSON.stringify(source), time, time).run();
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, owner, "hash", "digest", "syncing_source", 1,
      JSON.stringify(plan), time, time).run();
  const leaseToken = "lease_source_personal_preference";
  await f.db.prepare(`insert into runs(id,space_id,source_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, workspaceId, sourceId, "source_sync", "running",
      leaseToken, Date.now(), JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId, runId, planRunId: runId,
    requestedBy: owner, phase: "source_sync", sourceId, sourceUrl: url,
    sourceRef: "main", sourcePath: ".", sourceArchiveRef: archiveRef };
  const control = { runLease: { runId, leaseToken } };
  await expect(writeD1CustomerRunnerApproval(f.options, host, invocation, control))
    .rejects.toThrow("unavailable");
  await f.db.prepare(`insert into install_runner_preferences
    (actor_subject,scope_key,revision,runner_profile_id) values (?,?,?,?)`)
    .bind(owner, "account", 8, f.profileId).run();
  const approved = await writeD1CustomerRunnerApproval(f.options, host, invocation, control);
  expect(approved.spendingApproved).toBe(true);
  const reader = readD1CustomerRunnerApprovedTask(f.options, host);
  const invocationDigest = await stableJsonDigest(invocation);
  expect(await reader(invocationDigest)).toBeDefined();
  // One successful SourceSync advances this same first-install attempt to a
  // concrete snapshot. Compatibility is a second approved read, not a reuse
  // of the SourceSync Run or a new customer cost consent.
  const compatibilityRunId = "ccr_0123456789abcdef";
  const snapshotId = "snap_personal_preference";
  const archiveDigest = "sha256:486d5bdcac19daf193f4c2f5904144dd8b920904ce328f111972c76a09154b22";
  const archiveSizeBytes = 15_576_889;
  const snapshot = { id: snapshotId, sourceId, workspaceId, origin: "git", url,
    ref: "main", resolvedCommit: "e8af3c78846e90cdfb37989b73ddb9010964a087",
    path: ".", archiveRef, archiveDigest, archiveSizeBytes,
    fetchedByRunId: runId, fetchedAt: new Date().toISOString() };
  await f.db.prepare(`insert into source_snapshots(id,source_id,record_json,fetched_at)
    values (?,?,?,?)`).bind(snapshotId,sourceId,JSON.stringify(snapshot),time).run();
  await f.db.prepare("update runs set status='succeeded',lease_token=null,run_json=? where id=?")
    .bind(JSON.stringify({ ...run, status: "succeeded", snapshotId, archiveDigest, archiveSizeBytes }),runId).run();
  const updatedAt = new Date().toISOString();
  const compiling = { ...plan, phase: "compiling_install", generation: 4, updatedAt,
    sourceSyncRunId: runId, sourceSnapshotId: snapshotId,
    expiresAt: new Date(Date.parse(updatedAt) + 60_000).toISOString() };
  await f.db.prepare(`update git_install_plans set phase='compiling_install',generation=4,
    updated_at=?,record_json=? where id=?`).bind(updatedAt,JSON.stringify(compiling),planId).run();
  const compatibilityStartedAt = new Date().toISOString();
  const compatibilityHeartbeatAt = Date.now();
  const compatibility = { id: compatibilityRunId, type: "compatibility_check", status: "running",
    workspaceId, workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    sourceId, sourceSnapshotId: snapshotId, runnerProfileId: f.profileId,
    actorAccountId: owner, ownerCapsuleId: capsuleId, sourceArchiveRef: archiveRef,
    modulePath: "examples/opentofu-basic", requireProviderMirror: false,
    installPlanId: planId,
    createdBy: `git-install-plan:${planId}:${compatibilityRunId.slice(4)}`,
    createdAt: compatibilityStartedAt, startedAt: compatibilityStartedAt,
    heartbeatAt: compatibilityHeartbeatAt };
  const compatibilityLease = "a".repeat(32);
  await f.db.prepare(`insert into runs(id,space_id,source_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(compatibilityRunId,workspaceId,sourceId,
      "compatibility_check","running",compatibilityLease,compatibilityHeartbeatAt,JSON.stringify(compatibility)).run();
  expect(await f.store.getCompatibilityCheckRun(compatibilityRunId)).toMatchObject({
    id: compatibilityRunId, type: "compatibility_check", status: "running",
    startedAt: compatibilityStartedAt, heartbeatAt: compatibilityHeartbeatAt,
    sourceSnapshotId: snapshotId, modulePath: "examples/opentofu-basic",
  });
  expect(await f.store.getSourceSnapshot(snapshotId)).toMatchObject({
    id: snapshotId, archiveRef, archiveDigest, archiveSizeBytes,
  });
  const compatibilityInvocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId,
    runId: compatibilityRunId, planRunId: compatibilityRunId, requestedBy: owner,
    phase: "compatibility_check", sourceId, sourceSnapshotId: snapshotId,
    sourceArchiveRef: archiveRef, sourceArchiveDigest: archiveDigest,
    modulePath: "examples/opentofu-basic", requireProviderMirror: false,
    installPlanId: planId };
  const compatibilityControl = { runLease: { runId: compatibilityRunId, leaseToken: compatibilityLease } };
  const approvedCompatibility = await writeD1CustomerRunnerApproval(f.options, host,
    compatibilityInvocation, compatibilityControl);
  expect(approvedCompatibility.spendingApproved).toBe(true);
  const checkCompatibility = await claimD1ConnectionLaunch(f.db, compatibilityInvocation,
    compatibilityControl, approvedCompatibility, host.hostOptionId);
  await checkCompatibility();
  expect((await reader(await stableJsonDigest(compatibilityInvocation)))?.approval.approvalId)
    .toBe(approvedCompatibility.approvalId);
  await f.db.prepare("delete from customer_runner_task_approvals where run_id=?")
    .bind(compatibilityRunId).run();
  await f.db.prepare("delete from connection_runner_launches where run_id=?")
    .bind(compatibilityRunId).run();
  // The normal connection runner must admit the same pre-app compatibility
  // job before its private Container transport is involved.
  const profile = await f.store.getRunnerProfile(f.profileId);
  expect(profile).toBeDefined();
  let dispatched = 0;
  let coreInvocation: ConnectionRunnerInvocation | undefined;
  const connected = await createConnectionRunner(target, {
    getConnection: id => f.store.getConnection(id),
    getOwnership: async () => undefined,
    canRunInWorkspace: f.options.canRunInWorkspace,
    compatibilityCheckSupported: true,
    imagePolicy: f.options.imagePolicy, imageArtifact: "executorArtifact",
    launchVerifier: { profileId: f.profileId, imageDigest: target.imageDigest,
      verify: async () => true },
    authorize: (input, runControl) => {
      coreInvocation = input;
      return writeD1CustomerRunnerApproval(f.options, host, input, runControl);
    },
    async withIsolatedRunner(input, runControl, dispatch, approval) {
      const check = await claimD1ConnectionLaunch(f.db, input, runControl,
        approval, host.hostOptionId);
      await check();
      dispatched += 1;
      return dispatch({ readCapsuleSourceFiles: async () => [{ path: "main.tf", text: "terraform {}\n" }] } as never,
        { runId: input.runId, profileId: input.profileId, imageDigest: input.imageDigest,
          isolation: "single-run" });
    },
  });
  const owned = bindOwnedCompatibility(f.db, f.store,
    new Map([[target.executorId, connected.runner]]));
  let ownerClaims = 0;
  expect(await owned({ runId: compatibilityRunId, workspaceId,
    leaseToken: compatibilityLease, sourceSnapshotId: snapshotId }, async () => {
    const physical = await f.db.prepare("select status,lease_token,heartbeat_at,run_json from runs where id=?")
      .bind(compatibilityRunId).first<{ status: string; lease_token: string;
        heartbeat_at: number; run_json: string }>();
    expect(physical?.status).toBe("running");
    expect(physical?.lease_token).toBe(compatibilityLease);
    expect(physical?.heartbeat_at).toBe(compatibilityHeartbeatAt);
    expect(JSON.parse(physical!.run_json)).toMatchObject(compatibility);
    ownerClaims += 1;
  })).toEqual([{ path: "main.tf", text: "terraform {}\n" }]);
  expect(ownerClaims).toBe(1);
  await expect(owned({ runId: compatibilityRunId, workspaceId,
    leaseToken: "b".repeat(32), sourceSnapshotId: snapshotId }, async () => {
    ownerClaims += 1;
  })).rejects.toThrow("unavailable");
  expect(ownerClaims).toBe(1);
  expect(dispatched).toBe(1);
  expect(await stableJsonDigest(coreInvocation)).toBe(await stableJsonDigest(compatibilityInvocation));
  expect((await reader(await stableJsonDigest(coreInvocation)))?.approval.approvalId).toBeDefined();
  await f.db.prepare("update connections set status='revoked' where id=?").bind(connection.id).run();
  expect(await reader(invocationDigest)).toBeUndefined();
  expect(await reader(await stableJsonDigest(coreInvocation))).toBeUndefined();
});

test("markerless manual create approves only its reviewed customer Plan and Apply", async () => {
  const planId = "gip_1234abcd5678ef90";
  const capsuleId = deterministicInitialCapsuleId(planId);
  const sourceId = deterministicInstallSourceId(planId);
  const snapshotId = "snap_manual_customer";
  const planRunId = deterministicPlanRunId(planId);
  const f = await fixture({ capsuleId, sourceId, snapshotId });
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_account_runner", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  // The synthetic fixture predates the install-owned Source reservation.
  await f.db.prepare("update sources set record_json=? where id=?")
    .bind(JSON.stringify({ ...f.seeded.source, ownerCapsuleId: capsuleId,
      createdByInstallPlanId: planId }), sourceId).run();
  const owners = new D1AppOwnershipStore(f.db, f.store);
  await owners.initializeOwnershipIfMissing({ capsuleId, ownerAccountId: owner,
    ownershipEpoch: 0, managementState: "active", managementEpoch: 0,
    storageRoot: "apps/" + capsuleId });
  const host = { registrationScope: "account" as const, hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner)).options[0]!;
  const registration = (await port.register({ subject: owner,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const consent = { phase: "plan_apply", scope: "account", actorAccountId: owner,
    workspaceId, runnerProfileId: f.profileId, registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision, capsuleId, planRunId,
    confirmedGeneration: 1 };
  const plan = { id: planId, workspaceId, workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    actorSubject: owner, createdBy: owner,
    operation: "install", mode: "attempt", phase: "planning", generation: 2,
    creationAttempted: true, capsuleId, sourceId, sourceSnapshotId: snapshotId,
    installModulePath: "deploy/app", installConfigId: f.seeded.installConfig.id,
    source: { url: f.seeded.source.url, ref: f.seeded.source.defaultRef,
      path: f.seeded.source.defaultPath }, options: { runnerProfileId: f.profileId },
    runnerComputeProvider: "customer", customerPlanApplyConsent: consent };
  const planRun = { id: planRunId, type: "plan", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId, createdBy: owner, sourceSnapshotId: snapshotId,
    source: { kind: "git", url: f.seeded.snapshot.url,
      commit: f.seeded.snapshot.resolvedCommit, modulePath: "deploy/app" },
    sourceDigest: `sha256:${"1".repeat(64)}`, variablesDigest: `sha256:${"2".repeat(64)}`,
    policyDecisionDigest: `sha256:${"3".repeat(64)}`, operation: "create",
    ownershipEpoch: 0, appManagementEpoch: 0, capsuleCurrentStateVersionId: null,
    baseStateGeneration: 0, capsuleExecutionAuthorityEpoch: 1,
    runnerProfileId: f.profileId, runnerAssignment: { runnerProfileId: f.profileId,
      executorId: target.executorId, selfManaged: true, connectionBacked: true } };
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, owner, "hash", "digest", "planning", 2,
      JSON.stringify(plan), time, time).run();
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(planRunId, workspaceId, capsuleId, "plan", "running",
      "lease_manual_plan", Date.now(), JSON.stringify(planRun)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId, runId: planRunId,
    planRunId, requestedBy: owner, phase: "plan" };
  const control = { runLease: { runId: planRunId, leaseToken: "lease_manual_plan" } };
  await f.db.prepare("update source_snapshots set record_json=? where id=?")
    .bind(JSON.stringify({ ...f.seeded.snapshot, resolvedCommit: "wrong" }), snapshotId).run();
  await expect(writeD1CustomerRunnerApproval(f.options, host, invocation, control)).rejects.toThrow("unavailable");
  await f.db.prepare("update source_snapshots set record_json=? where id=?")
    .bind(JSON.stringify(f.seeded.snapshot), snapshotId).run();
  await f.db.prepare("update runs set lease_token='changed' where id=?").bind(planRunId).run();
  await expect(writeD1CustomerRunnerApproval(f.options, host, invocation, control)).rejects.toThrow("unavailable");
  await f.db.prepare("update runs set lease_token='lease_manual_plan' where id=?").bind(planRunId).run();
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, customerPlanApplyConsent: undefined }), planId).run();
  await expect(writeD1CustomerRunnerApproval(f.options, host, invocation, control)).rejects.toThrow("unavailable");
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify(plan), planId).run();
  const approved = await writeD1CustomerRunnerApproval(f.options, host, invocation, control);
  expect(approved.spendingApproved).toBe(true);
  const reader = readD1CustomerRunnerApprovedTask(f.options, host);
  expect((await reader(await stableJsonDigest(invocation)))?.approval.approvalId).toBe(approved.approvalId);
  const succeededPlan = { ...planRun, status: "succeeded", policy: { status: "passed" },
    planDigest: `sha256:${"4".repeat(64)}`,
    planArtifact: { kind: "runner-local", ref: "artifact", digest: `sha256:${"4".repeat(64)}` } };
  await f.db.prepare("update runs set status='succeeded',run_json=? where id=?")
    .bind(JSON.stringify(succeededPlan), planRunId).run();
  await f.db.prepare("update git_install_plans set phase='reviewable',record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, phase: "reviewable", planRunId }), planId).run();
  const applyRunId = "apply_manual_customer";
  const applyRun = { id: applyRunId, type: "apply", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId, createdBy: owner, operation: "create", planRunId,
    runnerProfileId: f.profileId, expected: { planRunId, capsuleId,
      runnerProfileId: f.profileId, sourceDigest: succeededPlan.sourceDigest,
      variablesDigest: succeededPlan.variablesDigest,
      policyDecisionDigest: succeededPlan.policyDecisionDigest,
      planDigest: succeededPlan.planDigest,
      planArtifactDigest: succeededPlan.planArtifact.digest,
      currentStateVersionId: null, capsuleExecutionAuthorityEpoch: 1 } };
  await f.db.prepare(`insert into runs(id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(applyRunId, workspaceId, capsuleId, "apply", "running",
      "lease_manual_apply", Date.now(), JSON.stringify(applyRun)).run();
  const applyInvocation = { ...invocation, phase: "apply" as const, runId: applyRunId };
  const applyControl = { runLease: { runId: applyRunId, leaseToken: "lease_manual_apply" } };
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, phase: "reviewable" }), planId).run();
  await expect(writeD1CustomerRunnerApproval(f.options, host, applyInvocation, applyControl)).rejects.toThrow("unavailable");
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, phase: "reviewable", planRunId }), planId).run();
  await f.db.prepare("update capsules set execution_authority_epoch=2 where id=?").bind(capsuleId).run();
  await expect(writeD1CustomerRunnerApproval(f.options, host, applyInvocation, applyControl)).rejects.toThrow("unavailable");
  await f.db.prepare("update capsules set execution_authority_epoch=1 where id=?").bind(capsuleId).run();
  const approvedApply = await writeD1CustomerRunnerApproval(f.options, host, applyInvocation, applyControl);
  expect(approvedApply.spendingApproved).toBe(true);
  const checkClaim = await claimD1ConnectionLaunch(f.db, applyInvocation, applyControl, approvedApply, host.hostOptionId);
  await checkClaim();
  await f.db.prepare("update runs set run_json=? where id=?")
    .bind(JSON.stringify({ ...applyRun, expected: { ...applyRun.expected, planDigest: "wrong" } }), applyRunId).run();
  expect(await reader(await stableJsonDigest(applyInvocation))).toBeUndefined();
  await f.db.prepare("update runs set run_json=? where id=?")
    .bind(JSON.stringify(applyRun), applyRunId).run();
  expect(await reader(await stableJsonDigest(applyInvocation))).toBeDefined();
  // A resumed Workspace is active, but its old approval is still invalid.
  await f.db.prepare("update workspaces set management_epoch=management_epoch+1 where id=?").bind(workspaceId).run();
  await expect(checkClaim()).rejects.toThrow("not admitted");
  expect(await reader(await stableJsonDigest(applyInvocation))).toBeUndefined();
  await expect(writeD1CustomerRunnerApproval(f.options, host, applyInvocation, applyControl)).rejects.toThrow("unavailable");
});

test("revision SourceSync selects the coordinator plan, never the Source creator", async () => {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_account_runner", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const host = { registrationScope: "account" as const, hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner)).options[0]!;
  const registration = (await port.register({ subject: owner,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const capsule = f.seeded.capsule, source = f.seeded.source;
  await new D1AppOwnershipStore(f.db, f.store).initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: owner, ownershipEpoch: 1,
    managementState: "active", managementEpoch: 0, storageRoot: "apps/"+capsule.id });
  await f.db.prepare("update sources set record_json=? where id=?")
    .bind(JSON.stringify({ ...source, ownerCapsuleId: capsule.id,
      createdByInstallPlanId: "gip_original000000" }),source.id).run();
  const planId = "grp_0123456789abcdef";
  const plan = { id: planId, workspaceId, workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    capsuleId: capsule.id, sourceId: source.id,
    actorSubject: owner, createdBy: owner, operation: "revision",
    phase: "syncing_source", requestDigest: "sha256:"+"8".repeat(64),
    source: { url: source.url, ref: source.defaultRef, path: source.defaultPath },
    revision: { targetRef: "main", base: { capsuleStateGeneration: 1,
      installConfigId: "cfg_fixture", installConfigDigest: "sha256:"+"9".repeat(64) } },
    installConfigId: "cfg_fixture", installModulePath: ".",
    options: { runnerProfileId: f.profileId },
    customerPreparationConsent: { phase: "revision", scope: "account", actorAccountId: owner,
      workspaceId, runnerProfileId: f.profileId, registrationId: registration.id,
      registrationRevision: registration.revision, connectionId: connection.id,
      connectionRevision: option.expectedConnectionRevision },
    expiresAt: new Date(Date.now()+60_000).toISOString() };
  const evidence = await revisionSourceEvidence(plan as never);
  const archiveRef = "apps/revision-source.tar.zst";
  const run = { id: evidence.runId, kind: "source_sync", status: "running",
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    workspaceId, sourceId: source.id, runnerProfileId: f.profileId,
    actorAccountId: owner, ownerCapsuleId: capsule.id, coordinatorPlanId: planId,
    ownershipEpoch: 1, appManagementEpoch: 0, url: source.url,
    ref: "main", path: source.defaultPath, archiveRef };
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId,workspaceId,owner,"hash",plan.requestDigest,"syncing_source",1,
      JSON.stringify(plan),time,time).run();
  await f.db.prepare(`insert into runs(id,space_id,source_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(evidence.runId,workspaceId,source.id,"source_sync","running",
      "lease_revision",Date.now(),JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId: capsule.id,
    runId: evidence.runId, planRunId: evidence.runId, requestedBy: owner,
    phase: "source_sync", sourceId: source.id, sourceUrl: source.url,
    sourceRef: "main", sourcePath: source.defaultPath, sourceArchiveRef: archiveRef,
    ownershipEpoch: 1, appManagementEpoch: 0 };
  const requestApproval = () => writeD1CustomerRunnerApproval(f.options,host,invocation,
    { runLease: { runId: evidence.runId, leaseToken: "lease_revision" } });
  for (const invalid of [{ ...plan, options: {} }, { ...plan, expiresAt: undefined },
    { ...plan, expiresAt: new Date(Date.now()-1).toISOString() }]) {
    await f.db.prepare("update git_install_plans set record_json=? where id=?")
      .bind(JSON.stringify(invalid),planId).run();
    await expect(requestApproval()).rejects.toMatchObject({
      code: "failed_precondition", details: { reason: "runner_launch_not_admitted" },
    });
  }
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify(plan),planId).run();
  const approval = await requestApproval();
  expect(approval.spendingApproved).toBe(true);
  expect((await readD1CustomerRunnerApprovedTask(f.options,host)(await stableJsonDigest(invocation)))?.approval.approvalId)
    .toBe(approval.approvalId);
});

type LaunchPhase = "source_sync" | "compatibility_check" | "plan" | "apply";

/** One stored coordinator plan and the Run that starts from it. `during` lands
 * between the plan read and the approval INSERT, where the person's next
 * progress poll lands. */
async function launchDuringPoll(operation: "install" | "revision", phase: LaunchPhase) {
  const revision = operation === "revision";
  const planId = revision ? "grp_1234abcd5678ef90" : "gip_1234abcd5678ef90";
  const capsuleId = deterministicInitialCapsuleId(planId), sourceId = deterministicInstallSourceId(planId);
  const planRunId = deterministicPlanRunId(planId);
  const f = await fixture({ capsuleId, sourceId, snapshotId: "snap_during_poll" });
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_during_poll", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const { source, snapshot, capsule } = f.seeded;
  await f.db.prepare("update sources set record_json=? where id=?").bind(JSON.stringify({ ...source,
    ownerCapsuleId: capsuleId, createdByInstallPlanId: revision ? "gip_original000000" : planId }), sourceId).run();
  await new D1AppOwnershipStore(f.db, f.store).initializeOwnershipIfMissing({
    capsuleId, ownerAccountId: owner, ownershipEpoch: 0, managementState: "active",
    managementEpoch: 0, storageRoot: "apps/" + capsuleId });
  const host = { registrationScope: "account" as const, hostOptionId: f.profileId,
    destinationLabel: "My Cloudflare", target, profileId: f.profileId,
    imagePolicy: f.options.imagePolicy, canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner)).options[0]!;
  const registration = (await port.register({ subject: owner,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const consent = { scope: "account", actorAccountId: owner, workspaceId, runnerProfileId: f.profileId,
    registrationId: registration.id, registrationRevision: registration.revision,
    connectionId: connection.id, connectionRevision: option.expectedConnectionRevision };
  const workspaceManagementAuthority = await f.store.getWorkspaceManagement(workspaceId);
  const createdAt = new Date(Date.now() - 2_000).toISOString();
  const common = { id: planId, workspaceId, workspaceManagementAuthority, actorSubject: owner,
    createdBy: owner, operation, idempotencyKeyHash: "hash", requestDigest: `sha256:${"8".repeat(64)}`,
    source: { name: source.name, url: source.url, ref: "main", path: source.defaultPath },
    capsule: { name: capsule.name, environment: capsule.environment },
    options: { runnerProfileId: f.profileId }, runnerComputeProvider: "customer",
    customerApprovalRequired: true, sourceId, capsuleId, installConfigId: f.seeded.installConfig.id,
    installModulePath: ".", generation: 1, createdAt, updatedAt: createdAt };
  const identity = revision ? { ...common,
    customerPreparationConsent: { phase: "revision", ...consent },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revision: { targetRef: "main", base: { capsuleStateGeneration: 0,
      installConfigId: common.installConfigId, installConfigDigest: `sha256:${"9".repeat(64)}` } },
  } : { ...common, mode: "attempt", creationAttempted: true,
    customerPlanApplyConsent: { phase: "plan_apply", ...consent, capsuleId, planRunId, confirmedGeneration: 0 } };
  const sync = revision ? await revisionSourceEvidence(identity as never) : undefined;
  const check = revision ? await revisionCompatibilityEvidence(identity as never, snapshot) : undefined;
  const runId = phase === "source_sync" ? sync!.runId : phase === "compatibility_check" ? check!.runId :
    phase === "plan" ? planRunId : "apply_during_poll";
  const plan = { ...identity,
    ...(phase === "source_sync" ? { phase: "syncing_source" } : {
      ...(sync ? { sourceSyncRunId: sync.runId } : {}), sourceSnapshotId: snapshot.id,
      ...(check ? { compatibilityRequestDigest: check.requestDigest,
        compatibilityCheckRunId: check.runId, compatibilityReportId: check.reportId } : {}),
      ...(phase === "compatibility_check" ? { phase: "analyzing_compatibility" } :
        phase === "plan" ? { phase: "planning" } : { planRunId, phase: "reviewable", completedAt: createdAt }),
    }) };
  const plans = new D1GitInstallPlanStore(f.db);
  expect((await plans.create(plan as never)).status).toBe("created");

  const runAuthority = { workspaceId, workspaceManagementAuthority, runnerProfileId: f.profileId };
  const sourceRun = { sourceId, actorAccountId: owner, ownerCapsuleId: capsuleId,
    ownershipEpoch: 0, appManagementEpoch: 0 };
  const planRun = { ...runAuthority, id: planRunId, type: "plan", status: phase === "plan" ? "running" : "succeeded",
    capsuleId, createdBy: owner, sourceSnapshotId: snapshot.id,
    ...(check ? { compatibilityReportId: check.reportId } : {}),
    source: { kind: "git", url: snapshot.url, commit: snapshot.resolvedCommit, modulePath: "." },
    sourceDigest: `sha256:${"1".repeat(64)}`, variablesDigest: `sha256:${"2".repeat(64)}`,
    policyDecisionDigest: `sha256:${"3".repeat(64)}`, operation: revision ? "update" : "create",
    ...(revision ? { origin: { kind: "revision", ref: "main", coordinatorPlanId: planId } } : {}),
    policy: { status: "passed" }, planDigest: `sha256:${"4".repeat(64)}`,
    planArtifact: { kind: "runner-local", ref: "artifact", digest: `sha256:${"4".repeat(64)}` },
    ownershipEpoch: 0, appManagementEpoch: 0, capsuleCurrentStateVersionId: null,
    baseStateGeneration: 0, capsuleExecutionAuthorityEpoch: 1,
    runnerAssignment: { runnerProfileId: f.profileId, executorId: target.executorId,
      selfManaged: true, connectionBacked: true } };
  const run = phase === "source_sync" ? { ...runAuthority, ...sourceRun, id: runId, kind: "source_sync",
    status: "running", coordinatorPlanId: planId, url: source.url, ref: "main",
    path: source.defaultPath, archiveRef: "apps/during-poll.tar.zst" }
    : phase === "compatibility_check" ? { ...runAuthority, ...sourceRun, id: runId, type: phase,
      status: "running", capsuleId, sourceSnapshotId: snapshot.id, sourceArchiveRef: snapshot.archiveRef,
      modulePath: ".", requireProviderMirror: false, createdBy: check!.createdBy }
    : phase === "plan" ? planRun
    : { ...runAuthority, id: runId, type: "apply", status: "running", capsuleId, createdBy: owner,
      operation: planRun.operation, planRunId, expected: { planRunId, capsuleId,
        runnerProfileId: f.profileId, sourceDigest: planRun.sourceDigest,
        variablesDigest: planRun.variablesDigest, policyDecisionDigest: planRun.policyDecisionDigest,
        planDigest: planRun.planDigest, planArtifactDigest: planRun.planArtifact.digest,
        currentStateVersionId: null, capsuleExecutionAuthorityEpoch: 1 } };
  const insertRun = async (record: { id: string; status: string }, type: string, leaseToken: string | null) => {
    await f.db.prepare(`insert into runs(id,space_id,source_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
      values (?,?,?,?,?,?,?,?,?)`).bind(record.id, workspaceId,
      type === "source_sync" || type === "compatibility_check" ? sourceId : null,
      type === "source_sync" ? null : capsuleId, type, record.status, leaseToken, Date.now(), JSON.stringify(record)).run();
  };
  if (phase === "apply") await insertRun(planRun, "plan", null);
  await insertRun(run, phase, "lease_during_poll");
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: option.expectedConnectionRevision, capsuleId, runId,
    planRunId: phase === "apply" ? planRunId : runId, requestedBy: owner, phase,
    ...(phase === "source_sync" ? { sourceId, sourceUrl: source.url, sourceRef: "main",
      sourcePath: source.defaultPath, sourceArchiveRef: "apps/during-poll.tar.zst",
      ownershipEpoch: 0, appManagementEpoch: 0 } : {}),
    ...(phase === "compatibility_check" ? { sourceId, sourceSnapshotId: snapshot.id,
      sourceArchiveRef: snapshot.archiveRef, sourceArchiveDigest: snapshot.archiveDigest,
      modulePath: ".", requireProviderMirror: false, ownershipEpoch: 0, appManagementEpoch: 0 } : {}) };
  const control = { runLease: { runId, leaseToken: "lease_during_poll" } };

  const receipt = phase === "source_sync" ? { sourceSyncRunId: runId } : phase === "plan" ? { planRunId: runId } : {};
  const claim = async () => {
    const observed = (await plans.get(planId))!;
    const claimedAt = new Date();
    return await plans.claimReconcile({ id: planId, expectedGeneration: observed.generation,
      leaseToken: "grpl_poll", claimedAt: claimedAt.toISOString(),
      leaseExpiresAt: new Date(claimedAt.getTime() + GIT_INSTALL_PLAN_RECONCILE_LEASE_MS).toISOString(),
      expectedWorkspaceManagementAuthority: workspaceManagementAuthority! });
  };
  /** What the coordinator stores when this Run is still running. */
  const complete = async (stored: object = { ...receipt, diagnostic: undefined }) => {
    const claimed = (await plans.get(planId))!;
    expect((await plans.completeReconcile({ id: planId, expectedGeneration: claimed.generation,
      leaseToken: "grpl_poll", plan: { ...claimed, ...stored, updatedAt: new Date().toISOString() } })).status)
      .toBe("completed");
  };
  const poll = async (stored?: object) => {
    expect((await claim()).status).toBe("claimed");
    await complete(stored);
  };
  /** A poll that could not confirm its step keeps the phase and stores only a note. */
  const diagnostic = { code: "revision_plan_reconcile_retryable", message: "Reconcile again.",
    planCreationStage: "source" };
  const unconfirmedPoll = () => poll({ diagnostic });
  const store = async (record: Record<string, unknown>, columns: Record<string, string | number | null> = {}) => {
    const set = { phase: record.phase as string, actor_subject: record.actorSubject as string,
      generation: record.generation as number, updated_at: record.updatedAt as string, ...columns };
    await f.db.prepare(`update git_install_plans set record_json=?,${Object.keys(set).map((name) => name + "=?").join(",")}
      where id=?`).bind(JSON.stringify(record), ...Object.values(set), planId).run();
  };
  const reset = async () => {
    await f.db.prepare("delete from customer_runner_task_approvals where run_id=?").bind(runId).run();
    await store(plan, { reconcile_lease_token: null, reconcile_lease_expires_at: null });
  };
  /** The Plan succeeded, but no poll has settled the coordinator yet. */
  const unsettle = async (change: object = {}) => {
    await reset();
    await store({ ...plan, phase: "planning", completedAt: undefined, ...change });
  };
  const launch = async (during: () => Promise<unknown>) => {
    let landed = 0;
    const db: D1Database = { prepare(sql) {
      const approve = /^insert into customer_runner_task_approvals/u.test(sql);
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => approve ? {
        bind: (...values) => wrap(statement.bind(...values)),
        first: () => statement.first(), all: () => statement.all(),
        run: async () => { landed += 1; await during(); return await statement.run(); },
      } : statement;
      return wrap(f.db.prepare(sql));
    } };
    const result = await writeD1CustomerRunnerApproval({ ...f.options, db }, host, invocation, control)
      .catch((error: unknown) => error);
    expect(landed).toBe(1);
    return result;
  };
  const stored = async () => (await f.db.prepare("select record_json from git_install_plans where id=?")
    .bind(planId).first<{ record_json: string }>())!.record_json;
  const approvals = async () => (await f.db.prepare("select approval_id from customer_runner_task_approvals where run_id=?")
    .bind(runId).all()).results?.length;
  return { f, host, plan, plans, planId, runId, receipt, invocation, control,
    claim, complete, poll, diagnostic, unconfirmedPoll, store, reset, unsettle, launch, stored, approvals };
}

const approvedLaunch = { executionApproved: true, spendingApproved: true };
const refusedLaunch = { code: "failed_precondition", details: { reason: "runner_launch_not_admitted" } };

for (const [operation, phase] of [["revision", "source_sync"], ["revision", "compatibility_check"],
  ["revision", "plan"], ["install", "plan"]] as const) {
  test(`a progress poll during the launch does not refuse the ${phase} Run of ${operation === "revision" ? "an update" : "an install"}`, async () => {
    const f = await launchDuringPoll(operation, phase);
    for (const [poll, during] of Object.entries({
      none: async () => {}, claimed: f.claim, completed: () => f.poll(),
      unconfirmed: f.unconfirmedPoll,
      "unconfirmed, then completed": async () => { await f.unconfirmedPoll(); await f.poll(); },
      "completed twice": async () => { await f.poll(); await f.poll(); },
      "completed, then claimed": async () => { await f.poll(); await f.claim(); },
    })) {
      await f.reset();
      expect({ poll, result: await f.launch(during) }).toMatchObject({ poll, result: approvedLaunch });
    }
    // The launch read the plan while a poll still held it.
    await f.reset();
    await f.claim();
    expect(await f.launch(() => f.complete())).toMatchObject(approvedLaunch);
    expect(JSON.parse(await f.stored())).toMatchObject({ ...f.plan, ...f.receipt,
      generation: f.plan.generation + 1, updatedAt: expect.any(String) });
    // The launch read the note of an earlier poll, and the next poll clears it.
    await f.reset();
    await f.store({ ...f.plan, diagnostic: f.diagnostic });
    expect(await f.launch(() => f.poll())).toMatchObject(approvedLaunch);
    expect(JSON.parse(await f.stored())).not.toHaveProperty("diagnostic");
    // Later polls do not stop the same task before the host takes it.
    const approval = await f.launch(async () => {}) as Awaited<ReturnType<typeof writeD1CustomerRunnerApproval>>;
    const checkClaim = await claimD1ConnectionLaunch(f.f.db, f.invocation, f.control, approval, f.host.hostOptionId);
    await f.poll();
    await checkClaim();
    expect((await readD1CustomerRunnerApprovedTask(f.f.options, f.host)(
      await stableJsonDigest(f.invocation)))?.approval.approvalId).toBe(approval.approvalId);
  });

  test(`a changed plan during the launch still refuses the ${phase} Run of ${operation === "revision" ? "an update" : "an install"}`, async () => {
    const f = await launchDuringPoll(operation, phase);
    type Plan = Record<string, unknown> & { generation: number; expiresAt?: string };
    const consent = operation === "revision" ? "customerPreparationConsent" : "customerPlanApplyConsent";
    const nested = (plan: Plan, key: string, change: object) => ({ [key]: { ...plan[key] as object, ...change } });
    const changes: Record<string, (plan: Plan) => object> = {
      "consent registration": (plan) => nested(plan, consent, { registrationRevision: 2 }),
      "consent connection": (plan) => nested(plan, consent, { connectionRevision: `sha256:${"0".repeat(64)}` }),
      "consent removed": () => ({ [consent]: undefined }),
      "source ref": (plan) => nested(plan, "source", { ref: "other" }),
      "source credential": (plan) => nested(plan, "source", { authConnectionId: "conn_other" }),
      "source id": () => ({ sourceId: "src_other" }),
      snapshot: () => ({ sourceSnapshotId: "snap_other" }),
      "compatibility check": () => ({ compatibilityCheckRunId: "ccr_other" }),
      "runner profile": () => ({ options: { runnerProfileId: "other" } }),
      app: () => ({ capsuleId: "cap_other" }),
      "workspace authority": (plan) => nested(plan, "workspaceManagementAuthority", { managementEpoch: 2 }),
      actor: () => ({ actorSubject: "owner_2" }),
      creator: () => ({ createdBy: "owner_2" }),
      "failed phase": () => ({ phase: "failed" }),
      // What a poll stores when it ends the plan: the note does not excuse the phase.
      "failed plan": (plan) => ({ phase: "failed", completedAt: plan.updatedAt, diagnostic: f.diagnostic }),
      "note with another snapshot": () => ({ sourceSnapshotId: "snap_other", diagnostic: f.diagnostic }),
      "settled phase": () => ({ phase: "reviewable" }),
      "foreign source sync": () => ({ sourceSyncRunId: "ssr_other" }),
      "foreign Plan": () => ({ planRunId: "plan_other" }),
      "empty source sync": () => ({ sourceSyncRunId: null }),
      "empty Plan": () => ({ planRunId: null }),
      "longer expiry": (plan) => ({ expiresAt: new Date(Date.parse(plan.expiresAt ?? plan.updatedAt as string) + 1).toISOString() }),
      "idle expiry": (plan) => ({ expiresAt: new Date(Date.parse(plan.updatedAt as string) + 86_400_000).toISOString() }),
      "earlier generation": () => ({ generation: 0 }),
      "fractional generation": (plan) => ({ generation: plan.generation + 0.5 }),
      "earlier update": () => ({ updatedAt: time }),
      ...(operation === "revision" ? {
        "target ref": (plan: Plan) => nested(plan, "revision", { targetRef: "other" }),
        "revision base": (plan: Plan) => nested(plan, "revision", { base: { capsuleStateGeneration: 1 } }),
        "no expiry": () => ({ expiresAt: undefined }),
      } : {}),
    };
    for (const [name, change] of Object.entries(changes)) {
      await f.reset();
      const result = await f.launch(async () => {
        await f.poll();
        const polled = JSON.parse(await f.stored()) as Plan;
        await f.store({ ...polled, ...change(polled) });
      });
      expect({ name, result }).toMatchObject({ name, result: refusedLaunch });
      expect(await f.approvals()).toBe(0);
    }
    // The row and the record must agree, also when the record itself is unchanged.
    for (const columns of [{ phase: "failed" }, { actor_subject: "owner_2" }, { generation: 9 }, { updated_at: time }]) {
      await f.reset();
      expect({ columns, result: await f.launch(async () => {
        await f.poll();
        await f.store(JSON.parse(await f.stored()), columns);
      }) }).toMatchObject({ columns, result: refusedLaunch });
    }
    await f.reset();
    expect(await f.launch(async () => {
      await f.poll();
      await f.f.db.prepare("update workspaces set management_epoch=management_epoch+1 where id=?").bind(workspaceId).run();
    })).toMatchObject(refusedLaunch);
    expect(await f.approvals()).toBe(0);
  });
}

for (const operation of ["revision", "install"] as const) {
  test(`no poll can claim the settled plan that an Apply of ${operation === "revision" ? "an update" : "an install"} starts from`, async () => {
    const f = await launchDuringPoll(operation, "apply");
    const settled = await f.stored();
    expect(await f.launch(async () => {
      expect((await f.claim()).status).toBe("conflict");
      expect(await f.stored()).toBe(settled);
    })).toMatchObject(approvedLaunch);
    // So the whole record is compared, including what a poll changes earlier.
    for (const change of [{ generation: f.plan.generation + 1 }, { updatedAt: new Date().toISOString() },
      { diagnostic: f.diagnostic }]) {
      await f.reset();
      expect(await f.launch(() => f.store({ ...f.plan, ...change }))).toMatchObject(refusedLaunch);
      expect(await f.approvals()).toBe(0);
    }
  });
}

test("one real poll claim during each launch of an update refuses none of its four Runs", async () => {
  for (const phase of ["source_sync", "compatibility_check", "plan", "apply"] as const) {
    const f = await launchDuringPoll("revision", phase);
    if (phase === "apply") await f.unsettle();
    const before = JSON.parse(await f.stored());
    let claimed: Awaited<ReturnType<typeof f.claim>> | undefined;
    const result = await f.launch(async () => { claimed = await f.claim(); });
    expect({ phase, claimed: claimed?.status, result })
      .toMatchObject({ phase, claimed: "claimed", result: approvedLaunch });
    expect(JSON.parse(await f.stored()).generation).toBe(before.generation + 1);
    expect(await f.approvals()).toBe(1);
  }
});

test("a poll that holds or settles an update's plan does not refuse its Apply", async () => {
  const f = await launchDuringPoll("revision", "apply");
  const { planRunId } = f.invocation;
  const settle = () => ({ planRunId, phase: "reviewable", completedAt: new Date().toISOString(), diagnostic: undefined });
  for (const recorded of [planRunId, undefined]) {
    for (const note of [undefined, f.diagnostic]) {
      for (const [poll, during] of Object.entries({
        none: async () => {}, claimed: f.claim, settled: () => f.poll(settle()),
        unconfirmed: f.unconfirmedPoll,
        "recorded the Plan": () => f.poll({ planRunId, diagnostic: undefined }),
        "unconfirmed, then settled": async () => { await f.unconfirmedPoll(); await f.poll(settle()); },
      })) {
        await f.unsettle({ planRunId: recorded, diagnostic: note });
        const result = await f.launch(during);
        expect({ recorded, note, poll, result }).toMatchObject({ poll, result: approvedLaunch });
      }
      // The Apply read the plan while a poll still held it.
      await f.unsettle({ planRunId: recorded, diagnostic: note });
      await f.claim();
      expect(await f.launch(() => f.complete(settle()))).toMatchObject(approvedLaunch);
    }
  }
});

test("a changed plan still refuses an update's Apply that read it while planning", async () => {
  const f = await launchDuringPoll("revision", "apply");
  const { planRunId } = f.invocation;
  const settle = () => ({ planRunId, phase: "reviewable", completedAt: new Date().toISOString(), diagnostic: undefined });
  const refused = async (name: string, during: () => Promise<unknown>) => {
    expect({ name, result: await f.launch(during) }).toMatchObject({ name, result: refusedLaunch });
    expect(await f.approvals()).toBe(0);
  };
  type Plan = typeof f.plan & Record<string, unknown>;
  const nested = (plan: Plan, key: string, change: object) => ({ [key]: { ...plan[key] as object, ...change } });
  const changes: Record<string, (plan: Plan) => object> = {
    "another Plan": () => ({ planRunId: "plan_other" }),
    "empty Plan": () => ({ planRunId: null }),
    "consent registration": (plan) => nested(plan, "customerPreparationConsent", { registrationRevision: 2 }),
    "consent removed": () => ({ customerPreparationConsent: undefined }),
    "target ref": (plan) => nested(plan, "revision", { targetRef: "other" }),
    "revision base": (plan) => nested(plan, "revision", { base: { capsuleStateGeneration: 1 } }),
    "source ref": (plan) => nested(plan, "source", { ref: "other" }),
    snapshot: () => ({ sourceSnapshotId: "snap_other" }),
    "compatibility check": () => ({ compatibilityCheckRunId: "ccr_other" }),
    "runner profile": () => ({ options: { runnerProfileId: "other" } }),
    app: () => ({ capsuleId: "cap_other" }),
    "workspace authority": (plan) => nested(plan, "workspaceManagementAuthority", { managementEpoch: 2 }),
    actor: () => ({ actorSubject: "owner_2" }),
    creator: () => ({ createdBy: "owner_2" }),
    "longer expiry": (plan) => ({ expiresAt: new Date(Date.parse(plan.expiresAt as string) + 1).toISOString() }),
    "no expiry": () => ({ expiresAt: undefined }),
    "a failed plan": (plan) => ({ phase: "failed", completedAt: plan.updatedAt, diagnostic: f.diagnostic }),
    "a discarded plan": (plan) => ({ phase: "discarded", completedAt: plan.updatedAt }),
    "an earlier phase": () => ({ phase: "analyzing_compatibility", completedAt: undefined }),
    "an earlier generation": () => ({ generation: 0 }),
    "an earlier update": () => ({ updatedAt: time }),
    "a note with another snapshot": () => ({ diagnostic: f.diagnostic, sourceSnapshotId: "snap_other" }),
  };
  // The same change is refused whether the poll holds the plan or settled it.
  for (const [poll, advance, more] of [
    ["claimed", f.claim, { "a completed plan that is still planning": (plan: Plan) => ({ completedAt: plan.updatedAt }) }],
    ["settled", () => f.poll(settle()), {
      "no Plan": () => ({ planRunId: undefined }), "no completion": () => ({ completedAt: undefined }),
      "a completion before the read": () => ({ completedAt: new Date(Date.parse(f.plan.updatedAt) - 1).toISOString() }),
      "a completion after the update": (plan: Plan) =>
        ({ completedAt: new Date(Date.parse(plan.updatedAt) + 1).toISOString() }),
    }],
  ] as const) {
    for (const [name, change] of Object.entries({ ...changes, ...more }) as [string, (plan: Plan) => object][]) {
      await f.unsettle({ planRunId: undefined });
      await refused(`${poll}: ${name}`, async () => {
        await advance();
        const plan = JSON.parse(await f.stored()) as Plan;
        await f.store({ ...plan, ...change(plan) });
      });
    }
    await f.unsettle({ planRunId: "plan_other" });
    await refused(`${poll}: read with another Plan`, advance);
    await f.unsettle();
    await refused(`${poll}: the recorded Plan is gone`, async () => {
      await advance();
      await f.store({ ...JSON.parse(await f.stored()), planRunId: undefined });
    });
  }
  // Only forward: a settled plan never returns to planning.
  await f.reset();
  await refused("backwards", () => f.store({ ...f.plan, phase: "planning", completedAt: undefined,
    generation: f.plan.generation + 1, updatedAt: new Date().toISOString() }));
  await f.unsettle();
  await refused("a new Workspace epoch", async () => {
    await f.claim();
    await f.f.db.prepare("update workspaces set management_epoch=management_epoch+1 where id=?").bind(workspaceId).run();
  });
});

test("private customer owner pins compatibility snapshot, mirror policy and installer", async () => {
  const f = await fixture();
  const planId = "gip_abcdef0123456789", runId = "ccr_owner_1";
  const sourceId = deterministicInstallSourceId(planId), capsuleId = deterministicInitialCapsuleId(planId);
  const snapshotId = "snap_owner_1", archiveRef = "apps/cap_1/sources/src_1/snapshots/snap_owner_1/source.tar.zst";
  const archiveDigest = "sha256:"+"3".repeat(64);
  const source = { id: sourceId, workspaceId, ownerCapsuleId: capsuleId,
    createdByInstallPlanId: planId, status: "active", url: "https://example.test/repo.git" };
  const plan = { id: planId, workspaceId, workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    actorSubject: owner, createdBy: owner,
    operation: "install", mode: "attempt", phase: "compiling_install", sourceId,
    sourceSnapshotId: snapshotId,
    source: { url: source.url, ref: "main", path: "." },
    options: { runnerProfileId: f.profileId }, expiresAt: new Date(Date.now()+60_000).toISOString() };
  const run = { id: runId, type: "compatibility_check", status: "running", workspaceId,
    workspaceManagementAuthority: await f.store.getWorkspaceManagement(workspaceId),
    sourceId, sourceSnapshotId: snapshotId, runnerProfileId: f.profileId, actorAccountId: owner,
    ownerCapsuleId: capsuleId, sourceArchiveRef: archiveRef, modulePath: ".",
    requireProviderMirror: true, allowedProviders: ["registry.terraform.io/hashicorp/random"],
    installPlanId: planId, createdBy: `git-install-plan:${planId}:${runId.slice(4)}` };
  await f.db.prepare(`insert into sources(id,space_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?)`).bind(sourceId, workspaceId, "active", JSON.stringify(source), time, time).run();
  await f.db.prepare(`insert into source_snapshots(id,source_id,record_json,fetched_at)
    values (?,?,?,?)`).bind(snapshotId, sourceId,
      JSON.stringify({ id: snapshotId, sourceId, workspaceId, archiveRef, archiveDigest }), time).run();
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, owner, "hash", "digest", "compiling_install", 1,
      JSON.stringify(plan), time, time).run();
  await f.db.prepare(`insert into runs(id,space_id,source_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, workspaceId, sourceId, "compatibility_check", "running",
      "lease_compat", Date.now(), JSON.stringify(run)).run();
  const invocation: ConnectionRunnerInvocation = { ...target, profileId: f.profileId,
    connectionRevision: await stableJsonDigest(connection), capsuleId, runId, planRunId: runId,
    requestedBy: owner, phase: "compatibility_check", sourceId, sourceSnapshotId: snapshotId,
    sourceArchiveRef: archiveRef, sourceArchiveDigest: archiveDigest, modulePath: ".",
    requireProviderMirror: true, allowedProviders: ["registry.terraform.io/hashicorp/random"],
    installPlanId: planId };
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_account_runner", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const host = { registrationScope: "account" as const, hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [host]);
  const option = (await port.list(owner)).options[0]!;
  const registration = (await port.register({ subject: owner,
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const approval = { executionApproved: true, spendingApproved: true,
    approvalId: "approved_compat", expiresAt: Date.now()+60_000 };
  const consent = { phase: "source_preparation", scope: "account", actorAccountId: owner,
    workspaceId, runnerProfileId: f.profileId, registrationId: registration.id,
    registrationRevision: registration.revision, connectionId: connection.id,
    connectionRevision: option.expectedConnectionRevision };
  await f.db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, customerPreparationConsent: consent }),planId).run();
  const trusted = await writeD1CustomerRunnerApproval(f.options, host, invocation,
    { runLease: { runId, leaseToken: "lease_compat" } });
  expect((await readD1CustomerRunnerApprovedTask(f.options, host)(await stableJsonDigest(invocation)))?.approval.approvalId)
    .toBe(trusted.approvalId);
  const digest = await stableJsonDigest(invocation);
  f.approvals.set(digest, { invocation, approval, leaseToken: "lease_compat" });
  const nonce = crypto.randomUUID();
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(200);
  await f.db.prepare("update git_install_plans set phase='failed' where id=?").bind(planId).run();
  expect((await f.query("task", { invocationDigest: digest, nonce })).status).toBe(403);
});

/** Everything between Core and the guest is real: the SourceSync consumer, D1
 * approval and launch claim, the relay, the private Host and its authority. */
async function updateSourceSync(guest: (request: Request, body: unknown) => Response | Promise<Response>,
  installedArchives?: string, guestRequests: Request[] = []) {
  const f = await fixture();
  const fence = await acquireControlD1MaintenanceFence(f.db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(f.db, fence, "2026-10-15T00:00:01.000Z");
  await f.store.putWorkspace({ ...f.seeded.workspace, ownerUserId: owner });
  await f.store.putWorkspaceMember({ id: "wsm_account_runner", workspaceId,
    accountId: owner, roles: ["owner"], status: "active",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" });
  const imageName = "runner";
  const options = { ...f.options, launchAuthority: "private-container-host-v1" as const, imageName };
  const enrollment = { hostOptionId: f.profileId, destinationLabel: "My Cloudflare", target,
    profileId: f.profileId, imagePolicy: f.options.imagePolicy,
    canRunInWorkspace: f.options.canRunInWorkspace };
  const port = createD1CustomerRunnerRegistrationPort(f.db, [enrollment]);
  const option = (await port.list(owner, workspaceId)).options[0]!;
  const registration = (await port.register({ subject: owner, workspaceId,
    hostOptionId: enrollment.hostOptionId, connectionId: connection.id,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true })).registration;
  const capsule = f.seeded.capsule;
  await new D1AppOwnershipStore(f.db, f.store).initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: owner, ownershipEpoch: 0,
    managementState: "active", managementEpoch: 0, storageRoot: "apps/" + capsule.id });
  const source = { ...f.seeded.source, ownerCapsuleId: capsule.id };
  await f.db.prepare("update sources set record_json=? where id=?").bind(JSON.stringify(source), source.id).run();

  // The installed version, exactly as its first SourceSync stored it.
  const archive = new TextEncoder().encode("installed source archive");
  const archives = `apps/${capsule.id}/sources/${source.id}/snapshots`;
  const installed = { ...f.seeded.snapshot, id: "snap_installed", resolvedCommit: "a".repeat(40),
    archiveRef: `${installedArchives ?? archives}/snap_installed/source.tar.zst`,
    archiveDigest: "sha256:" + createHash("sha256").update(archive).digest("hex"),
    archiveSizeBytes: archive.byteLength, fetchedAt: "2099-01-01T00:00:00.000Z",
    repositoryInstallMetadata: { status: "absent" as const }, repositoryManifest: { status: "absent" as const },
    repositoryModules: { status: "ready" as const, scopePath: ".",
      modules: [{ path: ".", providerPackages: [], rootProviderRequirements: [] }] } };
  await f.store.putSourceSnapshot(installed);

  const management = (await f.store.getWorkspaceManagement(workspaceId))!;
  const planId = "grp_0123456789abcdef";
  const plan = { id: planId, workspaceId, workspaceManagementAuthority: management,
    capsuleId: capsule.id, sourceId: source.id, actorSubject: owner, createdBy: owner,
    operation: "revision", phase: "syncing_source", requestDigest: "sha256:" + "8".repeat(64),
    source: { url: source.url, ref: source.defaultRef, path: source.defaultPath },
    revision: { targetRef: source.defaultRef, base: { capsuleStateGeneration: 1,
      installConfigId: capsule.installConfigId, installConfigDigest: "sha256:" + "9".repeat(64) } },
    installConfigId: capsule.installConfigId, installModulePath: ".",
    options: { runnerProfileId: f.profileId },
    customerPreparationConsent: { phase: "revision", scope: "workspace", actorAccountId: owner,
      workspaceId, runnerProfileId: f.profileId, registrationId: registration.id,
      registrationRevision: registration.revision, connectionId: connection.id,
      connectionRevision: option.expectedConnectionRevision },
    expiresAt: new Date(Date.now() + 600_000).toISOString() };
  await f.db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, owner, "hash", plan.requestDigest, plan.phase, 1,
      JSON.stringify(plan), time, time).run();
  const evidence = await revisionSourceEvidence(plan as never);

  const authorityHandler = createCustomerRunnerOwnerHandler({ ...options,
    readApprovedTask: readD1CustomerRunnerApprovedTask(f.options, enrollment) });
  class Base { constructor(_ctx: CustomerRunnerHostContext, _env: CustomerRunnerHostEnv) {} }
  const Host = createCustomerRunnerHost(Base);
  const hosts = new Map<string, { fetch(request: Request): Promise<Response> }>();
  const client = { async fetch(request: Request) {
    const name = new URL(request.url).pathname.split("/")[3]!;
    if (!hosts.has(name)) hosts.set(name, new Host({ storage: new MemoryTaskStorage(), container: {
      images: { [imageName]: `registry.cloudflare.com/${accountId}/runner@${target.imageDigest}` }, running: false,
      start() { (this as { running: boolean }).running = true; },
      async destroy() { (this as { running: boolean }).running = false; },
      getTcpPort: () => ({ async fetch(inner: Request) {
        guestRequests.push(inner);
        if (new URL(inner.url).pathname === "/healthz") return Response.json({ ok: true });
        return guest(inner, inner.method === "POST" ? await inner.json() : undefined);
      } }),
    } } as unknown as CustomerRunnerHostContext, {
      CUSTOMER_RUNNER_OWNER: { fetch: authorityHandler }, CUSTOMER_RUNNER_IMAGE_NAME: imageName,
      CUSTOMER_RUNNER_IMAGE_DIGEST: target.imageDigest, CUSTOMER_RUNNER_INSTANCE: "lite",
      CUSTOMER_RUNNER_ENABLE_INTERNET: "true", CUSTOMER_RUNNER_ACCOUNT_ID: accountId,
      CUSTOMER_RUNNER_LAUNCH_AUTHORITY: "private-container-host-v1",
    }));
    return hosts.get(name)!.fetch(request);
  } };
  const object = { key: installed.archiveRef, size: archive.byteLength, etag: "test", customMetadata: {},
    get body() { return new Blob([archive]).stream(); }, arrayBuffer: async () => archive.slice().buffer };
  const bucket = { get: async (key: string) => key === installed.archiveRef ? object : null };
  const runContext = new MemoryTaskStorage();
  const composed = await d1ConnectionRunnerComposition(f.db, [{
    target, profile: { ...createDefaultRunnerProfiles(1)[0]!, executionEvidenceAuthority: authority },
    host: { ...enrollment, enrollmentOptionId: enrollment.hostOptionId,
      authorize: (invocation, control) => writeD1CustomerRunnerApproval(f.options, enrollment, invocation, control),
      withIsolatedRunner: remoteConnectionLauncher({ R2_SOURCE: bucket, R2_STATE: bucket, R2_ARTIFACTS: bucket } as unknown as CloudflareWorkerEnv, {
        origin: "https://customer-runner.internal", client, profileId: f.profileId,
        imageDigest: target.imageDigest, launchAuthority: "private-container-host-v1", accountId, imageName,
        contextForRun: async () => ({ storage: runContext } as unknown as ContainerHostContext) }) },
  }]);
  const artifactReferenceAllocator = new ObjectKeyArtifactReferenceAllocator();
  const controller = new OpenTofuController({ store: f.store,
    appOwnership: new D1AppOwnershipStore(f.db, f.store), artifactReferenceAllocator,
    sourcesService: new SourcesService({ store: f.store, artifactReferenceAllocator }),
    runnerProfiles: [...createDefaultRunnerProfiles(1), ...composed.profiles],
    runnerExecutors: composed.executors!,
  });
  await controller.listRunnerProfiles();
  const begun = await f.store.beginSourceSyncRun({ id: evidence.runId, kind: "source_sync", workspaceId,
    sourceId: source.id, coordinatorPlanId: planId, runnerProfileId: f.profileId, actorAccountId: owner,
    ownershipEpoch: 0, appManagementEpoch: 0, url: source.url, ref: source.defaultRef, path: source.defaultPath,
    archiveRef: `${archives}/${evidence.snapshotId}/source.tar.zst`, snapshotId: evidence.snapshotId,
    intent: "manual_plan", status: "queued", createdAt: time, updatedAt: time }, management);
  expect(begun.status).toBe("created");
  await controller.runQueuedSourceSync(evidence.runId);
  return { run: (await f.store.getSourceSyncRun(evidence.runId))!, installed };
}

class MemoryTaskStorage {
  readonly #rows = new Map<string, unknown>();
  async get<T>(key: string) { return this.#rows.get(key) as T | undefined; }
  async put<T>(key: string, value: T) { this.#rows.set(key, value); }
  async delete(key: string) { return this.#rows.delete(key); }
  async list<T>() { return new Map(this.#rows) as Map<string, T>; }
  async transaction<T>(operation: (storage: MemoryTaskStorage) => Promise<T>) { return operation(this); }
  async sync() {}
  async getAlarm() { return null; }
  async setAlarm() {}
}

const reuseInstalled = (seen: { offered?: Record<string, unknown> }) => (_request: Request, body: unknown) => {
  const offered = seen.offered = (body as { request: { reuseSnapshot: Record<string, unknown> } }).request.reuseSnapshot;
  return Response.json({ action: "source_sync", status: "succeeded", exitCode: 0,
    resolvedCommit: offered.resolvedCommit, archiveRef: offered.archiveRef, archiveDigest: offered.archiveDigest,
    archiveSizeBytes: offered.archiveSizeBytes, repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: { status: "absent" }, repositoryModules: offered.repositoryModules,
    sourceArchive: { kind: "object-storage", ref: offered.archiveRef, digest: offered.archiveDigest,
      sizeBytes: offered.archiveSizeBytes, reusedFromSnapshotId: offered.id } });
};

for (const [name, installedArchives] of [
  ["its app root", undefined],
  ["the Workspace root, before the app owned its Source", `workspaces/${workspaceId}/sources/src_fixture/snapshots`],
] as const) {
  test(`an update's SourceSync reuses a snapshot stored under ${name} through the private customer Host`, async () => {
    const seen: { offered?: Record<string, unknown> } = {};
    const { run, installed } = await updateSourceSync(reuseInstalled(seen), installedArchives);
    expect(run).toMatchObject({ status: "succeeded", ownershipEpoch: 0, appManagementEpoch: 0 });
    expect(seen.offered).toMatchObject({ id: installed.id, archiveRef: installed.archiveRef,
      repositoryModules: installed.repositoryModules });
  });
}

test("the Host's own refusal reaches the failed SourceSync and its log as a stable code", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const guestRequests: Request[] = [];
    const { run } = await updateSourceSync(() => { throw new Error("the guest must not run"); },
      "apps/cap_other/sources/src_fixture/snapshots", guestRequests);
    expect(run).toMatchObject({ status: "failed", errorCode: "runner_rejected",
      error: "The Runner could not complete Source sync. (runner_task_job_mismatch)" });
    expect(guestRequests.every(request => request.method === "GET")).toBe(true);
    expect(warn.mock.calls).toContainEqual(["Customer Runner Host refused a request",
      { action: "relay", status: 400, reason: "runner_task_job_mismatch" }]);
    expect(warn.mock.calls).toContainEqual(["SourceSync failed",
      { runId: run.id, errorCode: "runner_rejected", reason: "runner_task_job_mismatch" }]);
  } finally { warn.mockRestore(); }
});

test("a guest cannot pose as the Host's refusal", async () => {
  const guestRequests: Request[] = [];
  const { run } = await updateSourceSync(() => new Response(JSON.stringify({ error: "runner_task_job_mismatch",
    errorCode: "runner_task_job_mismatch", reason: "runner_task_job_mismatch" }), { status: 400, headers: {
    "content-type": "application/json",
    "x-takosumi-runner-refusal": `${crypto.randomUUID()} runner_task_job_mismatch` } }), undefined, guestRequests);
  // Nor does the refused second try, which only says the one launch was used.
  expect(run).toMatchObject({ status: "failed", errorCode: "runner_rejected",
    error: "The Runner could not complete Source sync." });
  expect(guestRequests.some(request => request.headers.has("x-takosumi-runner-refusal-nonce"))).toBe(false);
});
