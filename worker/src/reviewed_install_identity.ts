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
