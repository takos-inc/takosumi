import type {
  CreateGitRevisionPlanRequest,
  GitInstallCustomerExecutionConsent,
  GitInstallPlanDiagnostic,
  GitRevisionOperatorReviewAcknowledgment,
  OperatorInstallExecutionReview,
  GitRevisionPlan,
  GitRevisionPlanResponse,
} from "takosumi-contract";
import {
  normalizeInstallConfigSourceUrl,
  type Capsule,
  type InstallConfig,
} from "takosumi-contract/install-configs";
import {
  normalizeCompatibilityReportModulePath,
  type CapsuleCompatibilityReportResponse,
} from "takosumi-contract/capsules";
import type { CapsuleAdoptedSourceRevision } from "takosumi-contract/capsules";
import type { Run } from "takosumi-contract/runs";
import type {
  Source,
  SourceSnapshot,
  SourceSyncRun,
} from "takosumi-contract/sources";

import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import { IMMUTABLE_COMMIT, sameGitName } from "./git-source-identity.ts";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import {
  revisionCompatibilityEvidence,
  revisionSourceEvidence,
  type RevisionCompatibilityEvidence,
  type RevisionSourceEvidence,
} from "../../../../core/domains/install-plans/revision-evidence.ts";
import { deterministicPlanRunId } from "../../../../core/domains/install-plans/source-reservation.ts";
import {
  OpenTofuControllerError,
  structuredErrorReason,
} from "../../../../core/domains/deploy-control/errors.ts";
import { evaluateCompatibilityReportAgainstPolicy } from "../../../../core/domains/deploy-control/provider_policy.ts";
import {
  activeGitRevisionPreparation,
  GIT_INSTALL_PLAN_RECONCILE_LEASE_MS,
  GIT_INSTALL_PREPARATION_WINDOW_MS,
  publicGitInstallPlan,
  type StoredGitInstallPlan,
} from "../../../../core/domains/install-plans/store.ts";
import {
  CAPSULE_UPDATE_HELD_MESSAGE, CAPSULE_UPDATE_HELD_REASON,
} from "../../../../core/domains/deploy-control/capsule_update_hold.ts";
import {
  COMPATIBILITY_CHECK_RUNNING_REASON,
  type InstallPlanCompatibilityCheckRequest,
  type OwnedCompatibilityCheck,
} from "../../../../core/domains/sources/mod.ts";
import type { ControlPlaneOperations } from "../control-operations.ts";
import {
  errorJson,
  json,
  methodNotAllowed,
  readJsonObject,
} from "../http-helpers.ts";
import {
  requireWorkspaceAccess,
  type ControlDispatchContext,
  type InstallPreparationInput,
  type InstallPreparationStatus,
} from "./shared.ts";
import { currentOperatorExecutionReviewFor, revisionComputeProvider, sourceSyncFailure } from "./install-plans.ts";
import {
  customerConsentMatches,
  parseCustomerExecutionConsent,
} from "./customer-runner-consent.ts";
import {
  operatorAppProfile, currentAppCustomerAdmission, executionReviewError, type AppCustomerAdmission,
} from "./app-runner-selection.ts";
import { requireResourceAccess } from "./app-authorization.ts";
import { declaredRepositoryManifestModulePath, remapRepositoryManifestModule } from "./repo-owned-install-config.ts";
import { repositoryModuleSecretNames } from "../../../../core/domains/capsules/repository_install_ux_compiler.ts";
import { readPendingRepositoryReAdoption, readPendingRepositoryReAdoptionReceipt } from "./install-config-re-adoptions.ts";
import {
  parsePlanIdempotencyKey,
  planIdempotencyKeyRequiredResponse,
} from "./idempotency-key.ts";

const MAX_DIAGNOSTIC_CODE = 64;
const MAX_DIAGNOSTIC_REASON = 128;
const MAX_DIAGNOSTIC_MESSAGE = 256;
const DIAGNOSTIC_TOKEN = /^[A-Za-z][A-Za-z0-9._:-]*$/u;
const PRICE_REVIEW_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** The terminal answer when the target is exactly what the app already runs. */
const ALREADY_CURRENT: GitInstallPlanDiagnostic = {
  code: "revision_already_current",
  message:
    "This app already runs this version: the same Git ref, path and commit. There is nothing to update.",
};

type StoredGitRevisionPlan = StoredGitInstallPlan & {
  readonly operation: "revision";
  readonly revision: NonNullable<StoredGitInstallPlan["revision"]>;
  readonly sourceId: string;
  readonly capsuleId: string;
  readonly installConfigId: string;
};

async function currentRevisionOperatorReview(
  operations: ControlPlaneOperations, actorAccountId: string, workspaceId: string,
  capsuleId: string, runnerProfileId: string, coordinatorPlanId?: string,
): Promise<OperatorInstallExecutionReview> {
  const profile = await operatorAppProfile(operations, actorAccountId, workspaceId, runnerProfileId);
  if (!profile.operator || !profile.available) {
    return { status: "unavailable" };
  }
  return currentOperatorExecutionReviewFor(operations, {
    stage: "revision", accountId: actorAccountId, workspaceId, capsuleId, runnerProfileId,
    ...(coordinatorPlanId ? { installPlanId: coordinatorPlanId } : {}),
  });
}

async function assertRevisionCustomerConsentForNewWork(
  plan: StoredGitRevisionPlan, operations: ControlPlaneOperations,
): Promise<void> {
  const capsule = await operations.capsules.getCapsule(plan.capsuleId);
  const installConfig = await operations.capsules.getInstallConfig(plan.installConfigId);
  const runnerProfileId = installConfig.runnerId ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
  const operator = await operatorAppProfile(operations, plan.actorSubject, plan.workspaceId, runnerProfileId);
  if (operator.operator || plan.operatorRevisionApproval || plan.runnerComputeProvider === "operator") {
    const accepted = plan.operatorRevisionApproval;
    if (!accepted || accepted.runnerProfileId !== runnerProfileId ||
      accepted.capsuleId !== plan.capsuleId || plan.actorSubject !== plan.createdBy) {
      throw permanent("paid_execution_review_required", "Review operator execution before updating this app.");
    }
    const review = await currentRevisionOperatorReview(operations, plan.actorSubject, plan.workspaceId,
      plan.capsuleId, runnerProfileId, plan.id);
    if (review.status !== "ready" || review.priceReviewId !== accepted.priceReviewId) {
      throw permanent("paid_execution_review_changed", "The reviewed revision execution is no longer available.");
    }
    if (plan.customerPreparationConsent || plan.customerApprovalRequired) {
      throw permanent("paid_execution_review_changed", "The revision execution payer changed.");
    }
    return;
  }
  let selection: AppCustomerAdmission;
  try {
    selection = await currentAppCustomerAdmission(operations, plan.actorSubject,
      capsule, runnerProfileId);
  } catch {
    throw new Error("The registered customer execution destination is unavailable.");
  }
  const consent = plan.customerPreparationConsent;
  if (selection.kind === "unmetered") {
    if (consent || plan.customerApprovalRequired) {
      throw permanent("customer_execution_consent_changed", "The registered execution destination changed.");
    }
    return;
  }
  if (!consent || consent.phase !== "revision" || plan.customerApprovalRequired !== true ||
    consent.actorAccountId !== plan.actorSubject || consent.workspaceId !== plan.workspaceId ||
    consent.runnerProfileId !== selection.runnerProfileId || consent.scope !== selection.scope) {
    throw permanent("customer_execution_consent_required", "Confirm the customer cloud cost before updating this app.");
  }
  if (plan.options.runnerProfileId !== consent.runnerProfileId ||
    !plan.expiresAt || !(Date.parse(plan.expiresAt) > Date.now())) {
    throw permanent("customer_execution_consent_expired", "Review this version again before starting new work.");
  }
  if (!customerConsentMatches({ ...consent, acceptedCustomerComputeCost: true },
    selection.admission, selection.runnerProfileId, undefined)) {
    throw permanent("customer_execution_consent_changed", "The registered execution destination changed.");
  }
}

async function revisionCustomerExecutionContext(ctx: ControlDispatchContext, capsule: Capsule): Promise<Response> {
  const installConfig = await ctx.operations.capsules.getInstallConfig(capsule.installConfigId);
  const runnerProfileId = installConfig.runnerId ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
  try {
    const operator = await operatorAppProfile(ctx.operations, ctx.session.subject, capsule.workspaceId, runnerProfileId);
    const defaultOperator = installConfig.runnerId === undefined &&
      ctx.operations.defaultInstallComputeProvider?.(ctx.session.subject, capsule.workspaceId) === "operator";
    if (operator.operator || defaultOperator) {
      const owner = await ctx.operations.appOwnership?.getOwnership(capsule.id);
      if (owner?.ownerAccountId !== ctx.session.subject || owner.managementState !== "active" ||
        ctx.session.credential !== "session" || ctx.session.workspaceId !== undefined ||
        ctx.session.appIds !== undefined) {
        return errorJson("forbidden", "The app owner must review this execution.", 403, ctx.request);
      }
      const review = await currentRevisionOperatorReview(ctx.operations, ctx.session.subject,
        capsule.workspaceId, capsule.id, runnerProfileId);
      return json({ runnerProfileId, customerApprovalRequired: false,
        operatorExecutionReview: { ...review, runnerProfileId, capsuleId: capsule.id } },
      200, { "cache-control": "no-store" });
    }
    const selection = await currentAppCustomerAdmission(ctx.operations, ctx.session.subject, capsule, runnerProfileId);
    if (selection.kind === "unmetered") {
      return json({ runnerProfileId, customerApprovalRequired: false }, 200, { "cache-control": "no-store" });
    }
    if (ctx.session.credential !== "session" || ctx.session.workspaceId !== undefined || ctx.session.appIds !== undefined) {
      return errorJson("forbidden", "The app owner must confirm this customer execution.", 403, ctx.request);
    }
    const { admission } = selection;
    return json({ runnerProfileId, customerApprovalRequired: true,
      customerExecutionDestination: {
        registrationId: admission.registrationId, registrationRevision: admission.registrationRevision,
        connectionId: admission.connectionId, connectionRevision: admission.connectionRevision,
        destinationLabel: admission.destinationLabel,
      } }, 200, { "cache-control": "no-store" });
  } catch {
    return errorJson("runner_registration_unavailable", "Reload the current execution destination.", 503, ctx.request);
  }
}

/** POST /api/v1/capsules/:capsuleId/revision-plans. */
export async function handleCapsuleRevisionPlans(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  method: string,
): Promise<Response> {
  if (method === "GET") return revisionCustomerExecutionContext(ctx, capsule);
  if (method !== "POST") return methodNotAllowed("GET, POST");
  const key = parsePlanIdempotencyKey(ctx.request.headers.get("idempotency-key"));
  if (!key) return planIdempotencyKeyRequiredResponse(ctx.request);
  const body = await readJsonObject(ctx.request);
  const request = body ? parseCreateRevisionRequest(body) : undefined;
  if (!request) {
    return errorJson(
      "invalid_request",
      "The revision plan accepts only one safe Git ref. Variables, credentials, and secret values are not accepted.",
      400,
      ctx.request,
    );
  }
  if (capsule.status === "destroyed") {
    return errorJson(
      "failed_precondition",
      "A destroyed Capsule cannot be revised.",
      409,
      ctx.request,
    );
  }
  const normalizedRequest = {
    ...(request.prepareInBackground ? { prepareInBackground: true } : {}),
    operation: "revision" as const,
    capsuleId: capsule.id,
    ref: request.ref,
    ...(request.customerExecutionConsent ? { customerExecutionConsent: request.customerExecutionConsent } : {}),
    ...(request.operatorRevisionReview ? { operatorRevisionReview: request.operatorRevisionReview } : {}),
  };
  // Request identity is immutable input bookkeeping, not mutable preparation.
  // Observe an exact idempotency scope before capturing Workspace management
  // authority so a stopped Workspace can still return its existing record
  // without creating a successor or attempting new preparation.
  const [requestDigest, idempotencyKeyHash] = await Promise.all([
    stableJsonDigest(normalizedRequest),
    stableJsonDigest(key),
  ]);
  const existing = await ctx.operations.gitInstallPlans.getByScope({
    workspaceId: capsule.workspaceId,
    actorSubject: ctx.session.subject,
    idempotencyKeyHash,
  });
  if (existing) {
    if (
      existing.requestDigest === requestDigest &&
      isStoredGitRevisionPlan(existing)
    ) {
      return revisionPlanJson(existing, 200, await revisionPreparationStatus(ctx, existing));
    }
    return errorJson(
      "idempotency_conflict",
      "This Idempotency-Key was already used for a different Git lifecycle request in the same Workspace and actor scope.",
      409,
      ctx.request,
    );
  }
  // One version change at a time per Capsule: while another revision
  // coordinator is still preparing its Plan (not stalled, and pinned to the
  // current state generation and InstallConfig), a second one would race it
  // to a duplicate Plan. Its id is returned so the caller can follow it
  // instead. An exact idempotent replay was answered above.
  const preparing = await activeGitRevisionPreparation(
    ctx.operations.gitInstallPlans,
    capsule,
    Date.now(),
  );
  if (preparing) {
    return errorJson(
      "failed_precondition",
      "Another version change for this app is still being prepared.",
      409,
      ctx.request,
      {},
      { reason: "revision_in_progress", revisionPlanId: preparing.id },
    );
  }
  // Retain this exact active authority through all asynchronous Source,
  // InstallConfig, and Capsule preparation and pass it to the insert-only
  // coordinator write. A later drain -> active epoch cannot bless work
  // prepared under the old epoch.
  const expectedWorkspaceManagementAuthority =
    await ctx.operations.workspaces.captureManagementAuthority(
      capsule.workspaceId,
    );
  const { source } = await ctx.operations.getSource(capsule.sourceId);
  const installConfig = await ctx.operations.capsules.getInstallConfig(
    capsule.installConfigId,
  );
  if (
    source.workspaceId !== capsule.workspaceId ||
    source.id !== capsule.sourceId ||
    source.status !== "active" ||
    (installConfig.workspaceId !== undefined &&
      installConfig.workspaceId !== capsule.workspaceId)
  ) {
    return errorJson(
      "failed_precondition",
      "The Capsule, Source, or InstallConfig identity is not revision-ready.",
      409,
      ctx.request,
    );
  }
  // Answer an exact commit before asking for a cost review or preparing it.
  if (IMMUTABLE_COMMIT.test(request.ref) &&
    await ctx.operations.isCapsuleUpdateHeld?.(capsule.id, request.ref)) {
    return errorJson("failed_precondition", CAPSULE_UPDATE_HELD_MESSAGE, 409, ctx.request, {},
      { reason: CAPSULE_UPDATE_HELD_REASON });
  }
  // Repository install UX pins its reviewed snapshot until the first Apply.
  // The canonical Plan controller rejects a different pin during that time.
  if (
    !capsule.currentStateVersionId &&
    installConfig.installExperience?.repositoryInstallUx?.status === "accepted"
  ) {
    return errorJson(
      "failed_precondition",
      "Review and apply the initial Capsule Plan before revising its Git ref.",
      409,
      ctx.request,
      {},
      { reason: "revision_requires_applied_state" },
    );
  }
  const runnerProfileId = installConfig.runnerId ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
  const compute = await revisionComputeProvider(ctx, capsule.workspaceId, installConfig.runnerId);
  let operatorProfile;
  try {
    operatorProfile = await operatorAppProfile(ctx.operations, ctx.session.subject, capsule.workspaceId, runnerProfileId);
  } catch {
    return errorJson("runner_host_unavailable", "Reload the current execution destination.", 503, ctx.request);
  }
  let operatorRevisionApproval: StoredGitInstallPlan["operatorRevisionApproval"];
  if (operatorProfile.operator || compute === "operator") {
    const accepted = request.operatorRevisionReview;
    if (request.customerExecutionConsent || !accepted || accepted.runnerProfileId !== runnerProfileId ||
      accepted.capsuleId !== capsule.id || ctx.session.credential !== "session" ||
      ctx.session.workspaceId !== undefined || ctx.session.appIds !== undefined) {
      return errorJson("paid_execution_review_required", "Review the current revision execution before updating.", 409, ctx.request);
    }
    const owner = await ctx.operations.appOwnership?.getOwnership(capsule.id);
    if (owner?.ownerAccountId !== ctx.session.subject || owner.managementState !== "active") {
      return errorJson("forbidden", "Only the current app owner can confirm this execution.", 403, ctx.request);
    }
    const review = await currentRevisionOperatorReview(ctx.operations, ctx.session.subject,
      capsule.workspaceId, capsule.id, runnerProfileId);
    if (review.status !== "ready") return executionReviewError(ctx, review);
    if (accepted.priceReviewId !== review.priceReviewId) {
      return errorJson("paid_execution_review_changed", "Review the current revision execution again.", 409, ctx.request);
    }
    operatorRevisionApproval = { runnerProfileId, priceReviewId: review.priceReviewId, capsuleId: capsule.id,
      ...(request.prepareInBackground && ctx.session.requireCurrentMembership === true &&
        ctx.session.requiredAccess === "write" && ctx.session.federatedGrantSid &&
        ctx.session.reauthorizeBearer && ctx.session.installPreparation
        ? { prepareInBackground: true as const } : {}) };
  } else if (request.operatorRevisionReview) {
    return errorJson("paid_execution_review_not_applicable", "The reviewed operator execution does not match this app.", 409, ctx.request);
  }
  let customerSelection: AppCustomerAdmission | undefined;
  if (!operatorRevisionApproval) {
    try {
      customerSelection = await currentAppCustomerAdmission(ctx.operations, ctx.session.subject,
        capsule, runnerProfileId);
    } catch {
      return errorJson("runner_registration_unavailable", "Reload the current execution destination.", 503, ctx.request);
    }
  }
  let customerPreparationConsent: StoredGitInstallPlan["customerPreparationConsent"];
  if (customerSelection?.kind === "required") {
    if (ctx.session.credential !== "session" || ctx.session.workspaceId !== undefined ||
      ctx.session.appIds !== undefined || !request.customerExecutionConsent) {
      return errorJson("customer_execution_consent_required",
        "Confirm the external cloud execution cost before updating this app.", 409, ctx.request);
    }
    if (!customerConsentMatches(request.customerExecutionConsent, customerSelection.admission,
      customerSelection.runnerProfileId, undefined)) {
      return errorJson("customer_execution_consent_changed",
        "The registered execution destination changed.", 409, ctx.request);
    }
    customerPreparationConsent = { phase: "revision", scope: customerSelection.scope,
      actorAccountId: ctx.session.subject, workspaceId: capsule.workspaceId,
      runnerProfileId: customerSelection.runnerProfileId,
      registrationId: customerSelection.admission.registrationId,
      registrationRevision: customerSelection.admission.registrationRevision,
      connectionId: customerSelection.admission.connectionId,
      connectionRevision: customerSelection.admission.connectionRevision };
  } else if (request.customerExecutionConsent) {
    return errorJson("customer_execution_consent_not_applicable",
      "This app does not use a registered customer Runner.", 409, ctx.request);
  }
  const adoptedSourceRevision =
    await ctx.operations.getCapsuleAdoptedSourceRevision(capsule.id);
  if (capsule.currentStateVersionId && !adoptedSourceRevision) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "The Capsule's applied StateVersion has no adopted SourceSnapshot.",
    );
  }
  await ctx.operations.convergeOwnedSourceLane(source.id);
  const sourcePath = adoptedSourceRevision?.path ?? source.defaultPath;
  const installConfigDigest = await stableJsonDigest(installConfig);
  const capsuleExecutionAuthorityEpoch =
    await ctx.operations.capsules.getCapsuleExecutionAuthorityEpoch(capsule.id);
  const now = new Date().toISOString();
  const plan: StoredGitRevisionPlan = {
    ...(compute ? { runnerComputeProvider: compute } : {}),
    ...(operatorRevisionApproval ? { operatorRevisionApproval, runnerComputeProvider: "operator" as const } : {}),
    ...(customerPreparationConsent ? { customerPreparationConsent,
      customerApprovalRequired: true as const, runnerComputeProvider: "customer" as const } : {}),
    id: revisionPlanId(),
    workspaceId: capsule.workspaceId,
    createdBy: ctx.session.subject,
    actorSubject: ctx.session.subject,
    idempotencyKeyHash,
    workspaceManagementAuthority: expectedWorkspaceManagementAuthority,
    capsuleExecutionAuthorityEpoch,
    requestDigest,
    operation: "revision",
    source: {
      name: source.name,
      url: normalizeInstallConfigSourceUrl(source.url),
      ref: request.ref,
      path: sourcePath,
      ...(source.authConnectionId
        ? { authConnectionId: source.authConnectionId }
        : {}),
    },
    capsule: {
      name: capsule.name,
      environment: capsule.environment,
    },
    // Pin the app's saved destination, never the actor's current default.
    // The D1 writer and the isolated execution owner both verify these
    // fields for each launch. Reconcile and replay cannot renew approval.
    options: customerPreparationConsent ? { runnerProfileId: customerPreparationConsent.runnerProfileId } : {},
    ...(customerPreparationConsent
      ? { expiresAt: new Date(Date.parse(now) + GIT_INSTALL_PREPARATION_WINDOW_MS).toISOString() }
      : {}),
    revision: {
      targetRef: request.ref,
      base: {
        capsuleStateGeneration: capsule.currentStateGeneration,
        ...(capsule.currentStateVersionId
          ? { capsuleStateVersionId: capsule.currentStateVersionId }
          : {}),
        installConfigId: installConfig.id,
        installConfigDigest,
        ...(source.authConnectionId
          ? { sourceAuthConnectionId: source.authConnectionId }
          : {}),
      },
    },
    sourceId: source.id,
    capsuleId: capsule.id,
    installConfigId: installConfig.id,
    installConfigBaseId: installConfig.id,
    installConfigBaseDigest: installConfigDigest,
    installModulePath: normalizeCompatibilityReportModulePath(
      installConfig.modulePath,
    ),
    phase: "syncing_source",
    generation: 0,
    createdAt: now,
    updatedAt: now,
  };
  const result = await ctx.operations.gitInstallPlans.create(
    plan,
    expectedWorkspaceManagementAuthority,
  );
  if (result.status === "conflict") {
    return errorJson(
      "idempotency_conflict",
      "This Idempotency-Key was already used for a different Git lifecycle request in the same Workspace and actor scope.",
      409,
      ctx.request,
    );
  }
  if (!isStoredGitRevisionPlan(result.plan)) {
    return errorJson(
      "idempotency_conflict",
      "This Idempotency-Key is already bound to a different Git lifecycle operation.",
      409,
      ctx.request,
    );
  }
  // Only a newly committed, exact, user-reviewed version can wake an owner.
  // Replays and GETs can observe that job but cannot start or resume it.
  let preparation: InstallPreparationStatus;
  if (result.status === "created" && result.plan.operatorRevisionApproval?.prepareInBackground) {
    preparation = "unknown";
    if (result.plan.id === plan.id && result.plan.createdAt === plan.createdAt &&
      result.plan.requestDigest === plan.requestDigest && result.plan.actorSubject === ctx.session.subject &&
      result.plan.capsuleId === capsule.id && ctx.session.installPreparation &&
      await ctx.session.reauthorizeBearer?.() === "current") {
      try {
        preparation = await ctx.session.installPreparation.start({
          installPlanId: plan.id, requestDigest: plan.requestDigest, createdAt: plan.createdAt,
        }) ?? "unknown";
      } catch {
        // An unanswered handoff may already be durable. Do not dispatch again.
      }
    }
  } else {
    preparation = await revisionPreparationStatus(ctx, result.plan);
  }
  return revisionPlanJson(result.plan, result.status === "created" ? 201 : 200, preparation);
}

/** GET/POST /api/v1/revision-plans/:id[/reconcile]. */
export async function handleRevisionPlans(
  ctx: ControlDispatchContext,
  segments: readonly string[],
  method: string,
): Promise<Response | undefined> {
  if (segments[0] !== "revision-plans" || segments.length < 2) {
    return undefined;
  }
  const id = decodeURIComponent(segments[1] ?? "");
  const stored = await ctx.operations.gitInstallPlans.get(id);
  if (!stored || !isStoredGitRevisionPlan(stored)) {
    return errorJson("not_found", "Revision plan not found.", 404);
  }
  // A revision plan changes one existing app's version.
  const auth = await requireResourceAccess({
    operations: ctx.operations,
    store: ctx.store,
    session: ctx.session,
    workspaceId: stored.workspaceId,
    capsuleId: stored.capsuleId,
    action: method === "GET" || method === "HEAD" ? "view" : "update",
    ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
    ...(ctx.diagnostics ? { diagnostics: ctx.diagnostics } : {}),
  });
  if (!auth.ok) return auth.response;

  if (segments.length === 2) {
    if (method !== "GET") return methodNotAllowed("GET");
    return await revisionPlanStatusJson(ctx, stored, 200, await revisionPreparationStatus(ctx, stored));
  }
  if (segments.length === 3 && segments[2] === "reconcile") {
    if (method !== "POST") return methodNotAllowed("POST");
    const preparation = await revisionPreparationStatus(ctx, stored);
    if (preparation === "active" || preparation === "unknown")
      return revisionPlanJson(stored, 202, preparation);
    return await reconcileRevisionPlan(ctx, stored);
  }
  return undefined;
}

/** A background revision may prepare a review only. Applying it always
 * requires the ordinary, separately authorized Run operation. A lost response
 * is not permission to repeat the preceding step. */
export async function advanceReviewedRevisionPreparation(
  ctx: ControlDispatchContext, input: InstallPreparationInput,
): Promise<"pending" | "finished" | "paused" | "unknown"> {
  const { session, operations, request } = ctx;
  const created = Date.parse(input.createdAt);
  const current = () => Number.isSafeInteger(created) && Date.now() >= created &&
    Date.now() < created + GIT_INSTALL_PREPARATION_WINDOW_MS;
  if (!/^grp_[0-9a-f]{16}$/u.test(input.installPlanId) || !current() ||
    session.credential !== "session" || session.requireCurrentMembership !== true ||
    session.requiredAccess !== "write" || !session.reauthorizeBearer ||
    session.workspaceId !== undefined || session.appIds !== undefined ||
    request.method !== "POST" || request.body !== null || request.headers.has("cookie") ||
    request.headers.has("authorization") || request.url !== ctx.url.href || ctx.url.search !== "" ||
    ctx.url.pathname !== "/api/v1/revision-plans/" + input.installPlanId ||
    await session.reauthorizeBearer() !== "current") return "paused";
  const plan = await operations.gitInstallPlans.get(input.installPlanId);
  if (!plan || !isStoredGitRevisionPlan(plan) || plan.id !== input.installPlanId ||
    plan.operatorRevisionApproval?.prepareInBackground !== true ||
    plan.operatorRevisionApproval.capsuleId !== plan.capsuleId || !plan.workspaceManagementAuthority ||
    plan.runnerComputeProvider !== "operator" || plan.customerPreparationConsent ||
    plan.customerApprovalRequired || plan.delegateCapsuleId || plan.creationAttempted ||
    plan.requestDigest !== input.requestDigest || plan.createdAt !== input.createdAt ||
    plan.createdBy !== session.subject || plan.actorSubject !== session.subject) return "paused";
  if (plan.phase === "reviewable" || plan.phase === "failed") return "finished";
  if (plan.phase !== "syncing_source" && plan.phase !== "analyzing_compatibility" &&
      plan.phase !== "planning") return "paused";
  try {
    const [authority, owner, epoch] = await Promise.all([
      operations.workspaces.captureManagementAuthority(plan.workspaceId),
      operations.appOwnership?.getOwnership(plan.capsuleId),
      operations.capsules.getCapsuleExecutionAuthorityEpoch(plan.capsuleId),
    ]);
    if (authority.managementState !== "active" ||
        authority.managementEpoch !== plan.workspaceManagementAuthority.managementEpoch ||
        !owner || owner.managementState !== "active" || owner.ownerAccountId !== session.subject ||
        !Number.isSafeInteger(epoch) || epoch !== plan.capsuleExecutionAuthorityEpoch) return "paused";
    const access = await requireResourceAccess({ operations, store: ctx.store, session,
      workspaceId: plan.workspaceId, capsuleId: plan.capsuleId, action: "update" });
    if (!access.ok || await session.reauthorizeBearer() !== "current" || !current()) return "paused";
    // The existing coordinator verifies the source, epochs, destination and
    // frozen price again at every boundary which could start new work.
    const result = await reconcileRevisionPlan(ctx, plan);
    if (result.status !== 200 || await session.reauthorizeBearer() !== "current") return "unknown";
    const updated = await operations.gitInstallPlans.get(plan.id);
    if (!updated || !isStoredGitRevisionPlan(updated) || updated.id !== plan.id ||
      updated.createdAt !== input.createdAt || updated.requestDigest !== input.requestDigest ||
      updated.actorSubject !== session.subject || updated.capsuleId !== plan.capsuleId ||
      updated.workspaceId !== plan.workspaceId || updated.generation <= plan.generation ||
      updated.operatorRevisionApproval?.prepareInBackground !== true) return "unknown";
    if (updated.phase === "failed" || updated.phase === "reviewable") return "finished";
    return current() && (updated.phase === "syncing_source" || updated.phase === "analyzing_compatibility" ||
      updated.phase === "planning") ? "pending" : "paused";
  } catch {
    return "unknown";
  }
}

async function revisionPreparationStatus(
  ctx: ControlDispatchContext, plan: StoredGitRevisionPlan,
): Promise<InstallPreparationStatus> {
  if (!plan.operatorRevisionApproval?.prepareInBackground || plan.phase === "failed" ||
    plan.phase === "reviewable" ||
    Date.now() >= Date.parse(plan.createdAt) + GIT_INSTALL_PREPARATION_WINDOW_MS +
      GIT_INSTALL_PLAN_RECONCILE_LEASE_MS) return undefined;
  const { session } = ctx;
  if (session.credential !== "session" || session.subject !== plan.actorSubject ||
    session.subject !== plan.createdBy || !session.federatedGrantSid ||
    !session.reauthorizeBearer || session.requireCurrentMembership !== true ||
    !session.installPreparation || session.workspaceId !== undefined || session.appIds !== undefined)
    return "unknown";
  try {
    if (await session.reauthorizeBearer() !== "current") return "unknown";
    const status = await session.installPreparation.status(plan.id);
    if (await session.reauthorizeBearer() !== "current") return "unknown";
    return status === "active" || status === "paused" ? status : "unknown";
  } catch {
    return "unknown";
  }
}

async function reconcileRevisionPlan(
  ctx: ControlDispatchContext,
  observed: StoredGitRevisionPlan,
): Promise<Response> {
  if (observed.phase === "reviewable" || observed.phase === "failed") {
    return revisionPlanJson(observed);
  }
  // Rows written before management-epoch persistence are terminal-read
  // compatible only. Never recapture a newer authority for a nonterminal
  // legacy coordinator, because that would bless stale preparation.
  const expectedWorkspaceManagementAuthority =
    observed.workspaceManagementAuthority;
  if (expectedWorkspaceManagementAuthority === undefined) {
    return errorJson(
      "failed_precondition",
      "Workspace management authority is unavailable for this coordinator record.",
      409,
      ctx.request,
      {},
      { reason: "workspace_management_admission_conflict" },
    );
  }
  // A progress read writes nothing to the plan: the launch is fenced on the
  // exact stored record, and its Run owner already holds the check.
  const check = revisionCompatibilityCheck(observed);
  if (check && !observed.diagnostic &&
    await ctx.operations.followOwnedCompatibilityCheck?.(check, { readOnly: true }) === "running") {
    const current = await ctx.operations.workspaces.captureManagementAuthority(observed.workspaceId);
    if (current.managementState === "active" &&
      current.managementEpoch === expectedWorkspaceManagementAuthority.managementEpoch) {
      await ctx.operations.followOwnedCompatibilityCheck?.(check);
      return await revisionPlanStatusJson(ctx, observed);
    }
  }
  const claimedAt = new Date();
  const claim = await ctx.operations.gitInstallPlans.claimReconcile({
    id: observed.id,
    expectedGeneration: observed.generation,
    leaseToken: `grpl_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    claimedAt: claimedAt.toISOString(),
    leaseExpiresAt: new Date(
      claimedAt.getTime() + GIT_INSTALL_PLAN_RECONCILE_LEASE_MS,
    ).toISOString(),
    expectedWorkspaceManagementAuthority,
  });
  if (claim.status !== "claimed") {
    if (claim.status === "not_found") {
      return errorJson("not_found", "Revision plan not found.", 404);
    }
    return claim.status === "busy"
      ? errorJson(
          "reconcile_in_progress",
          "Another reconciler currently owns this revision plan.",
          409,
          ctx.request,
        )
      : errorJson(
          "reconcile_conflict",
          "The revision plan advanced concurrently; read it and retry explicitly.",
          409,
          ctx.request,
        );
  }
  if (!isStoredGitRevisionPlan(claim.claim.plan)) {
    return errorJson("reconcile_conflict", "Revision identity changed.", 409);
  }
  const acquired = {
    ...claim.claim,
    plan: claim.claim.plan,
  };
  let outcome: RevisionAdvanceOutcome;
  try {
    outcome = {
      plan: await advanceRevisionPlan(acquired.plan, ctx.operations),
      retryable: false,
    };
  } catch (error) {
    // A deterministic refusal ends the coordinator with its own reason;
    // reconciling again would only repeat it. Anything else may have
    // committed before its acknowledgement was lost, so it stays retryable
    // and records which owner error it saw.
    const deterministic = permanentRevisionControllerDiagnostic(error);
    outcome =
      error instanceof PermanentRevisionPlanError
        ? { plan: failedPlan(acquired.plan, error.diagnostic), retryable: false }
        : deterministic
          ? { plan: failedPlan(acquired.plan, deterministic), retryable: false }
        : {
            plan: withDiagnostic(
              acquired.plan,
              retryableDiagnostic(acquired.plan, error),
            ),
            retryable: true,
          };
  }
  const completed = await ctx.operations.gitInstallPlans.completeReconcile({
    id: observed.id,
    expectedGeneration: acquired.plan.generation,
    leaseToken: acquired.leaseToken,
    plan: outcome.plan,
  });
  if (completed.status === "not_found") {
    return errorJson("not_found", "Revision plan not found.", 404);
  }
  if (completed.status === "conflict" || !isStoredGitRevisionPlan(completed.plan)) {
    return errorJson(
      "reconcile_conflict",
      "The revision plan advanced concurrently; read it and retry explicitly.",
      409,
      ctx.request,
    );
  }
  // Hand over only after the plan is stored: the launch compares it exactly.
  const admitted = revisionCompatibilityCheck(completed.plan);
  if (admitted) await ctx.operations.followOwnedCompatibilityCheck?.(admitted);
  return await revisionPlanStatusJson(ctx, completed.plan, outcome.retryable ? 202 : 200);
}

/** The stored identity of this revision's check, once one may be running. */
function revisionCompatibilityCheck(plan: StoredGitRevisionPlan): OwnedCompatibilityCheck | undefined {
  return plan.phase === "analyzing_compatibility" && plan.compatibilityCheckRunId &&
      plan.compatibilityReportId && plan.sourceSnapshotId
    ? { runId: plan.compatibilityCheckRunId, reportId: plan.compatibilityReportId,
        workspaceId: plan.workspaceId, sourceSnapshotId: plan.sourceSnapshotId }
    : undefined;
}

async function revisionPlanStatusJson(
  ctx: ControlDispatchContext, stored: StoredGitRevisionPlan, status = 200,
  preparation?: InstallPreparationStatus,
): Promise<Response> {
  const check = revisionCompatibilityCheck(stored);
  return revisionPlanJson(stored, status, preparation, check !== undefined &&
    await ctx.operations.followOwnedCompatibilityCheck?.(check, { readOnly: true }) !== undefined);
}

function permanentRevisionControllerDiagnostic(
  error: unknown,
): GitInstallPlanDiagnostic | undefined {
  const diagnostic = permanentRevisionControllerOutcome(error);
  return diagnostic ? { ...diagnostic, ...ownerErrorFields(error) } : undefined;
}

function permanentRevisionControllerOutcome(
  error: unknown,
): GitInstallPlanDiagnostic | undefined {
  switch (structuredErrorReason(error)) {
    // An app-owned Source admits a sync only for a current account of that
    // app with an active ownership epoch. Reconciling the same row again can
    // never change who asked for it.
    case "app_access_denied":
      return {
        code: "app_access_denied",
        message:
          "The account that asked for this version change can no longer sync this app's Source.",
      };
    case "source_not_active":
      return {
        code: "source_not_active",
        message: "The app's Source is not active, so its version cannot change.",
      };
    case "source_owned_by_another_app":
      return {
        code: "source_owned_by_another_app",
        message: "This Source belongs to another app.",
      };
    case "invalid_source_revision":
      return {
        code: "invalid_source_revision",
        message: "Takosumi cannot sync the requested Git ref for this app.",
      };
    case "source_sync_identity_conflict":
      return {
        code: "source_sync_identity_conflict",
        message:
          "The deterministic Source sync identity is bound to different revision evidence.",
      };
    case "compatibility_evidence_identity_conflict":
      return {
        code: "compatibility_evidence_identity_conflict",
        message:
          "The deterministic compatibility identity is bound to different revision evidence.",
      };
    case "compatibility_evidence_incomplete":
      return {
        code: "compatibility_evidence_incomplete",
        message:
          "The deterministic compatibility evidence is incomplete and cannot be adopted safely.",
      };
    case "repository_install_ux_snapshot_mismatch":
      return {
        code: "repository_install_ux_snapshot_mismatch",
        message:
          "The initial install review pins a different SourceSnapshot. Apply that Plan before revising.",
      };
    case CAPSULE_UPDATE_HELD_REASON:
      return { code: CAPSULE_UPDATE_HELD_REASON, message: CAPSULE_UPDATE_HELD_MESSAGE };
    case "re_adoption_target_changed":
      return {
        code: "re_adoption_target_changed",
        message: "The saved repository settings no longer match the app's source and state.",
      };
    default:
      break;
  }
  if (!(error instanceof OpenTofuControllerError)) return undefined;
  switch (error.code) {
    // Input the owner rejects as malformed, or a capability this host does
    // not have, is the same on every reconcile.
    case "invalid_argument":
      return {
        code: "revision_request_invalid",
        message: "Takosumi cannot prepare this version change as requested.",
      };
    case "not_implemented":
      return {
        code: "revision_unsupported",
        message: "This Takosumi host cannot prepare version changes.",
      };
    case "connection_not_owned_by_app_owner":
      return {
        code: "connection_not_owned_by_app_owner",
        message: "The Source's Git connection is not owned by the app owner.",
      };
    // Who asked for the change is part of this row; a refusal for that
    // account does not change by reconciling again.
    case "app_access_denied":
    case "app_owner_only":
    case "permission_denied":
      return {
        code: error.code,
        message:
          "The account that asked for this version change is not allowed to complete it.",
      };
    default:
      return undefined;
  }
}

/** Retryable, but never silent: which coordinator step and owner error. */
function retryableDiagnostic(
  plan: StoredGitRevisionPlan,
  error: unknown,
): GitInstallPlanDiagnostic {
  return {
    code: "revision_plan_reconcile_retryable",
    message:
      "Takosumi could not confirm the last coordinator step. Reconcile again to recover canonical state.",
    planCreationStage: revisionPlanCreationStage(plan.phase),
    ...ownerErrorFields(error),
  };
}

/** Bounded owner error classification; never exception prose. */
function ownerErrorFields(
  error: unknown,
): Pick<GitInstallPlanDiagnostic, "controllerCode" | "reason"> {
  if (!(error instanceof OpenTofuControllerError)) return {};
  const reason = structuredErrorReason(error);
  return {
    controllerCode: error.code,
    ...(reason ? { reason } : {}),
  };
}

function revisionPlanCreationStage(
  phase: StoredGitRevisionPlan["phase"],
): NonNullable<GitInstallPlanDiagnostic["planCreationStage"]> {
  if (phase === "syncing_source") return "source";
  if (phase === "planning") return "create";
  return "preparation";
}

interface RevisionAdvanceOutcome {
  readonly plan: StoredGitRevisionPlan;
  readonly retryable: boolean;
}

async function advanceRevisionPlan(
  plan: StoredGitRevisionPlan,
  operations: ControlPlaneOperations,
): Promise<StoredGitRevisionPlan> {
  switch (plan.phase) {
    case "syncing_source":
      return await advanceRevisionSource(plan, operations);
    case "analyzing_compatibility":
      return await analyzeRevisionCompatibility(plan, operations);
    case "planning":
      return await createOrObserveRevisionPlanRun(plan, operations);
    case "compiling_install":
    case "creating_capsule":
    case "awaiting_input":
      throw permanent(
        "revision_phase_invalid",
        "The revision coordinator reached an install-only phase.",
      );
    case "reviewable":
    case "failed":
    case "discarded":
      return plan;
  }
}

async function advanceRevisionSource(
  plan: StoredGitRevisionPlan,
  operations: ControlPlaneOperations,
): Promise<StoredGitRevisionPlan> {
  const identity = await assertRevisionIdentity(plan, operations);
  if (identity.savedReAdoption) {
    return await prepareRevisionCompatibility(plan, identity.savedReAdoption);
  }
  const evidence = await revisionSourceEvidence(plan);
  let sync: SourceSyncRun;
  if (plan.sourceSyncRunId) {
    sync = await operations.getSourceSyncRun(plan.sourceSyncRunId);
  } else {
    // An exact commit the app already runs successfully, from the same ref
    // and subtree, cannot have a newer version: answer without syncing it.
    if (IMMUTABLE_COMMIT.test(plan.revision.targetRef)) {
      const applied = await successfulApplyForTarget(plan, identity, plan.revision.targetRef, operations);
      if (applied) return await alreadyCurrentRevision(plan, identity, applied, operations);
    }
    let existing: SourceSyncRun | undefined;
    try { existing = await operations.getSourceSyncRun(evidence.runId); }
    catch (error) {
      if (!(error instanceof OpenTofuControllerError) || error.code !== "not_found") throw error;
    }
    if (!existing) await assertRevisionCustomerConsentForNewWork(plan, operations);
    sync = existing ?? await createRevisionSourceSync(plan, evidence, identity.installConfig.runnerId, operations);
  }
  assertSourceSyncMatches(sync, plan, identity.source, identity.installConfig.runnerId, evidence);
  if (sync.status === "queued" || sync.status === "running") {
    return progressed(plan, { sourceSyncRunId: sync.id });
  }
  if (sync.status === "failed") {
    return failedPlan(plan, sourceSyncFailure(sync));
  }
  const snapshot = await sourceSnapshotById(
    operations,
    plan.sourceId,
    sync.snapshotId!,
  );
  assertRevisionSnapshotMatches(snapshot, plan, sync);
  // A held version stops here, before any compatibility work.
  if (await operations.isCapsuleUpdateHeld?.(plan.capsuleId, snapshot.resolvedCommit)) {
    throw permanent(CAPSULE_UPDATE_HELD_REASON, CAPSULE_UPDATE_HELD_MESSAGE);
  }
  // A branch or tag that still resolves to the applied commit has nothing
  // newer. A different ref to the same commit is a lane change and is
  // planned like any other version.
  const applied = await successfulApplyForTarget(plan, identity, snapshot.resolvedCommit, operations);
  if (applied) {
    const current = await alreadyCurrentRevision(
      progressed(plan, { sourceSyncRunId: sync.id, sourceSnapshotId: snapshot.id }),
      identity,
      applied,
      operations,
      snapshot,
    );
    if (current.compatibilityReportId || !hasUnadoptedRepositoryModule(identity, snapshot)) return current;
    // An intervening sync can give the same Git commit a new Snapshot ID.
    // Analyze this exact Snapshot before offering its inputs, but do not Plan it.
  }
  return prepareRevisionCompatibility(plan, snapshot, sync.id);
}

async function prepareRevisionCompatibility(
  plan: StoredGitRevisionPlan,
  snapshot: SourceSnapshot,
  sourceSyncRunId?: string,
): Promise<StoredGitRevisionPlan> {
  const compatibility = await revisionCompatibilityEvidence(plan, snapshot);
  return progressed(plan, {
    sourceSyncRunId,
    sourceSnapshotId: snapshot.id,
    compatibilityRequestDigest: compatibility.requestDigest,
    compatibilityCheckRunId: compatibility.runId,
    compatibilityReportId: compatibility.reportId,
    phase: "analyzing_compatibility",
  });
}

async function createRevisionSourceSync(
  plan: StoredGitRevisionPlan,
  evidence: RevisionSourceEvidence,
  runnerProfileId: string | undefined,
  operations: ControlPlaneOperations,
): Promise<SourceSyncRun> {
  try {
    return (
      await operations.createSourceSync(
        plan.sourceId,
        {
          intent: "manual_plan",
          dedupe: true,
          coordinator: {
            ref: plan.revision.targetRef,
            path: plan.source.path,
            runId: evidence.runId,
            snapshotId: evidence.snapshotId,
            coordinatorPlanId: plan.id,
            ...(runnerProfileId ? { runnerProfileId } : {}),
          },
        },
        plan.workspaceManagementAuthority,
        // An app-owned Source syncs only for a current account of its app:
        // the account that asked for this version change, which is also the
        // actor of the Plan it prepares.
        plan.createdBy,
      )
    ).run;
  } catch (error) {
    // While the app's ownership is being transferred its management drains
    // and Source syncs are refused for everyone; a cancelled transfer
    // returns it to active. That refusal is temporary, not a verdict on the
    // account that asked.
    if (
      structuredErrorReason(error) === "app_access_denied" &&
      (await operations.appOwnership?.getOwnership(plan.capsuleId))
        ?.managementState === "draining"
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "The app's management is draining for an ownership transfer.",
        { reason: "app_management_draining" },
      );
    }
    throw error;
  }
}

async function analyzeRevisionCompatibility(
  plan: StoredGitRevisionPlan,
  operations: ControlPlaneOperations,
): Promise<StoredGitRevisionPlan> {
  const identity = await assertRevisionIdentity(plan, operations);
  const snapshot = identity.savedReAdoption ?? await sourceSnapshotById(
    operations,
    plan.sourceId,
    plan.sourceSnapshotId!,
  );
  if (plan.sourceSyncRunId) {
    const sync = await operations.getSourceSyncRun(plan.sourceSyncRunId);
    assertSourceSyncMatches(sync, plan, identity.source, identity.installConfig.runnerId,
      await revisionSourceEvidence(plan));
    assertRevisionSnapshotMatches(snapshot, plan, sync);
  } else if (!identity.savedReAdoption || snapshot.id !== plan.sourceSnapshotId) {
    throw permanent("source_snapshot_scope_mismatch", "The revision has no exact saved SourceSnapshot.");
  }
  const evidence = await revisionCompatibilityEvidence(plan, snapshot);
  if (
    plan.compatibilityRequestDigest !== evidence.requestDigest ||
    plan.compatibilityCheckRunId !== evidence.runId ||
    plan.compatibilityReportId !== evidence.reportId
  ) {
    throw permanent(
      "revision_identity_changed",
      "The pinned compatibility evidence changed after revision preparation.",
    );
  }
  const request: InstallPlanCompatibilityCheckRequest = {
    sourceSnapshotId: snapshot.id,
    capsuleId: plan.capsuleId,
    installPlanIdentity: {
      runId: evidence.runId,
      reportId: evidence.reportId,
      createdBy: evidence.createdBy,
    },
  };
  let existingCheck: Run | undefined;
  try { existingCheck = await operations.getRun(evidence.runId); }
  catch (error) {
    if (!(error instanceof OpenTofuControllerError) || error.code !== "not_found") throw error;
  }
  if (existingCheck?.status === "running") {
    await assertPendingRevisionCompatibilityRun(existingCheck, plan, identity, snapshot, evidence, operations);
    // The original execution still owns its Run lease. A second call would
    // mint a different lease token and could turn an otherwise healthy check
    // into a permanent identity conflict. Leave the coordinator pending.
    return progressed(plan, {});
  }
  if (!existingCheck) await assertRevisionCustomerConsentForNewWork(plan, operations);
  let compatibility: CapsuleCompatibilityReportResponse;
  try {
    compatibility = await operations.createSourceCompatibilityCheck(
      identity.source.id,
      request,
      {
        kind: "captured",
        authority: plan.workspaceManagementAuthority ?? null,
        deferToOwner: true,
      },
    );
  } catch (error) {
    const reason = structuredErrorReason(error);
    if (reason === COMPATIBILITY_CHECK_RUNNING_REASON) return progressed(plan, {});
    if (reason !== "compatibility_evidence_identity_conflict" &&
      reason !== "compatibility_evidence_incomplete") throw error;
    // The first read may have raced an original admission. Re-read its exact
    // deterministic row before classifying this as a permanent conflict.
    let raced: Run | undefined;
    try { raced = await operations.getRun(evidence.runId); }
    catch (readError) {
      if (!(readError instanceof OpenTofuControllerError) || readError.code !== "not_found") throw readError;
    }
    if (raced?.status === "running") {
      await assertPendingRevisionCompatibilityRun(raced, plan, identity, snapshot, evidence, operations);
      return plan;
    }
    if (raced) {
      await assertPendingRevisionCompatibilityRun(raced, plan, identity, snapshot, evidence, operations);
      return plan;
    }
    // A conflict without authoritative readback is uncertain, not proof of a
    // different identity. Keep the same coordinator and do not mint another.
    throw new Error("Revision compatibility evidence could not be read back.");
  }
  assertRevisionCompatibilityMatches({
    compatibility,
    plan,
    snapshot,
    modulePath: identity.modulePath,
    evidence,
  });
  // An interrupted check stores a closed report. That is no verdict on the version.
  if (compatibility.run?.status === "failed") {
    return failedPlan(plan, {
      code: "revision_compatibility_check_failed",
      message: "The compatibility check of this version stopped before it finished.",
    });
  }
  if (hasUnadoptedRepositoryModule(identity, snapshot) &&
    await successfulApplyForTarget(plan, identity, snapshot.resolvedCommit, operations)) {
    return failedPlan(
      compatibility.report.level === "ready" ? plan : { ...plan, compatibilityReportId: undefined },
      ALREADY_CURRENT,
    );
  }
  const compatibilityPolicy = evaluateCompatibilityReportAgainstPolicy(
    compatibility.report,
    identity.installConfig.policy,
  );
  if (!compatibilityPolicy.runnable) {
    return failedPlan(plan, {
      code: "revision_compatibility_not_runnable",
      message:
        "The target revision is not runnable under this Capsule's compatibility policy.",
    });
  }
  // Do not spend a Plan execution discovering that a new protected input
  // cannot yet be delivered. Keep the exact reviewed revision for owner input.
  const manifest = snapshot.repositoryManifest;
  const manifestPath = declaredRepositoryManifestModulePath(snapshot, identity.modulePath);
  const currentSecrets = identity.installConfig.moduleSecretNames;
  if (manifest?.status === "present" && manifestPath) {
    const entries = manifest.document.install.modules[manifestPath]!.inputs;
    if (currentSecrets?.length || entries.some((entry) => entry.required && entry.secret)) {
      const targetSecrets = repositoryModuleSecretNames(
        remapRepositoryManifestModule(manifest.document, manifestPath, identity.modulePath),
        compatibility.report,
        identity.modulePath,
      );
      if (!targetSecrets?.length || (currentSecrets && (targetSecrets.length !== currentSecrets.length ||
        targetSecrets.some((name, index) => name !== currentSecrets[index])))) {
        return failedPlan(plan, {
          code: "revision_protected_input_changed",
          message: "The new version changes the protected input contract. Keep the running version until the configuration is reviewed.",
        });
      }
      if (!currentSecrets || await operations.capsules.canReuseModuleSecretForOwner?.(
        plan.capsuleId, plan.createdBy,
      ) !== true) {
        return failedPlan(plan, {
          code: "revision_protected_input_required",
          message: "The app owner must enter the protected settings required by this version.",
        });
      }
    }
  } else if (currentSecrets?.length) {
    return failedPlan(plan, {
      code: "revision_protected_input_changed",
      message: "The new version no longer declares the protected inputs for this app.",
    });
  }
  return progressed(plan, { phase: "planning" });
}

function assertRevisionCompatibilityRunScope(
  run: Run,
  plan: StoredGitRevisionPlan,
  snapshot: SourceSnapshot,
  evidence: RevisionCompatibilityEvidence,
): void {
  if (run.id !== evidence.runId || run.workspaceId !== plan.workspaceId ||
    run.sourceId !== plan.sourceId || run.capsuleId !== plan.capsuleId ||
    run.type !== "compatibility_check" || run.sourceSnapshotId !== snapshot.id ||
    run.createdBy !== evidence.createdBy ||
    (run.compatibilityReportId !== undefined && run.compatibilityReportId !== evidence.reportId)) {
    throw permanent("compatibility_evidence_identity_conflict",
      "The deterministic compatibility evidence is bound to a different revision.");
  }
}

async function assertPendingRevisionCompatibilityRun(
  run: Run,
  plan: StoredGitRevisionPlan,
  identity: RevisionIdentity,
  snapshot: SourceSnapshot,
  evidence: RevisionCompatibilityEvidence,
  operations: ControlPlaneOperations,
): Promise<void> {
  assertRevisionCompatibilityRunScope(run, plan, snapshot, evidence);
  const runnerProfileId = identity.installConfig.runnerId;
  if (run.runnerProfileId !== runnerProfileId ||
    (runnerProfileId === undefined &&
      (run.actorAccountId !== undefined || run.ownerCapsuleId !== undefined ||
        run.ownershipEpoch !== undefined || run.appManagementEpoch !== undefined)) ||
    (runnerProfileId !== undefined &&
      (run.ownerCapsuleId !== plan.capsuleId ||
        run.sourceArchiveRef !== snapshot.archiveRef ||
        run.modulePath === undefined ||
        normalizeCompatibilityReportModulePath(run.modulePath) !== identity.modulePath ||
        run.installPlanId !== undefined)) ||
    (runnerProfileId === undefined && run.modulePath !== undefined &&
      normalizeCompatibilityReportModulePath(run.modulePath) !== identity.modulePath)) {
    throw permanent("compatibility_evidence_identity_conflict",
      "The running compatibility execution is bound to a different revision.");
  }
  if (runnerProfileId !== undefined) {
    const owner = await operations.appOwnership?.getOwnership(plan.capsuleId);
    if (!owner || owner.managementState !== "active" ||
      owner.ownerAccountId !== plan.createdBy || run.actorAccountId !== owner.ownerAccountId ||
      run.ownershipEpoch !== owner.ownershipEpoch ||
      run.appManagementEpoch !== owner.managementEpoch) {
      throw permanent("compatibility_evidence_identity_conflict",
        "The running compatibility execution authority changed.");
    }
  }
}

async function createOrObserveRevisionPlanRun(
  plan: StoredGitRevisionPlan,
  operations: ControlPlaneOperations,
): Promise<StoredGitRevisionPlan> {
  await assertRevisionIdentity(plan, operations);
  const exactRunId = plan.planRunId ?? deterministicPlanRunId(plan.id);
  let run: Run | undefined;
  try {
    run = await operations.getRun(exactRunId);
  } catch (error) {
    if (!(error instanceof OpenTofuControllerError) || error.code !== "not_found") {
      throw error;
    }
  }
  const observedExistingRun = run !== undefined;
  if (!run) {
    await assertRevisionCustomerConsentForNewWork(plan, operations);
    const created = await operations.createCapsulePlan(plan.capsuleId, {
      sourceSnapshotId: plan.sourceSnapshotId,
      compatibilityReportId: plan.compatibilityReportId,
      planRunId: exactRunId,
      expectedWorkspaceManagementAuthority:
        plan.workspaceManagementAuthority,
      actor: plan.createdBy,
      origin: { kind: "revision", ref: plan.revision.targetRef, coordinatorPlanId: plan.id },
    });
    run = await operations.getRun(created.planRun.id);
  }
  // The canonical plan operation reads Capsule/Source/InstallConfig again.
  // Re-read our immutable scope after that mutation so a concurrent edit can
  // never be published by this coordinator as reviewable evidence.
  await assertRevisionIdentity(plan, operations);
  assertRevisionRunMatches(run, plan, exactRunId, observedExistingRun);
  if (
    run.status === "failed" ||
    run.status === "cancelled" ||
    run.status === "expired"
  ) {
    return failedPlan(progressed(plan, { planRunId: run.id }), {
      code: "plan_run_failed",
      message: "The canonical revision Plan Run did not become reviewable.",
    });
  }
  if (run.status === "succeeded" || run.status === "waiting_approval") {
    return progressed(plan, {
      planRunId: run.id,
      phase: "reviewable",
      completedAt: new Date().toISOString(),
    });
  }
  return progressed(plan, { planRunId: run.id });
}

interface RevisionIdentity {
  readonly capsule: Capsule;
  readonly source: Source;
  readonly installConfig: InstallConfig;
  readonly modulePath: string;
  /** The Source revision of the applied state, when the Capsule has one. */
  readonly adopted?: CapsuleAdoptedSourceRevision;
  readonly savedReAdoption?: SourceSnapshot;
}

function hasUnadoptedRepositoryModule(identity: RevisionIdentity, snapshot: SourceSnapshot): boolean {
  return identity.installConfig.installExperience?.repositoryInstallUx?.status !== "accepted" &&
    Boolean(declaredRepositoryManifestModulePath(snapshot, identity.modulePath));
}

async function assertRevisionIdentity(
  plan: StoredGitRevisionPlan,
  operations: ControlPlaneOperations,
): Promise<RevisionIdentity> {
  let capsule: Capsule;
  let source: Source;
  let installConfig: InstallConfig;
  let adoptedSourceRevision: CapsuleAdoptedSourceRevision | undefined;
  try {
    capsule = await operations.capsules.getCapsule(plan.capsuleId);
    source = (await operations.getSource(plan.sourceId)).source;
    installConfig = await operations.capsules.getInstallConfig(
      plan.installConfigId,
    );
    adoptedSourceRevision =
      await operations.getCapsuleAdoptedSourceRevision(capsule.id);
  } catch (error) {
    if (error instanceof OpenTofuControllerError && error.code === "not_found") {
      throw permanent(
        "revision_identity_changed",
        "The pinned Capsule, Source, or InstallConfig is no longer available.",
      );
    }
    if (
      error instanceof OpenTofuControllerError &&
      error.code === "failed_precondition"
    ) {
      throw permanent(
        "revision_identity_changed",
        "The Capsule's adopted SourceSnapshot lineage is no longer valid.",
      );
    }
    throw error;
  }
  const configDigest = await stableJsonDigest(installConfig);
  const capsuleExecutionAuthorityEpoch =
    await operations.capsules.getCapsuleExecutionAuthorityEpoch(capsule.id);
  const modulePath = normalizeCompatibilityReportModulePath(
    installConfig.modulePath,
  );
  const base = plan.revision.base;
  if (
    !base.capsuleStateVersionId &&
    !capsule.currentStateVersionId &&
    installConfig.installExperience?.repositoryInstallUx?.status === "accepted"
  ) {
    throw permanent(
      "revision_requires_applied_state",
      "Review and apply the initial Capsule Plan before revising its Git ref.",
    );
  }
  if (
    capsule.id !== plan.capsuleId ||
    capsule.workspaceId !== plan.workspaceId ||
    capsule.sourceId !== plan.sourceId ||
    capsule.installConfigId !== plan.installConfigId ||
    capsule.name !== plan.capsule.name ||
    capsule.environment !== plan.capsule.environment ||
    capsule.status === "destroyed" ||
    capsule.currentStateGeneration !== base.capsuleStateGeneration ||
    (plan.capsuleExecutionAuthorityEpoch !== undefined &&
      capsuleExecutionAuthorityEpoch !==
        plan.capsuleExecutionAuthorityEpoch) ||
    (capsule.currentStateVersionId ?? undefined) !==
      (base.capsuleStateVersionId ?? undefined) ||
    source.id !== plan.sourceId ||
    source.workspaceId !== plan.workspaceId ||
    source.status !== "active" ||
    source.name !== plan.source.name ||
    normalizeInstallConfigSourceUrl(source.url) !== plan.source.url ||
    (adoptedSourceRevision?.path ?? source.defaultPath) !== plan.source.path ||
    (source.authConnectionId ?? undefined) !==
      (base.sourceAuthConnectionId ?? undefined) ||
    (source.authConnectionId ?? undefined) !==
      (plan.source.authConnectionId ?? undefined) ||
    installConfig.id !== base.installConfigId ||
    configDigest !== base.installConfigDigest ||
    plan.installConfigBaseId !== installConfig.id ||
    plan.installConfigBaseDigest !== configDigest ||
    plan.installModulePath !== modulePath ||
    (installConfig.workspaceId !== undefined &&
      installConfig.workspaceId !== plan.workspaceId)
  ) {
    throw permanent(
      "revision_identity_changed",
      "The pinned Capsule, Source, state generation, or InstallConfig changed before planning.",
    );
  }
  const savedReAdoption = await readPendingRepositoryReAdoption(
    operations, capsule, installConfig, source, capsuleExecutionAuthorityEpoch,
  );
  if (savedReAdoption &&
    (!sameGitName(savedReAdoption.ref, plan.revision.targetRef) ||
      savedReAdoption.path !== plan.source.path ||
      (plan.sourceSnapshotId !== undefined && savedReAdoption.id !== plan.sourceSnapshotId))) {
    throw permanent(
      "re_adoption_target_changed",
      "The saved settings review requires the repository snapshot they were adopted from.",
    );
  }
  return {
    capsule,
    source,
    installConfig,
    modulePath,
    ...(adoptedSourceRevision ? { adopted: adoptedSourceRevision } : {}),
    ...(savedReAdoption ? { savedReAdoption } : {}),
  };
}

/**
 * Find the successful Apply of the exact target on a Capsule
 * that is not in error. A provider failure can persist state (the current
 * StateVersion advances while the Capsule is `error`), and a restored or
 * recovered state has no successful Apply of its own; retrying either must
 * plan again rather than report that nothing changed. An explicit re-adoption
 * also needs a Plan while the app still runs the state it had at re-adoption.
 */
async function successfulApplyForTarget(
  plan: StoredGitRevisionPlan,
  identity: RevisionIdentity,
  resolvedCommit: string,
  operations: ControlPlaneOperations,
): Promise<Run | undefined> {
  const { capsule } = identity;
  if (
    !isAdoptedRevision(plan, identity.adopted, resolvedCommit) ||
    capsule.status === "error" ||
    !capsule.currentStateVersionId
  ) {
    return undefined;
  }
  const reAdoption = identity.installConfig.internal?.reAdoption;
  if (
    reAdoption?.capsuleId === capsule.id &&
    reAdoption.previousStateVersionId === capsule.currentStateVersionId &&
    reAdoption.previousStateGeneration === capsule.currentStateGeneration
  ) {
    return undefined;
  }
  if (await readPendingRepositoryReAdoptionReceipt(operations, capsule, identity.installConfig)) {
    return undefined;
  }
  const { stateVersion } = await operations.getStateVersion(
    capsule.currentStateVersionId,
  );
  if (
    stateVersion.id !== capsule.currentStateVersionId ||
    stateVersion.capsuleId !== capsule.id
  ) {
    return undefined;
  }
  let run: Run;
  try {
    run = await operations.getRun(stateVersion.createdByRunId);
  } catch (error) {
    if (error instanceof OpenTofuControllerError && error.code === "not_found") {
      return undefined;
    }
    throw error;
  }
  return run.id === stateVersion.createdByRunId &&
      run.capsuleId === capsule.id &&
      run.type === "apply" &&
      run.status === "succeeded"
    ? run : undefined;
}

/** A legacy configuration can have unadopted repository inputs on the version it already runs. */
async function alreadyCurrentRevision(
  plan: StoredGitRevisionPlan,
  identity: RevisionIdentity,
  applied: Run,
  operations: ControlPlaneOperations,
  syncedSnapshot?: SourceSnapshot,
): Promise<StoredGitRevisionPlan> {
  const { adopted, installConfig, modulePath } = identity;
  const snapshotId = applied.sourceSnapshotId;
  const reportId = applied.compatibilityReportId;
  const current = failedPlan(plan, ALREADY_CURRENT);
  if (!adopted || !snapshotId || !reportId || applied.workspaceId !== plan.workspaceId ||
    adopted.sourceSnapshotId !== snapshotId ||
    (syncedSnapshot && syncedSnapshot.id !== snapshotId) ||
    installConfig.installExperience?.repositoryInstallUx?.status === "accepted") return current;

  // Retain only matching read-only evidence from the current Apply. Review
  // and adoption still require the ordinary context and mutation guards.
  try {
    const snapshot = syncedSnapshot ?? await operations.getSourceSnapshot(snapshotId);
    if (snapshot.id !== snapshotId || snapshot.workspaceId !== plan.workspaceId ||
      snapshot.sourceId !== plan.sourceId || snapshot.origin !== "git" ||
      normalizeInstallConfigSourceUrl(snapshot.url) !== plan.source.url ||
      snapshot.path !== plan.source.path || !sameGitName(snapshot.ref, plan.revision.targetRef) ||
      !sameGitName(snapshot.resolvedCommit, adopted.resolvedCommit) ||
      !hasUnadoptedRepositoryModule(identity, snapshot)) return current;

    const { report } = await operations.getCompatibilityReport(reportId);
    if (report.id !== reportId || report.sourceId !== plan.sourceId || report.sourceSnapshotId !== snapshot.id ||
      (report.capsuleId !== undefined && report.capsuleId !== plan.capsuleId) ||
      normalizeCompatibilityReportModulePath(report.modulePath) !== modulePath || report.level !== "ready") {
      return current;
    }
    return { ...current, sourceSnapshotId: snapshot.id, compatibilityReportId: report.id };
  } catch (error) {
    if (error instanceof OpenTofuControllerError && error.code === "not_found") return current;
    throw error;
  }
}

/**
 * Whether the target is exactly the applied Source revision: the same Git
 * ref (not merely the same commit), the same subtree, and the same commit.
 */
function isAdoptedRevision(
  plan: StoredGitRevisionPlan,
  adopted: CapsuleAdoptedSourceRevision | undefined,
  resolvedCommit: string | undefined,
): boolean {
  return (
    adopted !== undefined &&
    resolvedCommit !== undefined &&
    sameGitName(adopted.ref, plan.revision.targetRef) &&
    adopted.path === plan.source.path &&
    sameGitName(adopted.resolvedCommit, resolvedCommit)
  );
}

function assertSourceSyncMatches(
  sync: SourceSyncRun,
  plan: StoredGitRevisionPlan,
  source: Source,
  runnerProfileId: string | undefined,
  evidence: RevisionSourceEvidence,
): void {
  if (
    sync.id !== evidence.runId ||
    (sync.requestedSnapshotId ?? sync.snapshotId) !== evidence.snapshotId ||
    sync.workspaceId !== plan.workspaceId ||
    sync.sourceId !== plan.sourceId ||
    (plan.customerPreparationConsent !== undefined && sync.coordinatorPlanId !== plan.id) ||
    sync.url !== source.url ||
    sync.ref !== plan.revision.targetRef ||
    sync.path !== plan.source.path ||
    sync.intent !== "manual_plan" ||
    (runnerProfileId !== undefined && sync.runnerProfileId !== runnerProfileId &&
      (sync.runnerProfileId !== undefined || sync.status === "queued" || sync.status === "running"))
  ) {
    throw permanent(
      "source_sync_identity_conflict",
      "The deterministic Source sync identity is bound to different revision evidence.",
    );
  }
}

function assertRevisionSnapshotMatches(
  snapshot: SourceSnapshot,
  plan: StoredGitRevisionPlan,
  sync: SourceSyncRun,
): void {
  if (
    snapshot.id !== plan.sourceSnapshotId &&
    plan.sourceSnapshotId !== undefined
  ) {
    throw permanent(
      "source_snapshot_scope_mismatch",
      "The Source snapshot identity changed after it was pinned.",
    );
  }
  if (
    snapshot.workspaceId !== plan.workspaceId ||
    snapshot.sourceId !== plan.sourceId ||
    snapshot.sourceId !== sync.sourceId ||
    sync.status !== "succeeded" ||
    snapshot.id !== sync.snapshotId ||
    snapshot.resolvedCommit !== sync.resolvedCommit ||
    snapshot.archiveDigest !== sync.archiveDigest ||
    snapshot.archiveSizeBytes !== sync.archiveSizeBytes ||
    normalizeInstallConfigSourceUrl(snapshot.url) !== plan.source.url ||
    snapshot.ref !== plan.revision.targetRef ||
    snapshot.path !== plan.source.path
  ) {
    throw permanent(
      "source_snapshot_scope_mismatch",
      "The Source snapshot does not match the immutable revision intent.",
    );
  }
}

function assertRevisionCompatibilityMatches(input: {
  readonly compatibility: CapsuleCompatibilityReportResponse;
  readonly plan: StoredGitRevisionPlan;
  readonly snapshot: SourceSnapshot;
  readonly modulePath: string;
  readonly evidence: RevisionCompatibilityEvidence;
}): void {
  const { report, run } = input.compatibility;
  if (
    report.id !== input.evidence.reportId ||
    report.sourceId !== input.plan.sourceId ||
    report.capsuleId !== input.plan.capsuleId ||
    report.sourceSnapshotId !== input.snapshot.id ||
    normalizeCompatibilityReportModulePath(report.modulePath) !==
      input.modulePath ||
    !run ||
    run.id !== input.evidence.runId ||
    run.workspaceId !== input.plan.workspaceId ||
    run.sourceId !== input.plan.sourceId ||
    run.capsuleId !== input.plan.capsuleId ||
    run.sourceSnapshotId !== input.snapshot.id ||
    run.type !== "compatibility_check" ||
    run.createdBy !== input.evidence.createdBy ||
    run.compatibilityReportId !== report.id ||
    (run.status !== "succeeded" && run.status !== "failed")
  ) {
    throw permanent(
      "compatibility_evidence_identity_conflict",
      "The deterministic compatibility evidence is bound to a different revision.",
    );
  }
}

function assertRevisionRunMatches(
  run: Run,
  plan: StoredGitRevisionPlan,
  exactRunId: string,
  observedExistingRun: boolean,
): void {
  // Before account actors were retained, this coordinator used its exact id
  // as the Plan actor. Resume only an already-existing matching Run; new
  // Plans still have to retain the account that requested this revision.
  const actorMatches = run.createdBy === plan.createdBy ||
    (observedExistingRun && run.createdBy === `git-revision-plan:${plan.id}`);
  if (
    run.id !== exactRunId ||
    run.workspaceId !== plan.workspaceId ||
    run.capsuleId !== plan.capsuleId ||
    run.sourceSnapshotId !== plan.sourceSnapshotId ||
    run.compatibilityReportId !== plan.compatibilityReportId ||
    run.baseStateGeneration !== plan.revision.base.capsuleStateGeneration ||
    run.type !== "plan" ||
    (plan.customerPreparationConsent !== undefined &&
      (run.origin?.kind !== "revision" || run.origin.coordinatorPlanId !== plan.id)) ||
    !actorMatches
  ) {
    throw permanent(
      "plan_run_identity_conflict",
      "The deterministic Plan Run identity is bound to different revision evidence.",
    );
  }
}

async function sourceSnapshotById(
  operations: ControlPlaneOperations,
  sourceId: string,
  snapshotId: string,
): Promise<SourceSnapshot> {
  try {
    const snapshot = await operations.getSourceSnapshot(snapshotId);
    if (snapshot.sourceId !== sourceId) {
      throw permanent(
        "source_snapshot_scope_mismatch",
        "The canonical Source snapshot belongs to a different Source.",
      );
    }
    return snapshot;
  } catch (error) {
    if (error instanceof PermanentRevisionPlanError) throw error;
    if (error instanceof OpenTofuControllerError && error.code === "not_found") {
      throw permanent(
        "source_snapshot_not_found",
        "The canonical revision Source snapshot is unavailable.",
      );
    }
    throw error;
  }
}

function parseCreateRevisionRequest(
  body: Record<string, unknown>,
): CreateGitRevisionPlanRequest | undefined {
  if (Object.keys(body).some((key) => key !== "ref" && key !== "customerExecutionConsent" &&
      key !== "operatorRevisionReview" && key !== "prepareInBackground") ||
    ("prepareInBackground" in body && (body.prepareInBackground !== true ||
      !body.operatorRevisionReview || body.customerExecutionConsent !== undefined)) ||
    !("ref" in body)) return undefined;
  const ref = safeGitRef(body.ref);
  const customerExecutionConsent = body.customerExecutionConsent === undefined
    ? undefined : parseCustomerExecutionConsent(body.customerExecutionConsent);
  const operatorRevisionReview = body.operatorRevisionReview === undefined
    ? undefined : parseOperatorRevisionReview(body.operatorRevisionReview);
  return ref && (body.customerExecutionConsent === undefined || customerExecutionConsent) &&
      (body.operatorRevisionReview === undefined || operatorRevisionReview)
    ? { ref, ...(customerExecutionConsent ? { customerExecutionConsent } : {}),
      ...(operatorRevisionReview ? { operatorRevisionReview } : {}),
      ...(body.prepareInBackground ? { prepareInBackground: true as const } : {}) } : undefined;
}

function parseOperatorRevisionReview(value: unknown): GitRevisionOperatorReviewAcknowledgment | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !["runnerProfileId", "capsuleId", "payer", "priceReviewId", "acknowledged"].includes(key)) ||
    typeof fields.runnerProfileId !== "string" || !fields.runnerProfileId ||
    typeof fields.capsuleId !== "string" || !fields.capsuleId ||
    fields.payer !== "operator" || fields.acknowledged !== true ||
    typeof fields.priceReviewId !== "string" || !PRICE_REVIEW_ID.test(fields.priceReviewId)) return undefined;
  return fields as unknown as GitRevisionOperatorReviewAcknowledgment;
}

function safeGitRef(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() !== value) return undefined;
  if (
    value.length < 1 ||
    new TextEncoder().encode(value).byteLength > 256 ||
    /[\u0000-\u0020\u007f~^:?*\[\\]/u.test(value) ||
    value === "@" ||
    value === "." ||
    value === ".." ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.includes("//") ||
    value.includes("..") ||
    value.includes("@{") ||
    value.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))
  ) {
    return undefined;
  }
  return value;
}

function isStoredGitRevisionPlan(
  plan: StoredGitInstallPlan,
): plan is StoredGitRevisionPlan {
  return Boolean(
    plan.operation === "revision" &&
      plan.revision &&
      plan.sourceId &&
      plan.capsuleId &&
      plan.installConfigId,
  );
}

function progressed(
  plan: StoredGitRevisionPlan,
  patch: Partial<StoredGitRevisionPlan>,
): StoredGitRevisionPlan {
  return {
    ...plan,
    ...patch,
    diagnostic: undefined,
    updatedAt: new Date().toISOString(),
  };
}

function withDiagnostic(
  plan: StoredGitRevisionPlan,
  diagnostic: GitInstallPlanDiagnostic,
): StoredGitRevisionPlan {
  return {
    ...plan,
    diagnostic: boundedDiagnostic(diagnostic),
    updatedAt: new Date().toISOString(),
  };
}

function failedPlan(
  plan: StoredGitRevisionPlan,
  diagnostic: GitInstallPlanDiagnostic,
): StoredGitRevisionPlan {
  const now = new Date().toISOString();
  return {
    ...plan,
    phase: "failed",
    diagnostic: boundedDiagnostic(diagnostic),
    updatedAt: now,
    completedAt: now,
  };
}

function boundedDiagnostic(
  diagnostic: GitInstallPlanDiagnostic,
): GitInstallPlanDiagnostic {
  const code = /^[A-Za-z][A-Za-z0-9._:-]{0,63}$/u.test(diagnostic.code)
    ? diagnostic.code
    : "revision_plan_failed";
  const message = diagnostic.message
    .replace(/[\r\n\0]/gu, " ")
    .slice(0, MAX_DIAGNOSTIC_MESSAGE);
  const controllerCode = boundedDiagnosticToken(
    diagnostic.controllerCode,
    MAX_DIAGNOSTIC_CODE,
  );
  const reason = boundedDiagnosticToken(diagnostic.reason, MAX_DIAGNOSTIC_REASON);
  return {
    code: code.slice(0, MAX_DIAGNOSTIC_CODE),
    message: message || "Takosumi could not safely advance this revision plan.",
    ...(diagnostic.planCreationStage === "source" ||
    diagnostic.planCreationStage === "preparation" ||
    diagnostic.planCreationStage === "create"
      ? { planCreationStage: diagnostic.planCreationStage }
      : {}),
    ...(controllerCode ? { controllerCode } : {}),
    ...(reason ? { reason } : {}),
  };
}

function boundedDiagnosticToken(
  value: string | undefined,
  maxLength: number,
): string | undefined {
  if (!value || value.length > maxLength || !DIAGNOSTIC_TOKEN.test(value)) {
    return undefined;
  }
  return value;
}

class PermanentRevisionPlanError extends Error {
  readonly diagnostic: GitInstallPlanDiagnostic;

  constructor(diagnostic: GitInstallPlanDiagnostic) {
    super(diagnostic.code);
    this.name = "PermanentRevisionPlanError";
    this.diagnostic = boundedDiagnostic(diagnostic);
  }
}

function permanent(code: string, message: string): PermanentRevisionPlanError {
  return new PermanentRevisionPlanError({ code, message });
}

function revisionPlanJson(
  stored: StoredGitRevisionPlan,
  status = 200,
  backgroundPreparation?: InstallPreparationStatus,
  compatibilityCheckStarted = false,
): Response {
  const publicPlan = publicGitInstallPlan(stored);
  if (!isPublicGitRevisionPlan(publicPlan)) {
    throw new TypeError("invalid Git revision plan projection");
  }
  return json({ ...revisionPlanResponse(publicPlan),
    ...(compatibilityCheckStarted ? { compatibilityCheckStarted: true as const } : {}),
    ...(backgroundPreparation ? { backgroundPreparation } : {}) }, status, {
    "cache-control": "no-store",
  });
}

function isPublicGitRevisionPlan(
  plan: ReturnType<typeof publicGitInstallPlan>,
): plan is GitRevisionPlan {
  return Boolean(
    plan.operation === "revision" &&
      plan.revision &&
      plan.sourceId &&
      plan.capsuleId &&
      plan.installConfigId,
  );
}

function revisionPlanResponse(plan: GitRevisionPlan): GitRevisionPlanResponse {
  const self = `/api/v1/revision-plans/${encodeURIComponent(plan.id)}`;
  const terminal = plan.phase === "reviewable" || plan.phase === "failed";
  return {
    revisionPlan: plan,
    nextAction:
      plan.phase === "reviewable"
        ? "review_run"
        : plan.phase === "failed"
          ? "none"
          : "reconcile",
    links: {
      self,
      ...(!terminal ? { reconcile: `${self}/reconcile` } : {}),
      ...(plan.planRunId
        ? { run: `/api/v1/runs/${encodeURIComponent(plan.planRunId)}` }
        : {}),
    },
  };
}

function revisionPlanId(): string {
  return `grp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
