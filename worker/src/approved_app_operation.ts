/** Recheck one server-captured app execution consent before paid Host dispatch. */
import { normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import type { AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import { appExecutionPlanRunId, assertAppExecutionApproval } from "../../core/domains/deploy-control/app_execution_approval.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID, DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../core/domains/deploy-control/runner_profiles.ts";
import { stableStringify } from "../../core/shared/runtime/digest.ts";
import { assertWorkspaceManagementAdmission } from "../../core/domains/workspaces/management_admission.ts";
import type { ApprovedPreparation } from "./operator_execution.ts";
import type { TakoformEphemeralRunnerProvisionInput } from "./takoform_ephemeral_runner.ts";

type Store = Pick<OpenTofuControlStore,
  "getPlanRun" | "getApplyRun" | "getCapsule" | "getWorkspace" | "getWorkspaceMember" |
  "getWorkspaceManagement" | "getRunnerProfile" | "getInstallConfig" |
  "getCapsuleExecutionAuthorityEpoch" | "getStateVersion" | "getSourceSnapshot" |
  "getCompatibilityCheckRun">;
type Ownership = Pick<AppOwnershipStore, "getOwnership">;

/** An absent or changed private approval never adopts an Install or Revision permission. */
export async function approvedAppOperation(
  store: Store,
  hasLease: (id: string, kind: string, token?: string) => Promise<boolean>,
  input: TakoformEphemeralRunnerProvisionInput,
  actor: string,
  ownership: Ownership,
): Promise<ApprovedPreparation | undefined> {
  const phase = input.action;
  if ((phase !== "plan" && phase !== "apply" && phase !== "destroy") ||
      !input.runId || !input.workspaceId || !input.capsuleId || !actor.trim() ||
      !input.runLease || input.runLease.runId !== input.runId ||
      input.runLease.leaseToken.length < 16 || input.signal?.aborted) return;
  const applyRun = phase === "plan" ? undefined : await store.getApplyRun(input.runId);
  if (phase !== "plan" && (!applyRun || applyRun.id !== input.runId ||
      applyRun.status !== "running")) return;
  const planRun = phase === "plan"
    ? await store.getPlanRun(input.runId)
    : applyRun && await store.getPlanRun(applyRun.planRunId);
  const approval = planRun?.runnerAssignment?.appExecutionApproval;
  if (!planRun || !approval || approval.computeProvider !== "operator" ||
      planRun.id !== (phase === "plan" ? input.runId : applyRun?.planRunId) ||
      planRun.workspaceId !== input.workspaceId || planRun.capsuleId !== input.capsuleId ||
      planRun.status !== (phase === "plan" ? "running" : "succeeded") ||
      planRun.operation !== approval.operation || planRun.createdBy !== actor ||
      approval.actor !== actor || approval.capsuleId !== planRun.capsuleId ||
      approval.workspaceId !== planRun.workspaceId ||
      !/^prep_[0-9a-f]{64}$/u.test(approval.priceReviewId) ||
      planRun.initialInstall !== undefined || planRun.autoApplyRequested === true ||
      planRun.driftCheck === true || planRun.refreshOnly === true ||
      planRun.pendingAutoApplyRunId !== undefined || planRun.origin?.kind === "revision" ||
      planRun.appliedApplyRunId !== undefined ||
      planRun.runnerProfileId !== approval.runnerProfileId ||
      planRun.runnerAssignment?.runnerProfileId !== approval.runnerProfileId ||
      planRun.runnerAssignment.executorId !== DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
      planRun.runnerAssignment.selfManaged !== false ||
      planRun.runnerAssignment.connectionBacked === true ||
      !/^sha256:[0-9a-f]{64}$/u.test(planRun.executionInputsDigest ?? "") ||
      (approval.action === "configuration" ? !approval.configuration :
        approval.configuration !== undefined) ||
      planRun.baseStateGeneration !== approval.baseStateGeneration ||
      (planRun.capsuleCurrentStateVersionId ?? null) !== approval.currentStateVersionId ||
      !Number.isSafeInteger(planRun.capsuleExecutionAuthorityEpoch)) return;
  if (phase === "destroy" ? approval.operation !== "destroy" :
      phase === "apply" && approval.operation === "destroy") return;
  if (phase !== "plan" && (!applyRun || applyRun.createdBy !== actor ||
      applyRun.workspaceId !== planRun.workspaceId || applyRun.capsuleId !== planRun.capsuleId ||
      applyRun.planRunId !== planRun.id || applyRun.operation !== planRun.operation ||
      applyRun.runnerProfileId !== approval.runnerProfileId ||
      planRun.policy?.status !== "passed" ||
      (planRun.requiresApproval === true && !planRun.approval) || !planRun.planDigest ||
      !planRun.planArtifact?.digest ||
      applyRun.expected.planRunId !== planRun.id ||
      applyRun.expected.capsuleId !== planRun.capsuleId ||
      applyRun.expected.runnerProfileId !== approval.runnerProfileId ||
      applyRun.expected.sourceDigest !== planRun.sourceDigest ||
      applyRun.expected.variablesDigest !== planRun.variablesDigest ||
      applyRun.expected.policyDecisionDigest !== planRun.policyDecisionDigest ||
      applyRun.expected.planDigest !== planRun.planDigest ||
      applyRun.expected.planArtifactDigest !== planRun.planArtifact.digest ||
      (applyRun.expected.sourceCommit ?? undefined) !== (planRun.sourceCommit ?? undefined) ||
      (applyRun.expected.providerLockDigest ?? undefined) !== (planRun.providerLockDigest ?? undefined) ||
      (applyRun.expected.resolvedProviderBindingsDigest ?? undefined) !==
        (planRun.resolvedProviderBindingsDigest ?? undefined) ||
      (applyRun.expected.currentStateVersionId ?? null) !== approval.currentStateVersionId ||
      applyRun.expected.capsuleExecutionAuthorityEpoch !== planRun.capsuleExecutionAuthorityEpoch)) return;

  const [capsule, workspace, management, currentOwnership, profile, currentEpoch,
    state, snapshot] = await Promise.all([
    store.getCapsule(planRun.capsuleId), store.getWorkspace(planRun.workspaceId),
    store.getWorkspaceManagement(planRun.workspaceId), ownership.getOwnership(planRun.capsuleId),
    store.getRunnerProfile(approval.runnerProfileId),
    store.getCapsuleExecutionAuthorityEpoch(planRun.capsuleId),
    approval.currentStateVersionId ? store.getStateVersion(approval.currentStateVersionId) : Promise.resolve(undefined),
    planRun.sourceSnapshotId ? store.getSourceSnapshot(planRun.sourceSnapshotId) : Promise.resolve(undefined),
  ]);
  const configId = capsule?.installConfigId;
  const [config, compatibility] = await Promise.all([
    configId ? store.getInstallConfig(configId) : Promise.resolve(undefined),
    approval.configuration
      ? store.getCompatibilityCheckRun(approval.configuration.compatibilityRunId)
      : Promise.resolve(undefined),
  ]);
  if (!capsule || capsule.id !== planRun.capsuleId || capsule.workspaceId !== planRun.workspaceId ||
      capsule.status === "destroyed" ||
      (capsule.status === "uninstalled" && planRun.operation !== "destroy") ||
      capsule.currentStateGeneration !== approval.baseStateGeneration ||
      (capsule.currentStateVersionId ?? null) !== approval.currentStateVersionId ||
      !workspace || workspace.id !== planRun.workspaceId || workspace.archivedAt !== undefined ||
      !management || management.managementEpoch !== approval.workspaceManagementEpoch ||
      !currentOwnership || currentOwnership.capsuleId !== capsule.id ||
      currentOwnership.ownerAccountId !== actor || currentOwnership.managementState !== "active" ||
      currentOwnership.ownershipEpoch !== approval.ownershipEpoch ||
      currentOwnership.managementEpoch !== approval.appManagementEpoch ||
      !config || config.id !== configId ||
      (config.runnerId ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID) !== approval.runnerProfileId ||
      (config.workspaceId !== undefined && config.workspaceId !== planRun.workspaceId) ||
      !profile || profile.id !== approval.runnerProfileId ||
      profile.executorId !== DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
      profile.lifecycle.state !== "active" || profile.availability.state !== "available" ||
      currentEpoch !== planRun.capsuleExecutionAuthorityEpoch ||
      (approval.currentStateVersionId !== null &&
        (!state || state.id !== approval.currentStateVersionId ||
          state.workspaceId !== planRun.workspaceId || state.capsuleId !== capsule.id ||
          state.environment !== capsule.environment || state.generation !== approval.baseStateGeneration)) ||
      (planRun.sourceSnapshotId !== undefined &&
        (!snapshot || snapshot.id !== planRun.sourceSnapshotId ||
          snapshot.workspaceId !== planRun.workspaceId || snapshot.sourceId !== capsule.sourceId)) ||
      (planRun.operation !== "destroy" && !planRun.sourceSnapshotId) ||
      (approval.configuration !== undefined &&
        (approval.configuration.targetInstallConfigId !== configId ||
          approval.configuration.planRunId !== planRun.id ||
          approval.configuration.sourceSnapshotId !== planRun.sourceSnapshotId ||
          normalizeCompatibilityReportModulePath(config.modulePath) !== approval.configuration.modulePath ||
          planRun.source.kind !== "git" ||
          normalizeCompatibilityReportModulePath(planRun.source.modulePath) !== approval.configuration.modulePath ||
          !compatibility || compatibility.id !== approval.configuration.compatibilityRunId ||
          compatibility.status !== "succeeded" ||
          compatibility.compatibilityReportId !== planRun.compatibilityReportId ||
          compatibility.sourceSnapshotId !== planRun.sourceSnapshotId))) return;
  try {
    if (approval.action !== "configuration" && appExecutionPlanRunId(approval) !== planRun.id) return;
    assertWorkspaceManagementAdmission(management, planRun.workspaceId, {
      workspaceId: planRun.workspaceId, managementState: "active",
      managementEpoch: approval.workspaceManagementEpoch,
    });
    assertAppExecutionApproval(approval, {
      actor, workspaceId: planRun.workspaceId,
      workspaceManagementEpoch: management.managementEpoch,
      capsuleId: capsule.id, ownerAccountId: currentOwnership.ownerAccountId,
      ownershipEpoch: currentOwnership.ownershipEpoch,
      appManagementEpoch: currentOwnership.managementEpoch,
      managementState: currentOwnership.managementState,
      operation: planRun.operation, origin: planRun.origin,
      runnerProfileId: approval.runnerProfileId, computeProvider: "operator",
      baseStateGeneration: capsule.currentStateGeneration,
      currentStateVersionId: capsule.currentStateVersionId ?? null,
    });
  } catch { return; }
  const member = await store.getWorkspaceMember(planRun.workspaceId, actor);
  if (!member || member.accountId !== actor || member.workspaceId !== planRun.workspaceId ||
      member.status !== "active" ||
      !member.roles.some((role) => role === "owner" || role === "admin" || role === "member")) return;
  if (approval.action === "uninstall" || planRun.origin?.kind === "scheduled_uninstall") {
    const uninstall = capsule.uninstall;
    if (!uninstall || uninstall.phase !== (phase === "plan" ? "scheduled" : "destroying") ||
        uninstall.destroyAttempts !== 1 ||
        uninstall.requester?.subject !== actor ||
        !uninstall.requester.appExecutionApproval ||
        stableStringify(uninstall.requester.appExecutionApproval) !== stableStringify(approval) ||
        uninstall.destroyPlanRunId !== planRun.id ||
        planRun.origin?.kind !== "scheduled_uninstall" ||
        planRun.origin.uninstallId !== uninstall.id) return;
  }
  const leaseKind = phase === "plan" ?
    (planRun.operation === "destroy" ? "destroy_plan" : "plan") :
    (phase === "destroy" ? "destroy_apply" : "apply");
  if (input.signal?.aborted || !await hasLease(input.runId, leaseKind, input.runLease.leaseToken)) return;
  return {
    stage: "app_operation", phase, appOperation: approval.operation,
    accountId: actor, workspaceId: planRun.workspaceId,
    runnerProfileId: approval.runnerProfileId, priceReviewId: approval.priceReviewId,
    capsuleId: capsule.id, planRunId: planRun.id,
    appId: capsule.id, workId: planRun.id,
  };
}
