import { normalizeCompatibilityReportModulePath, type AppExecutionAction,
  type AppExecutionApproval } from "takosumi-contract/capsules";
import type { Capsule } from "takosumi-contract/install-configs";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import { keyedAppPlanRunId } from "../../../../core/domains/deploy-control/app_execution_approval.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import type { StateVersion } from "takosumi-contract/state-versions";
import { isDefinitiveReadOnlyRunnerRejectedPlan } from "../../../../core/domains/capsules/app_view.ts";
import { assertRunExecutionEvidence } from "takosumi-contract/runs";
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
type AppExecutionPreview =
  | { readonly sourceSnapshotId: string }
  | { readonly stateVersionId: string }
  | { readonly planAction: "plan" }
  | { readonly uninstallAction: "uninstall" | "remove-now" };

/** The mutation and preview bind the same live deletion terms. */
export function uninstallReviewIntent(capsule: Capsule, graceDays?: number) {
  return { expectedStateVersionId: capsule.currentStateVersionId ?? null,
    expectedStateGeneration: capsule.currentStateGeneration,
    ...(graceDays === undefined ? {} : { graceDays }) };
}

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
  preview?: AppExecutionPreview & { readonly runnerProfileId: string },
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
  if (preview) {
    if ("uninstallAction" in preview) {
      if (action !== "remove-now" || preview.uninstallAction !== "remove-now" ||
        p.runnerProfileId !== preview.runnerProfileId || p.driftCheck === true ||
        p.autoApplyRequested === true || p.origin !== undefined ||
        !["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "expired"].includes(p.status) ||
        p.baseStateGeneration !== capsule.currentStateGeneration ||
        (p.capsuleCurrentStateVersionId ?? null) !== (capsule.currentStateVersionId ?? null) ||
        await ctx.session.reauthorizeBearer?.() !== "current") return changed(ctx);
      return json({ existingPlanRunId: p.id }, 200, NO_STORE);
    }
    if ("stateVersionId" in preview) {
      if (action !== "rollback" || p.operation !== "update" || p.origin?.kind !== "rollback" ||
        p.origin.stateVersionId !== preview.stateVersionId ||
        p.runnerProfileId !== preview.runnerProfileId || p.driftCheck === true ||
        p.autoApplyRequested === true ||
        !["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "expired"].includes(p.status) ||
        p.baseStateGeneration !== capsule.currentStateGeneration ||
        (p.capsuleCurrentStateVersionId ?? null) !== (capsule.currentStateVersionId ?? null) ||
        await ctx.session.reauthorizeBearer?.() !== "current") return changed(ctx);
      return json({ existingPlanRunId: p.id }, 200, NO_STORE);
    }
    // Ordinary Plan previews do not use a recovery key or return an existing
    // Run. Keep this branch closed if a future caller adds one by mistake.
    if ("planAction" in preview) return changed(ctx);
    if (action !== "retry-initial" || p.runnerProfileId !== preview.runnerProfileId ||
      p.sourceSnapshotId !== preview.sourceSnapshotId || p.driftCheck === true ||
      p.autoApplyRequested === true || p.origin !== undefined || p.source?.kind !== "git" ||
      !["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "expired"].includes(p.status) ||
      p.baseStateGeneration !== capsule.currentStateGeneration ||
      (p.capsuleCurrentStateVersionId ?? null) !== (capsule.currentStateVersionId ?? null) ||
      await ctx.session.reauthorizeBearer?.() !== "current") return changed(ctx);
    return json({ existingPlanRunId: p.id }, 200, NO_STORE);
  }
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
  preview?: AppExecutionPreview,
): Promise<AppExecutionApproval | Response | undefined> {
  const { request, operations: ops, session } = ctx;
  if (preview && "uninstallAction" in preview && preview.uninstallAction !== action) return changed(ctx);
  const header = request.headers.get(APP_EXECUTION_APPROVAL_HEADER);
  if (preview && header !== null) return changed(ctx);
  const confirmed = header === null ? null : CONFIRMED.exec(header);
  if (header !== null && !confirmed) return changed(ctx);
  const unmetered = () => preview ? json({ executionReview: null }, 200, NO_STORE)
    : header === null ? undefined : changed(ctx);
  if (!preview && !ops.readOperatorInstallExecutionReview && !ops.defaultInstallComputeProvider &&
    !ops.customerRunnerApprovalRequired && !ops.runnerRegistrations) return unmetered();
  try {
    const config = await ops.capsules.getInstallConfig(capsule.installConfigId);
    if (!config || config.id !== capsule.installConfigId ||
      (config.workspaceId !== undefined && config.workspaceId !== capsule.workspaceId)) return unavailable(ctx);
    const actor = session.subject;
    const saved = config.runnerId ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
    const runnerProfileId = selectedProfile ?? saved;
    const [profile, customer] = await Promise.all([
      operatorAppProfile(ops, actor, capsule.workspaceId, runnerProfileId),
      currentAppCustomerAdmission(ops, actor, capsule, runnerProfileId),
    ]);
    const paid = profile.operator || (runnerProfileId === DEFAULT_OPENTOFU_RUNNER_PROFILE_ID &&
      ops.defaultInstallComputeProvider?.(actor, capsule.workspaceId) === "operator");
    const free = !paid && customer.kind === "unmetered";
    // A standing customer registration can be reviewed with the same empty
    // Plan request, but this read never quotes paid/operator or first-install
    // work. The normal /plan still verifies its exact review before dispatch.
    if (preview && "planAction" in preview &&
      (action !== "plan" || paid || customer.kind !== "required" ||
        capsule.currentStateGeneration <= 0 || !capsule.currentStateVersionId)) return changed(ctx);
    if (free && !preview) return unmetered();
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
        idempotentPlanRunId, owner.ownershipEpoch, owner.managementEpoch,
        preview ? { ...preview, runnerProfileId } : undefined);
      if (replay) return replay;
    }
    const operation = action === "uninstall" || action === "remove-now" || action === "destroy-plan"
      ? "destroy" as const : capsule.currentStateGeneration === 0 ? "create" as const : "update" as const;
    if ((action === "retry-initial" && operation !== "create") ||
      (action === "rollback" && operation !== "update")) return changed(ctx);
    if (free) {
      if (await session.reauthorizeBearer() !== "current") return rejectOwner();
      return unmetered();
    }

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
      method: preview && "uninstallAction" in preview ? "DELETE" : request.method,
      path: preview && "uninstallAction" in preview
        ? `/api/v1/capsules/${encodeURIComponent(capsule.id)}` +
          (preview.uninstallAction === "remove-now" ? "?immediate=true" : "")
        : (preview ? ctx.url.pathname.replace(/-review$/u, "") : ctx.url.pathname) + ctx.url.search,
      intent,
      idempotencyKey: request.headers.get("idempotency-key"),
    });
    const reviewId = "aer_" + issued + "_" + nonce + "_" + digest.slice(7);
    if (await session.reauthorizeBearer() !== "current") return rejectOwner();
    if (!confirmed) {
      if (preview) return json({ executionReview: {
        reviewId, action, capsuleId: capsule.id, runnerProfileId,
        computeProvider: destination.computeProvider, destinationLabel,
      } }, 200, NO_STORE);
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

/** Read-only preflight for the exact failed-install retry target. */
export async function quoteInitialRetryPlanReview(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  intent: { readonly compatibilityReportId: string },
): Promise<Response> {
  if (capsule.currentStateGeneration !== 0 || capsule.currentStateVersionId != null ||
    capsule.compatibilityReportId !== intent.compatibilityReportId || !capsule.sourceId) return changed(ctx);
  try {
    const [config, result, sourceResult] = await Promise.all([
      ctx.operations.capsules.getInstallConfig(capsule.installConfigId),
      ctx.operations.getCompatibilityReport(intent.compatibilityReportId),
      ctx.operations.getSource(capsule.sourceId),
    ]);
    const report = result.report;
    const source = sourceResult.source;
    if (!config || config.id !== capsule.installConfigId ||
      (config.workspaceId !== undefined && config.workspaceId !== capsule.workspaceId) ||
      source.id !== capsule.sourceId || source.workspaceId !== capsule.workspaceId ||
      source.status !== "active" ||
      (source.ownerCapsuleId !== undefined && source.ownerCapsuleId !== capsule.id) ||
      report.id !== intent.compatibilityReportId || report.sourceId !== capsule.sourceId ||
      (report.capsuleId !== undefined && report.capsuleId !== capsule.id) ||
      !report.modulePath || normalizeCompatibilityReportModulePath(report.modulePath) !==
        normalizeCompatibilityReportModulePath(config.modulePath)) return changed(ctx);
    const snapshot = await ctx.operations.getSourceSnapshot(report.sourceSnapshotId);
    if (snapshot.id !== report.sourceSnapshotId || snapshot.sourceId !== capsule.sourceId ||
      snapshot.workspaceId !== capsule.workspaceId || snapshot.origin !== "git" ||
      snapshot.url !== source.url ||
      (config.installExperience?.repositoryInstallUx?.status === "accepted"
        ? config.internal?.sourceSnapshotId !== snapshot.id ||
          snapshot.repositoryManifest?.status !== "present" ||
          config.internal.repositoryInstallUxDigest !== snapshot.repositoryManifest.digest
        : snapshot.ref !== source.defaultRef || snapshot.path !== source.defaultPath)) return changed(ctx);
    const response = await reviewAppExecution(ctx, capsule, "retry-initial", intent,
      undefined, undefined, { sourceSnapshotId: snapshot.id });
    return response instanceof Response ? response : changed(ctx);
  } catch (error) {
    return error instanceof OpenTofuControllerError &&
      (error.code === "not_found" || error.code === "failed_precondition")
      ? changed(ctx) : unavailable(ctx);
  }
}

/** Verify the failed Apply and its immutable source before any retry quote or Plan. */
async function currentStateRetrySource(
  ctx: ControlDispatchContext,
  state: StateVersion,
  failedApplyRunId: string,
) {
  const ops = ctx.operations;
  try {
    const capsule = await ops.capsules.getCapsule(state.capsuleId);
    if (capsule.id !== state.capsuleId || capsule.workspaceId !== state.workspaceId ||
      capsule.environment !== state.environment || capsule.status !== "error" ||
      capsule.currentStateVersionId !== state.id || capsule.currentStateGeneration !== state.generation ||
      state.generation !== 1 || capsule.currentOutputId !== undefined || !capsule.sourceId ||
      !ops.getApplyRun) return changed(ctx);
    const [applyResponse, config] = await Promise.all([
      ops.getApplyRun(failedApplyRunId), ops.capsules.getInstallConfig(capsule.installConfigId),
    ]);
    const apply = applyResponse.applyRun;
    if (!config || config.id !== capsule.installConfigId ||
      (config.workspaceId !== undefined && config.workspaceId !== capsule.workspaceId) ||
      apply.id !== failedApplyRunId || apply.status !== "failed" || apply.operation !== "create" ||
      apply.workspaceId !== state.workspaceId || apply.capsuleId !== state.capsuleId ||
      apply.runnerProfileId !== (config.runnerId ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID) ||
      apply.outputId !== undefined) return changed(ctx);
    if (state.createdByRunId !== apply.id || apply.stateVersionId !== state.id) return changed(ctx);
    let evidence: ReturnType<typeof assertRunExecutionEvidence>;
    try {
      evidence = assertRunExecutionEvidence(apply.executionEvidence);
    } catch {
      return changed(ctx);
    }
    if (evidence.runId !== apply.id || evidence.planRunId !== apply.planRunId ||
      evidence.action !== "apply" || evidence.outcome !== "provider_failed_state_persisted" ||
      evidence.receipt.operationId !== apply.id || evidence.commit.stateVersionId !== state.id ||
      evidence.authority.runnerProfileId !== apply.runnerProfileId) return changed(ctx);
    const [planResponse, sourceResponse] = await Promise.all([
      ops.getPlanRun(apply.planRunId), ops.getSource(capsule.sourceId),
    ]);
    const plan = planResponse.planRun;
    const source = sourceResponse.source;
    if (plan.id !== apply.planRunId || plan.operation !== "create" || plan.status !== "succeeded" ||
      plan.baseStateGeneration !== 0 || plan.capsuleCurrentStateVersionId != null ||
      plan.workspaceId !== state.workspaceId || plan.capsuleId !== state.capsuleId ||
      plan.runnerProfileId !== apply.runnerProfileId ||
      plan.appliedApplyRunId !== apply.id ||
      plan.capsuleContext?.workspaceId !== state.workspaceId ||
      plan.capsuleContext.capsuleId !== state.capsuleId ||
      plan.capsuleContext.environment !== state.environment ||
      !plan.planDigest || !plan.planArtifact?.digest ||
      evidence.plan.digest !== plan.planDigest ||
      evidence.plan.artifactDigest !== plan.planArtifact.digest ||
      !plan.sourceSnapshotId || !plan.compatibilityReportId ||
      plan.compatibilityReportId !== capsule.compatibilityReportId ||
      source.id !== capsule.sourceId || source.workspaceId !== capsule.workspaceId ||
      source.status !== "active" ||
      (source.ownerCapsuleId !== undefined && source.ownerCapsuleId !== capsule.id)) return changed(ctx);
    const [snapshot, reportResult] = await Promise.all([
      ops.getSourceSnapshot(plan.sourceSnapshotId),
      ops.getCompatibilityReport(plan.compatibilityReportId),
    ]);
    const report = reportResult.report;
    if (snapshot.id !== plan.sourceSnapshotId || snapshot.sourceId !== source.id ||
      snapshot.workspaceId !== state.workspaceId || snapshot.origin !== "git" ||
      snapshot.url !== source.url || plan.source.kind !== "git" ||
      plan.source.url !== snapshot.url ||
      plan.source.commit?.toLowerCase() !== snapshot.resolvedCommit.toLowerCase() ||
      report.id !== plan.compatibilityReportId || report.sourceId !== source.id ||
      report.sourceSnapshotId !== snapshot.id ||
      (report.capsuleId !== undefined && report.capsuleId !== capsule.id) ||
      !report.modulePath || normalizeCompatibilityReportModulePath(report.modulePath) !==
        normalizeCompatibilityReportModulePath(config.modulePath)) return changed(ctx);
    return { capsule, originalPlan: plan };
  } catch (error) {
    return error instanceof OpenTofuControllerError &&
      (error.code === "not_found" || error.code === "failed_precondition")
      ? changed(ctx) : unavailable(ctx);
  }
}

/** The legacy key remains exact; a later attempt names the cancelled Plan it follows. */
export function parseCurrentStateRetryKey(key: string): {
  failedApplyRunId: string;
  afterPlanRunId?: string;
} | null {
  if (!key.startsWith("install-retry:")) return null;
  const value = key.slice("install-retry:".length);
  const marker = value.lastIndexOf(":after:");
  if (marker < 0) return value ? { failedApplyRunId: value } : null;
  const failedApplyRunId = value.slice(0, marker);
  const afterPlanRunId = value.slice(marker + ":after:".length);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(failedApplyRunId) &&
    /^plan_[0-9a-f]{64}$/u.test(afterPlanRunId)
    ? { failedApplyRunId, afterPlanRunId } : null;
}

/** Fail closed unless the predecessor is a settled member of this exact retry chain. */
export async function currentStateRetryAfter(
  ctx: ControlDispatchContext,
  state: StateVersion,
  failedApplyRunId: string,
  afterPlanRunId: string,
): Promise<Response | { capsule: Capsule }> {
  const verified = await currentStateRetrySource(ctx, state, failedApplyRunId);
  if (verified instanceof Response) return verified;
  return currentStateRetryAfterVerified(ctx, state, failedApplyRunId, afterPlanRunId, verified);
}

async function currentStateRetryAfterVerified(
  ctx: ControlDispatchContext,
  state: StateVersion,
  failedApplyRunId: string,
  afterPlanRunId: string,
  verified: { capsule: Capsule; originalPlan: { sourceSnapshotId?: string; compatibilityReportId?: string;
    runnerProfileId: string } },
): Promise<Response | { capsule: Capsule }> {
  const { capsule, originalPlan } = verified;
  try {
    const ownership = await ctx.operations.appOwnership?.getOwnership(capsule.id);
    if (!ownership || ownership.ownerAccountId !== ctx.session.subject ||
      ownership.managementState !== "active") return changed(ctx);
    const scope = {
      action: "rollback" as const,
      actor: ctx.session.subject,
      workspaceId: state.workspaceId,
      capsuleId: capsule.id,
      stateVersionId: state.id,
      requireCurrentState: true,
    };
    const read = async (id: string) => ctx.operations.getPlanRun(id).catch((error: unknown) => {
      if (error instanceof OpenTofuControllerError && error.code === "not_found") return null;
      throw error;
    });
    const matches = (row: Awaited<ReturnType<typeof read>>, id: string): boolean => {
      const plan = row?.planRun;
      return !!plan && plan.id === id && plan.workspaceId === state.workspaceId &&
        plan.capsuleId === capsule.id && plan.createdBy === ctx.session.subject &&
        plan.ownershipEpoch === ownership.ownershipEpoch &&
        plan.appManagementEpoch === ownership.managementEpoch &&
        plan.operation === "update" && plan.origin?.kind === "rollback" &&
        plan.origin.stateVersionId === state.id &&
        plan.baseStateGeneration === state.generation &&
        plan.capsuleCurrentStateVersionId === state.id &&
        plan.sourceSnapshotId === originalPlan.sourceSnapshotId &&
        plan.compatibilityReportId === originalPlan.compatibilityReportId &&
        plan.runnerProfileId === originalPlan.runnerProfileId &&
        plan.appliedApplyRunId === undefined &&
        plan.autoApplyRequested !== true && plan.driftCheck !== true && plan.refreshOnly !== true;
    };
    let key = `install-retry:${failedApplyRunId}`;
    const lineage: string[] = [];
    // Run IDs are deterministic. Derive the exact bounded ancestry locally,
    // then fetch its immutable rows in parallel instead of one D1 round trip
    // per cancelled/failed Plan. A foreign ID causes no Plan-row reads.
    for (let depth = 0; depth < 64; depth++) {
      const id = await keyedAppPlanRunId({ ...scope, idempotencyKey: key });
      lineage.push(id);
      if (id === afterPlanRunId) break;
      key = `install-retry:${failedApplyRunId}:after:${id}`;
    }
    if (lineage.at(-1) !== afterPlanRunId) return changed(ctx);
    const nextKey = `install-retry:${failedApplyRunId}:after:${afterPlanRunId}`;
    const nextId = await keyedAppPlanRunId({ ...scope, idempotencyKey: nextKey });
    const ids = [...lineage, nextId];
    let successor: Awaited<ReturnType<typeof read>> = null;
    // Four is enough for the observed chain, without an unbounded burst when
    // someone supplies a deep but invalid deterministic successor ID.
    for (let start = 0; start < ids.length; start += 4) {
      const batch = await Promise.all(ids.slice(start, start + 4).map(read));
      for (let offset = 0; offset < batch.length; offset++) {
        const index = start + offset;
        const id = ids[index]!;
        const row = batch[offset];
        if (index === lineage.length) {
          successor = row;
          continue;
        }
        const plan = row?.planRun;
        if (!plan || !matches(row, id)) return changed(ctx);
        const cancelled = plan.status === "cancelled" &&
          typeof plan.finishedAt === "number" &&
          plan.auditEvents.some((event) => event.type === "plan.cancelled" &&
            event.at === plan.finishedAt && event.id === `${id}:plan.cancelled:${event.at}`);
        if (!cancelled && !isDefinitiveReadOnlyRunnerRejectedPlan(plan)) return changed(ctx);
      }
    }
    return successor && !matches(successor, nextId) ? changed(ctx) : { capsule };
  } catch (error) {
    return error instanceof OpenTofuControllerError &&
      (error.code === "not_found" || error.code === "failed_precondition")
      ? changed(ctx) : unavailable(ctx);
  }
}

/** Quote a failed first Apply's exact current partial state without creating or resuming work. */
export async function quoteCurrentStateRetryPlanReview(
  ctx: ControlDispatchContext,
  state: StateVersion,
  failedApplyRunId: string,
  afterPlanRunId?: string,
): Promise<Response> {
  const verified = await currentStateRetrySource(ctx, state, failedApplyRunId);
  if (verified instanceof Response) return verified;
  const review = reviewAppExecution(ctx, verified.capsule, "rollback",
    { stateVersionId: state.id, requireCurrentState: true },
    undefined, undefined, { stateVersionId: state.id });
  // The quote has no writes. A private Plan chain check and current execution
  // price/owner review can run together; expose neither result until both end.
  const [tail, result] = await Promise.all([
    afterPlanRunId
      ? currentStateRetryAfterVerified(ctx, state, failedApplyRunId, afterPlanRunId, verified)
      : Promise.resolve({ capsule: verified.capsule }),
    review,
  ]);
  if (tail instanceof Response) return tail;
  return result instanceof Response ? result : changed(ctx);
}
