import { normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import { normalizeInstallConfigSourceUrl } from "takosumi-contract/install-configs";
import { sourceCreatorPlanMatchesSource } from "../../core/domains/sources/retirement_policy.ts";
import { reviewedInstallAttemptId } from "./reviewed_install_identity.ts";
import type { AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import type { GitInstallPlanStore } from "../../core/domains/install-plans/store.ts";
import { initialInstallPlanIdentityMatches } from "../../core/domains/deploy-control/store.ts";
import { assertWorkspaceManagementAdmission } from "../../core/domains/workspaces/management_admission.ts";
import { workspaceAccountAuthorityAllowed } from "../../core/domains/workspaces/membership_authority.ts";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID } from "../../core/domains/deploy-control/runner_profiles.ts";
import type { ApprovedPreparation } from "./operator_execution.ts";
import type { TakoformEphemeralRunnerProvisionInput } from "./takoform_ephemeral_runner.ts";

type Store = Pick<OpenTofuControlStore,
  | "getPlanRun"
  | "getApplyRun"
  | "getCapsule"
  | "getSource"
  | "getSourceSnapshot"
  | "getCapsuleExecutionAuthorityEpoch"
  | "getWorkspace"
  | "getWorkspaceMember"
  | "getWorkspaceManagement"
  | "getRunnerProfile"
>;
type Plans = Pick<GitInstallPlanStore, "get" | "readRunnerPreference">;
type Ownership = Pick<AppOwnershipStore, "getOwnership">;

/** Re-authorize the accepted paid execution choice against its exact live Run. */
export async function approvedInstallRun(
  store: Store,
  plans: Plans,
  hasLease: (id: string, kind: string, token?: string) => Promise<boolean>,
  input: TakoformEphemeralRunnerProvisionInput,
  actor: string,
  ownership: Ownership,
): Promise<ApprovedPreparation | undefined> {
  const phase = input.action;
  if ((phase !== "plan" && phase !== "apply") || !input.runId || !input.workspaceId || !input.capsuleId ||
    !actor.trim() || !input.runLease || input.runLease.runId !== input.runId ||
    input.runLease.leaseToken.length < 16 || input.signal?.aborted) return;

  const applyRun = phase === "apply" ? await store.getApplyRun(input.runId) : undefined;
  if (phase === "apply" && (!applyRun || applyRun.id !== input.runId || applyRun.status !== "running")) return;
  const planRun = phase === "plan"
    ? await store.getPlanRun(input.runId)
    : applyRun && await store.getPlanRun(applyRun.planRunId);
  if (!planRun || planRun.capsuleId !== input.capsuleId || planRun.workspaceId !== input.workspaceId ||
    planRun.id !== (phase === "plan" ? input.runId : applyRun?.planRunId) ||
    planRun.status !== (phase === "plan" ? "running" : "succeeded") ||
    planRun.operation !== "create" || planRun.sourceSnapshotId === undefined ||
    planRun.capsuleCurrentStateVersionId !== null || planRun.baseStateGeneration !== 0 ||
    planRun.appliedApplyRunId !== undefined) return;

  // A manual create never receives initialInstall: that marker authorizes
  // automatic continuation in Core. Never fall back from a broken marker.
  const initial = planRun.initialInstall;
  const attemptId = initial === undefined ? reviewedInstallAttemptId(planRun)
    : initial && initialInstallPlanIdentityMatches(planRun) ? initial.attemptId : undefined;
  if (!attemptId || (initial && (initial.ownerAccountId !== actor ||
    planRun.ownershipEpoch !== initial.ownershipEpoch ||
    planRun.appManagementEpoch !== initial.managementEpoch))) return;

  if (phase === "apply" && (!applyRun || applyRun.createdBy !== actor ||
    applyRun.workspaceId !== planRun.workspaceId || applyRun.capsuleId !== planRun.capsuleId ||
    applyRun.operation !== "create" || applyRun.planRunId !== planRun.id ||
    applyRun.runnerProfileId !== planRun.runnerProfileId ||
    applyRun.expected.planRunId !== planRun.id || applyRun.expected.capsuleId !== planRun.capsuleId ||
    applyRun.expected.runnerProfileId !== planRun.runnerProfileId ||
    applyRun.expected.sourceDigest !== planRun.sourceDigest ||
    applyRun.expected.variablesDigest !== planRun.variablesDigest ||
    applyRun.expected.policyDecisionDigest !== planRun.policyDecisionDigest ||
    applyRun.expected.planDigest !== planRun.planDigest ||
    applyRun.expected.planArtifactDigest !== planRun.planArtifact?.digest ||
    applyRun.expected.currentStateVersionId !== null ||
    applyRun.expected.capsuleExecutionAuthorityEpoch !== planRun.capsuleExecutionAuthorityEpoch)) return;

  const plan = await plans.get(attemptId);
  const accepted = plan?.operatorPlanApplyApproval;
  const prepared = plan?.operatorExecutionReview;
  const creatingBeforePlanLink = !!initial && phase === "plan" && plan?.phase === "creating_capsule";
  // A queued Run may start before the coordinator stores its committed id.
  // The manual path already pins the Capsule and both approved ids.
  const linkingPlan = phase === "plan" && (creatingBeforePlanLink || (!initial && plan?.phase === "planning"));
  if (!plan || !accepted || !prepared || plan.id !== attemptId || plan.workspaceId !== planRun.workspaceId ||
    (plan.planRunId !== planRun.id && !(linkingPlan && plan.planRunId === undefined)) ||
    (plan.capsuleId !== planRun.capsuleId && !(creatingBeforePlanLink && plan.capsuleId === undefined)) ||
    accepted.capsuleId !== planRun.capsuleId || accepted.planRunId !== planRun.id ||
    plan.mode !== "attempt" || plan.operation !== "install" || plan.creationAttempted !== true ||
    (phase === "plan"
      ? plan.phase !== "planning" && !creatingBeforePlanLink
      : plan.phase !== "reviewable") ||
    plan.sourceSnapshotId !== planRun.sourceSnapshotId || plan.delegateCapsuleId !== undefined ||
    plan.createdBy !== actor || plan.actorSubject !== actor || plan.runnerComputeProvider !== "operator" ||
    plan.options.runnerProfileId !== accepted.runnerProfileId ||
    planRun.createdBy !== actor || plan.customerPlanApplyConsent !== undefined ||
    plan.customerPreparationConsent !== undefined || plan.customerApprovalRequired === true ||
    planRun.runnerProfileId !== accepted.runnerProfileId ||
    planRun.runnerAssignment?.runnerProfileId !== accepted.runnerProfileId ||
    planRun.runnerAssignment.executorId !== DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
    planRun.runnerAssignment.selfManaged !== false ||
    (accepted.scope !== "workspace" && accepted.scope !== "account") ||
    accepted.scope !== prepared.scope || accepted.runnerProfileId !== prepared.runnerProfileId ||
    accepted.runnerPreferenceRevision !== prepared.runnerPreferenceRevision ||
    accepted.runnerPreferenceRevision < 1 || accepted.priceReviewId === prepared.priceReviewId ||
    !/^prep_[0-9a-f]{64}$/u.test(accepted.priceReviewId) ||
    !Number.isSafeInteger(accepted.confirmedGeneration) || accepted.confirmedGeneration < 0 ||
    accepted.confirmedGeneration >= plan.generation || !plan.workspaceManagementAuthority) return;

  if (!initial) {
    if (!plan.sourceId || !plan.installConfigId || planRun.source.kind !== "git" ||
      !plan.installModulePath || plan.installModulePath !== normalizeCompatibilityReportModulePath(planRun.source.modulePath) ||
      planRun.compatibilityReportId !== plan.compatibilityReportId) return;
    const [source, snapshot] = await Promise.all([
      store.getSource(plan.sourceId), store.getSourceSnapshot(planRun.sourceSnapshotId),
    ]);
    if (!source || source.status !== "active" || source.ownerCapsuleId !== planRun.capsuleId ||
      !sourceCreatorPlanMatchesSource(source, plan) || !snapshot || snapshot.origin !== "git" ||
      snapshot.id !== planRun.sourceSnapshotId || snapshot.workspaceId !== plan.workspaceId ||
      snapshot.sourceId !== source.id || snapshot.ref !== plan.source.ref || snapshot.path !== plan.source.path ||
      normalizeInstallConfigSourceUrl(snapshot.url) !== normalizeInstallConfigSourceUrl(plan.source.url) ||
      normalizeInstallConfigSourceUrl(planRun.source.url) !== normalizeInstallConfigSourceUrl(snapshot.url) ||
      !snapshot.resolvedCommit || planRun.source.commit !== snapshot.resolvedCommit) return;
  }

  const [capsule, workspace, profile, management, currentOwnership, executionAuthorityEpoch] =
    await Promise.all([
      store.getCapsule(planRun.capsuleId),
      store.getWorkspace(planRun.workspaceId),
      store.getRunnerProfile(accepted.runnerProfileId),
      store.getWorkspaceManagement(planRun.workspaceId),
      ownership.getOwnership(planRun.capsuleId),
      store.getCapsuleExecutionAuthorityEpoch(planRun.capsuleId),
    ]);
  if (!capsule || capsule.id !== planRun.capsuleId || capsule.workspaceId !== planRun.workspaceId ||
    capsule.status !== "pending" ||
    (plan.installConfigId !== undefined && capsule.installConfigId !== plan.installConfigId) ||
    capsule.sourceId !== plan.sourceId || capsule.currentStateGeneration !== 0 ||
    capsule.currentStateVersionId !== undefined || !workspace || workspace.id !== planRun.workspaceId ||
    !currentOwnership || currentOwnership.capsuleId !== capsule.id || currentOwnership.ownerAccountId !== actor ||
    currentOwnership.managementState !== "active" ||
    currentOwnership.ownershipEpoch !== planRun.ownershipEpoch ||
    currentOwnership.managementEpoch !== planRun.appManagementEpoch || workspace.archivedAt ||
    !Number.isSafeInteger(executionAuthorityEpoch) ||
    executionAuthorityEpoch !== planRun.capsuleExecutionAuthorityEpoch ||
    !profile || profile.id !== accepted.runnerProfileId ||
    profile.executorId !== DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
    profile.availability.state !== "available" || profile.lifecycle.state !== "active") return;

  try {
    assertWorkspaceManagementAdmission(management, planRun.workspaceId, plan.workspaceManagementAuthority);
  } catch {
    return;
  }
  const scope = accepted.scope === "account" ? undefined : planRun.workspaceId;
  if (!scope && (workspace.type !== "personal" || workspace.ownerUserId !== actor)) return;
  if (workspace.ownerUserId !== actor && !workspaceAccountAuthorityAllowed({
    actorAccountId: actor,
    expectedWorkspace: workspace,
    expectedActor: await store.getWorkspaceMember(planRun.workspaceId, actor),
  })) return;

  const preference = await plans.readRunnerPreference(actor, scope);
  if (preference.revision !== accepted.runnerPreferenceRevision ||
    preference.runnerProfileId !== accepted.runnerProfileId || input.signal?.aborted ||
    !await hasLease(input.runId, phase, input.runLease.leaseToken)) return;

  return {
    accountId: actor,
    ...(scope ? { workspaceId: scope } : {}),
    runnerProfileId: accepted.runnerProfileId,
    priceReviewId: accepted.priceReviewId,
    appId: planRun.capsuleId,
    workId: planRun.id,
    stage: "plan_apply",
    phase,
    installPlanId: plan.id,
    capsuleId: planRun.capsuleId,
    planRunId: planRun.id,
    runnerPreferenceRevision: accepted.runnerPreferenceRevision,
  };
}
