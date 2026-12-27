/** Read-only quote for the same saved source. Never POST the execution route on render. */
import { BASE, ControlApiError, type Capsule, type Run } from "./control-api-core.ts";
import { controlFetch, withControlDeadline } from "./control-transport.ts";
import { parseExecutionReview, type ExecutionReview } from "./execution-review-data.ts";
import { initialPlanRetryReport } from "./initial-plan-retry.ts";
import { billingReadOnly } from "../views/account/lib/billing-display.ts";
import { isTakosEmbeddedRuntime } from "./runtime-capabilities.ts";

export interface InitialRetryScope {
  readonly runId: string;
  readonly workspaceId: string;
  readonly reviewedPlanId: string;
  readonly capsuleId: string;
  readonly compatibilityReportId: string;
  readonly sourceSnapshotId: string;
  readonly computeProvider: "operator" | "customer";
}

export type InitialRetryOffer = InitialRetryScope & (
  | { readonly kind: "quote"; readonly review: ExecutionReview; readonly validUntil: number }
  | { readonly kind: "existing"; readonly existingPlanRunId: string }
);

export function initialRetryScope(run: Run, capsule: Capsule | undefined): InitialRetryScope | undefined {
  if (!capsule || !run.sourceSnapshotId?.trim() ||
    (capsule.operatorApprovalRequired === true) === (capsule.customerApprovalRequired === true) ||
    capsule.operatorApprovalRequired === "unavailable" || capsule.customerApprovalRequired === "unavailable") return;
  // An Apply has no base generation in the public projection. Only a
  // pre-dispatch failure is eligible. On click we also read the linked Plan
  // and require its original snapshot, report and generation to match.
  const apply = run.type === "apply" && run.status === "failed" &&
    run.errorCode === "runner_mutation_not_dispatched" && run.planRunId?.trim() && run.planRunId !== run.id &&
    run.workspaceId === capsule.workspaceId && run.capsuleId === capsule.id &&
    capsule.currentStateGeneration === 0 && !capsule.currentStateVersionId &&
    (capsule.status === "pending" || capsule.status === "error") &&
    run.compatibilityReportId === capsule.compatibilityReportId;
  const compatibilityReportId = apply ? run.compatibilityReportId : initialPlanRetryReport(run, capsule);
  const reviewedPlanId = apply ? run.planRunId : run.id;
  if (!compatibilityReportId?.trim() || !reviewedPlanId) return;
  return {
    runId: run.id, workspaceId: run.workspaceId, reviewedPlanId, capsuleId: capsule.id,
    compatibilityReportId, sourceSnapshotId: run.sourceSnapshotId,
    computeProvider: capsule.operatorApprovalRequired ? "operator" : "customer",
  };
}

export function sameRetryScope(a: InitialRetryScope | undefined, b: InitialRetryScope | undefined): boolean {
  return a === b || (!!a && !!b && a.runId === b.runId && a.workspaceId === b.workspaceId &&
    a.reviewedPlanId === b.reviewedPlanId && a.capsuleId === b.capsuleId &&
    a.compatibilityReportId === b.compatibilityReportId && a.sourceSnapshotId === b.sourceSnapshotId &&
    a.computeProvider === b.computeProvider);
}

export function initialRetryKey(runId: string): string {
  return `install-retry:${runId}`;
}

export function reviewCanBeAccepted(): boolean {
  return !billingReadOnly() && !isTakosEmbeddedRuntime();
}

export function offerMatches(offer: InitialRetryOffer, run: Run, capsule: Capsule): boolean {
  const scope = initialRetryScope(run, capsule);
  return !!scope && sameRetryScope(offer, scope) && (offer.kind === "existing" || (
      reviewCanBeAccepted() && performance.now() < offer.validUntil &&
      offer.review.capsuleId === capsule.id && offer.review.action === "retry-initial" &&
      offer.review.computeProvider === scope.computeProvider
    ));
}

export async function readInitialRetryOffer(scope: InitialRetryScope, signal: AbortSignal): Promise<InitialRetryOffer> {
  const start = performance.now();
  const invalid = () => new ControlApiError(409, "app_execution_review_changed", "Execution review unavailable");
  if (!reviewCanBeAccepted()) throw invalid();
  const response = await withControlDeadline("Initial install review", { signal },
    (opts) => controlFetch<{ executionReview?: unknown; existingPlanRunId?: unknown }>(
      `${BASE}/capsules/${encodeURIComponent(scope.capsuleId)}/retry-initial-plan-review`, {
        ...opts, method: "POST", cache: "no-store",
        headers: { "idempotency-key": initialRetryKey(scope.runId) },
        body: { compatibilityReportId: scope.compatibilityReportId },
      }));
  if (!response || typeof response !== "object" || Array.isArray(response)) throw invalid();
  if (response.existingPlanRunId !== undefined) {
    if (response.executionReview !== undefined || typeof response.existingPlanRunId !== "string" ||
      !/^plan_[0-9a-f]{64}$/u.test(response.existingPlanRunId)) throw invalid();
    return { ...scope, kind: "existing", existingPlanRunId: response.existingPlanRunId };
  }
  const review = parseExecutionReview(response.executionReview, "retry-initial", scope.capsuleId);
  if (!review || review.computeProvider !== scope.computeProvider) throw invalid();
  // Use elapsed time instead of assuming the browser and server clocks agree.
  // The issuer also checks the five-minute expiry against its own clock.
  return { ...scope, kind: "quote", review, validUntil: start + 280_000 };
}
