/** Read-only quote for the same saved source. Never POST the execution route on render. */
import { runApplyRequiresRecovery } from "takosumi-contract";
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
  /** Set only for generation one committed by this exact failed initial Apply. */
  readonly partialStateVersionId?: string;
  readonly computeProvider: "operator" | "customer";
}

export type InitialRetryOffer = InitialRetryScope & (
  | { readonly kind: "quote"; readonly review: ExecutionReview; readonly validUntil: number }
  | { readonly kind: "existing"; readonly existingPlanRunId: string }
);

/** A partially applied first install with an execution payer must never ask for
 * a second price after the user clicks a generic retry. Missing terms block it. */
export function needsRecoveryQuote(run: Run | undefined, capsule: Capsule | undefined): boolean {
  return run?.type === "apply" && run.status === "failed" &&
    run.executionEvidence?.outcome === "provider_failed_state_persisted" &&
    !!capsule && capsule.currentStateGeneration <= 1 &&
    Boolean(capsule.operatorApprovalRequired || capsule.customerApprovalRequired);
}

export function initialRetryScope(run: Run, capsule: Capsule | undefined): InitialRetryScope | undefined {
  if (!capsule || !run.sourceSnapshotId?.trim() ||
    (capsule.operatorApprovalRequired === true) === (capsule.customerApprovalRequired === true) ||
    capsule.operatorApprovalRequired === "unavailable" || capsule.customerApprovalRequired === "unavailable") return;
  // The Apply projection omits the base generation. A saved first generation
  // must have its own matching receipt. Re-read the Plan and State on click.
  const evidence = run.executionEvidence;
  const partialStateVersionId = run.type === "apply" && !runApplyRequiresRecovery(run) &&
    run.errorCode !== "runner_mutation_not_dispatched" &&
    capsule.status === "error" && capsule.currentStateGeneration === 1 &&
    evidence?.format === "takosumi.run-execution-evidence/v1" && evidence.action === "apply" &&
    evidence.outcome === "provider_failed_state_persisted" && evidence.runId === run.id &&
    evidence.planRunId === run.planRunId && evidence.receipt?.operationId === run.id &&
    evidence.commit?.stateVersionId === capsule.currentStateVersionId
    ? capsule.currentStateVersionId : undefined;
  const beforeDispatch = run.errorCode === "runner_mutation_not_dispatched" && !evidence &&
    capsule.currentStateGeneration === 0 && !capsule.currentStateVersionId &&
    (capsule.status === "pending" || capsule.status === "error");
  const apply = run.type === "apply" && run.status === "failed" &&
    (beforeDispatch || partialStateVersionId?.trim()) && run.planRunId?.trim() && run.planRunId !== run.id &&
    run.workspaceId === capsule.workspaceId && run.capsuleId === capsule.id &&
    run.compatibilityReportId === capsule.compatibilityReportId;
  const compatibilityReportId = apply ? run.compatibilityReportId : initialPlanRetryReport(run, capsule);
  const reviewedPlanId = apply ? run.planRunId : run.id;
  if (!compatibilityReportId?.trim() || !reviewedPlanId) return;
  return {
    runId: run.id, workspaceId: run.workspaceId, reviewedPlanId, capsuleId: capsule.id,
    compatibilityReportId, sourceSnapshotId: run.sourceSnapshotId,
    ...(partialStateVersionId ? { partialStateVersionId } : {}),
    computeProvider: capsule.operatorApprovalRequired ? "operator" : "customer",
  };
}

export function sameRetryScope(a: InitialRetryScope | undefined, b: InitialRetryScope | undefined): boolean {
  return a === b || (!!a && !!b && a.runId === b.runId && a.workspaceId === b.workspaceId &&
    a.reviewedPlanId === b.reviewedPlanId && a.capsuleId === b.capsuleId &&
    a.compatibilityReportId === b.compatibilityReportId && a.sourceSnapshotId === b.sourceSnapshotId &&
    a.partialStateVersionId === b.partialStateVersionId && a.computeProvider === b.computeProvider);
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
      offer.review.capsuleId === capsule.id &&
      offer.review.action === (scope.partialStateVersionId ? "rollback" : "retry-initial") &&
      offer.review.computeProvider === scope.computeProvider
    ));
}

export async function readInitialRetryOffer(scope: InitialRetryScope, signal: AbortSignal): Promise<InitialRetryOffer> {
  const start = performance.now();
  const invalid = () => new ControlApiError(409, "app_execution_review_changed", "Execution review unavailable");
  if (!reviewCanBeAccepted()) throw invalid();
  const state = scope.partialStateVersionId;
  const path = state
    ? `${BASE}/state-versions/${encodeURIComponent(state)}/rollback-plan-if-current-review`
    : `${BASE}/capsules/${encodeURIComponent(scope.capsuleId)}/retry-initial-plan-review`;
  const response = await withControlDeadline("Initial install review", { signal },
    (opts) => controlFetch<{ executionReview?: unknown; existingPlanRunId?: unknown }>(
      path, {
        ...opts, method: "POST", cache: "no-store",
        headers: { "idempotency-key": initialRetryKey(scope.runId) },
        ...(state ? {} : { body: { compatibilityReportId: scope.compatibilityReportId } }),
      }));
  if (!response || typeof response !== "object" || Array.isArray(response)) throw invalid();
  if (response.existingPlanRunId !== undefined) {
    if (response.executionReview !== undefined || typeof response.existingPlanRunId !== "string" ||
      !/^plan_[0-9a-f]{64}$/u.test(response.existingPlanRunId)) throw invalid();
    return { ...scope, kind: "existing", existingPlanRunId: response.existingPlanRunId };
  }
  const review = parseExecutionReview(response.executionReview, state ? "rollback" : "retry-initial", scope.capsuleId);
  if (!review || review.computeProvider !== scope.computeProvider) throw invalid();
  // Use elapsed time instead of assuming the browser and server clocks agree.
  // The issuer also checks the five-minute expiry against its own clock.
  return { ...scope, kind: "quote", review, validUntil: start + 280_000 };
}
