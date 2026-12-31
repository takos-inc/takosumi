/** Current app-saved execution destination. This read grants no work. */
import { BASE, ControlApiError } from "./control-api-core.ts";
import { controlFetch, type RequestOpts } from "./control-transport.ts";
import type { OperatorInstallExecutionReview } from "takosumi-contract";

const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;

function validId(value: unknown): value is string {
  return typeof value === "string" && id.test(value);
}

export interface RevisionRunnerDestination {
  readonly runnerProfileId: string;
  readonly customerApprovalRequired: boolean;
  readonly customerExecutionDestination?: {
    readonly registrationId: string;
    readonly registrationRevision: number;
    readonly connectionId: string;
    readonly connectionRevision: `sha256:${string}`;
    readonly destinationLabel: string;
  };
  readonly operatorExecutionReview?: (
    | { readonly status: "ready"; readonly priceReviewId: string }
    | Exclude<OperatorInstallExecutionReview, { readonly status: "ready" }>
  ) & { readonly runnerProfileId: string; readonly capsuleId: string };
}

export async function readRevisionRunnerDestination(
  capsuleId: string,
  options: Pick<RequestOpts, "isCurrent" | "signal"> = {},
): Promise<RevisionRunnerDestination> {
  if (!validId(capsuleId)) throw new Error("Invalid Capsule ID");
  const result = await controlFetch<RevisionRunnerDestination>(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/revision-plans`,
    { ...options, cache: "no-store" },
  );
  const destination = result?.customerExecutionDestination;
  const operator = result?.operatorExecutionReview;
  const denial = new Set(["unavailable", "connection_required", "connection_expired",
    "connection_unverified", "connection_ambiguous", "connection_host_mismatch",
    "payment_required", "payment_method_required", "billing_permission_required", "spending_limit_reached"]);
  if (!result || !validId(result.runnerProfileId) || typeof result.customerApprovalRequired !== "boolean" ||
    (result.customerApprovalRequired && !destination) ||
    (!result.customerApprovalRequired && destination !== undefined) ||
    (result.customerApprovalRequired && operator !== undefined) ||
    (destination && (!validId(destination.registrationId) || !validId(destination.connectionId) ||
      !Number.isSafeInteger(destination.registrationRevision) || destination.registrationRevision < 1 ||
      typeof destination.connectionRevision !== "string" || !digest.test(destination.connectionRevision) ||
      typeof destination.destinationLabel !== "string" || !destination.destinationLabel.trim() ||
      /[\u0000-\u001f\u007f]/u.test(destination.destinationLabel) || destination.destinationLabel.length > 256)) ||
    (operator !== undefined && (!operator || !validId(operator.runnerProfileId) || !validId(operator.capsuleId) ||
      operator.runnerProfileId !== result.runnerProfileId || operator.capsuleId !== capsuleId ||
      (operator.status === "ready" ? typeof operator.priceReviewId !== "string" ||
        !operator.priceReviewId || operator.priceReviewId.length > 256 ||
        /[\s\0]/u.test(operator.priceReviewId) : !denial.has(operator.status))))) {
    throw new ControlApiError(502, "invalid_revision_runner_response", "The update execution destination could not be confirmed.");
  }
  return result;
}
