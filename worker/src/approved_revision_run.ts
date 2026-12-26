import type { AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import type { GitInstallPlanStore } from "../../core/domains/install-plans/store.ts";
import { deterministicPlanRunId } from "../../core/domains/install-plans/source-reservation.ts";
import { revisionCompatibilityEvidence, revisionSourceEvidence } from "../../core/domains/install-plans/revision-evidence.ts";
import { assertWorkspaceManagementAdmission } from "../../core/domains/workspaces/management_admission.ts";
import { getCapsuleAdoptedSourceSnapshot } from "../../core/domains/deploy-control/capsule_source_revision.ts";
import { hasValidDerivedTargetSeal, pendingRepositoryReAdoptionReceipt } from "../../core/domains/capsules/repository_re_adoption.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID } from "../../core/domains/deploy-control/runner_profiles.ts";
import { normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import { normalizeInstallConfigSourceUrl } from "takosumi-contract/install-configs";
import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { SourceSnapshot, SourceSyncRun } from "takosumi-contract/sources";
import type { ApprovedPreparation } from "./operator_execution.ts";
import type { TakoformEphemeralRunnerProvisionInput } from "./takoform_ephemeral_runner.ts";

type Store = Pick<OpenTofuControlStore,
  | "getPlanRun"
  | "getApplyRun"
  | "getStateRecoveryRun"
  | "getBackupRun"
  | "getStateVersion"
  | "getCapsule"
  | "getCapsuleExecutionAuthorityEpoch"
  | "getWorkspace"
  | "getWorkspaceManagement"
  | "getRunnerProfile"
  | "getSource"
  | "getSourceSnapshot"
  | "getSourceSyncRun"
  | "getCompatibilityCheckRun"
  | "getInstallConfig"
>;
type Plans = Pick<GitInstallPlanStore, "get">;
type Ownership = Pick<AppOwnershipStore, "getOwnership">;
type RevisionPlan = NonNullable<Awaited<ReturnType<Plans["get"]>>> & {
  readonly operation: "revision";
  readonly revision: NonNullable<NonNullable<Awaited<ReturnType<Plans["get"]>>>["revision"]>;
  readonly sourceId: string;
  readonly capsuleId: string;
  readonly installConfigId: string;
  readonly operatorRevisionApproval?: {
    readonly runnerProfileId: string;
    readonly priceReviewId: string;
    readonly capsuleId: string;
  };
};

function isRevisionPlan(
  plan: Awaited<ReturnType<Plans["get"]>>,
): plan is RevisionPlan {
  return plan !== undefined && plan.operation === "revision" && plan.revision !== undefined &&
    typeof plan.sourceId === "string" && typeof plan.capsuleId === "string" &&
    typeof plan.installConfigId === "string";
}

function planIdFromCompatibilityRun(run: { readonly createdBy?: string }): string | undefined {
  return typeof run.createdBy === "string"
    ? /^git-revision-plan:(grp_[0-9a-f]{16}):[0-9a-f]{16}$/u.exec(run.createdBy)?.[1]
    : undefined;
}

function matchesPlanOrigin(run: PlanRun, plan: RevisionPlan): boolean {
  return run.origin?.kind === "revision" && run.origin.coordinatorPlanId === plan.id &&
    run.origin.ref === plan.revision.targetRef;
}

function matchesRevisionSnapshot(snapshot: SourceSnapshot, plan: RevisionPlan): boolean {
  const sameName = (left: string, right: string) => left === right ||
    (/^[0-9a-f]{40}$/iu.test(left) && /^[0-9a-f]{40}$/iu.test(right) && left.toLowerCase() === right.toLowerCase());
  return snapshot.id === plan.sourceSnapshotId && snapshot.workspaceId === plan.workspaceId &&
    snapshot.sourceId === plan.sourceId && snapshot.origin === "git" &&
    normalizeInstallConfigSourceUrl(snapshot.url) === plan.source.url &&
    sameName(snapshot.ref, plan.revision.targetRef) && snapshot.path === plan.source.path;
}

/** Re-authorizes one operator-paid revision phase against its immutable evidence. */
export async function approvedRevisionRun(
  store: Store,
  plans: Plans,
  hasLease: (id: string, kind: string, token?: string) => Promise<boolean>,
  input: TakoformEphemeralRunnerProvisionInput,
  actor: string,
  ownership: Ownership,
): Promise<ApprovedPreparation | undefined> {
  const phase = input.action === "compatibility_check_mirror_only"
    ? "compatibility_check"
    : input.action;
  if ((phase !== "source_sync" && phase !== "compatibility_check" && phase !== "plan" && phase !== "apply") ||
    !input.runId || !input.workspaceId || !actor.trim() || !input.runLease ||
    input.runLease.runId !== input.runId || input.runLease.leaseToken.length < 16 || input.signal?.aborted) return;

  let sync: SourceSyncRun | undefined;
  let compatibility: Awaited<ReturnType<Store["getCompatibilityCheckRun"]>>;
  let planRun: PlanRun | undefined;
  let applyRun: ApplyRun | undefined;
  let planId: string | undefined;
  if (phase === "source_sync") {
    sync = await store.getSourceSyncRun(input.runId);
    if (!sync || sync.id !== input.runId || sync.kind !== "source_sync" || sync.status !== "running" ||
      !sync.coordinatorPlanId) return;
    planId = sync.coordinatorPlanId;
  } else if (phase === "compatibility_check") {
    compatibility = await store.getCompatibilityCheckRun(input.runId);
    if (!compatibility || compatibility.id !== input.runId || compatibility.type !== "compatibility_check" ||
      compatibility.status !== "running") return;
    planId = planIdFromCompatibilityRun(compatibility);
  } else if (phase === "plan") {
    planRun = await store.getPlanRun(input.runId);
    if (!planRun || planRun.id !== input.runId || planRun.status !== "running") return;
    planId = planRun.origin?.kind === "revision" ? planRun.origin.coordinatorPlanId : undefined;
  } else {
    applyRun = await store.getApplyRun(input.runId);
    if (!applyRun || applyRun.id !== input.runId || applyRun.status !== "running") return;
    planRun = await store.getPlanRun(applyRun.planRunId);
    if (!planRun || planRun.id !== applyRun.planRunId || planRun.status !== "succeeded") return;
    planId = planRun.origin?.kind === "revision" ? planRun.origin.coordinatorPlanId : undefined;
  }
  if (!planId) return;

  const stored = await plans.get(planId);
  if (!isRevisionPlan(stored)) return;
  const plan = stored;
  const approval = plan.operatorRevisionApproval;
  const expectedPlanRunId = deterministicPlanRunId(plan.id);
  if (!approval || plan.id !== planId || plan.createdBy !== actor || plan.actorSubject !== actor ||
    plan.workspaceId !== input.workspaceId || plan.capsuleId !== approval.capsuleId ||
    approval.capsuleId !== plan.capsuleId || plan.runnerComputeProvider !== "operator" ||
    plan.customerApprovalRequired === true || plan.customerPreparationConsent !== undefined ||
    plan.delegateCapsuleId !== undefined || !/^prep_[0-9a-f]{64}$/u.test(approval.priceReviewId) ||
    !plan.workspaceManagementAuthority || !Number.isSafeInteger(plan.capsuleExecutionAuthorityEpoch)) return;

  const phaseMatches = phase === "source_sync"
    ? plan.phase === "syncing_source" && (plan.sourceSyncRunId === undefined || plan.sourceSyncRunId === input.runId)
    : phase === "compatibility_check"
      ? plan.phase === "analyzing_compatibility"
      : phase === "plan"
        ? plan.phase === "planning" && (plan.planRunId === undefined || plan.planRunId === expectedPlanRunId)
        : plan.phase === "reviewable" && plan.planRunId === expectedPlanRunId;
  if (!phaseMatches || (input.capsuleId !== undefined && input.capsuleId !== plan.capsuleId)) return;

  const [capsule, source, config, workspace, management, currentOwnership, currentEpoch] = await Promise.all([
    store.getCapsule(plan.capsuleId),
    store.getSource(plan.sourceId),
    store.getInstallConfig(plan.installConfigId),
    store.getWorkspace(plan.workspaceId),
    store.getWorkspaceManagement(plan.workspaceId),
    ownership.getOwnership(plan.capsuleId),
    store.getCapsuleExecutionAuthorityEpoch(plan.capsuleId),
  ]);
  if (!capsule || capsule.id !== plan.capsuleId || capsule.workspaceId !== plan.workspaceId ||
    capsule.sourceId !== plan.sourceId || capsule.installConfigId !== plan.installConfigId ||
    capsule.name !== plan.capsule.name || capsule.environment !== plan.capsule.environment ||
    capsule.status === "destroyed" || capsule.currentStateGeneration !== plan.revision.base.capsuleStateGeneration ||
    (capsule.currentStateVersionId ?? undefined) !== (plan.revision.base.capsuleStateVersionId ?? undefined) ||
    !source || source.id !== plan.sourceId || source.workspaceId !== plan.workspaceId ||
    source.ownerCapsuleId !== plan.capsuleId || source.status !== "active" ||
    source.name !== plan.source.name || normalizeInstallConfigSourceUrl(source.url) !== plan.source.url ||
    (source.authConnectionId ?? undefined) !== (plan.revision.base.sourceAuthConnectionId ?? undefined) ||
    (source.authConnectionId ?? undefined) !== (plan.source.authConnectionId ?? undefined) ||
    !config || config.id !== plan.installConfigId || !config.runnerId ||
    config.runnerId !== approval.runnerProfileId ||
    (config.workspaceId !== undefined && config.workspaceId !== plan.workspaceId) ||
    !workspace || workspace.id !== plan.workspaceId || workspace.archivedAt !== undefined ||
    !currentOwnership || currentOwnership.capsuleId !== capsule.id || currentOwnership.ownerAccountId !== actor ||
    currentOwnership.managementState !== "active" || !Number.isSafeInteger(currentOwnership.ownershipEpoch) ||
    !Number.isSafeInteger(currentOwnership.managementEpoch) ||
    !Number.isSafeInteger(currentEpoch) || currentEpoch !== plan.capsuleExecutionAuthorityEpoch) return;

  const configDigest = await stableJsonDigest(config);
  if (configDigest !== plan.revision.base.installConfigDigest ||
    plan.installConfigBaseId !== config.id || plan.installConfigBaseDigest !== configDigest ||
    plan.revision.base.installConfigId !== config.id ||
    plan.installModulePath !== normalizeCompatibilityReportModulePath(config.modulePath)) return;
  try {
    assertWorkspaceManagementAdmission(management, plan.workspaceId, plan.workspaceManagementAuthority);
  } catch {
    return;
  }
  const [profile, adoptedSnapshot] = await Promise.all([
    store.getRunnerProfile(approval.runnerProfileId),
    capsule.currentStateVersionId ? getCapsuleAdoptedSourceSnapshot(store, capsule) : Promise.resolve(undefined),
  ]);
  if (!profile || profile.id !== config.runnerId || profile.executorId !== DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
    profile.availability.state !== "available" || profile.lifecycle.state !== "active" ||
    (adoptedSnapshot?.path ?? source.defaultPath) !== plan.source.path) return;

  let savedSnapshotOnly = false;
  let snapshot: SourceSnapshot | undefined;
  if (phase === "source_sync") {
    const evidence = await revisionSourceEvidence(plan);
    if (!sync || sync.coordinatorPlanId !== plan.id || sync.id !== evidence.runId ||
      (plan.sourceSyncRunId !== undefined && plan.sourceSyncRunId !== sync.id) ||
      (sync.requestedSnapshotId ?? sync.snapshotId) !== evidence.snapshotId ||
      sync.workspaceId !== plan.workspaceId || sync.sourceId !== plan.sourceId ||
      normalizeInstallConfigSourceUrl(sync.url) !== plan.source.url || sync.ref !== plan.revision.targetRef ||
      sync.path !== plan.source.path || sync.intent !== "manual_plan" ||
      sync.runnerProfileId !== approval.runnerProfileId || sync.actorAccountId !== actor ||
      sync.ownershipEpoch !== currentOwnership.ownershipEpoch ||
      sync.appManagementEpoch !== currentOwnership.managementEpoch) return;
  } else if (phase === "compatibility_check") {
    if (!plan.sourceSnapshotId) return;
    snapshot = await store.getSourceSnapshot(plan.sourceSnapshotId);
    if (!snapshot || !matchesRevisionSnapshot(snapshot, plan)) return;
    if (plan.sourceSyncRunId) {
      const evidence = await revisionSourceEvidence(plan);
      sync = await store.getSourceSyncRun(plan.sourceSyncRunId);
      if (!sync || sync.id !== evidence.runId || sync.coordinatorPlanId !== plan.id ||
        sync.status !== "succeeded" || sync.snapshotId !== snapshot.id ||
        (sync.requestedSnapshotId ?? sync.snapshotId) !== evidence.snapshotId ||
        sync.resolvedCommit !== snapshot.resolvedCommit || sync.archiveDigest !== snapshot.archiveDigest ||
        sync.workspaceId !== plan.workspaceId || sync.sourceId !== plan.sourceId ||
        normalizeInstallConfigSourceUrl(sync.url) !== plan.source.url ||
        sync.ref !== plan.revision.targetRef || sync.path !== plan.source.path || sync.intent !== "manual_plan" ||
        sync.runnerProfileId !== approval.runnerProfileId || sync.actorAccountId !== actor ||
        sync.ownershipEpoch !== currentOwnership.ownershipEpoch ||
        sync.appManagementEpoch !== currentOwnership.managementEpoch) return;
    } else {
      const evidence = await revisionSourceEvidence(plan);
      if (await store.getSourceSyncRun(evidence.runId)) return;
      const receipt = await pendingRepositoryReAdoptionReceipt(capsule, config);
      if (!receipt || !await hasValidDerivedTargetSeal(config) ||
        receipt.capsuleId !== capsule.id || receipt.sourceSnapshotId !== snapshot.id ||
        receipt.previousStateVersionId !== capsule.currentStateVersionId ||
        receipt.previousStateGeneration !== capsule.currentStateGeneration ||
        receipt.previousExecutionAuthorityEpoch + 1 !== currentEpoch ||
        config.workspaceId !== plan.workspaceId || config.internal?.sourceSnapshotId !== snapshot.id) return;
      savedSnapshotOnly = true;
    }
    const evidence = await revisionCompatibilityEvidence(plan, snapshot);
    if (plan.compatibilityRequestDigest !== evidence.requestDigest ||
      plan.compatibilityCheckRunId !== evidence.runId || plan.compatibilityReportId !== evidence.reportId ||
      compatibility?.id !== evidence.runId || compatibility.createdBy !== evidence.createdBy ||
      compatibility.workspaceId !== plan.workspaceId || compatibility.sourceId !== plan.sourceId ||
      compatibility.capsuleId !== capsule.id || compatibility.sourceSnapshotId !== snapshot.id ||
      compatibility.modulePath !== normalizeCompatibilityReportModulePath(plan.installModulePath) ||
      compatibility.runnerProfileId !== approval.runnerProfileId || compatibility.actorAccountId !== actor ||
      compatibility.ownerCapsuleId !== capsule.id ||
      compatibility.ownershipEpoch !== currentOwnership.ownershipEpoch ||
      compatibility.appManagementEpoch !== currentOwnership.managementEpoch) return;
  } else {
    if (!plan.sourceSnapshotId || !planRun || planRun.id !== expectedPlanRunId ||
      (plan.planRunId !== undefined && plan.planRunId !== planRun.id) ||
      !matchesPlanOrigin(planRun, plan) || planRun.workspaceId !== plan.workspaceId ||
      planRun.capsuleId !== capsule.id || planRun.sourceSnapshotId !== plan.sourceSnapshotId ||
      planRun.createdBy !== actor || planRun.runnerProfileId !== approval.runnerProfileId ||
      planRun.operation !== "update" || planRun.baseStateGeneration !== plan.revision.base.capsuleStateGeneration ||
      (planRun.capsuleCurrentStateVersionId ?? undefined) !== (plan.revision.base.capsuleStateVersionId ?? undefined) ||
      planRun.ownershipEpoch !== currentOwnership.ownershipEpoch ||
      planRun.appManagementEpoch !== currentOwnership.managementEpoch ||
      planRun.capsuleExecutionAuthorityEpoch !== currentEpoch || planRun.initialInstall !== undefined ||
      planRun.autoApplyRequested === true || planRun.runnerAssignment?.runnerProfileId !== approval.runnerProfileId ||
      planRun.runnerAssignment.executorId !== DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
      planRun.runnerAssignment.selfManaged !== false || planRun.appliedApplyRunId !== undefined) return;
    if (phase === "apply" && (!applyRun || applyRun.createdBy !== actor || applyRun.workspaceId !== plan.workspaceId ||
      applyRun.capsuleId !== capsule.id || applyRun.planRunId !== planRun.id || applyRun.operation !== "update" ||
      applyRun.runnerProfileId !== approval.runnerProfileId ||
      applyRun.expected.planRunId !== planRun.id || applyRun.expected.capsuleId !== capsule.id ||
      applyRun.expected.runnerProfileId !== approval.runnerProfileId ||
      applyRun.expected.sourceDigest !== planRun.sourceDigest ||
      applyRun.expected.variablesDigest !== planRun.variablesDigest ||
      applyRun.expected.policyDecisionDigest !== planRun.policyDecisionDigest ||
      applyRun.expected.planDigest !== planRun.planDigest ||
      applyRun.expected.planArtifactDigest !== planRun.planArtifact?.digest ||
      (applyRun.expected.currentStateVersionId ?? undefined) !== (plan.revision.base.capsuleStateVersionId ?? undefined) ||
      applyRun.expected.capsuleExecutionAuthorityEpoch !== currentEpoch)) return;
  }

  const leaseKind = phase === "source_sync" ? "source_sync" :
    phase === "compatibility_check" ? "compatibility_check" : phase;
  if (input.signal?.aborted || !await hasLease(input.runId, leaseKind, input.runLease.leaseToken)) return;
  return {
    stage: "revision",
    phase,
    installPlanId: plan.id,
    capsuleId: capsule.id,
    ...(phase === "plan" || phase === "apply" ? { planRunId: expectedPlanRunId } : {}),
    accountId: actor,
    workspaceId: plan.workspaceId,
    runnerProfileId: approval.runnerProfileId,
    priceReviewId: approval.priceReviewId,
    appId: capsule.id,
    workId: phase === "plan" || phase === "apply" ? expectedPlanRunId : plan.id,
    ...(savedSnapshotOnly ? { savedSnapshotOnly: true as const } : {}),
  } as ApprovedPreparation;
}
