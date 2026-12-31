/** One readable name for an operator destination. A custom label stays visible;
 * a bare profile id is not a name. */
export function takoserverName(label: string, profileId?: string): string {
  const name = label.trim();
  return name === "Takoserver" || name === profileId ? "Takoserver" : `Takoserver (${name})`;
}

/** Parse the exact server offer without loading any confirmation UI. */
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
