import { createResource, type Resource } from "solid-js";
import { readRevisionRunnerDestination, type RevisionRunnerDestination } from "../../lib/control-api-revision-runner.ts";
import type { Capsule } from "../../lib/control-api-core.ts";
import type { RetryChange } from "../../lib/run-retry.ts";
import { t } from "../../i18n/index.ts";

export function revisionDestinationIssue(status?: string) {
  switch (status) {
    case "ready": return undefined;
    case "payment_required": return t("app.version.operatorContractRequired");
    case "payment_method_required": return t("app.version.operatorCardRequired");
    case "billing_permission_required": return t("app.version.operatorPermissionRequired");
    case "spending_limit_reached": return t("app.version.operatorLimitReached");
    case "connection_required":
    case "connection_expired":
    case "connection_unverified":
    case "connection_ambiguous":
    case "connection_host_mismatch": return t("app.version.operatorConnectionRequired");
    default: return t("app.version.operatorUnavailable");
  }
}

export type RevisionRetry =
  | { readonly runId: string; readonly status: "checking" }
  | { readonly runId: string; readonly status: "unavailable"; readonly reason: string; readonly operatorStatus?: string }
  | RetryRevisionOffer;

export interface RetryRevisionOffer {
  readonly status: "ready";
  readonly scope: string;
  readonly runId: string;
  readonly ref: string;
  readonly destination: RevisionRunnerDestination;
}

/** A retry may use only the destination read for the failed version and current owner.
 * The destination endpoint is read-only. Submitting still requires a fresh match. */
export function createRevisionRetry(
  props: { readonly principalId?: string; readonly accountId?: string },
  retryPreview: Resource<RetryChange | undefined>,
  retryCandidate: () => { runId: string; inst: Capsule } | undefined,
) {
  const retryRevisionScope = (runId: string, ref: string, inst: Capsule) => JSON.stringify([
    props.principalId, props.accountId, runId, inst.id, inst.workspaceId, inst.sourceId, inst.environment,
    inst.currentStateVersionId, inst.currentStateGeneration, inst.installConfigId,
    inst.customerApprovalRequired, inst.operatorApprovalRequired, ref,
  ]);
  const requestedRetry = () => {
    const candidate = retryCandidate();
    const change = retryPreview.state === "ready" ? retryPreview() : undefined;
    if (!candidate || change?.kind !== "revision") return;
    const { runId, inst } = candidate;
    return { runId, ref: change.ref, id: inst.id, scope: retryRevisionScope(runId, change.ref, inst) };
  };
  const [retryDestination, { refetch: refreshRetryDestination }] = createResource(
    () => requestedRetry()?.scope,
    async (scope) => {
      const displayed = requestedRetry();
      if (displayed?.scope !== scope) return;
      const destination = await readRevisionRunnerDestination(displayed.id, {
        isCurrent: () => requestedRetry()?.scope === scope,
      }).catch(() => undefined);
      return { ...displayed, destination };
    },
  );
  const revisionRetry = (): RevisionRetry | undefined => {
    const candidate = retryCandidate();
    if (!candidate) return;
    const { runId, inst } = candidate;
    if (retryPreview.loading) return { status: "checking", runId };
    const target = requestedRetry();
    if (!target) return;
    const read = retryDestination.state === "ready" ? retryDestination() : undefined;
    if (!read || read.scope !== target.scope) return { status: "checking", runId };
    const destination = read.destination;
    const own = inst.customerApprovalRequired === true;
    const billed = inst.operatorApprovalRequired === true;
    if (own === billed || !destination || destination.customerApprovalRequired !== own ||
      (own && !destination.customerExecutionDestination) ||
      (billed && destination.operatorExecutionReview?.status !== "ready"))
      return {
        runId, status: "unavailable",
        operatorStatus: billed && !own ? destination?.operatorExecutionReview?.status : undefined,
        reason: billed ? revisionDestinationIssue(destination?.operatorExecutionReview?.status) ??
          t("app.version.operatorUnavailable") : t("app.version.runnerUnavailable"),
      };
    return { status: "ready", runId, ref: target.ref, scope: target.scope, destination };
  };
  const matchesRetry = (offer: RetryRevisionOffer, fresh: Capsule) =>
    offer.scope === requestedRetry()?.scope &&
    offer.scope === retryRevisionScope(offer.runId, offer.ref, fresh);
  const recheck = () => {
    if (requestedRetry() && !retryDestination.loading) void refreshRetryDestination();
  };
  return { revisionRetry, matchesRetry, recheck };
}
