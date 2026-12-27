import { normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import { normalizeInstallConfigSourceUrl } from "takosumi-contract/install-configs";
import type { SourceSnapshot } from "takosumi-contract/sources";
import type { StoredSource } from "../../core/domains/sources/stored_source.ts";
import type { StoredGitInstallPlan } from "../../core/domains/install-plans/store.ts";
import { sourceCreatorPlanMatchesSource } from "../../core/domains/sources/retirement_policy.ts";
import type { PlanRun } from "@takosumi/internal/deploy-control-api";
import { deterministicInitialCapsuleId, deterministicPlanRunId } from "../../core/domains/install-plans/source-reservation.ts";

/**
 * Lookup only. An explicitly reviewed create has no automatic continuation.
 * Callers still verify the live coordinator, source, owner, consent and lease.
 */
export function reviewedInstallAttemptId(run: PlanRun): string | undefined {
  if (run.operation !== "create" || run.initialInstall !== undefined || run.origin !== undefined ||
    run.autoApplyRequested === true || run.pendingAutoApplyRunId !== undefined ||
    run.appliedApplyRunId !== undefined || run.rollbackInstallConfig !== undefined ||
    run.refreshOnly !== undefined || run.driftCheck !== undefined ||
    run.capsuleCurrentStateVersionId !== null || run.baseStateGeneration !== 0 ||
    typeof run.createdBy !== "string" || !run.createdBy.trim() ||
    typeof run.sourceSnapshotId !== "string" || !run.sourceSnapshotId.trim() ||
    !Number.isSafeInteger(run.ownershipEpoch) || run.ownershipEpoch! < 0 ||
    !Number.isSafeInteger(run.appManagementEpoch) || run.appManagementEpoch! < 0 ||
    typeof run.id !== "string" || !/^plan_[0-9a-f]{16}$/u.test(run.id)) return;
  const id = "gip_" + run.id.slice(5);
  if (run.id !== deterministicPlanRunId(id) || run.capsuleId !== deterministicInitialCapsuleId(id)) return;
  return id;
}

/** The fetch root and the selected module are separate reviewed coordinates. */
export function reviewedInstallSourceMatches(
  run: PlanRun, plan: StoredGitInstallPlan, source: StoredSource | undefined, snapshot: SourceSnapshot | undefined,
): boolean {
  if (!source || !snapshot || !plan.source || run.source?.kind !== "git" ||
    !plan.sourceId || !plan.installConfigId || !plan.installModulePath ||
    plan.installModulePath !== normalizeCompatibilityReportModulePath(run.source.modulePath) ||
    run.compatibilityReportId !== plan.compatibilityReportId || !run.capsuleId ||
    source.status !== "active" || source.ownerCapsuleId !== run.capsuleId ||
    !sourceCreatorPlanMatchesSource(source, plan) || snapshot.origin !== "git" ||
    snapshot.id !== run.sourceSnapshotId || snapshot.workspaceId !== plan.workspaceId ||
    snapshot.sourceId !== source.id || snapshot.ref !== plan.source.ref || snapshot.path !== plan.source.path ||
    source.defaultRef !== plan.source.ref || source.defaultPath !== plan.source.path ||
    source.authConnectionId !== plan.source.authConnectionId || !snapshot.resolvedCommit ||
    run.source.commit !== snapshot.resolvedCommit || !snapshot.archiveRef ||
    !/^sha256:[a-f0-9]{64}$/u.test(snapshot.archiveDigest)) return false;
  const urls = [plan.source.url, source.url, snapshot.url, run.source.url];
  return urls.every((url) => typeof url === "string" && !!url.trim()) &&
    new Set(urls.map(normalizeInstallConfigSourceUrl)).size === 1;
}
