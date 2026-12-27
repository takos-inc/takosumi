import type { OperatorInstallExecutionReview } from "takosumi-contract";
import type { Capsule } from "takosumi-contract/install-configs";
import type { ControlPlaneOperations } from "../control-operations.ts";
import { errorJson } from "../http-helpers.ts";
import type { ControlDispatchContext } from "./shared.ts";
import {
  currentCustomerRunnerAdmission, CustomerRunnerAdmissionUnavailable, type CustomerRunnerAdmission,
} from "./customer-runner-consent.ts";

export type AppCustomerAdmission =
  | { readonly kind: "unmetered"; readonly runnerProfileId: string }
  | { readonly kind: "required"; readonly runnerProfileId: string;
      readonly scope: "account" | "workspace";
      readonly admission: Extract<CustomerRunnerAdmission, { kind: "required" }> };

export async function operatorAppProfile(
  operations: ControlPlaneOperations, actorAccountId: string, workspaceId: string, runnerProfileId: string,
): Promise<{ operator: boolean; available: boolean; destinationLabel: string }> {
  const catalog = await operations.listRunnerProfiles(actorAccountId, workspaceId);
  const profile = catalog.runnerProfiles.find((candidate) => candidate.id === runnerProfileId);
  return { destinationLabel: catalog.runnerConnectionNames?.[runnerProfileId] ?? profile?.name ?? "",
    operator: catalog.operatorRunnerProfileIds?.includes(runnerProfileId) === true,
    available: Boolean(profile && profile.lifecycle.state === "active" && profile.availability.state === "available") };
}

export async function currentAppCustomerAdmission(
  operations: ControlPlaneOperations, actorAccountId: string, capsule: Capsule,
  runnerProfileId: string,
): Promise<AppCustomerAdmission> {
  if (!operations.customerRunnerApprovalRequired) {
    if (operations.runnerRegistrations) throw new CustomerRunnerAdmissionUnavailable();
    return { kind: "unmetered", runnerProfileId };
  }
  if (!await operations.customerRunnerApprovalRequired(runnerProfileId)) {
    return { kind: "unmetered", runnerProfileId };
  }
  const owner = await operations.appOwnership?.getOwnership(capsule.id);
  if (owner?.ownerAccountId !== actorAccountId || owner.managementState !== "active") {
    throw new CustomerRunnerAdmissionUnavailable();
  }
  const catalog = await operations.listRunnerProfiles(actorAccountId, capsule.workspaceId);
  const profile = catalog.runnerProfiles.find((candidate) => candidate.id === runnerProfileId);
  if (!profile || profile.lifecycle.state !== "active" || profile.availability.state !== "available") {
    throw new CustomerRunnerAdmissionUnavailable();
  }
  const workspace = await operations.workspaces.getWorkspace(capsule.workspaceId);
  const personal = workspace.type === "personal" && workspace.ownerUserId === actorAccountId && !workspace.archivedAt;
  const matches: Extract<AppCustomerAdmission, { kind: "required" }>[] = [];
  for (const scope of [...(personal ? ["account" as const] : []), "workspace" as const]) {
    try {
      const admission = await currentCustomerRunnerAdmission(operations, actorAccountId,
        scope === "account" ? {} : { workspaceId: capsule.workspaceId }, runnerProfileId);
      if (admission.kind === "required") matches.push({ kind: "required", runnerProfileId, scope, admission });
    } catch {
      // Another scope's absence grants nothing. Exactly one current match is required.
    }
  }
  if (matches.length !== 1) throw new CustomerRunnerAdmissionUnavailable();
  return matches[0]!;
}

export function executionReviewError(ctx: ControlDispatchContext, review: OperatorInstallExecutionReview): Response {
  const codes = {
    unavailable: "runner_host_unavailable", connection_required: "runner_connection_missing",
    connection_expired: "runner_connection_expired", connection_unverified: "runner_connection_unverified",
    connection_ambiguous: "runner_connection_ambiguous", connection_host_mismatch: "runner_connection_host_mismatch",
    payment_required: "payment_required", payment_method_required: "runner_payment_method_required",
    billing_permission_required: "runner_billing_permission_required", spending_limit_reached: "runner_spending_limit_reached",
  } as const;
  const code = review.status === "ready" ? "paid_execution_review_changed" : codes[review.status];
  return errorJson(code, "The selected execution destination is not ready for reviewed work.",
    review.status === "unavailable" ? 503 : 409, ctx.request);
}
