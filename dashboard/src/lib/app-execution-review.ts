/** A single, user-initiated retry of an exact Plan request after server review. */
import { ControlApiError } from "./control-api-error.ts";
import type { ConfirmDialogOptions } from "./confirm-dialog.ts";
import { ensurePageMessages, t } from "../i18n/index.ts";
import { billingReadOnly } from "../views/account/lib/billing-display.ts";
import { isTakosEmbeddedRuntime } from "./runtime-capabilities.ts";

export type AppExecutionAction =
  | "retry-initial" | "plan" | "configuration" | "rollback"
  | "destroy-plan" | "uninstall" | "remove-now";

export interface ExecutionReview {
  readonly reviewId: string;
  readonly action: AppExecutionAction;
  readonly capsuleId: string;
  readonly runnerProfileId: string;
  readonly computeProvider: "operator" | "customer";
  readonly destinationLabel: string;
}

const reviewIdPattern = /^aer_\d{13}_[a-f0-9]{32}_[a-f0-9]{64}$/u;
const opaqueIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const validLabel = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256 &&
  !/[\u0000-\u001f\u007f]/u.test(value);

/** Never trust a review attached to another operation or Capsule. */
export function executionReviewFromError(
  cause: unknown, action: AppExecutionAction, capsuleId: string,
): ExecutionReview | undefined {
  if (!(cause instanceof ControlApiError) || cause.status !== 409 ||
    cause.code !== "app_execution_review_required") return;
  const details = cause.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return;
  return parseExecutionReview((details as { executionReview?: unknown }).executionReview, action, capsuleId);
}

export function parseExecutionReview(
  value: unknown, action: AppExecutionAction, capsuleId: string,
): ExecutionReview | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const review = value as Partial<ExecutionReview>;
  if (typeof review.reviewId !== "string" || !reviewIdPattern.test(review.reviewId) ||
    review.action !== action || review.capsuleId !== capsuleId ||
    typeof review.runnerProfileId !== "string" || !opaqueIdPattern.test(review.runnerProfileId) ||
    (review.computeProvider !== "operator" && review.computeProvider !== "customer") ||
    !validLabel(review.destinationLabel)) return;
  return review as ExecutionReview;
}

export interface AppExecutionReviewRequest<T> {
  readonly action: AppExecutionAction;
  readonly capsuleId: string;
  readonly isCurrent: () => boolean;
  /** The ordinary, already authorized Web confirmation dialog. */
  readonly confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  /** Same path, body and idempotency key on both sends. Only the approval header changes. */
  readonly send: (approvalHeader?: string) => Promise<T>;
}

/** User declined the new charge; callers keep the current draft/review. */
export class AppExecutionReviewCancelled extends Error {
  constructor() {
    super("Execution charge review was cancelled.");
    this.name = "AppExecutionReviewCancelled";
  }
}

/**
 * A definite 409 is the only reason to ask for spend consent. No request is
 * issued on cancellation, a retired screen, a mobile purchase surface, or an
 * invalid/mismatched review. The confirmed request is sent once; its failure
 * is returned to the caller for normal readback/recovery, never replayed.
 */
export async function withAppExecutionReview<T>(request: AppExecutionReviewRequest<T>): Promise<T> {
  try {
    return await request.send();
  } catch (cause) {
    const review = executionReviewFromError(cause, request.action, request.capsuleId);
    if (!review || !request.isCurrent()) throw cause;
    await ensurePageMessages("run-review");
    if (!request.isCurrent()) throw new AppExecutionReviewCancelled();
    if (billingReadOnly() || isTakosEmbeddedRuntime()) throw new Error(t("executionReview.webOnly"));
    const actionName = t(`executionReview.action.${review.action}`);
    const destination = review.computeProvider === "operator" && review.destinationLabel.trim() !== "Takoserver"
      ? `Takoserver (${review.destinationLabel.trim()})`
      : review.destinationLabel;
    const accepted = await request.confirm({
      title: t("executionReview.title"),
      message: review.computeProvider === "operator"
        ? t(review.action === "configuration" ? "executionReview.operatorConfiguration" : "executionReview.operator",
          { action: actionName, destination })
        : t("executionReview.customer", { action: actionName, destination }),
      confirmText: t(review.computeProvider === "operator"
        ? review.action === "configuration"
          ? "executionReview.confirmOperatorConfiguration" : "executionReview.confirmOperator"
        : "executionReview.confirmCustomer"),
      cancelText: t("common.cancel"),
    });
    if (!accepted || !request.isCurrent()) throw new AppExecutionReviewCancelled();
    return await request.send(`confirm:${review.reviewId}`);
  }
}
