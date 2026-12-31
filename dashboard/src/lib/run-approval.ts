/**
 * Shared deploy-approval predicate for review runs.
 *
 * A succeeded, policy-passed review run (plan / destroy_plan) "awaits deploy
 * approval" only until an apply / destroy_apply explicitly references it via
 * `planRunId` — any matching apply attempt consumes the approval, regardless
 * of that apply's outcome. Both the run history rows and the run detail screen
 * (承認待ち badge + デプロイを実行 CTA) MUST derive from this one predicate
 * so an already-applied plan opened from history can never present an active
 * deploy approval again.
 */
import type { Run } from "./control-api.ts";

export function runCapsuleId(run: Run): string | undefined {
  return run.capsuleId;
}

/** True when `run` is a review run (plan / destroy_plan). */
export function isReviewRun(run: Run): boolean {
  return run.type === "plan" || run.type === "destroy_plan";
}

/** Presentation only. A fully enumerated, create-only first install can
 * show its resource list on demand. Any uncertainty keeps the full review. */
export function isFirstInstallReview(run: Run): boolean {
  const changes = run.planResources;
  return run.type === "plan" && run.status === "succeeded" && run.policyStatus === "pass" &&
    !!run.capsuleId && run.baseStateGeneration === 0 && !run.origin && !run.requiresApproval &&
    !!run.summary && run.summary.change === 0 && run.summary.destroy === 0 &&
    typeof run.summary.add === "number" && Number.isSafeInteger(run.summary.add) && run.summary.add > 0 &&
    Array.isArray(changes) && changes.length === run.summary.add && changes.every((change) =>
      Array.isArray(change?.actions) && change.actions.length === 1 && change.actions[0] === "create" &&
      !change.importing && !change.moved && !change.unverified
    );
}

/** Explicit approval is available for Plans awaiting review. */
export function canApproveRun(run: Run | undefined): boolean {
  return run !== undefined && isReviewRun(run) && run.status === "waiting_approval";
}

/** Run-local part of the predicate: a succeeded, policy-passed review run.
 * Only these runs CAN await a deploy approval; whether the approval is still
 * open additionally depends on the sibling runs (see
 * {@link awaitsDeployApproval}). */
export function isDeployApprovalCandidate(run: Run): boolean {
  return (
    isReviewRun(run) &&
    run.status === "succeeded" &&
    run.policyStatus === "pass"
  );
}

/**
 * True when a succeeded review run (plan / destroy_plan) is still waiting on
 * the user's deploy approval: policy passed, and no apply / destroy_apply
 * explicitly references it through `planRunId`. `runs` must include the
 * complete Apply history for the plan. Rows without the
 * relation are legacy/unknown and do not consume approval.
 */
export function awaitsDeployApproval(run: Run, runs: readonly Run[]): boolean {
  if (!isDeployApprovalCandidate(run)) return false;
  const planCapsuleId = runCapsuleId(run);
  if (!planCapsuleId) return false;
  return !runs.some((candidate) => {
    if (candidate.type !== "apply" && candidate.type !== "destroy_apply") {
      return false;
    }
    if (runCapsuleId(candidate) !== planCapsuleId) return false;
    return candidate.planRunId === run.id;
  });
}
