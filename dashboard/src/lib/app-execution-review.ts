/** A single, user-initiated retry of an exact Plan request after server review. */
import { ControlApiError } from "./control-api-error.ts";
import type { ConfirmDialogOptions } from "./confirm-dialog.ts";
import { ensurePageMessages, t } from "../i18n/index.ts";
import { billingReadOnly } from "../views/account/lib/billing-display.ts";
import { isTakosEmbeddedRuntime } from "./runtime-capabilities.ts";

import { parseExecutionReview, type AppExecutionAction, type ExecutionReview } from "./execution-review-data.ts";
export type { AppExecutionAction, ExecutionReview } from "./execution-review-data.ts";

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

export interface AppExecutionReviewRequest<T> {
  readonly action: AppExecutionAction;
  readonly capsuleId: string;
  readonly isCurrent: () => boolean;
  /** The ordinary, already authorized Web confirmation dialog. */
  readonly confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  /** Same path, body and idempotency key on both sends. Only the approval header changes. */
  readonly send: (approvalHeader?: string) => Promise<T>;
}

function requireApprovalSurface(): void {
  if (billingReadOnly() || isTakosEmbeddedRuntime()) throw new Error(t("executionReview.webOnly"));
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
    requireApprovalSurface();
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
      ...(review.computeProvider === "operator" ? { details: {
        label: t("executionReview.details"),
        text: t(review.action === "configuration" ? "executionReview.configurationRate" : "executionReview.standardRate"),
      } } : {}),
      confirmText: t(review.computeProvider === "operator"
        ? review.action === "configuration"
          ? "executionReview.confirmOperatorConfiguration" : "executionReview.confirmOperator"
        : "executionReview.confirmCustomer"),
      cancelText: t("common.cancel"),
    });
    if (!accepted || !request.isCurrent()) throw new AppExecutionReviewCancelled();
    // The billing capability can change while the dialog is open.
    requireApprovalSurface();
    return await request.send(`confirm:${review.reviewId}`);
  }
}
