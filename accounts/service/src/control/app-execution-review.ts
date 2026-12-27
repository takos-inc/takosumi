import type { AppExecutionAction, AppExecutionApproval } from "takosumi-contract/capsules";
import type { Capsule } from "takosumi-contract/install-configs";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import { keyedAppPlanRunId } from "../../../../core/domains/deploy-control/app_execution_approval.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import { errorJson, json } from "../http-helpers.ts";
import { currentOperatorExecutionReviewFor } from "./install-plans.ts";
import { currentAppCustomerAdmission, operatorAppProfile, executionReviewError } from "./app-runner-selection.ts";
import { publicPlanActionResponse, type ControlDispatchContext } from "./shared.ts";

// A browser submits this value for verification. It is never an identity,
// permission or trusted internal assertion.
export const APP_EXECUTION_APPROVAL_HEADER = "x-takosumi-execution-approval";

export function acceptsAppExecutionReview(method: string, pathname: string): boolean {
  if (method === "DELETE") return /^\/api\/v1\/capsules\/[^/]+$/u.test(pathname);
  return method === "POST" && (
    /^\/api\/v1\/capsules\/[^/]+\/(?:retry-initial-plan|plan|configuration-plans|destroy-plan|uninstall)$/u.test(pathname) ||
    /^\/api\/v1\/state-versions\/[^/]+\/rollback-plan(?:-if-current)?$/u.test(pathname)
  );
}

const CONFIRMED = /^confirm:(aer_([0-9]{13})_([a-f0-9]{32})_[a-f0-9]{64})$/u;
const VALID_MS = 5 * 60_000;
const NO_STORE = { "cache-control": "no-store" };

function changed(ctx: ControlDispatchContext) {
  return errorJson("app_execution_review_changed", "Review the current execution destination and cost again.",
    409, ctx.request, NO_STORE);
}

function unavailable(ctx: ControlDispatchContext) {
  return errorJson("runner_host_unavailable", "The execution destination is unavailable.",
    503, ctx.request, NO_STORE);
}

async function keyedOperation(
  ctx: ControlDispatchContext, capsule: Capsule, action: AppExecutionAction, intent: unknown,
): Promise<string | undefined> {
  const key = ctx.request.headers.get("idempotency-key");
  if (!key) return;
  const scope = { actor: ctx.session.subject, workspaceId: capsule.workspaceId,
    capsuleId: capsule.id, idempotencyKey: key };
  if (action === "retry-initial" || action === "remove-now") return keyedAppPlanRunId({ ...scope, action });
  if (action === "rollback" && intent && typeof intent === "object" &&
    "stateVersionId" in intent && typeof intent.stateVersionId === "string" && "requireCurrentState" in intent) {
    return keyedAppPlanRunId({ ...scope, action, stateVersionId: intent.stateVersionId,
      requireCurrentState: intent.requireCurrentState === true });
  }
}

/** A dropped HTTP reply after a committed Plan is recovered by reading that
 * exact Run. Only a still-queued Plan can need delivery repair. It keeps
 * its committed approval, original Run id and atomic execution claim. */
async function recoverKeyedResponse(
  ctx: ControlDispatchContext, capsule: Capsule, action: AppExecutionAction, intent: unknown,
  planRunId: string, ownershipEpoch: number, managementEpoch: number,
): Promise<Response | undefined> {
  const previous = await ctx.operations.getPlanRun(planRunId).catch((error: unknown) => {
    if (error instanceof OpenTofuControllerError && error.code === "not_found") return undefined;
    throw error;
  });
  if (!previous) return;
  const p = previous.planRun;
  if (p.id !== planRunId || p.workspaceId !== capsule.workspaceId || p.capsuleId !== capsule.id ||
    p.createdBy !== ctx.session.subject || p.ownershipEpoch !== ownershipEpoch || p.appManagementEpoch !== managementEpoch ||
    (action === "remove-now" && (p.operation !== "destroy" || p.origin !== undefined)) ||
    (action === "retry-initial" && (p.operation !== "create" || p.baseStateGeneration !== 0 ||
      !intent || typeof intent !== "object" || !("compatibilityReportId" in intent) ||
      p.compatibilityReportId !== intent.compatibilityReportId)) ||
    (action === "rollback" && (p.operation !== "update" || p.origin?.kind !== "rollback" ||
      !intent || typeof intent !== "object" || !("stateVersionId" in intent) ||
      p.origin.stateVersionId !== intent.stateVersionId))) return changed(ctx);
  let response = previous;
  if (p.status === "queued") {
    if (!ctx.operations.resumeKeyedAppPlan || await ctx.session.reauthorizeBearer?.() !== "current") return changed(ctx);
    response = await ctx.operations.resumeKeyedAppPlan(p.id, capsule.id, ctx.session.subject);
  }
  const result = await publicPlanActionResponse(ctx.operations, response);
  if (result.run.id !== p.id || result.run.capsuleId !== capsule.id ||
    await ctx.session.reauthorizeBearer?.() !== "current") return changed(ctx);
  return json(result, action === "remove-now" ? 202 : 201, NO_STORE);
}

/**
 * Run after ordinary route authorization and before any new execution or
 * state change. Only a definite, side-effect-free 409 can open the dialog.
 * The private approval is built again from current authority on confirmation.
 */
export async function reviewAppExecution(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  action: AppExecutionAction,
  intent: unknown,
  selectedProfile?: string,
  configuration?: AppExecutionApproval["configuration"],
): Promise<AppExecutionApproval | Response | undefined> {
  const { request, operations: ops, session } = ctx;
  const header = request.headers.get(APP_EXECUTION_APPROVAL_HEADER);
  const confirmed = header === null ? null : CONFIRMED.exec(header);
  if (header !== null && !confirmed) return changed(ctx);
  const unmetered = () => header === null ? undefined : changed(ctx);
  if (!ops.readOperatorInstallExecutionReview && !ops.defaultInstallComputeProvider &&
    !ops.customerRunnerApprovalRequired && !ops.runnerRegistrations) return unmetered();
  try {
    const config = await ops.capsules.getInstallConfig(capsule.installConfigId);
    if (!config || config.id !== capsule.installConfigId ||
      (config.workspaceId !== undefined && config.workspaceId !== capsule.workspaceId)) return unavailable(ctx);
    const actor = session.subject;
    const saved = config.runnerId ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
    const runnerProfileId = selectedProfile ?? saved;
    const profile = await operatorAppProfile(ops, actor, capsule.workspaceId, runnerProfileId);
    const paid = profile.operator || (runnerProfileId === DEFAULT_OPENTOFU_RUNNER_PROFILE_ID &&
      ops.defaultInstallComputeProvider?.(actor, capsule.workspaceId) === "operator");
    const customer = await currentAppCustomerAdmission(ops, actor, capsule, runnerProfileId);
    if (!paid && customer.kind === "unmetered") return unmetered();
    if (!profile.available || paid !== profile.operator ||
      (paid && customer.kind !== "unmetered") || saved !== runnerProfileId) return unavailable(ctx);
    const rejectOwner = () => errorJson("forbidden", "Only the current app owner can review this work.",
      403, request, NO_STORE);
    if (session.credential !== "session" || session.workspaceId !== undefined || session.appIds !== undefined ||
      !actor || !session.reauthorizeBearer) return rejectOwner();
    const binding = session.federatedGrantSid || request.headers.get("authorization") || request.headers.get("cookie");
    if (!binding) return rejectOwner();
    const [owner, management, executionEpoch] = await Promise.all([
      ops.appOwnership?.getOwnership(capsule.id),
      ops.workspaces.captureManagementAuthority(capsule.workspaceId),
      ops.capsules.getCapsuleExecutionAuthorityEpoch(capsule.id),
    ]);
    if (!owner || owner.capsuleId !== capsule.id || owner.ownerAccountId !== actor ||
      owner.managementState !== "active" || !Number.isSafeInteger(owner.ownershipEpoch) ||
      owner.ownershipEpoch < 0 || !Number.isSafeInteger(owner.managementEpoch) || owner.managementEpoch < 0 ||
      !Number.isSafeInteger(executionEpoch) || executionEpoch < 1 ||
      management.workspaceId !== capsule.workspaceId || management.managementState !== "active" ||
      !Number.isSafeInteger(management.managementEpoch) || management.managementEpoch < 1) return rejectOwner();
    const idempotentPlanRunId = await keyedOperation(ctx, capsule, action, intent);
    if (idempotentPlanRunId) {
      const replay = await recoverKeyedResponse(ctx, capsule, action, intent,
        idempotentPlanRunId, owner.ownershipEpoch, owner.managementEpoch);
      if (replay) return replay;
    }
    const operation = action === "uninstall" || action === "remove-now" || action === "destroy-plan"
      ? "destroy" as const : capsule.currentStateGeneration === 0 ? "create" as const : "update" as const;
    if ((action === "retry-initial" && operation !== "create") ||
      (action === "rollback" && operation !== "update")) return changed(ctx);

    let destinationLabel: string;
    let destination: (
      | { computeProvider: "operator"; priceReviewId: string }
      | { computeProvider: "customer"; registrationId: string; registrationRevision: number;
        connectionId: string; connectionRevision: `sha256:${string}` }
    );
    if (customer.kind === "required") {
      const { registrationId, registrationRevision, connectionId, connectionRevision } = customer.admission;
      destinationLabel = customer.admission.destinationLabel;
      destination = { computeProvider: "customer", registrationId, registrationRevision, connectionId,
        connectionRevision };
    } else {
      const price = await currentOperatorExecutionReviewFor(ops, {
        accountId: actor, workspaceId: capsule.workspaceId, runnerProfileId, capsuleId: capsule.id,
        stage: "app_operation", appOperation: operation,
      });
      if (price.status !== "ready") return executionReviewError(ctx, price);
      destinationLabel = profile.destinationLabel;
      destination = { computeProvider: "operator", priceReviewId: price.priceReviewId };
    }
    if (!destinationLabel.trim() || destinationLabel.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(destinationLabel)) return unavailable(ctx);
    if ((action === "configuration") !== (configuration !== undefined)) return changed(ctx);
    const authority = {
      ...(idempotentPlanRunId ? { idempotentPlanRunId } : {}),
      ...(configuration ? { configuration } : {}),
      action, operation, actor, runnerProfileId, workspaceId: capsule.workspaceId,
      workspaceManagementEpoch: management.managementEpoch, capsuleId: capsule.id,
      ownershipEpoch: owner.ownershipEpoch, appManagementEpoch: owner.managementEpoch,
      baseStateGeneration: capsule.currentStateGeneration,
      currentStateVersionId: capsule.currentStateVersionId ?? null,
      ...destination,
    };
    const now = Date.now();
    const issued = confirmed ? Number(confirmed[2]) : now;
    if (issued > now || now - issued >= VALID_MS) return changed(ctx);
    const nonce = confirmed?.[3] ?? crypto.randomUUID().replaceAll("-", "");
    const digest = await stableJsonDigest({
      kind: "takosumi.app-execution-review@v1", authority, issued, nonce,
      binding, destinationLabel, executionEpoch, config: capsule.installConfigId,
      compatibilityReportId: capsule.compatibilityReportId ?? null,
      sourceId: capsule.sourceId, uninstall: capsule.uninstall?.id ?? null,
      uninstallRevision: capsule.uninstall?.revision ?? null,
      method: request.method, path: ctx.url.pathname + ctx.url.search, intent,
      idempotencyKey: request.headers.get("idempotency-key"),
    });
    const reviewId = "aer_" + issued + "_" + nonce + "_" + digest.slice(7);
    if (await session.reauthorizeBearer() !== "current") return rejectOwner();
    if (!confirmed) {
      return errorJson("app_execution_review_required", "Review the execution cost before continuing.",
        409, request, NO_STORE, { executionReview: {
          reviewId, action, capsuleId: capsule.id, runnerProfileId,
          computeProvider: destination.computeProvider, destinationLabel,
        } });
    }
    if (reviewId !== confirmed[1] || Date.now() - issued >= VALID_MS) return changed(ctx);
    return { ...authority, reviewId };
  } catch {
    return unavailable(ctx);
  }
}
