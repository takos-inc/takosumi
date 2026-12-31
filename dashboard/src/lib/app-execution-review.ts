/** A single, user-initiated confirmation of an exact Plan request after server review. */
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

export type ReviewedAction = Exclude<AppExecutionAction, "uninstall" | "remove-now">;

export interface AppExecutionReviewRequest<T> {
  /** Removal itself has its own review and destructive confirmation. */
  readonly action: ReviewedAction;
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

/** The person declined the destination, or left; callers keep the current draft/review. */
export class AppExecutionReviewCancelled extends Error {
  constructor() {
    super("Execution review was cancelled.");
    this.name = "AppExecutionReviewCancelled";
  }
}

/**
 * A definite 409 is the only reason to echo an execution review. No request is
 * issued on cancellation, a retired screen, a read-only mobile surface, or an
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
    // An operator review concerns the app's saved, already connected Takoserver.
    // Its prices were accepted in the Takoserver contract, and the action itself
    // is what the person just asked for. A customer cloud is approved only here.
    const accepted = review.computeProvider === "operator" || await request.confirm({
      title: t("executionReview.title"),
      message: t("executionReview.customer", {
        action: t(`executionReview.action.${request.action}`), destination: review.destinationLabel,
      }),
      confirmText: t("executionReview.confirmCustomer"),
      cancelText: t("common.cancel"),
    });
    if (!accepted || !request.isCurrent()) throw new AppExecutionReviewCancelled();
    // The surface can change while the dialog is open.
    requireApprovalSurface();
    return await request.send(`confirm:${review.reviewId}`);
  }
}
