/** Private app-operation review retained with one exact Plan preparation. */
import type { AppExecutionApproval, Capsule } from "takosumi-contract/capsules";
import type { PlanRun } from "@takosumi/internal/deploy-control-api";
import type { RunPlanOrigin } from "takosumi-contract/runs";
import { OpenTofuControllerError } from "./errors.ts";

const REVIEW_ID = /^aer_[0-9]{13}_[0-9a-f]{32}_([0-9a-f]{64})$/u;

export function appExecutionPlanRunId(approval: AppExecutionApproval): string {
  const digest = REVIEW_ID.exec(approval.reviewId)?.[1];
  if (!digest) throw invalidApproval();
  return `plan_${digest}`;
}

/** Runner jobs cross the OCI boundary; the review remains in Core's private ledger. */
export function runnerVisiblePlanRun(plan: PlanRun): PlanRun {
  if (!plan.runnerAssignment?.appExecutionApproval) return plan;
  const { appExecutionApproval: _approval, ...runnerAssignment } = plan.runnerAssignment;
  return { ...plan, runnerAssignment };
}

export function runnerVisibleCapsule(capsule: Capsule): Capsule {
  if (!capsule.uninstall?.requester) return capsule;
  const { requester: _requester, ...uninstall } = capsule.uninstall;
  return { ...capsule, uninstall };
}

function invalidApproval(): OpenTofuControllerError {
  return new OpenTofuControllerError(
    "failed_precondition", "The app execution review no longer matches this Plan.",
    { reason: "app_execution_approval_mismatch" },
  );
}

export function assertAppExecutionApproval(
  approval: AppExecutionApproval,
  current: {
    readonly actor?: string;
    readonly workspaceId: string;
    readonly workspaceManagementEpoch?: number;
    readonly capsuleId?: string;
    readonly ownerAccountId?: string;
    readonly ownershipEpoch?: number;
    readonly appManagementEpoch?: number;
    readonly managementState?: string;
    readonly operation: "create" | "update" | "destroy";
    readonly origin?: RunPlanOrigin;
    readonly runnerProfileId: string;
    readonly computeProvider: "operator" | "customer";
    readonly baseStateGeneration: number;
    readonly currentStateVersionId: string | null;
    readonly automatic?: boolean;
  },
): void {
  appExecutionPlanRunId(approval);
  const actionAllowed = current.origin?.kind === "scheduled_uninstall"
    ? approval.action === "uninstall"
    : current.origin?.kind === "rollback"
      ? approval.action === "rollback"
      : current.origin?.kind === "configuration"
        ? approval.action === "configuration"
        : current.operation === "destroy"
          ? approval.action === "destroy-plan" || approval.action === "remove-now"
          : current.operation === "create"
            ? approval.action === "plan" || approval.action === "retry-initial"
            : approval.action === "plan";
  if (!actionAllowed ||
    (approval.action === "configuration") !== (approval.configuration !== undefined) ||
    current.automatic || approval.operation !== current.operation ||
    approval.actor !== current.actor || approval.workspaceId !== current.workspaceId ||
    approval.workspaceManagementEpoch !== current.workspaceManagementEpoch ||
    approval.capsuleId !== current.capsuleId ||
    approval.actor !== current.ownerAccountId || current.managementState !== "active" ||
    approval.ownershipEpoch !== current.ownershipEpoch ||
    approval.appManagementEpoch !== current.appManagementEpoch ||
    approval.runnerProfileId !== current.runnerProfileId ||
    approval.baseStateGeneration !== current.baseStateGeneration ||
    approval.currentStateVersionId !== current.currentStateVersionId ||
    approval.computeProvider !== current.computeProvider ||
    (approval.computeProvider === "operator" &&
      (!approval.priceReviewId || "registrationId" in approval)) ||
    (approval.computeProvider === "customer" &&
      ("priceReviewId" in approval || !approval.registrationId || !approval.connectionId ||
        !Number.isSafeInteger(approval.registrationRevision) ||
        approval.registrationRevision < 1 ||
        !/^sha256:[0-9a-f]{64}$/u.test(approval.connectionRevision)))) {
    throw invalidApproval();
  }
}
