import { installSourceSyncEvidence } from "../../core/domains/install-plans/source-reservation.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import type { GitInstallPlanStore } from "../../core/domains/install-plans/store.ts";
import { sourceCreatorPlanMatchesSource } from "../../core/domains/sources/retirement_policy.ts";
import { assertWorkspaceManagementAdmission } from "../../core/domains/workspaces/management_admission.ts";
import { workspaceAccountAuthorityAllowed } from "../../core/domains/workspaces/membership_authority.ts";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID } from "../../core/domains/deploy-control/runner_profiles.ts";
import type { ApprovedPreparation } from "./operator_execution.ts";
import type { TakoformEphemeralRunnerProvisionInput } from "./takoform_ephemeral_runner.ts";

export async function approvedPreparation(
  store: Pick<OpenTofuControlStore,
    "getSourceSyncRun" | "getCompatibilityCheckRun" | "getSource" | "getCapsule" |
    "getWorkspace" | "getWorkspaceMember" | "getWorkspaceManagement" | "getRunnerProfile" | "getSourceSnapshot">,
  plans: Pick<GitInstallPlanStore, "readRunnerPreference" | "get">,
  hasLease: (id: string, kind: string, token?: string) => Promise<boolean>,
  input: TakoformEphemeralRunnerProvisionInput, actor: string,
): Promise<ApprovedPreparation | undefined> {
  const ws = input.workspaceId;
  const phase = input.action === "compatibility_check_mirror_only" ? "compatibility_check" : input.action;
  if (!ws || !actor || (phase !== "source_sync" && phase !== "compatibility_check") ||
    !input.runLease || input.runLease.runId !== input.runId || input.signal?.aborted) return;
  const sync = phase === "source_sync" ? await store.getSourceSyncRun(input.runId) : undefined;
  const check = phase === "compatibility_check" ? await store.getCompatibilityCheckRun(input.runId) : undefined;
  const run = sync ?? check;
  if (!run || run.status !== "running" || run.id !== input.runId || !run.runnerProfileId ||
    run.workspaceId !== ws || run.actorAccountId !== actor || !run.sourceId) return;
  const [source, workspace, profile, management] = await Promise.all([
    store.getSource(run.sourceId), store.getWorkspace(ws),
    store.getRunnerProfile(run.runnerProfileId), store.getWorkspaceManagement(ws),
  ]);
  if (!source?.createdByInstallPlanId || !source.ownerCapsuleId || source.status !== "active" ||
    source.workspaceId !== ws || source.id !== run.sourceId || !workspace || workspace.id !== ws || workspace.archivedAt ||
    !profile || profile.id !== run.runnerProfileId || profile.executorId !== DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
    profile.availability.state !== "available" || profile.lifecycle.state !== "active") return;
  const plan = await plans.get(source.createdByInstallPlanId);
  const accepted = plan?.operatorExecutionReview;
  if (!plan || !accepted || plan.mode !== "attempt" || plan.creationAttempted ||
    plan.runnerComputeProvider !== "operator" || plan.actorSubject !== actor || plan.createdBy !== actor ||
    plan.options.runnerProfileId !== run.runnerProfileId || plan.sourceId !== source.id ||
    accepted.runnerProfileId !== run.runnerProfileId || !sourceCreatorPlanMatchesSource(source, plan) ||
    !plan.expiresAt || !(Date.parse(plan.expiresAt) > Date.now()) || !plan.workspaceManagementAuthority ||
    (await store.getCapsule(source.ownerCapsuleId))) return;
  try {
    assertWorkspaceManagementAdmission(management, ws, plan.workspaceManagementAuthority);
  } catch {
    return;
  }
  const scope = accepted.scope === "account" ? undefined : ws;
  if (!scope && (workspace.type !== "personal" || workspace.ownerUserId !== actor)) return;
  if (workspace.ownerUserId !== actor && !workspaceAccountAuthorityAllowed({
    actorAccountId: actor, expectedWorkspace: workspace, expectedActor: await store.getWorkspaceMember(ws, actor),
  })) return;
  if (sync) {
    if (plan.phase !== "syncing_source" || sync.intent !== "manual_plan" || sync.url !== plan.source.url ||
      sync.ref !== plan.source.ref || sync.path !== plan.source.path ||
      (plan.sourceSyncRunId && plan.sourceSyncRunId !== sync.id) ||
      (await installSourceSyncEvidence(plan, source.id)).runId !== sync.id) return;
  } else if (check) {
    if (check.installPlanId !== plan.id || !check.sourceSnapshotId || check.sourceSnapshotId !== plan.sourceSnapshotId ||
      check.ownerCapsuleId !== source.ownerCapsuleId || !/^ccr_[0-9a-f]{16}$/u.test(check.id) ||
      check.createdBy !== "git-install-plan:" + plan.id + ":" + check.id.slice(4) ||
      (plan.phase !== "compiling_install" && plan.phase !== "analyzing_compatibility")) return;
    const snapshot = await store.getSourceSnapshot(check.sourceSnapshotId);
    if (!snapshot || snapshot.sourceId !== source.id || snapshot.workspaceId !== ws ||
      snapshot.archiveRef !== check.sourceArchiveRef) return;
  }
  const preference = await plans.readRunnerPreference(actor, scope);
  if (input.signal?.aborted || preference.revision < 1 || preference.revision !== accepted.runnerPreferenceRevision || preference.runnerProfileId !== run.runnerProfileId ||
    !await hasLease(input.runId, phase, input.runLease.leaseToken)) return;
  return { accountId: actor, ...(scope ? { workspaceId: scope } : {}), runnerProfileId: run.runnerProfileId,
    installPlanId: plan.id, workId: plan.id, appId: source.ownerCapsuleId, phase, priceReviewId: accepted.priceReviewId };
}
