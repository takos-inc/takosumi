import type {
  CreateGitInstallAttemptRequest,
  CreateGitInstallPlanRequest,
  GitInstallPlan,
  GitInstallPlanDiagnostic,
  GitInstallExecutionReviewAcknowledgment,
  GitInstallCustomerExecutionConsent,
  GitInstallPlanApplyReview,
  GitInstallPlanApplyReviewAcknowledgment,
  GitInstallPlanInvalidation,
  GitInstallPlanInterfaceLinkRequest,
  GitInstallPlanInterfaceRequirement,
  GitInstallPlanProviderBindingRequest,
  GitInstallPlanResponse,
  GitInstallPlanSourceRequest,
  JsonValue,
  ListOpenGitInstallPlansResponse,
  OperatorInstallExecutionReview,
  PatchGitInstallPlanRequest,
} from "takosumi-contract";
import {
  normalizeInstallConfigSourceUrl,
  type Capsule,
  type InstallConfig,
} from "takosumi-contract/install-configs";
import type { ProviderBindings } from "takosumi-contract/connections";
import { resolveCapsuleInterfaceBlueprintInstallingPrincipal } from "takosumi-contract/interfaces";
import {
  isOpenTofuBuiltinProviderSource,
  isOpenTofuIdentifier,
  normalizeProviderSourceAddress,
} from "takosumi-contract/provider-env-rules";
import {
  normalizeCompatibilityReportModulePath,
  rootVariableRequiresProtection,
  type CapsuleRootModuleVariableDeclaration,
  type CapsuleCompatibilityReportResponse,
  type CapsuleResourceSummary,
} from "takosumi-contract/capsules";
import type { Run } from "takosumi-contract/runs";
import type {
  RepositoryModuleRootProviderRequirement,
  Source,
  SourceSnapshot,
  SourceSyncRun,
} from "takosumi-contract/sources";
import { decodeCursor, encodeCursor } from "takosumi-contract/pagination";
import { isSecretKey } from "takosumi-contract/redaction";

import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import { repositoryModuleSecretNames } from "../../../../core/domains/capsules/repository_install_ux_compiler.ts";
import {
  deterministicPlanRunId,
  installSourceSyncEvidence,
} from "../../../../core/domains/install-plans/source-reservation.ts";
import { InterfaceServiceError } from "../../../../core/domains/interfaces/service.ts";
import {
  OpenTofuControllerError,
  AUTO_SYNC_DISABLED_REASON,
  structuredErrorReason,
} from "../../../../core/domains/deploy-control/errors.ts";
import {
  WorkspaceManagementAdmissionConflictError,
  validInstallerMcpReview,
  type WorkspaceManagementAuthority,
} from "../../../../core/domains/deploy-control/store.ts";
import {
  GIT_INSTALL_ATTEMPT_IDLE_TTL_MS,
  GIT_INSTALL_ATTEMPT_LIST_LIMIT,
  GIT_INSTALL_PLAN_RECONCILE_LEASE_MS,
  GIT_INSTALL_PREPARATION_WINDOW_MS,
  isReconcileableGitInstallPlanPhase,
  initialInstallRunScope,
  matchesCustomerInstallPreference,
  publicGitInstallPlan,
  type GitInstallAttemptFacts,
  type ReviewedInitialCreation,
  type StoredGitInstallPlan,
} from "../../../../core/domains/install-plans/store.ts";
import {
  capsuleHasAppliedState,
  discardGitInstallPlan,
  getCapsuleIfPresent,
  nonAttemptPlanIsDiscardable,
  retireDiscardedPlanSource,
  type GitInstallPlanDiscardFailure,
} from "../../../../core/domains/install-plans/discard.ts";
import { boundedDiagnostic } from "../../../../core/domains/install-plans/diagnostics.ts";
import { isSourceSyncGuidanceReason, sourceSyncPublicErrorMessage, type SourceSyncGuidanceReason } from "../../../../core/domains/sources/source_sync_diagnostics.ts";
import {
  attemptCanExpire,
  attemptInputFacts,
  attemptIsExpired,
  bindingMatchesRequirement,
  checkAttemptVariables,
  committedAttemptReviewSummary,
  connectionRequirements,
  connectionsReady,
  deterministicInitialCapsuleId,
  deterministicInstallSourceId,
  effectiveProviderBindings,
  effectiveInterfaceLinks,
  interfaceRequirements,
  duplicateSelectedInterface,
  interfacesReady,
  moduleCandidates,
  nameProposal,
  userActionFor,
} from "./install-attempt-facts.ts";
import { evaluateSourceUrl } from "../../../../core/domains/sources/url-policy.ts";
import {
  COMPATIBILITY_CHECK_RUNNING_REASON,
  type InstallPlanCompatibilityCheckRequest,
  type OwnedCompatibilityCheck,
} from "../../../../core/domains/sources/mod.ts";
import type { ControlPlaneOperations } from "../control-operations.ts";
import { personalResourceNamespace } from "./personal-resources.ts";
import { bearerWorkspaceAllows } from "../account-session.ts";
import { defaultProjectId } from "../../../../core/domains/projects/mod.ts";
import {
  errorJson,
  json,
  methodNotAllowed,
  readBoundedRequestText,
  readJsonObject,
  stringValue,
} from "../http-helpers.ts";
import {
  installConfigStoreValue,
  jsonRecordValue,
  modulePathValue,
  outputAllowlistValue,
  sourceBuildValue,
} from "./parse.ts";
import {
  genericOpenTofuVariableContractDigest,
  genericOpenTofuVariableDeclarationsAreCanonical as declarationsAreCanonical,
} from "./generic-opentofu-variable-contract.ts";
import { parseInterfaceBlueprintsValue } from "./interface-blueprints.ts";
import {
  declaredRepositoryManifestModulePath,
  remapRepositoryManifestModule,
  previewRepoOwnedInstallConfig,
  resolveRepoOwnedInstallModulePath,
} from "./repo-owned-install-config.ts";
import { ensureAutoConnectedTakoformPresets } from "./connections.ts";
import {
  currentCustomerRunnerAdmission,
  customerConsentMatches,
  CustomerRunnerAdmissionUnavailable,
  parseCustomerExecutionConsent,
} from "./customer-runner-consent.ts";
import {
  resolveStoreBaseInstallConfig,
} from "./sources.ts";
import {
  controllerErrorCode,
  installedAppTokenDelegates,
  isInstalledAppToken,
  requireWorkspaceAccess,
  resolveProviderBindings,
  type ControlDispatchContext,
  type InstallPreparationInput,
} from "./shared.ts";
import { mayApproveInterfaceProvider, requireAppAccess, requireResourceAccess } from "./app-authorization.ts";
import { newInstallName, repositorySourceName } from "./install-names.ts";
import {
  parsePlanIdempotencyKey,
  planIdempotencyKeyRequiredResponse,
} from "./idempotency-key.ts";

const CONNECTION_REFERENCE_PATTERN = /^conn_[0-9A-Za-z]{8,64}$/u;
const PROVIDER_SOURCE_PATTERN =
  /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9_-]+\/[a-z0-9_-]+$/u;
const MAX_PROVIDER_BINDINGS = 32;
const PRICE_REVIEW_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/**
 * POST/GET /api/v1/workspaces/:workspaceId/install-plans (Workspace auth is
 * done by the parent handler). GET lists the caller's open attempts.
 */
export async function handleWorkspaceInstallPlans(
  ctx: ControlDispatchContext,
  workspaceId: string,
  method: string,
  options: {
    /**
     * Further Workspaces whose plans share this request's idempotency scope.
     * The Workspace-less route passes every personal namespace the actor owns,
     * so a key replays per account even if the namespace changed.
     */
    readonly idempotencyWorkspaceIds?: readonly string[];
    /** A retained personal namespace is not a Workspace-scoped preference. */
    readonly accountInstall?: true;
    /** The delegate app whose own token creates the plan for its user (POST /install-plans only). */
    readonly delegateCapsuleId?: string;
  } = {},
): Promise<Response> {
  const delegateCapsuleId = options.delegateCapsuleId;
  if (method === "GET") return await listOpenInstallAttempts(ctx, workspaceId);
  if (method !== "POST") return methodNotAllowed("GET, POST");
  const key = parsePlanIdempotencyKey(ctx.request.headers.get("idempotency-key"));
  if (!key) return planIdempotencyKeyRequiredResponse(ctx.request);
  const body = await readJsonObject(ctx.request);
  const attempt = body && body.mode !== undefined
    ? parseCreateAttemptRequest(body)
    : undefined;
  const parsed = body && body.mode === undefined
    ? parseCreateRequest(body)
    : undefined;
  if (!parsed && !attempt) {
    return errorJson(
      "invalid_request",
      "The install plan must contain only a normalized Git Source, Capsule name/environment, and safe option references. Variable values are not accepted without an exact reviewed preflight; an install attempt (mode \"attempt\") accepts them only when it is confirmed.",
      400,
      ctx.request,
    );
  }
  // Request identity is immutable input bookkeeping, not mutable preparation.
  // Observe an exact idempotency scope before capturing Workspace management
  // authority so a stopped Workspace can still return its existing record
  // without creating a successor or attempting new preparation.
  //
  // Variable values never enter the public request digest: only their names
  // do. A replay is still recognized against digests written before values
  // were excluded.
  const variables = parsed?.variables;
  const [requestDigest, idempotencyKeyHash] = await Promise.all([
    stableJsonDigest(attempt ? ["git-install-attempt/v2", attempt] : requestDigestInput(parsed!)),
    stableJsonDigest(key),
  ]);
  let existing: StoredGitInstallPlan | undefined;
  for (const scopeWorkspaceId of [workspaceId, ...(options.idempotencyWorkspaceIds ?? [])
    .filter((id) => id !== workspaceId)]) {
    existing = await ctx.operations.gitInstallPlans.getByScope({
      workspaceId: scopeWorkspaceId,
      actorSubject: ctx.session.subject,
      idempotencyKeyHash,
    });
    if (existing) break;
  }
  const sameDelegate = existing !== undefined &&
    (existing.delegateCapsuleId ?? undefined) === (delegateCapsuleId ?? undefined);
  if (sameDelegate && existing && existing.requestDigest === requestDigest) {
    // A name-only receipt replay ignores newly supplied values and does not
    // hash or store them, as the existing idempotency contract requires.
    return await installPlanJson(ctx, existing);
  }
  if (existing) {
    if (parsed?.variables &&
      !(await safeLegacyPreflightVariables(ctx.operations, workspaceId, parsed))) {
      return legacyUnsafeVariables(ctx.request);
    }
    // Only an exact, successful ordinary-variable preflight may enter the old
    // value-bearing digest used to recognize historical receipts.
    const legacyRequestDigest = variables
      ? await stableJsonDigest(parsed)
      : undefined;
    let sameRequest = existing.requestDigest === requestDigest ||
      (legacyRequestDigest !== undefined && existing.requestDigest === legacyRequestDigest);
    if (sameDelegate && !sameRequest && parsed) {
      const source = parsed.source;
      const storedPath = modulePathValue(existing.source.path);
      if (existing.source.path !== source.path && storedPath !== undefined &&
        (storedPath === "" ? "." : storedPath) === source.path) {
        // Reconstruct the safely equivalent stored spelling for immutable request identity.
        const previousPlan = { ...parsed, source: { ...parsed.source, path: existing.source.path } };
        const [pathDigest, previousValuesDigest] = await Promise.all([
          stableJsonDigest(requestDigestInput(previousPlan)),
          variables ? stableJsonDigest(previousPlan) : Promise.resolve(undefined),
        ]);
        sameRequest = existing.requestDigest === pathDigest ||
          (previousValuesDigest !== undefined && existing.requestDigest === previousValuesDigest);
      }
    }
    if (sameDelegate && !sameRequest && attempt) {
      // Older servers digested the repository-derived default as if it had
      // been explicit. Recognize that digest without rewriting the old plan.
      const oldCapsule = { ...attempt.capsule, name: attempt.capsule.name ?? repositorySourceName(attempt.source.url) };
      const storedPath = modulePathValue(existing.source.path);
      const paths = new Set([attempt.source.path]);
      if ((storedPath === "" ? "." : storedPath) === attempt.source.path) paths.add(existing.source.path);
      for (const path of paths) {
        const input = { ...attempt, source: { ...attempt.source, path } };
        const [digest, oldDigest] = await Promise.all([
          stableJsonDigest(["git-install-attempt/v2", input]),
          stableJsonDigest({ ...input, capsule: oldCapsule }),
        ]);
        if (existing.requestDigest === digest || existing.requestDigest === oldDigest) {
          sameRequest = true;
          break;
        }
      }
    }
    if (sameDelegate && sameRequest) {
      return await installPlanJson(ctx, existing);
    }
    return errorJson(
      "idempotency_conflict",
      "This Idempotency-Key was already used for a different install-plan request in the same Workspace and actor scope.",
      409,
      ctx.request,
    );
  }
  // Retain this exact active authority through all asynchronous preflight
  // preparation and pass it to the insert-only coordinator write. A later
  // drain -> active epoch cannot bless work prepared under the old epoch.
  const expectedWorkspaceManagementAuthority =
    await ctx.operations.workspaces.captureManagementAuthority(workspaceId);
  if (parsed?.variables &&
    !(await safeLegacyPreflightVariables(ctx.operations, workspaceId, parsed))) {
    return legacyUnsafeVariables(ctx.request);
  }
  await ensureAutoConnectedTakoformPresets(ctx).catch(() => false);
  const now = new Date().toISOString();
  if (attempt) {
    // Resolve once after replay detection. A retry must return the original
    // assignment even after the owner changes settings on another device.
    let selected = attempt.options.runnerProfileId;
    if (!selected && !delegateCapsuleId && canUseRunnerPreference(ctx)) {
      try {
        const preference = await readRunnerPreference(ctx, options.accountInstall ? undefined : workspaceId);
        selected = preference?.runnerProfileId ?? undefined;
      } catch {
        return runnerSettingsUnavailable(ctx);
      }
    }
    const catalog = selected && !delegateCapsuleId ? await selectableRunners(ctx, workspaceId, selected) : undefined;
    if (selected
      ? !catalog?.ids.includes(selected)
      : ctx.operations.defaultInstallRunnerAvailable?.(ctx.session.subject) === false) {
      return errorJson("runner_profile_unavailable", "Choose an available Runner profile in settings.", 400, ctx.request);
    }
    const paidReview = await paidPreparationReviewAtCreate(
      ctx, workspaceId, options.accountInstall === true, selected, catalog, attempt.executionReview,
    );
    if (paidReview instanceof Response) return paidReview;
    const newAttemptId = installPlanId();
    const installBudget = await paidInstallBudgetAtCreate(
      ctx, workspaceId, options.accountInstall === true, newAttemptId,
      paidReview, attempt.executionReview, attempt,
    );
    if (installBudget instanceof Response) return installBudget;
    const customerConsent = await customerPreparationAtCreate(
      ctx, workspaceId, options.accountInstall === true, selected, catalog, attempt.customerExecutionConsent,
    );
    if (customerConsent instanceof Response) return customerConsent;
    // Preserve the accepted connection's provider for display on replay.
    // The Run assignment and spending approval are still verified separately.
    const compute = delegateCapsuleId ? undefined
      : installComputeProvider(ctx, workspaceId, selected, catalog);
    const attemptPlan: StoredGitInstallPlan = {
      ...(compute ? { runnerComputeProvider: compute } : {}),
      ...(paidReview ? { operatorExecutionReview: installBudget
        ? { ...paidReview, installBudget } : paidReview } : {}),
      ...(customerConsent ? { customerPreparationConsent: customerConsent,
        customerApprovalRequired: true as const } : {}),
      id: newAttemptId,
      workspaceId,
      createdBy: ctx.session.subject,
      actorSubject: ctx.session.subject,
      ...(delegateCapsuleId ? { delegateCapsuleId } : {}),
      idempotencyKeyHash,
      workspaceManagementAuthority: expectedWorkspaceManagementAuthority,
      requestDigest,
      operation: "install",
      mode: "attempt",
      source: attempt.source,
      capsule: { ...attempt.capsule, name: attempt.capsule.name ?? newInstallName() },
      options: selected ? { ...attempt.options, runnerProfileId: selected } : attempt.options,
      phase: "syncing_source",
      generation: 0,
      createdAt: now,
      updatedAt: now,
      expiresAt: attemptExpiry(now),
    };
    const created = await ctx.operations.gitInstallPlans.create(
      attemptPlan,
      expectedWorkspaceManagementAuthority,
    );
    if (created.status === "conflict") {
      return errorJson(
        "idempotency_conflict",
        "This Idempotency-Key was already used for a different install-plan request in the same Workspace and actor scope.",
        409,
        ctx.request,
      );
    }
    // The durable row is the only start authority. A replay, GET, or an
    // uncertain create result must never schedule a second preparation.
    const wantsBackgroundPreparation = created.status === "created" &&
      created.plan.operatorExecutionReview?.installBudget?.createWhenReady?.completeInBackground === true;
    let acceptedPreparation: "active" | "paused" | "unknown" | null | undefined =
      wantsBackgroundPreparation ? null : undefined;
    if (created.status === "created" && created.plan.id === attemptPlan.id &&
      created.plan.requestDigest === attemptPlan.requestDigest &&
      created.plan.createdAt === attemptPlan.createdAt &&
      wantsBackgroundPreparation &&
      ctx.session.requireCurrentMembership === true && ctx.session.requiredAccess === "write" &&
      !!ctx.session.federatedGrantSid &&
      ctx.session.reauthorizeBearer && await ctx.session.reauthorizeBearer() === "current") {
      try {
        acceptedPreparation = await ctx.session.installPreparation?.start({ installPlanId: created.plan.id,
          requestDigest: created.plan.requestDigest, createdAt: created.plan.createdAt }) ?? null;
      } catch {
        // A lost dispatch acknowledgement can still have queued the job.
        acceptedPreparation = "unknown";
      }
    }
    return await installPlanJson(
      ctx,
      created.plan,
      created.status === "created" ? 201 : 200,
      acceptedPreparation,
    );
  }
  const request = parsed!;
  // The older one-shot plan has no pre-install paid review. It must not start
  // paid Source sync or compatibility through the implicit default/profile.
  const legacySelected = request.initialConfiguration?.runnerProfileId;
  if (!request.preflight && legacySelected) {
    const catalog = await selectableRunners(ctx, workspaceId, legacySelected);
    if (!catalog.ids.includes(legacySelected)) {
      return errorJson("runner_profile_unavailable", "Choose an available Runner profile in settings.", 400, ctx.request);
    }
    if (catalog.operatorIds?.includes(legacySelected)) return paidPreparationRequired(ctx);
  } else if (!request.preflight &&
    ctx.operations.defaultInstallComputeProvider?.(ctx.session.subject, workspaceId) === "operator") {
    return paidPreparationRequired(ctx);
  }
  let preflightAuthority:
    | {
        readonly installConfigDigest: string;
        readonly baseInstallConfigId: string;
        readonly baseInstallConfigDigest: string;
      }
    | undefined;
  if (request.preflight) {
    const base = await resolveStoreBaseInstallConfig(ctx.operations);
    if (!base.ok) {
      return errorJson(
        "invalid_request",
        base.diagnostic.message,
        409,
        ctx.request,
        {},
        { reason: base.diagnostic.code },
      );
    }
    const reviewed = await ctx.operations.capsules.getInstallConfig(
      request.preflight.installConfigId,
    );
    if (
      reviewed.workspaceId !== undefined &&
      reviewed.workspaceId !== workspaceId
    ) {
      return errorJson(
        "invalid_request",
        "The reviewed InstallConfig is unavailable to this Workspace.",
        400,
        ctx.request,
      );
    }
    preflightAuthority = {
      installConfigDigest: await stableJsonDigest(reviewed),
      baseInstallConfigId: base.installConfig.id,
      baseInstallConfigDigest: await stableJsonDigest(base.installConfig),
    };
  }
  const plan: StoredGitInstallPlan = {
    id: installPlanId(),
    workspaceId,
    createdBy: ctx.session.subject,
    actorSubject: ctx.session.subject,
    ...(delegateCapsuleId ? { delegateCapsuleId } : {}),
    idempotencyKeyHash,
    workspaceManagementAuthority: expectedWorkspaceManagementAuthority,
    requestDigest,
    operation: "install",
    source: request.source,
    capsule: request.capsule,
    options: request.options ?? {},
    ...(request.preflight
      ? {
          preflight: request.preflight,
          sourceId: request.preflight.sourceId,
          sourceSnapshotId: request.preflight.sourceSnapshotId,
          installConfigBaseId: preflightAuthority!.baseInstallConfigId,
          installConfigBaseDigest:
            preflightAuthority!.baseInstallConfigDigest,
          preflightInstallConfigDigest:
            preflightAuthority!.installConfigDigest,
          compatibilityCheckRunId:
            request.preflight.compatibilityCheckRunId,
          compatibilityReportId: request.preflight.compatibilityReportId,
        }
      : {}),
    // Legacy reviewed-preflight values keep their previous lifetime: private,
    // never projected, consumed by atomic creation and scrubbed by every
    // terminal transition. Install attempts never store values.
    ...(variables ? { initialVariables: variables } : {}),
    ...(request.initialConfiguration
      ? { initialConfiguration: request.initialConfiguration }
      : {}),
    phase: request.preflight ? "creating_capsule" : "syncing_source",
    generation: 0,
    createdAt: now,
    updatedAt: now,
  };
  if (
    request.initialConfiguration?.sourceBuild !== undefined &&
    ctx.operations.sourceBuildDisabled === true
  ) {
    return errorJson(
      "source_build_disabled",
      "Repository sourceBuild execution is disabled on this deployment.",
      403,
      ctx.request,
    );
  }
  if (plan.preflight) {
    try {
      await assertLegacyPreflightSourceOwnership(plan, ctx.operations);
    } catch (error) {
      if (error instanceof PermanentInstallPlanError) {
        return errorJson(error.diagnostic.code, error.diagnostic.message, 409, ctx.request);
      }
      throw error;
    }
  }
  const result = await ctx.operations.gitInstallPlans.create(
    plan,
    expectedWorkspaceManagementAuthority,
  );
  if (result.status === "conflict") {
    return errorJson(
      "idempotency_conflict",
      "This Idempotency-Key was already used for a different install-plan request in the same Workspace and actor scope.",
      409,
      ctx.request,
    );
  }
  return await installPlanJson(
    ctx,
    result.plan,
    result.status === "created" ? 201 : 200,
  );
}

function legacyUnsafeVariables(request: Request): Response {
  return errorJson(
    "install_secret_requires_attempt",
    "These settings cannot be verified as ordinary values. Start an install attempt and enter them on its input sheet.",
    400,
    request,
  );
}

/** Admit only ordinary values before a legacy request can hash or store them. */
async function safeLegacyPreflightVariables(
  operations: ControlPlaneOperations,
  workspaceId: string,
  request: CreateGitInstallPlanRequest,
): Promise<boolean> {
  const authority = request.preflight;
  const values = request.variables;
  if (!authority || !values || !request.options?.modulePath) return false;
  try {
    const [sourceRead, snapshot, reportRead, run, config] = await Promise.all([
      operations.getSource(authority.sourceId),
      operations.getSourceSnapshot(authority.sourceSnapshotId),
      operations.getCompatibilityReport(authority.compatibilityReportId),
      operations.getRun(authority.compatibilityCheckRunId),
      operations.capsules.getInstallConfig(authority.installConfigId),
    ]);
    const source = sourceRead.source;
    const report = reportRead.report;
    const modulePath = request.options.modulePath;
    const declarations = report.rootModuleVariableDeclarations;
    if (
      source.id !== authority.sourceId || source.workspaceId !== workspaceId ||
      normalizeInstallConfigSourceUrl(source.url) !== request.source.url ||
      source.defaultRef !== request.source.ref || source.defaultPath !== request.source.path ||
      (source.authConnectionId ?? undefined) !== (request.source.authConnectionId ?? undefined) ||
      snapshot.id !== authority.sourceSnapshotId || snapshot.sourceId !== source.id ||
      snapshot.workspaceId !== workspaceId ||
      normalizeInstallConfigSourceUrl(snapshot.url) !== request.source.url ||
      snapshot.ref !== request.source.ref || snapshot.path !== request.source.path ||
      report.id !== authority.compatibilityReportId || report.sourceId !== source.id ||
      report.sourceSnapshotId !== snapshot.id || report.capsuleId !== undefined ||
      report.level !== "ready" ||
      normalizeCompatibilityReportModulePath(report.modulePath) !== modulePath ||
      run.id !== authority.compatibilityCheckRunId || run.type !== "compatibility_check" ||
      run.status !== "succeeded" || run.workspaceId !== workspaceId ||
      run.sourceId !== source.id || run.sourceSnapshotId !== snapshot.id ||
      run.compatibilityReportId !== report.id ||
      (config.workspaceId !== undefined && config.workspaceId !== workspaceId) ||
      config.moduleSecretNames !== undefined || !declarations ||
      !declarationsAreCanonical(declarations)
    ) return false;
    const byName = new Map(declarations.map((declaration) => [declaration.name, declaration]));
    const manifest = snapshot.repositoryManifest;
    const manifestPath = declaredRepositoryManifestModulePath(snapshot, modulePath);
    const manifestInputs = manifest?.status === "present" && manifestPath
      ? manifest.document.install.modules[manifestPath]?.inputs
      : undefined;
    return Object.keys(values).every((name) => {
      const declaration = byName.get(name);
      const repositoryInput = manifestInputs?.find((entry) => entry.name === name);
      return declaration !== undefined && !rootVariableRequiresProtection(declaration) &&
        !isSecretKey(name) &&
        repositoryInput?.secret !== true &&
        (repositoryInput === undefined || repositoryInput.source.kind === "user") &&
        !Object.hasOwn(config.variableMapping, name) &&
        !config.variablePresentation?.some((entry) => entry.name === name && entry.secret === true);
    });
  } catch {
    // Missing or failed evidence never authorizes a legacy value-bearing row.
    return false;
  }
}

/** The request digest input: variable names only, never values. */
function requestDigestInput(
  request: CreateGitInstallPlanRequest,
): Record<string, unknown> {
  const { variables, ...rest } = request;
  return variables === undefined
    ? rest
    : { ...rest, variableNames: Object.keys(variables).sort() };
}

function attemptExpiry(now: string): string {
  return new Date(Date.parse(now) + GIT_INSTALL_ATTEMPT_IDLE_TTL_MS)
    .toISOString();
}

/**
 * GET/PATCH/DELETE /api/v1/install-plans/:id and POST .../reconcile.
 *
 * GET never writes. An attempt that can no longer advance (it expired before
 * its Capsule existed, or its management epoch was replaced) is only reported
 * as `invalidated`; destructive cleanup happens solely in its creator's own
 * DELETE, or in a creator PATCH that finds the attempt invalid.
 */
export async function handleInstallPlans(
  ctx: ControlDispatchContext,
  segments: readonly string[],
  method: string,
): Promise<Response | undefined> {
  if (segments.length === 2 && segments[0] === "install-plans" && segments[1] === "runner-preference") {
    return handleInstallRunnerPreference(ctx, method);
  }
  if (segments[0] === "install-plans" && segments.length === 1) {
    if (method === "GET") {
      if (!canUseRunnerPreference(ctx)) {
        return errorJson("forbidden", "An account session is required to list personal installs.", 403, ctx.request);
      }
      return await listOpenInstallAttempts(ctx, undefined);
    }
    if (method !== "POST") return methodNotAllowed("GET, POST");
    // An account credential installs for its account. The one other credential
    // is an operator-designated delegate app's own token (Takos), which
    // installs for its user exactly as the user's session would: the new app
    // is created in the user's own namespace, so the user is its owner. Every
    // other Workspace- or app-restricted credential stays refused.
    const delegated = (ctx.session.workspaceId !== undefined || ctx.session.appIds !== undefined) &&
      isInstalledAppToken(ctx.session) && await installedAppTokenDelegates(ctx.operations, ctx.session);
    if ((ctx.session.workspaceId !== undefined || ctx.session.appIds !== undefined) && !delegated) {
      return errorJson("app_access_denied", "An account credential is required to install an app.", 403, ctx.request);
    }
    // Either an install attempt or a plain install plan (the body the
    // Workspace route takes, which stops at review): the replacement of
    // `POST /workspaces/:id/install-plans` for every client (TASK-0118 9.1).
    // Neither names a Workspace; the shared parser validates the rest.
    const body = await readJsonObject(ctx.request.clone());
    if (!body || body.workspaceId !== undefined ||
      (body.mode !== undefined && body.mode !== "attempt") ||
      // Both bodies are validated before namespace resolution, so invalid
      // input fields never create one.
      (body.mode === undefined
        ? !parseCreateRequest(body)
        : !parseCreateAttemptRequest(body))) {
      return errorJson("invalid_request", "A workspace-less install request is required.", 400, ctx.request);
    }
    // The freeze permits only A's canonical owner-bound personal bootstrap.
    // Never use the general Workspace creation or membership mutation ports.
    // The namespace only fills the retained Workspace columns; it is resolved
    // for the user, never for the delegate token's own Workspace.
    const namespace = await personalResourceNamespace(
      ctx.operations,
      ctx.store,
      delegated ? { subject: ctx.session.subject } : ctx.session,
    );
    if (!namespace) return errorJson("feature_unavailable", "App installation is temporarily unavailable.", 503, ctx.request);
    // Idempotency is per account (TASK-0118 P9.1-c): a key also replays a plan
    // the actor created in any other personal namespace it owns (for example
    // one archived since), never one in somebody else's Workspace. A delegated
    // install records which delegate created it; the delegate reaches only
    // apps it created this way (TASK-0118 P9.1-b).
    const ownNamespaces = (await ctx.operations.workspaces.listWorkspacesByOwner(ctx.session.subject))
      .filter((workspace) => workspace.type === "personal" && workspace.ownerUserId === ctx.session.subject)
      .map((workspace) => workspace.id);
    return await handleWorkspaceInstallPlans(ctx, namespace.id, method, {
      idempotencyWorkspaceIds: ownNamespaces,
      accountInstall: true,
      ...(delegated ? { delegateCapsuleId: ctx.session.appIds![0] } : {}),
    });
  }
  if (segments[0] !== "install-plans" || segments.length < 2) {
    return undefined;
  }
  const planId = decodeURIComponent(segments[1] ?? "");
  const plan = await ctx.operations.gitInstallPlans.get(planId);
  if (!plan || plan.operation === "revision") {
    return errorJson("not_found", "Install plan not found.", 404);
  }
  // Before its Capsule exists an install attempt is its creator's: the app it
  // becomes will be the creator's (TASK-0118 P9.1-c), so the creator's own
  // account credential continues it without any Workspace decision, and so
  // does the token of the delegate app that started it for that user
  // (TASK-0118 P9.1-b). Other people keep the legacy Workspace decision. Once
  // the app exists, the attempt is that app's: reading is view, answering is a
  // settings change, discarding abandons the app (owner only).
  // A Capsule committed before the plan recorded it (a lost acknowledgement)
  // is already the app: it decides, never these paths.
  const capsuleId = plan.capsuleId ??
    (await getCapsuleIfPresent(ctx.operations, deterministicInitialCapsuleId(plan.id)))?.id;
  const auth = !capsuleId &&
      (await installAttemptCreatorContinues(ctx, plan) || await delegateContinuesOwnAttempt(ctx, plan))
    ? { ok: true as const }
    : await requireResourceAccess({
        operations: ctx.operations,
        store: ctx.store,
        session: ctx.session,
        workspaceId: plan.workspaceId,
        capsuleId,
        action: method === "GET" || method === "HEAD" ? "view"
          : method === "DELETE" ? "uninstall"
          : segments[2] === "reconcile" ? "update"
          : "change_settings",
        ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
        ...(ctx.diagnostics ? { diagnostics: ctx.diagnostics } : {}),
      });
  if (!auth.ok) return auth.response;
  // Before its app exists only the person who started the install advances
  // it (TASK-0118 P9.1-c): the app it commits is owned by that person and
  // binds that person's connections, so a Workspace owner or another admin
  // passing the Workspace decision may read it but never answer or
  // reconcile it into someone else's app.
  if (!capsuleId && (method === "PATCH" || segments[2] === "reconcile") &&
    (plan.createdBy !== ctx.session.subject || plan.actorSubject !== ctx.session.subject)) {
    return errorJson(
      "forbidden",
      "Only the person who started this install can advance it before its app exists.",
      403,
      ctx.request,
    );
  }
  const preparation = (method === "PATCH" || segments[2] === "reconcile")
    ? await backgroundPreparationStatus(ctx, plan) : undefined;
  if (preparation === "active" || preparation === "unknown") {
    return errorJson("install_preparation_in_progress",
      "Preparation is still running or its result is unknown. Read this install before continuing.",
      409, ctx.request);
  }

  if (segments.length === 2) {
    if (method === "GET") return await installPlanJson(ctx, plan);
    if (method === "PATCH") return await answerInstallAttempt(ctx, plan);
    if (method === "DELETE") return await discardInstallAttempt(ctx, plan);
    return methodNotAllowed("GET, PATCH, DELETE");
  }
  if (segments.length === 3 && segments[2] === "reconcile") {
    if (method !== "POST") return methodNotAllowed("POST");
    return await reconcileInstallPlan(ctx, plan);
  }
  return undefined;
}

/**
 * The creator of a capsule-less install plan in that creator's own namespace
 * (the Workspace the Workspace-less install fills, owned by the creator), with
 * an account credential that is not restricted to apps (no PAT `appIds`, no
 * installed app's own token) and, when bound to a Workspace, bound to the
 * plan's. An install started through a shared Workspace's route keeps the
 * Workspace decision, so someone who has left that Workspace cannot finish
 * it. Compositions that require current Workspace membership (shared
 * accounts) and callers without an Accounts credential kind (operator
 * compositions) also keep the Workspace decision.
 */
async function installAttemptCreatorContinues(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
): Promise<boolean> {
  const session = ctx.session;
  if (plan.createdBy !== session.subject || plan.actorSubject !== session.subject ||
    session.credential === undefined || session.requireCurrentMembership ||
    session.appIds !== undefined || !bearerWorkspaceAllows(session, plan.workspaceId)) return false;
  try {
    const workspace = await ctx.operations.workspaces.getWorkspace(plan.workspaceId);
    return workspace.id === plan.workspaceId && workspace.ownerUserId === session.subject &&
      workspace.type === "personal" && !workspace.archivedAt;
  } catch (error) {
    if (controllerErrorCode(error) === "not_found") return false;
    throw error;
  }
}

/**
 * A designated delegate token (Takos) and the attempt that same delegate
 * started for its user: the plan has no Capsule yet, it records this token's
 * delegate app as its creator, the token's user created it and is its actor,
 * and it lives in a Workspace that user owns (the namespace POST
 * /install-plans fills), so committing it makes an app owned by that user.
 * Anything else keeps the ordinary decision.
 */
async function delegateContinuesOwnAttempt(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
): Promise<boolean> {
  const session = ctx.session;
  if (!isInstalledAppToken(session) || plan.createdBy !== session.subject ||
    plan.actorSubject !== session.subject || session.appIds.length !== 1 ||
    plan.delegateCapsuleId !== session.appIds[0]) return false;
  if (!(await installedAppTokenDelegates(ctx.operations, session))) return false;
  ctx.assertActive?.();
  try {
    const workspace = await ctx.operations.workspaces.getWorkspace(plan.workspaceId);
    return workspace.id === plan.workspaceId && workspace.ownerUserId === session.subject &&
      workspace.type === "personal" &&
      !workspace.archivedAt;
  } catch (error) {
    if (controllerErrorCode(error) === "not_found") return false;
    throw error;
  }
}

/**
 * GET /api/v1/workspaces/:id/install-plans?open=1 — the caller's open
 * attempts, and install plans that are not attempts and have no Capsule yet.
 * Without a Workspace (GET /api/v1/install-plans?open=1) the listing is the
 * caller's own attempts in every internal namespace; an attempt is its
 * creator's work, so no Workspace or app decision widens or narrows it.
 */
export async function listOpenInstallAttempts(
  ctx: ControlDispatchContext,
  workspaceId: string | undefined,
): Promise<Response> {
  const open = ctx.url.searchParams.get("open");
  if (open !== "1" && open !== "true") {
    return errorJson(
      "invalid_request",
      "Only open install attempts can be listed; pass open=1.",
      400,
      ctx.request,
    );
  }
  // The store applies the open filter (including never-applied Capsules)
  // before its limit. A read-only listing never settles anything.
  // Account history follows the creator across namespaces. The execution
  // settings sheet may quote only the selected funding scope.
  const withProfiles = ctx.url.searchParams.get("runnerProfiles") === "1";
  const failedParam = ctx.url.searchParams.get("includeFailed");
  const includeFailed = failedParam === "1";
  const cursorParam = ctx.url.searchParams.get("cursor");
  if (failedParam !== null && !includeFailed ||
    (includeFailed && (workspaceId !== undefined || withProfiles)) ||
    (cursorParam !== null && !includeFailed)) {
    return errorJson("invalid_request", "Invalid recovery list options.", 400, ctx.request);
  }
  const cursor = cursorParam === null || cursorParam.length > 512
    ? undefined : decodeCursor(cursorParam);
  if (cursorParam !== null && (cursorParam.length > 512 || cursor === undefined ||
    cursor.createdAt.length > 40 || Number.isNaN(Date.parse(cursor.createdAt)) ||
    cursor.id.length > 256 || cursor.id.length === 0)) {
    return errorJson("invalid_request", "Invalid recovery cursor.", 400, ctx.request);
  }
  const candidates = workspaceId !== undefined || !withProfiles
    ? await ctx.operations.gitInstallPlans.listOpenAttempts({
        ...(workspaceId === undefined ? {} : { workspaceId }),
        actorSubject: ctx.session.subject,
        limit: GIT_INSTALL_ATTEMPT_LIST_LIMIT + (includeFailed ? 1 : 0),
        ...(includeFailed ? { includeFailed: true as const } : {}),
        ...(cursor ? { after: { updatedAt: cursor.createdAt, id: cursor.id } } : {}),
      })
    : (await Promise.all((await ctx.operations.workspaces.listWorkspacesByOwner(ctx.session.subject))
        .filter((workspace) => workspace.type === "personal" &&
          workspace.ownerUserId === ctx.session.subject)
        .map((workspace) => ctx.operations.gitInstallPlans.listOpenAttempts({
          workspaceId: workspace.id, actorSubject: ctx.session.subject,
          limit: GIT_INSTALL_ATTEMPT_LIST_LIMIT,
        })))).flat()
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, GIT_INSTALL_ATTEMPT_LIST_LIMIT);
  const installPlans: GitInstallPlanResponse[] = [];
  const pageCandidates = includeFailed ? candidates.slice(0, GIT_INSTALL_ATTEMPT_LIST_LIMIT) : candidates;
  for (const plan of pageCandidates) {
    if (includeFailed && plan.phase === "failed" &&
      (!(await installAttemptCreatorContinues(ctx, plan)) ||
        (plan.capsuleId !== undefined && await getCapsuleIfPresent(ctx.operations, plan.capsuleId)) ||
        await getCapsuleIfPresent(ctx.operations, deterministicInitialCapsuleId(plan.id)))) {
      continue;
    }
    // Defense in depth for a store without a co-located Capsule reader.
    if (
      plan.phase === "reviewable" &&
      (await attemptCapsuleState(ctx, plan)) !== "unapplied"
    ) {
      continue;
    }
    installPlans.push(await installPlanResponseFor(ctx, plan, false, withProfiles));
  }
  const settings = withProfiles ? await installRunnerSettings(ctx, workspaceId) : undefined;
  if (settings instanceof Response) return settings;
  const body: ListOpenGitInstallPlansResponse = {
    ...(includeFailed ? { includeFailed: true as const } : {}),
    ...(includeFailed && candidates.length > GIT_INSTALL_ATTEMPT_LIST_LIMIT
      ? { nextCursor: encodeCursor({
          createdAt: pageCandidates[pageCandidates.length - 1]!.updatedAt,
          id: pageCandidates[pageCandidates.length - 1]!.id,
        }) }
      : {}),
    installPlans,
    ...settings,
  };
  if (includeFailed && ctx.session.reauthorizeBearer &&
    await ctx.session.reauthorizeBearer() !== "current") {
    return errorJson("forbidden", "The account session is no longer current.", 403, ctx.request);
  }
  return json(body, 200, { "cache-control": "no-store" });
}

const RUNNER_CHOICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function canUseRunnerPreference(ctx: ControlDispatchContext): boolean {
  const session = ctx.session;
  return session.credential === "session" && session.workspaceId === undefined && session.appIds === undefined;
}

// Catalog and preference reads can outlive either the session or Workspace membership.
async function recheckRunnerSettingsAccess(ctx: ControlDispatchContext, workspaceId?: string): Promise<Response | undefined> {
  const { operations, store, session } = ctx;
  if (session.reauthorizeBearer && await session.reauthorizeBearer() !== "current") {
    return errorJson("forbidden", "The account session is no longer current.", 403, ctx.request);
  }
  if (workspaceId !== undefined) {
    const access = await requireWorkspaceAccess({ operations, store, session, workspaceId });
    if (!access.ok) return access.response;
  }
}

function runnerSettingsUnavailable(ctx: ControlDispatchContext): Response {
  return errorJson("runner_settings_unavailable", "Runner settings are temporarily unavailable.", 503, ctx.request);
}

async function readRunnerPreference(ctx: ControlDispatchContext, workspaceId?: string) {
  const store = ctx.operations.gitInstallPlans;
  if (!await store.supportsRunnerPreferences()) return undefined;
  return store.readRunnerPreference(ctx.session.subject, workspaceId);
}

type CustomerPreparation = NonNullable<StoredGitInstallPlan["customerPreparationConsent"]>;

/** The saved preference and the granted execution scope are independent. */
function customerPreferenceWorkspace(consent: CustomerPreparation, workspaceId: string) {
  return consent.scope === "account" || consent.preferenceScope === "account" ? undefined : workspaceId;
}

/** A read can expose the current destination, never consent, a Workspace selector or a new namespace. */
async function reviewCustomerRegistration(
  ctx: ControlDispatchContext, workspaceId: string | undefined, runnerProfileId: string,
  runnerPreferenceRevision: number,
): Promise<NonNullable<ListOpenGitInstallPlansResponse["customerExecutionRegistration"]> | null> {
  try {
    const personal = workspaceId === undefined
      ? await personalResourceNamespace(ctx.operations, ctx.store, ctx.session, false) : undefined;
    const registration = await currentCustomerRunnerAdmission(ctx.operations, ctx.session.subject,
      personal ? { personalInstallWorkspaceId: personal.id } : { workspaceId }, runnerProfileId);
    if (registration.kind !== "required") return null;
    if (registration.registrationWorkspaceId !== undefined && workspaceId === undefined &&
      (!personal || registration.registrationWorkspaceId !== personal.id ||
        !await personalReviewWorkspaceIsOwned(ctx, personal.id) ||
        await recheckRunnerSettingsAccess(ctx, personal.id))) return null;
    const { registrationId, registrationRevision, connectionId, connectionRevision } = registration;
    return { runnerProfileId, runnerPreferenceRevision, registrationId, registrationRevision,
      connectionId, connectionRevision };
  } catch {
    // A broken registration must not make it impossible to repair settings.
    return null;
  }
}

// Pricing is scoped to a fresh settings read. A new app must not depend on
// enumerating, materializing or quoting any previously started installation.
async function installRunnerSettings(
  ctx: ControlDispatchContext,
  workspaceId?: string,
  selectedOnly = false,
): Promise<Omit<ListOpenGitInstallPlansResponse, "installPlans"> | Response> {
  const catalogRead = selectedOnly ? undefined : selectableRunners(ctx, workspaceId);
  let catalog: Awaited<ReturnType<typeof selectableRunners>>;
  let preference;
  let defaultRunnerAvailable;
  let customerExecutionRegistration: ListOpenGitInstallPlansResponse["customerExecutionRegistration"];
  let runnerExecutionReviews: Readonly<Record<string, OperatorInstallExecutionReview>> | undefined;
  if (canUseRunnerPreference(ctx)) {
    try {
      // The full catalog can load alongside preference and admission. A
      // scoped read first needs the saved ID. Access precedes pricing, and
      // the final check catches revocation during the review.
      const [selected, saved, denied] = await Promise.all([
        catalogRead,
        readRunnerPreference(ctx, workspaceId),
        recheckRunnerSettingsAccess(ctx, workspaceId),
      ]);
      if (denied) return denied;
      preference = saved;
      // Select only from this actor's persisted choice. Never accept a
      // client-provided destination for a quote or pick another on failure.
      const id = saved?.runnerProfileId;
      catalog = selected ?? (id ? await selectableRunners(ctx, workspaceId, id) : { ids: [] });
      defaultRunnerAvailable = ctx.operations.defaultInstallRunnerAvailable?.(ctx.session.subject);
      const quoteIds = (catalog.operatorIds ?? []).filter((item) => !selectedOnly || item === id);
      runnerExecutionReviews = await operatorExecutionReviews(ctx, workspaceId, quoteIds);
      if (id && catalog.customerIds?.includes(id)) {
        customerExecutionRegistration = await reviewCustomerRegistration(ctx, workspaceId, id, saved.revision);
      }
      const stale = await recheckRunnerSettingsAccess(ctx, workspaceId);
      if (stale) return stale;
    } catch {
      return runnerSettingsUnavailable(ctx);
    }
  } else catalog = await catalogRead ?? { ids: [] };
  const { ids: runnerProfileIds, names, images, operatorIds, customerIds } = catalog;
  return {
    ...(preference ? { runnerPreference: preference } : {}),
    ...(defaultRunnerAvailable === undefined ? {} : { defaultRunnerAvailable }),
    ...(runnerProfileIds.length ? { runnerProfileIds } : {}),
    ...(names ? { runnerConnectionNames: names } : {}),
    ...(images ? { runnerImages: images } : {}),
    ...(operatorIds?.length ? { operatorRunnerProfileIds: operatorIds } : {}),
    ...(customerIds?.length ? { customerApprovalRequiredProfileIds: customerIds } : {}),
    ...(customerExecutionRegistration === undefined ? {} : { customerExecutionRegistration }),
    ...(runnerExecutionReviews ? { runnerExecutionReviews } : {}),
  };
}

export async function handleInstallRunnerPreference(
  ctx: ControlDispatchContext,
  method: string,
  workspaceId?: string,
): Promise<Response> {
  if (method !== "PUT" && method !== "GET") return methodNotAllowed("GET, PUT");
  if (!canUseRunnerPreference(ctx)) {
    return errorJson("forbidden", "An account session is required for Runner settings.", 403, ctx.request);
  }
  if (method === "GET") {
    const selection = ctx.url.searchParams.getAll("selection");
    if (selection.length > 1 || (selection.length === 1 && selection[0] !== "current")) {
      return errorJson("invalid_request", "Invalid execution settings scope.", 400, ctx.request);
    }
    const settings = await installRunnerSettings(ctx, workspaceId, selection.length === 1);
    if (settings instanceof Response) return settings;
    return json({ installPlans: [], ...settings } satisfies ListOpenGitInstallPlansResponse,
      200, { "cache-control": "no-store" });
  }
  const body = await readJsonObject(ctx.request);
  const id = body?.runnerProfileId;
  const expectedRevision = body?.expectedRevision;
  if (!body || !hasOnlyKeys(body, ["expectedRevision", "runnerProfileId"]) ||
    typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 || (id !== null && (typeof id !== "string" || !RUNNER_CHOICE.test(id)))) {
    return errorJson("invalid_request", "Supply the current revision and one Runner ID or null.", 400, ctx.request);
  }
  if (id && !(await selectableRunners(ctx, workspaceId, id)).ids.includes(id)) {
    return errorJson("runner_profile_unavailable", "Choose an available Runner profile in settings.", 400, ctx.request);
  }
  const store = ctx.operations.gitInstallPlans;
  try {
    if (!await store.supportsRunnerPreferences()) return runnerSettingsUnavailable(ctx);
    const denied = await recheckRunnerSettingsAccess(ctx, workspaceId);
    if (denied) return denied;
    const saved = await store.saveRunnerPreference({
      actorSubject: ctx.session.subject, workspaceId, runnerProfileId: id, expectedRevision,
    });
    if (!saved) return errorJson("runner_preference_conflict", "Reload Runner settings before saving.", 409, ctx.request);
    return json({ runnerPreference: saved }, 200, { "cache-control": "no-store" });
  } catch {
    return runnerSettingsUnavailable(ctx);
  }
}

async function currentOperatorExecutionReview(
  ctx: ControlDispatchContext, workspaceId: string | undefined, runnerProfileId: string,
  installPlanId?: string,
): Promise<OperatorInstallExecutionReview> {
  return currentOperatorExecutionReviewFor(ctx.operations, {
    accountId: ctx.session.subject,
    ...(workspaceId ? { workspaceId } : {}),
    runnerProfileId,
    ...(installPlanId ? { installPlanId } : {}),
  });
}

export async function currentOperatorExecutionReviewFor(
  operations: ControlPlaneOperations,
  input: Parameters<NonNullable<ControlPlaneOperations["readOperatorInstallExecutionReview"]>>[0],
): Promise<OperatorInstallExecutionReview> {
  try {
    const review = await operations.readOperatorInstallExecutionReview?.(input);
    if (review?.status === "ready") {
      return PRICE_REVIEW_ID.test(review.priceReviewId)
        ? { status: "ready", priceReviewId: review.priceReviewId,
            ...(review.totalInstallMaximumMicros === 200_000
              ? { totalInstallMaximumMicros: 200_000 as const } : {}) }
        : { status: "unavailable" };
    }
    if (review && ["unavailable", "connection_required", "connection_expired", "connection_unverified",
      "connection_ambiguous", "connection_host_mismatch", "payment_required", "payment_method_required",
      "billing_permission_required", "spending_limit_reached"].includes(review.status)) return { status: review.status };
  } catch {
    // No remote diagnostic is public authority or a payment prompt.
  }
  return { status: "unavailable" };
}

async function operatorExecutionReviews(
  ctx: ControlDispatchContext, workspaceId: string | undefined, ids: readonly string[],
): Promise<Readonly<Record<string, OperatorInstallExecutionReview>> | undefined> {
  if (ids.length === 0) return undefined;
  return Object.fromEntries(await Promise.all(ids.map(async (id) =>
    [id, await currentOperatorExecutionReview(ctx, workspaceId, id)] as const)));
}

async function currentPlanApplyReview(
  operations: ControlPlaneOperations, plan: StoredGitInstallPlan,
): Promise<OperatorInstallExecutionReview> {
  const preparation = plan.operatorExecutionReview;
  const selected = plan.options.runnerProfileId;
  if (!preparation || !selected || preparation.runnerProfileId !== selected ||
    plan.actorSubject !== plan.createdBy) return { status: "unavailable" };
  try {
    const workspace = await operations.workspaces.getWorkspace(plan.workspaceId);
    if (preparation.scope === "account" &&
      (workspace.type !== "personal" || workspace.ownerUserId !== plan.actorSubject || workspace.archivedAt)) {
      return { status: "unavailable" };
    }
    const catalog = await operations.listRunnerProfiles(plan.actorSubject, plan.workspaceId);
    const profile = catalog.runnerProfiles.find((candidate) => candidate.id === selected);
    if (!profile || profile.lifecycle.state !== "active" || profile.availability.state !== "available" ||
      catalog.operatorRunnerProfileIds?.includes(selected) !== true) return { status: "unavailable" };
    const reviewWorkspaceId = preparation.scope === "account" ? undefined : plan.workspaceId;
    if (!await operations.gitInstallPlans.supportsRunnerPreferences()) return { status: "unavailable" };
    const preference = await operations.gitInstallPlans.readRunnerPreference(plan.actorSubject, reviewWorkspaceId);
    if (preference.revision !== preparation.runnerPreferenceRevision ||
      preference.runnerProfileId !== selected) return { status: "unavailable" };
    const capsuleId = deterministicInitialCapsuleId(plan.id);
    const planRunId = deterministicPlanRunId(plan.id);
    const review = await currentOperatorExecutionReviewFor(operations, {
      accountId: plan.actorSubject,
      ...(reviewWorkspaceId ? { workspaceId: reviewWorkspaceId } : {}),
      runnerProfileId: selected,
      stage: "plan_apply",
      runnerPreferenceRevision: preference.revision,
      installPlanId: plan.id,
      capsuleId,
      planRunId,
    });
    if (review.status === "ready" && review.priceReviewId === preparation.priceReviewId) {
      return { status: "unavailable" };
    }
    return review;
  } catch {
    return { status: "unavailable" };
  }
}

async function assertPlanApplyApprovalForNewWork(
  plan: StoredGitInstallPlan, operations: ControlPlaneOperations,
): Promise<void> {
  const selected = plan.options.runnerProfileId ?? plan.initialConfiguration?.runnerProfileId;
  let operator = plan.operatorExecutionReview !== undefined || plan.runnerComputeProvider === "operator";
  if (plan.mode === "attempt" && selected) {
    const catalog = await operations.listRunnerProfiles(plan.actorSubject, plan.workspaceId);
    const profile = catalog.runnerProfiles.find((candidate) => candidate.id === selected);
    if (!profile || profile.lifecycle.state !== "active" || profile.availability.state !== "available") {
      throw new Error("The selected execution profile is unavailable.");
    }
    operator = operator || catalog.operatorRunnerProfileIds?.includes(selected) === true;
  } else if (!selected) {
    operator = operator || operations.defaultInstallComputeProvider?.(plan.actorSubject, plan.workspaceId) === "operator";
  }
  if (!operator) {
    await assertCustomerPlanApplyCurrent(plan, operations,
      selected ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID);
    return;
  }
  const preparation = plan.operatorExecutionReview;
  const approval = plan.operatorPlanApplyApproval;
  if (plan.mode !== "attempt" || !preparation || !approval) {
    throw permanent("paid_plan_review_required", "Review paid Plan and Apply execution before installing.");
  }
  if (approval.scope !== preparation.scope || approval.runnerProfileId !== selected ||
    approval.runnerPreferenceRevision !== preparation.runnerPreferenceRevision ||
    approval.priceReviewId === preparation.priceReviewId ||
    approval.capsuleId !== deterministicInitialCapsuleId(plan.id) ||
    approval.planRunId !== deterministicPlanRunId(plan.id)) {
    throw permanent("paid_plan_review_changed", "The confirmed Plan and Apply execution changed.");
  }
  const review = await currentPlanApplyReview(operations, plan);
  if (review.status === "unavailable") throw new Error("The Plan and Apply execution review is unavailable.");
  if (review.status !== "ready" || review.priceReviewId !== approval.priceReviewId) {
    throw permanent("paid_plan_review_changed", "The confirmed Plan and Apply execution is no longer current.");
  }
}

async function assertCustomerPlanApplyCurrent(
  plan: StoredGitInstallPlan, operations: ControlPlaneOperations, selected: string,
): Promise<void> {
  const preparation = plan.customerPreparationConsent;
  const approval = plan.customerPlanApplyConsent;
  const scope = preparation && customerPreferenceWorkspace(preparation, plan.workspaceId) === undefined
    ? { personalInstallWorkspaceId: plan.workspaceId } : { workspaceId: plan.workspaceId };
  let admission;
  try { admission = await currentCustomerRunnerAdmission(operations, plan.actorSubject, scope, selected); }
  catch { throw new Error("The registered customer execution destination is unavailable."); }
  if (admission.kind === "unmetered") {
    if (preparation || approval || plan.customerApprovalRequired) {
      throw permanent("customer_execution_consent_changed", "The registered execution destination changed.");
    }
    return;
  }
  if (!preparation || !approval || plan.mode !== "attempt" ||
    preparation.phase !== "source_preparation" || approval.phase !== "plan_apply" ||
    plan.customerApprovalRequired !== true || preparation.actorAccountId !== plan.actorSubject ||
    preparation.workspaceId !== plan.workspaceId || preparation.runnerProfileId !== selected ||
    approval.actorAccountId !== plan.actorSubject || approval.workspaceId !== plan.workspaceId ||
    approval.runnerProfileId !== selected || approval.scope !== preparation.scope ||
    approval.preferenceScope !== preparation.preferenceScope ||
    approval.capsuleId !== deterministicInitialCapsuleId(plan.id) ||
    approval.planRunId !== deterministicPlanRunId(plan.id)) {
    throw permanent("customer_execution_consent_required", "Confirm the customer cloud execution cost before installing.");
  }
  if (!matchesCustomerInstallPreference(plan, approval.runnerPreferenceRevision) ||
    !customerConsentMatches({ ...approval, acceptedCustomerComputeCost: true }, admission,
      selected, approval.runnerPreferenceRevision) ||
    admission.registrationWorkspaceId !== (preparation.scope === "account" ? undefined : plan.workspaceId) ||
    approval.registrationId !== preparation.registrationId ||
    approval.registrationRevision !== preparation.registrationRevision ||
    approval.connectionId !== preparation.connectionId ||
    approval.connectionRevision !== preparation.connectionRevision) {
    throw permanent("customer_execution_consent_changed", "The registered execution destination changed.");
  }
  const preferenceWorkspaceId = customerPreferenceWorkspace(preparation, plan.workspaceId);
  if (preferenceWorkspaceId === undefined) {
    const workspace = await operations.workspaces.getWorkspace(plan.workspaceId);
    if (workspace.id !== plan.workspaceId || workspace.type !== "personal" ||
      workspace.ownerUserId !== plan.actorSubject || workspace.archivedAt) {
      throw permanent("customer_execution_consent_changed", "The personal execution scope changed.");
    }
  }
  const preference = await operations.gitInstallPlans.readRunnerPreference(plan.actorSubject, preferenceWorkspaceId);
  if (preference.runnerProfileId !== selected ||
    preference.revision !== approval.runnerPreferenceRevision) {
    throw permanent("runner_preference_conflict", "Runner settings changed after customer execution consent.");
  }
}

async function planApplyReviewForSheet(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan,
): Promise<GitInstallPlanApplyReview | undefined> {
  if (plan.mode !== "attempt" || plan.phase !== "awaiting_input" ||
    plan.awaitingInput !== "inputs" || !plan.operatorExecutionReview ||
    plan.actorSubject !== ctx.session.subject || !canUseRunnerPreference(ctx)) return undefined;
  const scope = plan.operatorExecutionReview.scope === "account" ? undefined : plan.workspaceId;
  if (await recheckRunnerSettingsAccess(ctx, scope)) return undefined;
  const review = await currentPlanApplyReview(ctx.operations, plan);
  const denied = await recheckRunnerSettingsAccess(ctx, scope);
  if (denied) return undefined;
  return review.status === "ready"
    ? { ...review, capsuleId: deterministicInitialCapsuleId(plan.id), planRunId: deterministicPlanRunId(plan.id) }
    : review;
}

async function confirmPlanApplyReview(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
  acknowledged: GitInstallPlanApplyReviewAcknowledgment | undefined,
  resubmitting: boolean,
): Promise<StoredGitInstallPlan["operatorPlanApplyApproval"] | Response> {
  const preparation = plan.operatorExecutionReview;
  if (!preparation) {
    if (acknowledged) return errorJson("paid_plan_review_not_applicable",
      "This execution review does not belong to the selected destination.", 409, ctx.request);
    const selected = plan.options.runnerProfileId;
    if (!selected) {
      return ctx.operations.defaultInstallComputeProvider?.(plan.actorSubject, plan.workspaceId) === "operator"
        ? paidPreparationRequired(ctx) : undefined;
    }
    const catalog = await selectableRunners(ctx, plan.workspaceId, selected);
    return catalog.operatorIds?.includes(selected) ? paidPreparationRequired(ctx) : undefined;
  }
  const capsuleId = deterministicInitialCapsuleId(plan.id);
  const planRunId = deterministicPlanRunId(plan.id);
  const prior = plan.operatorPlanApplyApproval;
  if (resubmitting && prior) {
    if (acknowledged && (acknowledged.runnerProfileId !== prior.runnerProfileId ||
      acknowledged.runnerPreferenceRevision !== prior.runnerPreferenceRevision ||
      acknowledged.priceReviewId !== prior.priceReviewId ||
      acknowledged.capsuleId !== prior.capsuleId || acknowledged.planRunId !== prior.planRunId)) {
      return errorJson("paid_plan_review_changed", "The confirmed Plan review cannot be replaced.", 409, ctx.request);
    }
    return prior;
  }
  // An older uncertain confirmation may already have committed its Capsule.
  // Permit only the read-only adoption probe; createCapsule refuses new work
  // without a separately accepted second review.
  if (resubmitting && !acknowledged) return undefined;
  const budget = preparation.installBudget;
  if (budget && !acknowledged) {
    if (!canUseRunnerPreference(ctx) || budget.totalMaximumMicros !== 200_000 ||
      budget.capsuleId !== capsuleId || budget.planRunId !== planRunId ||
      budget.planApplyPriceReviewId === preparation.priceReviewId) {
      return errorJson("paid_install_budget_changed", "Review the combined install price again.", 409, ctx.request);
    }
    const reviewWorkspaceId = preparation.scope === "account" ? undefined : plan.workspaceId;
    const preference = await readRunnerPreference(ctx, reviewWorkspaceId);
    if (!preference || preference.revision !== preparation.runnerPreferenceRevision ||
      preference.runnerProfileId !== preparation.runnerProfileId) {
      return errorJson("runner_preference_conflict", "Reload Runner settings and review the execution again.", 409, ctx.request);
    }
    const review = await currentPlanApplyReview(ctx.operations, plan);
    if (review.status !== "ready") return paidPreparationStatusError(ctx, review);
    if (review.priceReviewId !== budget.planApplyPriceReviewId) {
      return errorJson("paid_install_budget_changed", "Review the current Plan and Apply price again.", 409, ctx.request);
    }
    const denied = await recheckRunnerSettingsAccess(ctx, reviewWorkspaceId);
    if (denied) return denied;
    return { scope: preparation.scope, runnerProfileId: preparation.runnerProfileId,
      runnerPreferenceRevision: preparation.runnerPreferenceRevision,
      priceReviewId: review.priceReviewId, capsuleId, planRunId,
      confirmedGeneration: plan.generation };
  }
  if (!acknowledged || !canUseRunnerPreference(ctx)) {
    return errorJson("paid_plan_review_required", "Review the Plan and Apply execution before installing.", 409, ctx.request);
  }
  if (acknowledged.runnerProfileId !== preparation.runnerProfileId ||
    acknowledged.runnerPreferenceRevision !== preparation.runnerPreferenceRevision ||
    acknowledged.capsuleId !== capsuleId || acknowledged.planRunId !== planRunId ||
    acknowledged.priceReviewId === preparation.priceReviewId) {
    return errorJson("paid_plan_review_changed", "Review the current Plan and Apply execution again.", 409, ctx.request);
  }
  const reviewWorkspaceId = preparation.scope === "account" ? undefined : plan.workspaceId;
  const preference = await readRunnerPreference(ctx, reviewWorkspaceId);
  if (!preference || preference.revision !== preparation.runnerPreferenceRevision ||
    preference.runnerProfileId !== preparation.runnerProfileId) {
    return errorJson("runner_preference_conflict", "Reload Runner settings and review the execution again.", 409, ctx.request);
  }
  const review = await currentPlanApplyReview(ctx.operations, plan);
  if (review.status !== "ready") return paidPreparationStatusError(ctx, review);
  if (review.priceReviewId !== acknowledged.priceReviewId) {
    return errorJson("paid_plan_review_changed", "Review the current Plan and Apply execution again.", 409, ctx.request);
  }
  const denied = await recheckRunnerSettingsAccess(ctx, reviewWorkspaceId);
  if (denied) return denied;
  return { scope: preparation.scope, runnerProfileId: preparation.runnerProfileId,
    runnerPreferenceRevision: preparation.runnerPreferenceRevision,
    priceReviewId: review.priceReviewId, capsuleId, planRunId,
    confirmedGeneration: plan.generation };
}

async function confirmCustomerPlanApplyConsent(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
  acknowledged: GitInstallCustomerExecutionConsent | undefined,
  resubmitting: boolean,
): Promise<StoredGitInstallPlan["customerPlanApplyConsent"] | Response> {
  const preparation = plan.customerPreparationConsent;
  if (!preparation) {
    if (acknowledged) return errorJson("customer_execution_consent_not_applicable",
      "This customer execution consent does not belong to the selected destination.", 409, ctx.request);
    return undefined;
  }
  const prior = plan.customerPlanApplyConsent;
  if (resubmitting && prior) {
    if (acknowledged && !customerConsentMatches(acknowledged, {
      kind: "required", registrationId: prior.registrationId,
      registrationRevision: prior.registrationRevision, connectionId: prior.connectionId,
      connectionRevision: prior.connectionRevision, destinationLabel: "",
    }, prior.runnerProfileId, prior.runnerPreferenceRevision)) {
      return errorJson("customer_execution_consent_changed", "The confirmed execution destination cannot be replaced.", 409, ctx.request);
    }
    return prior;
  }
  if (resubmitting && !acknowledged) return undefined; // Adoption probe only.
  if (!acknowledged || !canUseRunnerPreference(ctx)) {
    return errorJson("customer_execution_consent_required",
      "Confirm the external cloud execution cost before installing.", 409, ctx.request);
  }
  const reviewWorkspaceId = preparation.scope === "account" ? undefined : plan.workspaceId;
  const preferenceWorkspaceId = customerPreferenceWorkspace(preparation, plan.workspaceId);
  if (preferenceWorkspaceId === undefined && !await personalReviewWorkspaceIsOwned(ctx, plan.workspaceId)) {
    return errorJson("forbidden", "The personal install namespace changed.", 403, ctx.request);
  }
  const preference = await readRunnerPreference(ctx, preferenceWorkspaceId);
  if (!preference || preference.runnerProfileId !== preparation.runnerProfileId ||
    !matchesCustomerInstallPreference(plan, preference.revision) ||
    (resubmitting && preference.revision !== preparation.runnerPreferenceRevision)) {
    return errorJson("runner_preference_conflict", "Reload Runner settings before installing.", 409, ctx.request);
  }
  let admission;
  try {
    admission = await currentCustomerRunnerAdmission(ctx.operations, plan.actorSubject,
      preferenceWorkspaceId === undefined
        ? { personalInstallWorkspaceId: plan.workspaceId } : { workspaceId: preferenceWorkspaceId },
      preparation.runnerProfileId);
  } catch {
    return errorJson("runner_registration_unavailable", "Reload the current execution destination.", 503, ctx.request);
  }
  if (!customerConsentMatches(acknowledged, admission, preparation.runnerProfileId, preference.revision) ||
    admission.kind !== "required" || admission.registrationWorkspaceId !== reviewWorkspaceId ||
    preparation.registrationId !== admission.registrationId ||
    preparation.registrationRevision !== admission.registrationRevision ||
    preparation.connectionId !== admission.connectionId ||
    preparation.connectionRevision !== admission.connectionRevision) {
    return errorJson("customer_execution_consent_changed", "The registered execution destination changed.", 409, ctx.request);
  }
  const denied = await recheckRunnerSettingsAccess(ctx, reviewWorkspaceId);
  if (denied) return denied;
  return { ...preparation, phase: "plan_apply", runnerPreferenceRevision: preference.revision,
    capsuleId: deterministicInitialCapsuleId(plan.id),
    planRunId: deterministicPlanRunId(plan.id), confirmedGeneration: plan.generation };
}

// Keep the internal profile, backend and credential policy server-side.
// A catalog outage must not prevent recovery of an existing attempt.
function installComputeProvider(
  ctx: ControlDispatchContext,
  workspaceId: string,
  selected: string | undefined,
  catalog: Awaited<ReturnType<typeof selectableRunners>> | undefined,
) {
  if (selected === undefined) return ctx.operations.defaultInstallComputeProvider?.(ctx.session.subject, workspaceId);
  if (!catalog?.ids.includes(selected)) return undefined;
  return catalog.operatorIds?.includes(selected) ? "operator" as const : "customer" as const;
}

function paidPreparationRequired(ctx: ControlDispatchContext): Response {
  return errorJson("paid_execution_review_required",
    "Review the selected execution price and payer before starting Source preparation.", 409, ctx.request);
}

function paidPreparationStatusError(ctx: ControlDispatchContext, review: OperatorInstallExecutionReview): Response {
  const codes = {
    unavailable: "runner_host_unavailable",
    connection_required: "runner_connection_missing",
    connection_expired: "runner_connection_expired",
    connection_unverified: "runner_connection_unverified",
    connection_ambiguous: "runner_connection_ambiguous",
    connection_host_mismatch: "runner_connection_host_mismatch",
    payment_required: "payment_required",
    payment_method_required: "runner_payment_method_required",
    billing_permission_required: "runner_billing_permission_required",
    spending_limit_reached: "runner_spending_limit_reached",
  } as const;
  const code = review.status === "ready" ? "paid_execution_review_changed" : codes[review.status];
  return errorJson(code, "The selected execution destination is not ready for reviewed preparation.",
    review.status === "unavailable" ? 503 : 409, ctx.request);
}

async function personalReviewWorkspaceIsOwned(
  ctx: ControlDispatchContext, workspaceId: string,
): Promise<boolean> {
  try {
    const workspace = await ctx.operations.workspaces.getWorkspace(workspaceId);
    return workspace.id === workspaceId && workspace.type === "personal" &&
      workspace.ownerUserId === ctx.session.subject && !workspace.archivedAt;
  } catch {
    return false;
  }
}

async function paidPreparationReviewAtCreate(
  ctx: ControlDispatchContext,
  workspaceId: string,
  accountInstall: boolean,
  selected: string | undefined,
  catalog: Awaited<ReturnType<typeof selectableRunners>> | undefined,
  acknowledged: GitInstallExecutionReviewAcknowledgment | undefined,
): Promise<StoredGitInstallPlan["operatorExecutionReview"] | Response> {
  const operator = selected !== undefined && catalog?.operatorIds?.includes(selected) === true;
  if (!operator) {
    if (acknowledged) return errorJson("paid_execution_review_not_applicable",
      "The reviewed paid execution does not match this selection.", 409, ctx.request);
    if (!selected && ctx.operations.defaultInstallComputeProvider?.(ctx.session.subject, workspaceId) === "operator") {
      return paidPreparationRequired(ctx);
    }
    return undefined;
  }
  if (!acknowledged || acknowledged.runnerProfileId !== selected || !canUseRunnerPreference(ctx)) {
    return paidPreparationRequired(ctx);
  }
  if (accountInstall && !await personalReviewWorkspaceIsOwned(ctx, workspaceId)) {
    return errorJson("forbidden", "The personal install namespace changed.", 403, ctx.request);
  }
  const reviewWorkspaceId = accountInstall ? undefined : workspaceId;
  let preference;
  try {
    preference = await readRunnerPreference(ctx, reviewWorkspaceId);
  } catch {
    return runnerSettingsUnavailable(ctx);
  }
  if (!preference || preference.revision !== acknowledged.runnerPreferenceRevision ||
    preference.runnerProfileId !== selected) {
    return errorJson("runner_preference_conflict", "Reload Runner settings and review the execution again.", 409, ctx.request);
  }
  const review = await currentOperatorExecutionReview(ctx, reviewWorkspaceId, selected);
  if (review.status !== "ready") return paidPreparationStatusError(ctx, review);
  if (acknowledged.totalInstallMaximumMicros === 200_000 && review.totalInstallMaximumMicros !== 200_000) {
    return errorJson("paid_install_budget_unavailable", "The combined install price review is unavailable.", 503, ctx.request);
  }
  if (review.priceReviewId !== acknowledged.priceReviewId) {
    return errorJson("paid_execution_review_changed", "Review the current execution price again.", 409, ctx.request);
  }
  const denied = await recheckRunnerSettingsAccess(ctx, reviewWorkspaceId);
  if (denied) return denied;
  return {
    scope: accountInstall ? "account" : "workspace",
    runnerProfileId: selected,
    runnerPreferenceRevision: preference.revision,
    priceReviewId: review.priceReviewId,
  };
}

function validReviewedDeclarations(declarations: ReviewedInitialCreation["scope"]["declaredResources"]): boolean {
  if (declarations === undefined) return true;
  if (!isRecord(declarations)) return false;
  const entries = Object.entries(declarations);
  return entries.length > 0 && entries.length <= 64 &&
    entries.every(([type, count]) => isOpenTofuIdentifier(type) &&
      Number.isSafeInteger(count) && count > 0 && count <= 64) &&
    entries.reduce((total, [, count]) => total + count, 0) <= 64;
}

/** Compatibility sees all declared blocks, including those with count = 0.
 * Only an exact, separately reviewed inventory may differ from the create limit. */
function matchesInitialResourceReview(
  scope: ReviewedInitialCreation["scope"], resources: readonly CapsuleResourceSummary[],
): boolean {
  const declarations = scope.declaredResources;
  if (!validReviewedDeclarations(declarations) || !scope.allowedResources.length) return false;
  const seen = new Set<string>();
  let total = 0;
  for (const resource of resources) {
    const count = resource.count ?? 1;
    if (resource.allowed !== true || !Number.isSafeInteger(count) || count < 1) return false;
    if (declarations) {
      if (seen.has(resource.type) || !Object.hasOwn(declarations, resource.type) ||
        declarations[resource.type] !== count) return false;
      seen.add(resource.type);
    } else if (!scope.allowedResources.some((entry) => entry.type === resource.type)) return false;
    total += count;
  }
  return declarations ? seen.size === Object.keys(declarations).length : total <= scope.maxAdditions;
}

/** Both the initial Store offer and the prepared sheet use the same Host limits. */
function matchesInitialCreateOffer(
  scope: ReviewedInitialCreation["scope"] | undefined,
  runnerProfileId: string,
  ref: string,
): scope is ReviewedInitialCreation["scope"] {
  return !!scope && validInstallerMcpReview(scope.installerMcp) &&
    validReviewedDeclarations(scope.declaredResources) && scope.runnerProfileId === runnerProfileId &&
    ref === scope.sourceCommit && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(ref) &&
    CONNECTION_REFERENCE_PATTERN.test(scope.connectionId) &&
    Number.isSafeInteger(scope.maxAdditions) && scope.maxAdditions >= 1 && scope.maxAdditions <= 64 &&
    Array.isArray(scope.allowedResources) && scope.allowedResources.length >= 1 &&
    scope.allowedResources.length <= 64 &&
    scope.allowedResources.every((item) =>
      typeof item?.providerSource === "string" && item.providerSource.length <= 256 &&
      normalizeProviderSourceAddress(item.providerSource) === item.providerSource &&
      typeof item.type === "string" && item.type.length >= 1 && item.type.length <= 128);
}

async function paidInstallBudgetAtCreate(
  ctx: ControlDispatchContext, workspaceId: string, accountInstall: boolean,
  installPlanId: string,
  preparation: StoredGitInstallPlan["operatorExecutionReview"] | undefined,
  acknowledged: GitInstallExecutionReviewAcknowledgment | undefined,
  attempt: CreateGitInstallAttemptRequest,
): Promise<NonNullable<NonNullable<StoredGitInstallPlan["operatorExecutionReview"]>["installBudget"]> | undefined | Response> {
  if (acknowledged?.totalInstallMaximumMicros !== 200_000) return undefined;
  if (!preparation || !ctx.operations.readOperatorInitialInstallBudgetReview) {
    return errorJson("paid_install_budget_unavailable", "The combined install price review is unavailable.", 503, ctx.request);
  }
  const capsuleId = deterministicInitialCapsuleId(installPlanId);
  const planRunId = deterministicPlanRunId(installPlanId);
  const installSource = acknowledged.createWhenReady === true
    ? { url: attempt.source.url, ref: attempt.source.ref ?? "HEAD",
        path: attempt.source.path ?? ".", modulePath: attempt.options?.modulePath ?? "." }
    : undefined;
  let review;
  try {
    review = await ctx.operations.readOperatorInitialInstallBudgetReview({
      accountId: ctx.session.subject,
      ...(accountInstall ? {} : { workspaceId }),
      runnerProfileId: preparation.runnerProfileId,
      runnerPreferenceRevision: preparation.runnerPreferenceRevision,
      installPlanId, capsuleId, planRunId,
      ...(installSource ? { installSource } : {}),
    });
  } catch {
    return errorJson("paid_install_budget_unavailable", "The combined install price review is unavailable.", 503, ctx.request);
  }
  if (review.status !== "ready") return paidPreparationStatusError(ctx, review);
  if (review.totalInstallMaximumMicros !== 200_000 ||
    !PRICE_REVIEW_ID.test(review.preparationPriceReviewId) ||
    !PRICE_REVIEW_ID.test(review.planApplyPriceReviewId) ||
    review.preparationPriceReviewId !== preparation.priceReviewId ||
    review.planApplyPriceReviewId === preparation.priceReviewId) {
    return errorJson("paid_install_budget_changed", "The combined install price review changed.", 409, ctx.request);
  }
  const createScope = review.createScope;
  if (acknowledged.createWhenReady === true &&
    (!installSource || !matchesInitialCreateOffer(createScope, preparation.runnerProfileId, installSource.ref) ||
      (acknowledged.allowInstallerMcp === true) !== (createScope.installerMcp !== undefined))) {
    return errorJson("automatic_create_unavailable", "This release cannot use automatic first creation.", 409, ctx.request);
  }
  if (accountInstall && !await personalReviewWorkspaceIsOwned(ctx, workspaceId)) {
    return errorJson("forbidden", "The personal install namespace changed.", 403, ctx.request);
  }
  let preference;
  try {
    preference = await readRunnerPreference(ctx, accountInstall ? undefined : workspaceId);
  } catch {
    return runnerSettingsUnavailable(ctx);
  }
  if (!preference || preference.revision !== preparation.runnerPreferenceRevision ||
    preference.runnerProfileId !== preparation.runnerProfileId) {
    return errorJson("runner_preference_conflict", "Reload Runner settings and review the execution again.", 409, ctx.request);
  }
  const denied = await recheckRunnerSettingsAccess(ctx, accountInstall ? undefined : workspaceId);
  if (denied) return denied;
  return { totalMaximumMicros: 200_000, planApplyPriceReviewId: review.planApplyPriceReviewId,
    capsuleId, planRunId,
    ...(acknowledged.createWhenReady === true && createScope && installSource
      ? { createWhenReady: { scope: createScope, installSource,
          ...(acknowledged.completeInBackground === true ? { completeInBackground: true as const } : {}) } } : {}) };
}

async function customerPreparationAtCreate(
  ctx: ControlDispatchContext,
  workspaceId: string,
  accountInstall: boolean,
  selected: string | undefined,
  catalog: Awaited<ReturnType<typeof selectableRunners>> | undefined,
  consent: GitInstallCustomerExecutionConsent | undefined,
): Promise<StoredGitInstallPlan["customerPreparationConsent"] | Response> {
  if (!selected || catalog?.operatorIds?.includes(selected)) {
    if (!selected) {
      try {
        const defaultAdmission = await currentCustomerRunnerAdmission(
          ctx.operations, ctx.session.subject,
          accountInstall ? {} : { workspaceId }, DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
        );
        if (defaultAdmission.kind === "required") {
          return errorJson("customer_execution_consent_required",
            "Choose and confirm the registered customer execution destination.", 409, ctx.request);
        }
      } catch {
        return errorJson("runner_registration_unavailable", "Reload the current execution destination.", 503, ctx.request);
      }
    }
    return consent ? errorJson("customer_execution_consent_not_applicable",
      "This customer execution consent does not match the selected destination.", 409, ctx.request) : undefined;
  }
  const reviewWorkspaceId = accountInstall ? undefined : workspaceId;
  let admission;
  try {
    admission = await currentCustomerRunnerAdmission(
      ctx.operations, ctx.session.subject,
      accountInstall && canUseRunnerPreference(ctx) ? { personalInstallWorkspaceId: workspaceId } :
        { workspaceId: reviewWorkspaceId }, selected,
    );
  } catch {
    return errorJson("runner_registration_unavailable", "Reload the current execution destination.", 503, ctx.request);
  }
  if (admission.kind === "unmetered") {
    return consent ? errorJson("customer_execution_consent_not_applicable",
      "This execution destination does not use a registered customer Runner.", 409, ctx.request) : undefined;
  }
  if (!consent || !canUseRunnerPreference(ctx)) {
    return errorJson("customer_execution_consent_required",
      "Confirm the external cloud execution cost before preparing this app.", 409, ctx.request);
  }
  if (accountInstall && !await personalReviewWorkspaceIsOwned(ctx, workspaceId)) {
    return errorJson("forbidden", "The personal install namespace changed.", 403, ctx.request);
  }
  const preference = await readRunnerPreference(ctx, reviewWorkspaceId);
  if (!preference || preference.runnerProfileId !== selected ||
    consent.runnerPreferenceRevision !== preference.revision) {
    return errorJson("runner_preference_conflict", "Reload the selected Runner and confirm again.", 409, ctx.request);
  }
  if (!customerConsentMatches(consent, admission, selected, preference.revision)) {
    return errorJson("customer_execution_consent_changed", "The registered execution destination changed.", 409, ctx.request);
  }
  const denied = await recheckRunnerSettingsAccess(ctx, admission.registrationWorkspaceId);
  if (denied) return denied;
  const scoped = admission.registrationWorkspaceId !== undefined;
  return { phase: "source_preparation", scope: scoped ? "workspace" : "account",
    ...(scoped && accountInstall ? { preferenceScope: "account" as const } : {}),
    actorAccountId: ctx.session.subject, workspaceId, runnerProfileId: selected,
    runnerPreferenceRevision: preference.revision,
    registrationId: admission.registrationId,
    registrationRevision: admission.registrationRevision,
    connectionId: admission.connectionId, connectionRevision: admission.connectionRevision };
}

/** Recheck the accepted paid preparation before every pre-app execution phase. */
async function assertPreinstallExecutionReview(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan,
): Promise<void> {
  const selected = plan.options.runnerProfileId ?? plan.initialConfiguration?.runnerProfileId;
  if (!selected) {
    if (plan.runnerComputeProvider === "operator" ||
      ctx.operations.defaultInstallComputeProvider?.(plan.actorSubject, plan.workspaceId) === "operator") {
      throw permanent("paid_execution_review_required", "Review paid execution before preparing this app.");
    }
    await assertCustomerPreparationCurrent(ctx, plan, DEFAULT_OPENTOFU_RUNNER_PROFILE_ID);
    return;
  }
  const catalog = await selectableRunners(ctx, plan.workspaceId, selected);
  if (!catalog.ids.includes(selected)) throw new Error("The selected execution profile is unavailable.");
  const operator = catalog.operatorIds?.includes(selected) === true;
  const accepted = plan.operatorExecutionReview;
  if (!operator) {
    if (accepted || plan.runnerComputeProvider === "operator") {
      throw permanent("paid_execution_review_changed", "The reviewed execution payer changed.");
    }
    await assertCustomerPreparationCurrent(ctx, plan, selected);
    return;
  }
  if (plan.mode !== "attempt" || !accepted || accepted.runnerProfileId !== selected ||
    plan.actorSubject !== plan.createdBy || !canUseRunnerPreference(ctx) ||
    ctx.session.subject !== plan.actorSubject) {
    throw permanent("paid_execution_review_required", "Review paid execution before preparing this app.");
  }
  const accountScope = accepted.scope === "account";
  if (accountScope && !await personalReviewWorkspaceIsOwned(ctx, plan.workspaceId)) {
    throw permanent("paid_execution_review_changed", "The personal execution scope changed.");
  }
  const reviewWorkspaceId = accountScope ? undefined : plan.workspaceId;
  const preference = await readRunnerPreference(ctx, reviewWorkspaceId);
  if (!preference || preference.revision !== accepted.runnerPreferenceRevision ||
    preference.runnerProfileId !== selected) {
    throw permanent("runner_preference_conflict", "Runner settings changed after the paid execution review.");
  }
  const review = await currentOperatorExecutionReview(ctx, reviewWorkspaceId, selected, plan.id);
  if (review.status === "unavailable") throw new Error("The execution offer is temporarily unavailable.");
  if (review.status !== "ready" || review.priceReviewId !== accepted.priceReviewId) {
    throw permanent("paid_execution_review_changed", "The paid execution review is no longer current.");
  }
  const denied = await recheckRunnerSettingsAccess(ctx, reviewWorkspaceId);
  if (denied) throw permanent("forbidden", "Execution access changed after review.");
}

async function assertCustomerPreparationCurrent(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan, selected: string,
): Promise<void> {
  const consent = plan.customerPreparationConsent;
  const reviewWorkspaceId = consent?.scope === "account" ? undefined : plan.workspaceId;
  let admission;
  try {
    admission = await currentCustomerRunnerAdmission(ctx.operations, plan.actorSubject,
      reviewWorkspaceId ? { workspaceId: reviewWorkspaceId } : {}, selected);
  } catch {
    throw new Error("The registered customer execution destination is unavailable.");
  }
  if (admission.kind === "unmetered") {
    if (consent || plan.customerApprovalRequired) {
      throw permanent("customer_execution_consent_changed", "The registered execution destination changed.");
    }
    return;
  }
  if (!consent || consent.phase !== "source_preparation" ||
    consent.actorAccountId !== plan.actorSubject || consent.workspaceId !== plan.workspaceId ||
    consent.runnerProfileId !== selected || plan.customerApprovalRequired !== true ||
    ctx.session.subject !== plan.actorSubject || !canUseRunnerPreference(ctx)) {
    throw permanent("customer_execution_consent_required", "Confirm the customer cloud execution cost before preparing.");
  }
  const preferenceWorkspaceId = customerPreferenceWorkspace(consent, plan.workspaceId);
  if (preferenceWorkspaceId === undefined && !await personalReviewWorkspaceIsOwned(ctx, plan.workspaceId)) {
    throw permanent("customer_execution_consent_changed", "The personal execution scope changed.");
  }
  const preference = await readRunnerPreference(ctx, preferenceWorkspaceId);
  if (!preference || preference.runnerProfileId !== selected ||
    preference.revision !== consent.runnerPreferenceRevision) {
    throw permanent("runner_preference_conflict", "Runner settings changed after customer execution consent.");
  }
  if (!customerConsentMatches({ ...consent, acceptedCustomerComputeCost: true },
    admission, selected, preference.revision)) {
    throw permanent("customer_execution_consent_changed", "The registered execution destination changed.");
  }
  const denied = await recheckRunnerSettingsAccess(ctx, reviewWorkspaceId);
  if (denied) throw permanent("forbidden", "Execution access changed after confirmation.");
}

/** Match the app's saved execution target, never the user's next-install preference. */
export async function revisionComputeProvider(
  ctx: ControlDispatchContext, workspaceId: string, runnerId: string | undefined,
) {
  if (ctx.session.appIds !== undefined || ctx.session.workspaceId !== undefined) return undefined;
  const catalog = runnerId ? await selectableRunners(ctx, workspaceId, runnerId) : undefined;
  return installComputeProvider(ctx, workspaceId, runnerId, catalog);
}

async function selectableRunners(ctx: ControlDispatchContext, workspaceId?: string, selectedProfileId?: string): Promise<{
  ids: string[]; operatorIds?: string[]; customerIds?: string[];
  names?: Record<string, string>; images?: ListOpenGitInstallPlansResponse["runnerImages"];
}> {
  if (ctx.session.appIds !== undefined || ctx.session.workspaceId !== undefined ||
    typeof ctx.operations.listRunnerProfiles !== "function") return { ids: [] };
  try {
    const { runnerProfiles, runnerConnectionNames, runnerImages, operatorRunnerProfileIds } =
      await ctx.operations.listRunnerProfiles(ctx.session.subject, workspaceId, selectedProfileId);
    const operator = new Set(operatorRunnerProfileIds);
    const standardId = selectedProfileId && runnerImages && Object.hasOwn(runnerImages, selectedProfileId)
      ? runnerImages[selectedProfileId]?.standardProfileId : undefined;
    const activeCandidates = [...new Set(runnerProfiles.filter((p) =>
      (selectedProfileId === undefined || p.id === selectedProfileId || p.id === standardId) &&
      p.lifecycle.state === "active" && p.availability.state === "available" &&
      typeof p.id === "string" && RUNNER_CHOICE.test(p.id)
    ).map((p) => p.id))].sort();
    const active = ctx.operations.installSourceSyncRunnerAvailable
      ? (await Promise.all(activeCandidates.map(async (id) =>
          await ctx.operations.installSourceSyncRunnerAvailable!(id) ? id : undefined)))
        .filter((id): id is string => id !== undefined)
      : activeCandidates;
    const images = new Map<string, NonNullable<ListOpenGitInstallPlansResponse["runnerImages"]>[string]>();
    const ids = active.filter((id) => {
      if (!runnerImages || !Object.hasOwn(runnerImages, id)) return true;
      const image = runnerImages[id];
      const standard = image && runnerImages[image.standardProfileId];
      if (!image || !standard || !active.includes(image.standardProfileId) ||
          standard.standardProfileId !== image.standardProfileId ||
          operator.has(id) !== operator.has(image.standardProfileId) ||
          !/^sha256:[a-f0-9]{64}$/.test(image.digest) || !/^sha256:[a-f0-9]{64}$/.test(standard.digest) ||
          (id === image.standardProfileId) !== (image.digest === standard.digest) ||
          !runnerConnectionNames?.[id] || runnerConnectionNames[id] !== runnerConnectionNames[image.standardProfileId] ||
          !/^[a-zA-Z0-9][a-zA-Z0-9 ._+-]{0,63}$/.test(image.label) ||
          !/^[a-zA-Z0-9][a-zA-Z0-9 ._+-]{0,63}$/.test(standard.label)) return false;
      images.set(id, { standardProfileId: image.standardProfileId, digest: image.digest, label: image.label });
      return true;
    });
    if (!ctx.operations.customerRunnerApprovalRequired && ctx.operations.runnerRegistrations) {
      throw new CustomerRunnerAdmissionUnavailable();
    }
    const customerIds = ctx.operations.customerRunnerApprovalRequired
      ? (await Promise.all(ids.filter((id) => !operator.has(id)).map(async (id) =>
          await ctx.operations.customerRunnerApprovalRequired!(id) ? id : undefined)))
        .filter((id): id is string => id !== undefined)
      : [];
    const names = ids.flatMap((id) => {
      const name = runnerConnectionNames?.[id];
      return typeof name === "string" && name.trim() ? [[id, name.trim().slice(0, 128)]] : [];
    });
    return { ids, operatorIds: ids.filter((id) => operator.has(id)),
      ...(customerIds.length ? { customerIds } : {}),
      ...(names.length ? { names: Object.fromEntries(names) } : {}),
      ...(images.size ? { images: Object.fromEntries(images) } : {}) };
  } catch {
    return { ids: [] };
  }
}

/** Whether the attempt's Capsule is still a never-applied install. */
async function attemptCapsuleState(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
): Promise<"none" | "unapplied" | "applied" | "gone"> {
  if (!plan.capsuleId) return "none";
  const capsule = await getCapsuleIfPresent(ctx.operations, plan.capsuleId);
  if (!capsule || capsule.status === "destroyed") return "gone";
  return capsuleHasAppliedState(capsule) ? "applied" : "unapplied";
}

/**
 * Read-only: why an attempt can no longer advance. Expiry applies only before
 * the Capsule exists; a replaced management epoch matters only while the
 * attempt idles in `awaiting_input` (any advance re-checks it atomically).
 */
async function attemptInvalidation(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
): Promise<GitInstallPlanInvalidation | undefined> {
  if (plan.mode !== "attempt") return undefined;
  if (attemptIsExpired(plan, Date.now())) return "install_attempt_expired";
  if (
    plan.phase === "awaiting_input" &&
    !(await originalAdmissionIsCurrent(ctx, plan))
  ) {
    return "workspace_management_changed";
  }
  return undefined;
}

const INVALIDATION_MESSAGES: Readonly<Record<GitInstallPlanInvalidation, string>> = {
  install_attempt_expired:
    "This install attempt expired before its app was created; discard it and start again.",
  workspace_management_changed:
    "Workspace management changed while this install attempt waited for input; discard it and start again.",
};

async function originalAdmissionIsCurrent(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
): Promise<boolean> {
  const original = plan.workspaceManagementAuthority;
  if (!original) return false;
  try {
    const current = await ctx.operations.workspaces.captureManagementAuthority(
      plan.workspaceId,
    );
    return current.managementEpoch === original.managementEpoch;
  } catch (error) {
    // Only a definite admission refusal proves the epoch is gone; any other
    // failure is not evidence against the attempt.
    if (error instanceof WorkspaceManagementAdmissionConflictError) return false;
    return true;
  }
}

const DISCARD_REFUSAL_RESPONSES = {
  capsule_identity_conflict: {
    status: 409,
    code: "capsule_identity_conflict",
    message: "The Capsule does not belong to this install attempt.",
  },
  install_attempt_applied: {
    status: 409,
    code: "install_attempt_applied",
    message: "This app was already installed; uninstall it from its app page instead.",
  },
  abandon_refused: {
    status: 409,
    code: "install_attempt_discard_refused",
    message: "Takosumi could not abandon the app this attempt created; it may be installing now.",
  },
  not_found: {
    status: 404,
    code: "not_found",
    message: "Install plan not found.",
  },
  busy: {
    status: 409,
    code: "reconcile_in_progress",
    message: "Another reconciler currently owns this install plan; retry the discard.",
  },
  conflict: {
    status: 409,
    code: "install_plan_generation_conflict",
    message: "The install plan changed; read it and retry explicitly.",
  },
} satisfies Record<GitInstallPlanDiscardFailure["kind"], {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}>;

function discardRefusal(
  ctx: ControlDispatchContext,
  result: GitInstallPlanDiscardFailure,
): Response {
  const { code, message, status } = DISCARD_REFUSAL_RESPONSES[result.kind];
  const reason = result.kind === "abandon_refused" ? result.reason : undefined;
  return errorJson(
    code,
    message,
    status,
    ctx.request,
    {},
    reason ? { reason } : undefined,
  );
}

/**
 * DELETE /api/v1/install-plans/:id — the creator discards an attempt, or an
 * install plan that has not recorded its Capsule yet. Both use the same
 * lease-free CAS steps; a never-applied Capsule committed without an
 * acknowledgement is abandoned exactly as an attempt's is.
 */
async function discardInstallAttempt(
  ctx: ControlDispatchContext,
  stored: StoredGitInstallPlan,
): Promise<Response> {
  if (stored.mode !== "attempt" && !nonAttemptPlanIsDiscardable(stored)) {
    return errorJson(
      "install_plan_not_attempt",
      "This install plan already created its app; manage the app from its page instead. Only install attempts and install plans that have not created their app can be discarded.",
      409,
      ctx.request,
    );
  }
  if (stored.actorSubject !== ctx.session.subject) {
    return errorJson(
      "forbidden",
      "Only the member who started this install can discard it.",
      403,
      ctx.request,
    );
  }
  const expectedGeneration = await discardExpectedGeneration(ctx.request, ctx.url);
  if (expectedGeneration === undefined) {
    return errorJson(
      "invalid_request",
      "Discarding an install plan requires its exact expectedGeneration.",
      400,
      ctx.request,
    );
  }
  if (stored.phase === "discarded") {
    await retireDiscardedPlanSource(ctx.operations, stored);
    return await installPlanJson(ctx, stored);
  }
  if (stored.generation !== expectedGeneration) {
    return generationConflict(ctx);
  }
  const result = await discardGitInstallPlan(ctx.operations, stored, stored.mode === "attempt"
    ? {
        code: "install_attempt_discarded",
        message: "The install attempt was discarded.",
      }
    : {
        code: "install_plan_discarded",
        message: "The install plan was discarded before it created its app.",
      });
  if (!result.ok) return discardRefusal(ctx, result);
  return await installPlanJson(ctx, result.plan);
}

async function discardExpectedGeneration(
  request: Request,
  url: URL,
): Promise<number | undefined> {
  const query = url.searchParams.get("expectedGeneration");
  const text = await readBoundedRequestText(request, 16 * 1024);
  if (text.trim() !== "") {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (
      query !== null || !isRecord(body) ||
      !hasOnlyKeys(body, ["expectedGeneration"])
    ) return undefined;
    return generationValue(body.expectedGeneration);
  }
  if (query === null || !/^(0|[1-9][0-9]{0,15})$/u.test(query)) return undefined;
  return generationValue(Number(query));
}

function generationValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function generationConflict(ctx: ControlDispatchContext): Response {
  return errorJson(
    "install_plan_generation_conflict",
    "The install plan changed; read it and answer again.",
    409,
    ctx.request,
  );
}

/**
 * The creator's write found the attempt can no longer advance: discard it
 * (cleanup belongs to this request) and answer with the standard envelope.
 */
async function discardInvalidAttempt(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
  invalidation: GitInstallPlanInvalidation,
  reason: string = invalidation,
): Promise<Response> {
  const discarded = await discardGitInstallPlan(ctx.operations, plan, {
    code: invalidation,
    message: INVALIDATION_MESSAGES[invalidation],
  });
  if (!discarded.ok) return discardRefusal(ctx, discarded);
  return errorJson(
    "install_attempt_invalid",
    INVALIDATION_MESSAGES[invalidation],
    409,
    ctx.request,
    {},
    { reason },
  );
}

/** Retry the read of a pinned snapshot, never Git fetch, Plan or Apply.
 * A revision, a paid host or an app that might already exist must use its
 * own recovery workflow. A public display hint is never an admission. */
function canRetryCustomerInspection(ctx: ControlDispatchContext, plan: StoredGitInstallPlan): boolean {
  const prior = plan.customerPreparationConsent;
  return plan.phase === "failed" && plan.mode === "attempt" && plan.operation === "install" &&
    (plan.diagnostic?.code === "install_module_inspection_failed" ||
      plan.diagnostic?.code === "generic_opentofu_compatibility_analysis_failed") &&
    plan.runnerComputeProvider === "customer" && plan.customerApprovalRequired === true &&
    prior?.phase === "source_preparation" && prior.actorAccountId === ctx.session.subject &&
    prior.workspaceId === plan.workspaceId && prior.runnerProfileId === plan.options.runnerProfileId &&
    canUseRunnerPreference(ctx) && plan.actorSubject === ctx.session.subject && plan.createdBy === ctx.session.subject &&
    !plan.delegateCapsuleId && !plan.operatorExecutionReview && !plan.customerPlanApplyConsent &&
    !plan.capsuleId && !plan.planRunId && !plan.creationAttempted && !plan.revision && !plan.preflight &&
    !plan.backgroundPlanAccepted && !plan.backgroundPreparationCutoff && !!plan.workspaceManagementAuthority &&
    !!plan.expiresAt && Date.parse(plan.expiresAt) > Date.now() &&
    plan.sourceId === deterministicInstallSourceId(plan.id) && !!plan.sourceSyncRunId && !!plan.sourceSnapshotId &&
    !!plan.compatibilityCheckRunId && !!plan.compatibilityReportId && !!plan.compatibilityRequestDigest &&
    !!plan.installConfigBaseId && !!plan.installConfigBaseDigest && !!plan.installModulePath;
}

async function retryCustomerInspection(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan, approval: GitInstallCustomerExecutionConsent,
): Promise<Response> {
  const refuse = () => errorJson("install_inspection_conflict",
    "The saved source or the execution destination changed. Reload this install.", 409, ctx.request);
  const prior = plan.customerPreparationConsent;
  const authority = plan.workspaceManagementAuthority;
  if (!canRetryCustomerInspection(ctx, plan) || !prior || !prior.runnerPreferenceRevision ||
    !authority || !plan.sourceId || !plan.sourceSnapshotId || !plan.sourceSyncRunId ||
    !plan.compatibilityCheckRunId || !plan.compatibilityReportId) return refuse();
  const operations = ctx.operations;
  const selected = prior.runnerProfileId;
  try {
    // Rebuild both identities before accepting another inspection. Neither
    // the latest branch head nor an unrelated failed Run is a valid input.
    const [sourceRead, sync, snapshot, base, reportRead, run] = await Promise.all([
      operations.getSource(plan.sourceId), operations.getSourceSyncRun(plan.sourceSyncRunId),
      sourceSnapshotById(operations, plan.sourceId, plan.sourceSnapshotId),
      resolveStoreBaseInstallConfig(operations),
      operations.getCompatibilityReport(plan.compatibilityReportId), operations.getRun(plan.compatibilityCheckRunId),
    ]);
    const source = sourceRead.source;
    const origin = await installSourceSyncEvidence(plan, plan.sourceId);
    if (!base.ok || !plan.installConfigBaseDigest || source.status !== "active" || !sourceMatchesPlan(source, plan) ||
      sync.kind !== "source_sync" || sync.status !== "succeeded" || sync.id !== origin.runId ||
      sync.workspaceId !== plan.workspaceId || sync.sourceId !== source.id || sync.runnerProfileId !== selected ||
      sync.intent !== "manual_plan" || sync.url !== source.url || sync.ref !== plan.source.ref ||
      sync.path !== plan.source.path || sync.snapshotId !== snapshot.id || origin.snapshotId !== snapshot.id ||
      !snapshotMatchesPlan(snapshot, plan) || snapshot.fetchedByRunId !== sync.id ||
      !snapshot.archiveDigest || snapshot.archiveDigest !== sync.archiveDigest ||
      snapshot.archiveRef !== sync.archiveRef || snapshot.resolvedCommit !== sync.resolvedCommit ||
      snapshot.archiveSizeBytes !== sync.archiveSizeBytes || !snapshot.archiveSizeBytes ||
      run.status !== "failed" || !run.finishedAt || run.capsuleId !== undefined) return refuse();
    const module = resolveRepoOwnedInstallModulePath({ sourceSnapshot: snapshot, modulePath: plan.options.modulePath });
    if (!module.ok || module.modulePath !== plan.installModulePath || base.installConfig.id !== plan.installConfigBaseId ||
      await stableJsonDigest(base.installConfig) !== plan.installConfigBaseDigest) return refuse();
    const evidence = await installPlanCompatibilityEvidence({ plan, source, snapshot,
      installConfigBaseId: base.installConfig.id, installConfigBaseDigest: plan.installConfigBaseDigest,
      modulePath: module.modulePath, rootProviderRequirements: module.rootProviderRequirements });
    if (evidence.requestDigest !== plan.compatibilityRequestDigest ||
      evidence.runId !== plan.compatibilityCheckRunId || evidence.reportId !== plan.compatibilityReportId) return refuse();
    assertCompatibilityEvidenceMatches({ compatibility: { report: reportRead.report, run },
      plan, source, snapshot, modulePath: module.modulePath, evidence });
    try {
      await operations.capsules.getCapsule(deterministicInitialCapsuleId(plan.id));
      return refuse();
    } catch (cause) {
      if (controllerErrorCode(cause) !== "not_found") throw cause;
    }
    await assertClaimableSourceConnection(source, plan, operations);
    const catalog = await selectableRunners(ctx, plan.workspaceId, selected);
    if (!catalog.ids.includes(selected) || catalog.operatorIds?.includes(selected)) return refuse();
    const current = await customerPreparationAtCreate(ctx, plan.workspaceId,
      customerPreferenceWorkspace(prior, plan.workspaceId) === undefined, selected, catalog, approval);
    if (current instanceof Response) return current;
    if (!current || !current.runnerPreferenceRevision || current.runnerPreferenceRevision < prior.runnerPreferenceRevision ||
      current.scope !== prior.scope || current.preferenceScope !== prior.preferenceScope ||
      current.connectionId !== prior.connectionId || current.connectionRevision !== prior.connectionRevision ||
      current.registrationId !== prior.registrationId || current.registrationRevision !== prior.registrationRevision) return refuse();
    const now = new Date().toISOString();
    if (!(Date.parse(plan.expiresAt!) > Date.parse(now))) return refuse();
    const { completedAt: _completed, diagnostic: _diagnostic, compatibilityCheckRunId: previousRunId,
      compatibilityReportId: previousReportId, compatibilityRequestDigest: _digest, ...retained } = plan;
    const generation = plan.generation + 1;
    const result = await operations.gitInstallPlans.transitionUnleased({
      id: plan.id, at: now, expectedGeneration: plan.generation, expectedPhase: "failed",
      expectedWorkspaceManagementAuthority: authority,
      plan: { ...retained, phase: "compiling_install", updatedAt: now, generation,
        customerPreparationConsent: current,
        customerInspectionRetry: { generation, previousRunId, previousReportId, archiveDigest: snapshot.archiveDigest,
          originalPreferenceRevision: plan.customerInspectionRetry?.originalPreferenceRevision ?? prior.runnerPreferenceRevision } },
    });
    if (result.status === "conflict") return generationConflict(ctx);
    if (result.status !== "updated") return refuse();
    return await installPlanJson(ctx, result.plan);
  } catch (error) {
    if (error instanceof WorkspaceManagementAdmissionConflictError ||
      error instanceof PermanentInstallPlanError || controllerErrorCode(error) === "not_found") return refuse();
    throw error;
  }
}

/** PATCH /api/v1/install-plans/:id — answer, or explicitly re-inspect a failed snapshot. */
async function answerInstallAttempt(
  ctx: ControlDispatchContext,
  observed: StoredGitInstallPlan,
): Promise<Response> {
  if (observed.mode !== "attempt") {
    return errorJson(
      "install_plan_not_attempt",
      "Only install attempts accept answers.",
      409,
      ctx.request,
    );
  }
  if (observed.actorSubject !== ctx.session.subject) {
    return errorJson(
      "forbidden",
      "Only the member who started this install can answer it.",
      403,
      ctx.request,
    );
  }
  const body = await readJsonObject(ctx.request);
  const patch = body ? parsePatchRequest(body) : undefined;
  if (!patch) {
    return errorJson(
      "invalid_request",
      "Send the current generation and valid input answers. A prepared creation review requires a separate, input-free install confirmation.",
      400,
      ctx.request,
    );
  }
  if (observed.generation !== patch.expectedGeneration) {
    return generationConflict(ctx);
  }
  if (patch.retryInspection && patch.customerExecutionConsent) {
    return retryCustomerInspection(ctx, observed, patch.customerExecutionConsent);
  }
  if (observed.phase !== "awaiting_input") {
    return errorJson(
      "install_plan_not_awaiting_input",
      "This install plan is not waiting for an answer.",
      409,
      ctx.request,
    );
  }
  const invalidation = await attemptInvalidation(ctx, observed);
  if (invalidation) return await discardInvalidAttempt(ctx, observed, invalidation);
  // A paused preparation cannot be rearmed. A prepared-sheet request
  // needs its own live review and explicit price acknowledgment below.
  if (patch.installWhenReady &&
    (observed.operatorExecutionReview?.installBudget?.createWhenReady?.completeInBackground ||
      !canRequestBackgroundInstall(ctx, observed, !!patch.preparedCreateReviewId))) {
    return errorJson("forbidden", "This install cannot continue in the background.", 403, ctx.request);
  }
  const authority = observed.workspaceManagementAuthority!;
  const invalid = (code: string, message: string) =>
    errorJson(code, message, 400, ctx.request);
  if (
    observed.creationAttempted === true &&
    (!patch.continue || patch.modulePath !== undefined ||
      patch.capsuleName !== undefined || patch.providerBindings !== undefined ||
      patch.interfaceLinks !== undefined || patch.observedInterfaces !== undefined)
  ) {
    // The confirmed Capsule may already exist and will be adopted as it was
    // created; accepting new answers here would silently ignore them.
    return errorJson(
      "install_inputs_resubmission_only",
      "Only the same settings can be sent again now; discard the attempt to change anything else.",
      409,
      ctx.request,
    );
  }
  const now = new Date().toISOString();
  let next: StoredGitInstallPlan = {
    ...observed,
    ...(observed.operatorExecutionReview?.installBudget?.createWhenReady?.completeInBackground
      ? { backgroundPreparationCutoff: true as const } : {}),
    generation: observed.generation + 1,
    updatedAt: now,
    // Once creation started a Capsule may exist; such an attempt never expires.
    ...(observed.creationAttempted === true ? {} : { expiresAt: attemptExpiry(now) }),
  };
  const currentModule = observed.attemptFacts?.inputs?.modulePath ??
    observed.installModulePath;
  if (
    patch.modulePath !== undefined &&
    (observed.awaitingInput === "module" || patch.modulePath !== currentModule)
  ) {
    if (patch.continue) {
      return invalid(
        "invalid_request",
        "Choosing a module restarts the analysis; continue after it finishes.",
      );
    }
    const snapshot = observed.sourceSnapshotId && observed.sourceId
      ? await sourceSnapshotById(ctx.operations, observed.sourceId, observed.sourceSnapshotId)
      : undefined;
    const selection = resolveRepoOwnedInstallModulePath({
      sourceSnapshot: snapshot,
      modulePath: patch.modulePath,
    });
    if (!selection.ok) {
      return invalid("install_module_unavailable", selection.diagnostic.message);
    }
    const {
      installConfigBaseId: _baseId,
      installConfigBaseDigest: _baseDigest,
      installModulePath: _modulePath,
      compatibilityRequestDigest: _requestDigest,
      compatibilityCheckRunId: _checkRunId,
      compatibilityReportId: _reportId,
      installConfigId: _installConfigId,
      attemptFacts: _facts,
      autoSelectedProviderBindings: _previousAutomaticBindings,
      awaitingInput: _awaiting,
      diagnostic: _diagnostic,
      ...rest
    } = next;
    // Connection answers name module-bound provider identities.
    const {
      providerBindings: _bindings,
      interfaceLinks: _interfaceLinks,
      ...options
    } = next.options;
    next = {
      ...rest,
      options: { ...options, modulePath: selection.modulePath },
      phase: "compiling_install",
    };
  } else if (observed.awaitingInput === "module" && patch.continue) {
    return errorJson(
      "install_module_required",
      "Choose one module before continuing.",
      409,
      ctx.request,
    );
  }
  if (patch.capsuleName !== undefined) {
    next = { ...next, capsule: { ...next.capsule, name: patch.capsuleName } };
  }
  if (patch.providerBindings !== undefined) {
    const facts = next.attemptFacts?.inputs;
    if (
      next.phase !== "awaiting_input" || next.awaitingInput !== "inputs" ||
      !facts ||
      patch.providerBindings.some((binding) =>
        !bindingMatchesRequirement(facts, binding)
      )
    ) {
      return invalid(
        "provider_binding_invalid",
        "Each connection answer must repeat one exact provider requirement of the analyzed module.",
      );
    }
    next = {
      ...next,
      options: { ...next.options, providerBindings: patch.providerBindings },
      autoSelectedProviderBindings: undefined,
    };
  }
  if (patch.interfaceLinks !== undefined) {
    const requirements = next.attemptFacts?.inputs?.requiredInterfaces;
    if (
      next.phase !== "awaiting_input" || next.awaitingInput !== "inputs" ||
      patch.interfaceLinks.some((answer) =>
        !requirements?.some((requirement) => requirement.key === answer.requirementKey)
      )
    ) {
      return invalid(
        "interface_link_invalid",
        "Each Interface answer must name one requirement of the analyzed module.",
      );
    }
    next = {
      ...next,
      options: { ...next.options, interfaceLinks: patch.interfaceLinks },
      autoSelectedInterfaceKeys: undefined,
    };
  }
  if (patch.continue) {
    if (patch.installWhenReady && !patch.preparedCreateReviewId && next.options.runnerProfileId &&
      (!await initialCreateScopeForPlan(ctx, next, false) ||
        Object.keys(patch.variables ?? {}).length !== 0)) {
      return errorJson("automatic_create_unavailable",
        "This install needs a separate review before creating resources.", 409, ctx.request);
    }
    return await continueInstallAttempt(
      ctx, observed, next, patch.variables ?? {}, patch.observedInterfaces ?? [], patch.installWhenReady === true,
      patch.planExecutionReview, patch.customerExecutionConsent, false, patch.preparedCreateReviewId,
      patch.allowInstallerMcp,
    );
  }
  if (next.phase === "awaiting_input" && next.diagnostic?.code !== undefined &&
    ATTEMPT_INPUT_DIAGNOSTICS.has(next.diagnostic.code)) {
    // A new answer supersedes the previous refusal.
    next = { ...next, diagnostic: undefined };
  }
  let result;
  try {
    result = await ctx.operations.gitInstallPlans.transitionUnleased({
      id: observed.id,
      expectedGeneration: observed.generation,
      expectedPhase: observed.phase,
      plan: next,
      at: next.updatedAt,
      expectedWorkspaceManagementAuthority: authority,
    });
  } catch (error) {
    if (error instanceof WorkspaceManagementAdmissionConflictError) {
      return await discardInvalidAttempt(
        ctx,
        observed,
        "workspace_management_changed",
        "workspace_management_admission_conflict",
      );
    }
    throw error;
  }
  if (result.status === "not_found") {
    return errorJson("not_found", "Install plan not found.", 404);
  }
  if (result.status === "busy") {
    return errorJson(
      "reconcile_in_progress",
      "Another reconciler currently owns this install plan.",
      409,
      ctx.request,
    );
  }
  if (result.status === "conflict") return generationConflict(ctx);
  return await installPlanJson(ctx, result.plan);
}

/** Match the standalone connection list: only the installer's account
 * credential sees personal connections, never a Workspace PAT or delegate. */
function personalInstallConnectionOwner(
  ctx: ControlDispatchContext,
  plan: StoredGitInstallPlan,
): string | undefined {
  const session = ctx.session;
  return session.subject === plan.createdBy &&
    session.workspaceId === undefined && session.appIds === undefined &&
    plan.delegateCapsuleId === undefined ? session.subject : undefined;
}

/**
 * Confirms an `inputs` pause. Readiness is checked against live connections,
 * app names and the captured variable presentation before anything is
 * written; the claim then fences the record and the atomic creation receives
 * the request's variables directly. Values never reach the record.
 */
async function continueInstallAttempt(
  ctx: ControlDispatchContext,
  observed: StoredGitInstallPlan,
  answered: StoredGitInstallPlan,
  variables: Readonly<Record<string, JsonValue>>,
  observedInterfaces: NonNullable<PatchGitInstallPlanRequest["observedInterfaces"]>,
  installWhenReady: boolean,
  planReview: GitInstallPlanApplyReviewAcknowledgment | undefined,
  customerConsent: GitInstallCustomerExecutionConsent | undefined,
  backgroundPreparation = false,
  preparedCreateReviewId?: string,
  allowInstallerMcp?: true,
): Promise<Response> {
  if (observed.awaitingInput !== "inputs") {
    return errorJson(
      "install_inputs_not_ready",
      "This install attempt is not ready to continue.",
      409,
      ctx.request,
    );
  }
  let next = answered;
  const facts = next.attemptFacts?.inputs;
  if (observedInterfaces.some((entry) =>
    !facts?.requiredInterfaces?.some((requirement) => requirement.key === entry.requirementKey)
  )) {
    return errorJson(
      "invalid_request",
      "Each observed Interface must name one requirement of the analyzed module.",
      400,
      ctx.request,
      {},
      { reason: "interface_observation_invalid" },
    );
  }
  const resubmitting = observed.creationAttempted === true;
  const approval = await confirmPlanApplyReview(ctx, observed, planReview, resubmitting);
  if (approval instanceof Response) return approval;
  if (preparedCreateReviewId !== undefined) {
    const preparedCreate = approval && planReview && installWhenReady && !resubmitting && !backgroundPreparation
      ? await reviewPreparedCreation(ctx, observed, approval.priceReviewId)
      : undefined;
    if (!approval || !preparedCreate || preparedCreate.reviewId !== preparedCreateReviewId ||
      (allowInstallerMcp === true) !== (preparedCreate.scope.installerMcp !== undefined)) {
      return errorJson("automatic_create_unavailable",
        "The release, connection or price changed. Check the current install details.", 409, ctx.request);
    }
    next = { ...next, operatorPlanApplyApproval: { ...approval, preparedCreate } };
  } else if (approval) next = { ...next, operatorPlanApplyApproval: approval };
  if (installWhenReady && observed.operatorExecutionReview?.installBudget?.createWhenReady &&
    approval?.priceReviewId !== observed.operatorExecutionReview.installBudget.planApplyPriceReviewId) {
    return errorJson("automatic_create_unavailable",
      "The first-create approval no longer matches this price.", 409, ctx.request);
  }
  const customerApproval = await confirmCustomerPlanApplyConsent(ctx, observed, customerConsent, resubmitting);
  if (customerApproval instanceof Response) return customerApproval;
  if (customerApproval) next = { ...next, customerPlanApplyConsent: customerApproval };
  // While resubmitting: the values of the unconfirmed request, nothing else.
  // The answers that request carried are recorded and may be committed.
  if (
    resubmitting &&
    JSON.stringify(observed.transientVariableNames ?? []) !==
      JSON.stringify(Object.keys(variables).sort())
  ) {
    return errorJson(
      "install_inputs_resubmission_only",
      "Send exactly the settings of the unconfirmed request again.",
      409,
      ctx.request,
      {},
      { reason: "install_variable_resubmission_mismatch" },
    );
  }
  const check = checkAttemptVariables(facts, variables);
  if (!check.ok) {
    return errorJson(
      "invalid_request",
      `The settings are incomplete or invalid: ${check.names.slice(0, 8).join(", ")}.`,
      400,
      ctx.request,
      {},
      { reason: check.reason },
    );
  }
  if (!resubmitting) {
    const [rows, interfaces] = await Promise.all([
      connectionRequirements(ctx.operations, next, personalInstallConnectionOwner(ctx, next)),
      interfaceRequirements(ctx.operations, next),
    ]);
    const changedObserved = observedInterfaces.some((entry) => {
      if (next.options.interfaceLinks?.some((answer) =>
        answer.requirementKey === entry.requirementKey
      )) return false;
      const row = interfaces.find((candidateRow) => candidateRow.requirementKey === entry.requirementKey);
      return !row || JSON.stringify(row.candidates.map((candidate) => candidate.id)) !==
        JSON.stringify(entry.candidateIds);
    });
    const changedUnobservedAutoSelection = facts?.autoInterfaceCandidates?.some((captured) => {
      if (next.options.interfaceLinks?.some((answer) =>
        answer.requirementKey === captured.requirementKey
      )) return false;
      const echoed = observedInterfaces.find((entry) => entry.requirementKey === captured.requirementKey);
      const expectedIds = echoed?.candidateIds ?? captured.candidateIds;
      const row = interfaces.find((candidateRow) => candidateRow.requirementKey === captured.requirementKey);
      return !row || JSON.stringify(row.candidates.map((candidate) => candidate.id)) !==
        JSON.stringify(expectedIds);
    });
    if (changedObserved || changedUnobservedAutoSelection) {
      return await refreshChangedInterfaceCandidates(ctx, observed, next, interfaces);
    }
    if (!connectionsReady(rows)) {
      return errorJson(
        "install_inputs_incomplete",
        "Choose a connection for every provider this app needs before continuing.",
        409,
        ctx.request,
        {},
        { reason: "provider_connection_required" },
      );
    }
    if (!interfacesReady(interfaces)) {
      const duplicate = duplicateSelectedInterface(interfaces);
      const unavailable = interfaces.some((row) => {
        const choice = row.choice;
        return choice?.kind === "interface" &&
          !row.candidates.some((candidate) => candidate.id === choice.interfaceId);
      });
      return errorJson(
        unavailable ? "interface_candidate_unavailable" : "install_inputs_incomplete",
        unavailable
          ? "A selected Interface provider is no longer available; choose another provider or configure it later."
          : duplicate
          ? "An Interface provider can serve only one requirement of this app; choose another provider or configure one later."
          : "Choose an Interface provider or configure it later before continuing.",
        409,
        ctx.request,
        {},
        { reason: unavailable ? "interface_candidate_unavailable" : "interface_choice_required" },
      );
    }
    const name = await nameProposal(ctx.operations, next);
    if (name.conflict) {
      return errorJson(
        "install_inputs_incomplete",
        "Another app here already uses this name; choose a different name.",
        409,
        ctx.request,
        {},
        { reason: "capsule_name_conflict" },
      );
    }
    next = {
      ...next,
      options: {
        ...next.options,
        providerBindings: effectiveProviderBindings(rows),
        ...(interfaces.length > 0 || next.options.interfaceLinks !== undefined
          ? { interfaceLinks: effectiveInterfaceLinks(interfaces) }
          : {}),
      },
      autoSelectedProviderBindings: effectiveProviderBindings(rows.filter((row) => row.autoSelected)),
      ...(interfaces.length > 0
        ? {
            autoSelectedInterfaceKeys: interfaces.filter((row) =>
              !next.options.interfaceLinks?.some((answer) =>
                answer.requirementKey === row.requirementKey
              )
            ).map((row) => row.requirementKey),
          }
        : {}),
    };
  }
  const variableNames = Object.keys(variables).sort();
  const {
    awaitingInput: _awaitingInput,
    diagnostic: _diagnostic,
    transientVariableNames: _previousNames,
    // An attempt that is creating its Capsule never expires again.
    expiresAt: _expiresAt,
    ...rest
  } = next;
  next = {
    ...rest,
    phase: "creating_capsule",
    // Recorded with or without variables: from here a Capsule may exist.
    creationAttempted: true,
    ...(variableNames.length > 0 ? { transientVariableNames: variableNames } : {}),
  };
  const claimedAt = new Date();
  const leaseToken = `gipl_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  let result;
  try {
    result = await ctx.operations.gitInstallPlans.transitionUnleased({
      id: observed.id,
      expectedGeneration: observed.generation,
      expectedPhase: observed.phase,
      plan: { ...next, updatedAt: claimedAt.toISOString() },
      at: claimedAt.toISOString(),
      lease: {
        token: leaseToken,
        expiresAt: new Date(
          claimedAt.getTime() + GIT_INSTALL_PLAN_RECONCILE_LEASE_MS,
        ).toISOString(),
      },
      expectedWorkspaceManagementAuthority: observed.workspaceManagementAuthority!,
    });
  } catch (error) {
    if (error instanceof WorkspaceManagementAdmissionConflictError) {
      return await discardInvalidAttempt(
        ctx,
        observed,
        "workspace_management_changed",
        "workspace_management_admission_conflict",
      );
    }
    throw error;
  }
  if (result.status === "not_found") {
    return errorJson("not_found", "Install plan not found.", 404);
  }
  if (result.status === "busy") {
    return errorJson(
      "reconcile_in_progress",
      "Another reconciler currently owns this install plan.",
      409,
      ctx.request,
    );
  }
  if (result.status === "conflict") return generationConflict(ctx);
  return await runTransientCreation(ctx, result.plan, leaseToken, variables, installWhenReady, backgroundPreparation);
}

function autoInterfaceCandidateSnapshot(rows: readonly GitInstallPlanInterfaceRequirement[]) {
  return rows.map((row) => ({
    requirementKey: row.requirementKey,
    candidateIds: row.candidates.map((candidate) => candidate.id),
  }));
}

/** A changed automatic choice is acknowledged once, then the fresh sheet can proceed. */
async function refreshChangedInterfaceCandidates(
  ctx: ControlDispatchContext,
  observed: StoredGitInstallPlan,
  answered: StoredGitInstallPlan,
  rows: readonly GitInstallPlanInterfaceRequirement[],
): Promise<Response> {
  let result;
  try {
    result = await ctx.operations.gitInstallPlans.transitionUnleased({
      id: observed.id,
      expectedGeneration: observed.generation,
      expectedPhase: observed.phase,
      plan: {
        ...answered,
        attemptFacts: {
          ...answered.attemptFacts,
          inputs: {
            ...answered.attemptFacts!.inputs!,
            autoInterfaceCandidates: autoInterfaceCandidateSnapshot(rows),
          },
        },
      },
      at: answered.updatedAt,
      expectedWorkspaceManagementAuthority: observed.workspaceManagementAuthority!,
    });
  } catch (error) {
    if (error instanceof WorkspaceManagementAdmissionConflictError) {
      return await discardInvalidAttempt(ctx, observed, "workspace_management_changed");
    }
    throw error;
  }
  if (result.status === "not_found") return errorJson("not_found", "Install plan not found.", 404);
  if (result.status === "conflict") return generationConflict(ctx);
  if (result.status === "busy") {
    return errorJson("reconcile_in_progress", "Another reconciler currently owns this install plan.", 409, ctx.request);
  }
  return errorJson(
    "interface_candidate_unavailable",
    "An automatically selected Interface provider is no longer available; review the updated choices and continue again.",
    409,
    ctx.request,
    {},
    { reason: "interface_candidate_unavailable" },
  );
}

async function runTransientCreation(
  ctx: ControlDispatchContext,
  claimed: StoredGitInstallPlan,
  leaseToken: string,
  variables: Readonly<Record<string, JsonValue>>,
  installWhenReady: boolean,
  backgroundPreparation = false,
): Promise<Response> {
  let outcome: StoredGitInstallPlan;
  try {
    outcome = await createCapsule(claimed, ctx, variables);
  } catch (error) {
    // A downstream error may contain caller data in its message or structured
    // reason. The creation request's values must never enter the plan record.
    const valueBearing = Object.keys(variables).length > 0;
    const permanentControllerDiagnostic =
      valueBearing ? undefined : permanentInstallControllerDiagnostic(error);
    outcome = error instanceof PermanentInstallPlanError
      ? failedPlan(claimed, error.diagnostic)
      : permanentControllerDiagnostic
        ? failedPlan(claimed, permanentControllerDiagnostic)
      // The outcome of the atomic creation is unknown. The values are gone
      // with this request, so the next attempt must bring them again; a
      // committed Capsule is adopted by its deterministic id first.
      : awaitingResubmission(claimed, retryableDiagnostic(claimed, error, valueBearing));
  }
  const completed = await ctx.operations.gitInstallPlans.completeReconcile({
    id: claimed.id,
    expectedGeneration: claimed.generation,
    leaseToken,
    plan: reopenUserFixableFailure(outcome),
  });
  if (completed.status === "not_found") {
    return errorJson("not_found", "Install plan not found.", 404);
  }
  if (completed.status === "conflict") {
    return errorJson(
      "reconcile_conflict",
      "The install plan advanced concurrently; read it and retry explicitly.",
      409,
      ctx.request,
    );
  }
  // Hand off only after the answer and initial configuration have committed.
  // A plain PATCH, a later reconcile, a lost response or an idempotent replay
  // cannot arm a second Plan. No input values or session credentials are saved.
  if (installWhenReady && completed.plan.phase === "planning" && !completed.plan.diagnostic) {
    return await reconcileInstallPlan(ctx, completed.plan, true, backgroundPreparation);
  }
  return await installPlanJson(ctx, completed.plan);
}

/** Diagnostics that reopen an attempt's sheet instead of failing it. */
const ATTEMPT_INPUT_DIAGNOSTICS: ReadonlySet<string> = new Set([
  "interface_candidate_unavailable",
  "provider_binding_invalid",
  "capsule_name_conflict",
  "generic_opentofu_variable_invalid",
  "generic_opentofu_required_variable_missing",
  "repository_install_ux_variable_value_unsupported",
  "repository_install_ux_variable_value_type_mismatch",
  "repository_install_ux_variable_value_missing",
  "install_inputs_resubmission_required",
]);

/** Validation failures happen before any commit, so the attempt may expire again. */
function reopenUserFixableFailure(plan: StoredGitInstallPlan): StoredGitInstallPlan {
  if (
    plan.mode !== "attempt" || plan.phase !== "failed" ||
    !plan.attemptFacts?.inputs ||
    !ATTEMPT_INPUT_DIAGNOSTICS.has(plan.diagnostic?.code ?? "")
  ) {
    return plan;
  }
  // These failures are pre-commit checks that run after the adoption probe in
  // the same lease, so they prove no Capsule exists: answers and expiry apply
  // again.
  const {
    completedAt: _completedAt,
    transientVariableNames: _names,
    creationAttempted: _creationAttempted,
    autoSelectedInterfaceKeys: _autoSelectedInterfaceKeys,
    ...rest
  } = plan;
  return {
    ...rest,
    options: {
      ...rest.options,
      ...(rest.options.interfaceLinks !== undefined
        ? {
            interfaceLinks: rest.options.interfaceLinks.filter((answer) =>
              !plan.autoSelectedInterfaceKeys?.includes(answer.requirementKey)
            ),
          }
        : {}),
    },
    phase: "awaiting_input",
    awaitingInput: "inputs",
    expiresAt: attemptExpiry(plan.updatedAt),
  };
}

/**
 * Attempt mode only. The Capsule may already be committed, so this pause has
 * no expiry; the creator re-sends the values or discards the attempt.
 */
function awaitingResubmission(
  plan: StoredGitInstallPlan,
  cause: GitInstallPlanDiagnostic,
): StoredGitInstallPlan {
  const { expiresAt: _expiresAt, ...rest } = plan;
  return {
    ...rest,
    phase: "awaiting_input",
    awaitingInput: "inputs",
    diagnostic: boundedDiagnostic({
      code: "install_inputs_resubmission_required",
      message:
        "Takosumi could not confirm creating this app. Send the same settings again to continue.",
      ...(cause.controllerCode ? { controllerCode: cause.controllerCode } : {}),
      ...(cause.reason ? { reason: cause.reason } : {}),
    }),
    updatedAt: new Date().toISOString(),
  };
}

// The RunOwner fences a recorded customer sync. A progress read cannot
// acquire its own lease, refresh an approval or dispatch another task.
async function observeRunningCustomerSync(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan,
): Promise<Response | undefined> {
  const expected = plan.workspaceManagementAuthority;
  if (plan.mode !== "attempt" || plan.operation !== "install" || plan.phase !== "syncing_source" ||
    plan.diagnostic || plan.capsuleId || !plan.customerApprovalRequired ||
    plan.customerPreparationConsent?.phase !== "source_preparation" ||
    !plan.sourceId || !plan.sourceSyncRunId || !expected ||
    !canUseRunnerPreference(ctx) || plan.actorSubject !== ctx.session.subject ||
    plan.createdBy !== ctx.session.subject || plan.sourceId !== deterministicInstallSourceId(plan.id)) return;
  const evidence = await installSourceSyncEvidence(plan, plan.sourceId);
  if (evidence.runId !== plan.sourceSyncRunId) return;
  const sync = await ctx.operations.getSourceSyncRun(evidence.runId).catch(() => undefined);
  if (!sync || (sync.status !== "queued" && sync.status !== "running") ||
    sync.kind !== "source_sync" || sync.intent !== "manual_plan" ||
    sync.id !== evidence.runId || sync.sourceId !== plan.sourceId ||
    (sync.actorAccountId !== undefined && sync.actorAccountId !== plan.actorSubject) ||
    sync.workspaceId !== plan.workspaceId || sync.runnerProfileId !== plan.options.runnerProfileId ||
    (sync.requestedSnapshotId ?? sync.snapshotId) !== evidence.snapshotId ||
    sync.url !== plan.source.url || sync.ref !== plan.source.ref || sync.path !== plan.source.path) return;
  const denied = await recheckRunnerSettingsAccess(ctx, plan.workspaceId);
  if (denied) return denied;
  const current = await ctx.operations.workspaces.captureManagementAuthority(plan.workspaceId);
  if (current.workspaceId !== plan.workspaceId || current.managementState !== "active" ||
    expected.workspaceId !== plan.workspaceId || expected.managementState !== "active" ||
    current.managementEpoch !== expected.managementEpoch) return;
  return await installPlanJson(ctx, plan);
}

/** The stored identity of this plan's check, once one may be running. */
function installCompatibilityCheck(plan: StoredGitInstallPlan): OwnedCompatibilityCheck | undefined {
  if ((plan.phase !== "analyzing_compatibility" && plan.phase !== "compiling_install") ||
    plan.operation !== "install" || !plan.compatibilityCheckRunId || !plan.compatibilityReportId ||
    !plan.sourceSnapshotId || !plan.installConfigBaseId) return undefined;
  return {
    runId: plan.compatibilityCheckRunId, reportId: plan.compatibilityReportId, workspaceId: plan.workspaceId,
    sourceSnapshotId: plan.sourceSnapshotId, installConfigId: plan.installConfigBaseId,
  };
}

// The check belongs to its Run owner. A progress read writes nothing to the
// plan, because a write between the owner's read and launch refuses the launch.
async function observeRunningCompatibilityCheck(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan,
): Promise<Response | undefined> {
  const check = installCompatibilityCheck(plan);
  const expected = plan.workspaceManagementAuthority;
  if (!check || !expected || plan.diagnostic ||
    await ctx.operations.followOwnedCompatibilityCheck?.(check, { readOnly: true }) !== "running") return;
  const denied = await recheckRunnerSettingsAccess(ctx, plan.workspaceId);
  if (denied) return denied;
  const current = await ctx.operations.workspaces.captureManagementAuthority(plan.workspaceId);
  if (current.managementState !== "active" || current.managementEpoch !== expected.managementEpoch) return;
  await ctx.operations.followOwnedCompatibilityCheck?.(check);
  return await installPlanJson(ctx, plan);
}

async function reconcileInstallPlan(
  ctx: ControlDispatchContext,
  observed: StoredGitInstallPlan,
  installWhenReady = false,
  backgroundPreparation = false,
): Promise<Response> {
  if (
    observed.phase === "reviewable" || observed.phase === "failed" ||
    observed.phase === "awaiting_input" || observed.phase === "discarded" ||
    // An expired attempt can no longer advance; only its creator discards it.
    attemptIsExpired(observed, Date.now())
  ) {
    return await installPlanJson(ctx, observed);
  }
  // Every transition, including completion, still goes through the
  // ordinary reconcile claim and fresh execution consent.
  if (!backgroundPreparation) {
    const pending = await observeRunningCustomerSync(ctx, observed) ??
      await observeRunningCompatibilityCheck(ctx, observed);
    if (pending) return pending;
    await ensureAutoConnectedTakoformPresets(ctx).catch(() => false);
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
  const claimedAt = new Date();
  const claim = await ctx.operations.gitInstallPlans.claimReconcile({
    id: observed.id,
    expectedGeneration: observed.generation,
    leaseToken: `gipl_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    claimedAt: claimedAt.toISOString(),
    leaseExpiresAt: new Date(
      claimedAt.getTime() + GIT_INSTALL_PLAN_RECONCILE_LEASE_MS,
    ).toISOString(),
    expectedWorkspaceManagementAuthority,
  });
  if (claim.status !== "claimed") {
    if (claim.status === "not_found") {
      return errorJson("not_found", "Install plan not found.", 404);
    }
    return claim.status === "busy"
      ? errorJson(
          "reconcile_in_progress",
          "Another reconciler currently owns this install plan.",
          409,
          ctx.request,
          { "cache-control": "no-store" },
          { retryAfterMs: GIT_INSTALL_PLAN_RECONCILE_LEASE_MS },
        )
      : errorJson(
          "reconcile_conflict",
          "The install plan advanced concurrently; read it and retry explicitly.",
          409,
          ctx.request,
        );
  }
  const acquired = claim.claim;

  let outcome: AdvanceOutcome;
  try {
    outcome = installWhenReady && acquired.plan.phase === "planning"
      ? { plan: await createOrObservePlanRun(acquired.plan, ctx.operations, ctx), retryable: false }
      : await advanceInstallPlan(acquired.plan, ctx);
  } catch (error) {
    const permanentControllerDiagnostic =
      permanentInstallControllerDiagnostic(error);
    if (error instanceof PermanentInstallPlanError) {
      outcome = {
        plan: failedPlan(acquired.plan, error.diagnostic),
        retryable: false,
      };
    } else if (permanentControllerDiagnostic) {
      outcome = {
        plan: failedPlan(acquired.plan, permanentControllerDiagnostic),
        retryable: false,
      };
    } else {
      // A thrown canonical mutation may have committed before its acknowledgement
      // was lost. Release the lease without moving phase; the next explicit
      // reconcile first discovers canonical evidence before mutating again.
      outcome = {
        plan: withDiagnostic(
          acquired.plan,
          retryableDiagnostic(acquired.plan, error),
        ),
        retryable: true,
      };
    }
  }
  const settled = reopenUserFixableFailure(outcome.plan);
  const finalPlan = !backgroundPreparation &&
      acquired.plan.operatorExecutionReview?.installBudget?.createWhenReady?.completeInBackground
    ? { ...settled, backgroundPreparationCutoff: true as const }
    : settled;
  const completed = await ctx.operations.gitInstallPlans.completeReconcile({
    id: observed.id,
    expectedGeneration: acquired.plan.generation,
    leaseToken: acquired.leaseToken,
    // Coordinator activity keeps an attempt alive before its Capsule exists;
    // only idleness expires it.
    plan: attemptCanExpire(finalPlan) && finalPlan.expiresAt !== undefined
      ? { ...finalPlan, expiresAt: attemptExpiry(finalPlan.updatedAt) }
      : finalPlan,
  });
  if (completed.status === "not_found") {
    return errorJson("not_found", "Install plan not found.", 404);
  }
  if (completed.status === "conflict") {
    return errorJson(
      "reconcile_conflict",
      "The install plan advanced concurrently; read it and retry explicitly.",
      409,
      ctx.request,
    );
  }
  // Hand over only after the plan is stored, so this write cannot invalidate
  // the live plan check that guards the launch.
  const check = installCompatibilityCheck(completed.plan);
  if (check) await ctx.operations.followOwnedCompatibilityCheck?.(check);
  return await installPlanJson(ctx, completed.plan, outcome.retryable ? 202 : 200);
}

/** One grant-rechecked step for the trusted preparation owner. Never an HTTP route. */
export async function advanceReviewedInstallPreparation(
  ctx: ControlDispatchContext, input: InstallPreparationInput,
): Promise<"pending" | "finished" | "paused" | "unknown"> {
  const session = ctx.session;
  if (session.credential !== "session" || session.requireCurrentMembership !== true ||
    session.requiredAccess !== "write" || !session.reauthorizeBearer ||
    ctx.request.headers.has("cookie") || ctx.request.headers.has("authorization") ||
    ctx.request.body !== null || ctx.url.search !== "" ||
    session.workspaceId !== undefined || session.appIds !== undefined ||
    await session.reauthorizeBearer() !== "current") return "paused";
  const plan = await ctx.operations.gitInstallPlans.get(input.installPlanId);
  const approved = plan?.operatorExecutionReview?.installBudget?.createWhenReady;
  if (!plan || !approved?.completeInBackground ||
    !Number.isFinite(Date.parse(plan.createdAt)) ||
    Date.now() >= Date.parse(plan.createdAt) + GIT_INSTALL_PREPARATION_WINDOW_MS ||
    plan.requestDigest !== input.requestDigest || plan.createdAt !== input.createdAt ||
    plan.createdBy !== session.subject || plan.actorSubject !== session.subject ||
    plan.delegateCapsuleId || plan.mode !== "attempt" || plan.operation !== "install" ||
    plan.backgroundPreparationCutoff === true ||
    !plan.workspaceManagementAuthority ||
    plan.source.url !== approved.installSource.url ||
    plan.source.ref !== approved.installSource.ref ||
    plan.source.path !== approved.installSource.path ||
    approved.installSource.ref !== approved.scope.sourceCommit ||
    attemptIsExpired(plan, Date.now())) return "paused";
  if (plan.phase === "reviewable") {
    return plan.capsuleId === deterministicInitialCapsuleId(plan.id) &&
        plan.planRunId === deterministicPlanRunId(plan.id) ? "finished" : "unknown";
  }
  if (plan.creationAttempted || plan.capsuleId || plan.planRunId) return "unknown";
  if (plan.phase !== "syncing_source" && plan.phase !== "compiling_install" &&
    plan.phase !== "analyzing_compatibility" && plan.phase !== "awaiting_input") return "paused";
  try {
    const current = await ctx.operations.workspaces.captureManagementAuthority(plan.workspaceId);
    if (current.managementState !== "active" ||
      current.managementEpoch !== plan.workspaceManagementAuthority.managementEpoch) return "paused";
    const access = await requireResourceAccess({ operations: ctx.operations, store: ctx.store,
      session, workspaceId: plan.workspaceId, action: "update" });
    if (!access.ok || await session.reauthorizeBearer() !== "current") return "paused";
    if (plan.sourceSnapshotId) {
      if (!plan.sourceId) return "paused";
      const snapshot = await sourceSnapshotById(ctx.operations, plan.sourceId, plan.sourceSnapshotId);
      if (snapshot.workspaceId !== plan.workspaceId ||
        snapshot.resolvedCommit !== approved.scope.sourceCommit ||
        snapshot.url !== approved.installSource.url ||
        snapshot.ref !== approved.installSource.ref ||
        snapshot.path !== approved.installSource.path) return "paused";
    }
    let result: Response;
    if (plan.phase === "awaiting_input") {
      if (plan.awaitingInput !== "inputs" || !canRequestBackgroundInstall(ctx, plan) ||
        !await initialCreateScopeForPlan(ctx, plan, false) ||
        await session.reauthorizeBearer() !== "current") return "paused";
      result = await continueInstallAttempt(ctx, plan, {
        ...plan, generation: plan.generation + 1, updatedAt: new Date().toISOString(),
        expiresAt: attemptExpiry(new Date().toISOString()),
      }, {}, [], true, undefined, undefined, true);
    } else {
      result = await reconcileInstallPlan(ctx, plan, false, true);
    }
    // A lost acknowledgement, lease conflict, or retryable outcome is not
    // permission for an autonomous retry. The person can inspect it safely.
    if (result.status !== 200 || await session.reauthorizeBearer() !== "current") return "unknown";
    const updated = await ctx.operations.gitInstallPlans.get(plan.id);
    if (!updated || updated.createdAt !== input.createdAt ||
      updated.requestDigest !== input.requestDigest || updated.actorSubject !== session.subject) return "unknown";
    if (updated.phase === "reviewable") return "finished";
    return reviewedPreparationNextStep(updated);
  } catch {
    return "unknown";
  }
}

/** A confirmed 200 with no app mutation can stop at an actual user choice.
 * Only the exact, still automatic input sheet authorizes another alarm turn. */
export function reviewedPreparationNextStep(
  plan: Pick<StoredGitInstallPlan,
    "phase" | "awaitingInput" | "diagnostic" | "creationAttempted" | "capsuleId" | "planRunId">,
): "pending" | "paused" | "unknown" {
  if (plan.creationAttempted || plan.capsuleId || plan.planRunId) return "unknown";
  if (plan.diagnostic) return "paused";
  if (plan.phase === "awaiting_input") return plan.awaitingInput === "inputs" ? "pending" : "paused";
  if (plan.phase === "syncing_source" || plan.phase === "compiling_install" ||
    plan.phase === "analyzing_compatibility") return "pending";
  return "unknown";
}

interface AdvanceOutcome {
  readonly plan: StoredGitInstallPlan;
  readonly retryable: boolean;
}

async function advanceInstallPlan(
  plan: StoredGitInstallPlan,
  ctx: ControlDispatchContext,
): Promise<AdvanceOutcome> {
  if (plan.phase === "syncing_source" || plan.phase === "compiling_install" ||
    plan.phase === "analyzing_compatibility") {
    await assertPreinstallExecutionReview(ctx, plan);
  }
  switch (plan.phase) {
    case "syncing_source":
      return {
        plan: await advanceSource(plan, ctx.operations),
        retryable: false,
      };
    case "compiling_install":
      return {
        plan: await prepareInstallCompilation(plan, ctx.operations),
        retryable: false,
      };
    case "analyzing_compatibility":
      return {
        plan: await analyzeAndCompileInstall(plan, ctx.operations),
        retryable: false,
      };
    case "creating_capsule":
      return { plan: await createCapsule(plan, ctx, undefined), retryable: false };
    case "planning":
      return {
        plan: await createOrObservePlanRun(plan, ctx.operations),
        retryable: false,
      };
    case "awaiting_input":
    case "reviewable":
    case "failed":
    case "discarded":
      return { plan, retryable: false };
  }
}

async function advanceSource(
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
): Promise<StoredGitInstallPlan> {
  let sourceId = plan.sourceId;
  if (!sourceId) {
    sourceId = deterministicInstallSourceId(plan.id);
    const created = await operations.ensureOwnedSource({
      id: sourceId,
      workspaceId: plan.workspaceId,
      name: plan.source.name,
      ownerCapsuleId: deterministicInitialCapsuleId(plan.id),
      createdByInstallPlanId: plan.id,
      url: plan.source.url,
      ref: plan.source.ref,
      path: plan.source.path,
      ...(plan.source.authConnectionId
        ? { authConnectionId: plan.source.authConnectionId }
        : {}),
      // The app's first owner: its Source may use only that person's connection.
      installingAccountId: plan.createdBy,
      createdAt: plan.createdAt,
    }, plan.workspaceManagementAuthority);
    assertInstallSourceMatchesPlan(created.source, plan, sourceId);
    return progressed(plan, {
      sourceId,
    });
  }

  const { source } = await operations.getSource(sourceId);
  if (!sourceMatchesPlan(source, plan) || source.status !== "active") {
    throw permanent(
      "source_identity_changed",
      "The canonical Source no longer matches this immutable install plan.",
    );
  }

  let sync: SourceSyncRun | undefined;
  if (plan.sourceSyncRunId) {
    sync = await operations.getSourceSyncRun(plan.sourceSyncRunId);
  } else {
    const evidence = await installSourceSyncEvidence(plan, sourceId);
    sync = (
      await operations.createSourceSync(
        sourceId,
        {
          intent: "manual_plan",
          dedupe: true,
          coordinator: {
            ref: plan.source.ref,
            path: plan.source.path,
            runId: evidence.runId,
            snapshotId: evidence.snapshotId,
            ...(plan.options.runnerProfileId ? { runnerProfileId: plan.options.runnerProfileId } : {}),
          },
        },
        plan.workspaceManagementAuthority,
        plan.actorSubject,
      )
    ).run;
  }
  return sourceSyncProgress(plan, sync, operations);
}

// Only fixed public diagnostics cross this boundary. A Runner rejection
// does not establish a Git permission problem, even if its text mentions Git.
export function sourceSyncFailure(sync: SourceSyncRun): GitInstallPlanDiagnostic {
  const code = sync.errorCode;
  // Older terminal Runs could persist a guest-supplied reason. Only the new
  // fixed control diagnostic pair is eligible for connection/billing guidance.
  if (isSourceSyncGuidanceReason(code) && sync.error === sourceSyncPublicErrorMessage(code)) {
    return { code, message: sourceSyncGuidanceMessage(code) };
  }
  switch (code) {
    case "runner_rejected":
      return { code: "source_sync_runner_rejected", message: "The Runner rejected the Source sync request." };
    case "runner_transport_failed":
    case "runner_timeout":
    case "run_deadline_exceeded":
    case "capacity_exhausted":
    case "container_unavailable":
    case "substrate_reset":
    case "runner_artifact_relay_ambiguous":
    case "credential_service_unavailable":
      return { code: "source_sync_runner_unavailable", message: "The Runner could not complete Source sync." };
    case "source_ref_not_found":
    case "source_revision_mismatch":
      return { code: "source_sync_revision_unavailable", message: "The requested Git revision could not be resolved." };
    default:
      return { code: "source_sync_failed", message: "The canonical Source sync failed before producing a snapshot." };
  }
}

function sourceSyncGuidanceMessage(code: SourceSyncGuidanceReason): string {
  switch (code) {
    case "runner_payment_method_required":
      return "Add a payment method to the selected execution Host before retrying.";
    case "runner_billing_permission_required":
      return "Review the selected execution Host contract and billing permission before retrying.";
    case "runner_spending_limit_reached":
    case "allowance_exhausted":
    case "host_allowance_exhausted":
    case "insufficient_allowance":
    case "credit_limit_exceeded":
      return "Review the selected execution Host allowance or spending limit before retrying.";
    case "payment_required":
    case "provider_payment_required":
      return "Approve billing for the selected execution Host before preparing this app.";
    case "takoserver_connection_required":
    case "runner_connection_missing":
      return "Connect the selected execution Host before preparing this app.";
    case "runner_connection_invalid":
      return "Reconnect the invalid execution Host connection before retrying.";
    case "runner_connection_expired":
      return "Reconnect the expired execution Host connection before retrying.";
    case "runner_connection_unverified":
      return "Verify the execution Host connection before retrying.";
    case "runner_connection_ambiguous":
      return "Resolve duplicate execution Host connections before retrying.";
    case "runner_connection_host_mismatch":
      return "The saved execution connection points to another Host. Reconnect the selected Host.";
    case "runner_connection_unavailable":
      return "Reconnect or verify the selected execution Host connection before retrying.";
    case "runner_host_unavailable":
      return "The selected execution Host is unavailable. Retry after it recovers.";
    case "runner_profile_unavailable":
    case "runner_settings_unavailable":
    case "runner_capability_missing":
      return "Choose a supported execution destination in Settings before retrying.";
  }
}

async function sourceSyncProgress(
  plan: StoredGitInstallPlan,
  sync: SourceSyncRun,
  operations: ControlPlaneOperations,
): Promise<StoredGitInstallPlan> {
  const sourceId = plan.sourceId!;
  const evidence = await installSourceSyncEvidence(plan, sourceId);
  const source = (await operations.getSource(sourceId)).source;
  if (!sourceMatchesPlan(source, plan) || source.status !== "active") {
    throw permanent(
      "source_identity_changed",
      "The canonical Source no longer matches this immutable install plan.",
    );
  }
  // Before app-owned Sources, an in-flight coordinator could persist the
  // random Source sync id returned by Core. Only that exact recorded id may
  // resume; an unrecorded sync still uses the plan's deterministic identity.
  const recordedLegacySync = isRecordedLegacySource(plan) &&
    plan.sourceSyncRunId !== undefined &&
    plan.sourceSyncRunId !== evidence.runId &&
    sync.id === plan.sourceSyncRunId;
  if (
    (!recordedLegacySync &&
      (sync.id !== evidence.runId ||
        (sync.requestedSnapshotId ?? sync.snapshotId) !== evidence.snapshotId)) ||
    sync.kind !== "source_sync" ||
    sync.workspaceId !== plan.workspaceId ||
    sync.sourceId !== sourceId ||
    sync.url !== source.url ||
    sync.ref !== plan.source.ref ||
    sync.path !== plan.source.path ||
    sync.intent !== "manual_plan" ||
    (plan.options.runnerProfileId !== undefined &&
      sync.runnerProfileId !== plan.options.runnerProfileId &&
      (sync.runnerProfileId !== undefined || sync.status === "queued" || sync.status === "running"))
  ) {
    throw permanent(
      "source_sync_identity_conflict",
      "The deterministic Source sync identity is bound to different install-plan evidence.",
    );
  }
  if (sync.status === "queued" || sync.status === "running") {
    return progressed(plan, { sourceSyncRunId: sync.id });
  }
  if (sync.status === "failed") {
    return failedPlan(plan, sourceSyncFailure(sync));
  }
  if (!sync.snapshotId) {
    throw permanent(
      "source_snapshot_missing",
      "The successful Source sync did not identify a canonical snapshot.",
    );
  }
  const snapshot = await sourceSnapshotById(
    operations,
    sourceId,
    sync.snapshotId,
  );
  if (
    !snapshotMatchesPlan(snapshot, plan) ||
    !sync.resolvedCommit ||
    snapshot.resolvedCommit !== sync.resolvedCommit ||
    !sync.archiveDigest ||
    snapshot.archiveDigest !== sync.archiveDigest ||
    sync.archiveSizeBytes === undefined ||
    snapshot.archiveSizeBytes !== sync.archiveSizeBytes
  ) {
    throw permanent(
      "source_snapshot_scope_mismatch",
      "The Source snapshot does not match this immutable install plan.",
    );
  }
  return progressed(plan, {
    sourceSyncRunId: sync.id,
    sourceSnapshotId: snapshot.id,
    phase: "compiling_install",
  });
}

function requiredManifestVersionFailure(
  snapshot: SourceSnapshot,
  baseConfig: InstallConfig,
) {
  const requiredVersion = baseConfig.policy?.repositoryInstallUx?.requiredManifestApiVersion;
  const manifest = snapshot.repositoryManifest;
  if (
    requiredVersion &&
    (manifest?.status !== "present" || manifest.document.apiVersion !== requiredVersion)
  ) {
    return {
      code: "repository_install_ux_manifest_api_version_required",
      message: "The generic host policy requires an exact repository install manifest API version before this plan can continue.",
    } as const;
  }
  return undefined;
}

/** Undefined while the check's Run owner is still working on it. */
async function deferredCompatibilityCheck(
  operations: ControlPlaneOperations, sourceId: string,
  request: InstallPlanCompatibilityCheckRequest, plan: StoredGitInstallPlan,
): Promise<CapsuleCompatibilityReportResponse | undefined> {
  try {
    return await operations.createSourceCompatibilityCheck(sourceId, request, {
      kind: "captured", authority: plan.workspaceManagementAuthority ?? null, deferToOwner: true,
    });
  } catch (error) {
    if (structuredErrorReason(error) === COMPATIBILITY_CHECK_RUNNING_REASON) return undefined;
    throw error;
  }
}

async function prepareInstallCompilation(
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
): Promise<StoredGitInstallPlan> {
  const source = (await operations.getSource(plan.sourceId!)).source;
  const snapshot = await sourceSnapshotById(
    operations,
    source.id,
    plan.sourceSnapshotId!,
  );
  if (plan.customerInspectionRetry &&
    (!sourceMatchesPlan(source, plan) || source.status !== "active" || !snapshotMatchesPlan(snapshot, plan) ||
      snapshot.archiveDigest !== plan.customerInspectionRetry.archiveDigest)) {
    throw permanent("source_snapshot_scope_mismatch", "The retained snapshot changed before inspection.");
  }
  const base = await resolveStoreBaseInstallConfig(operations);
  if (!base.ok) {
    return failedPlan(plan, base.diagnostic);
  }
  const moduleSelection = resolveRepoOwnedInstallModulePath({
    sourceSnapshot: snapshot,
    modulePath: plan.options.modulePath,
  });
  if (!moduleSelection.ok) {
    const modules = moduleCandidates(snapshot);
    if (
      plan.mode === "attempt" && modules.length > 0 &&
      moduleSelection.diagnostic.code !== "repository_install_module_index_unavailable"
    ) {
      // Several roots, or a requested path the scan cannot prove: the actor
      // chooses one exact scanned module.
      return pauseForInput(plan, "module", { modules }, {
        ...(plan.options.modulePath !== undefined
          ? {
              diagnostic: boundedDiagnostic({
                code: moduleSelection.diagnostic.code,
                message: moduleSelection.diagnostic.message,
              }),
            }
          : {}),
      });
    }
    return failedPlan(plan, {
      code: moduleSelection.diagnostic.code,
      message: moduleSelection.diagnostic.message,
    });
  }

  if (plan.customerInspectionRetry &&
    (moduleSelection.modulePath !== plan.installModulePath || plan.installConfigBaseId !== base.installConfig.id ||
      await stableJsonDigest(base.installConfig) !== plan.installConfigBaseDigest)) {
    throw permanent("install_compilation_identity_changed", "The installation scope changed before inspection.");
  }
  const manifestPolicyFailure = requiredManifestVersionFailure(snapshot, base.installConfig);
  if (manifestPolicyFailure) return failedPlan(plan, manifestPolicyFailure);
  if (!declaredRepositoryManifestModulePath(snapshot, moduleSelection.modulePath)) {
    // The repository manifest is optional assistance. A malformed optional
    // document or an unlisted module disables that assistance, but the exact
    // scanner-selected root can still use the generic host policy.
    // Even a plain Git repository must execute the exact scanner-selected
    // root; never let a missing InstallConfig.modulePath fall back to
    // Source.defaultPath.
    const installConfigBaseDigest = await stableJsonDigest(base.installConfig);
    const evidence = await installPlanCompatibilityEvidence({
      plan,
      source,
      snapshot,
      installConfigBaseId: base.installConfig.id,
      installConfigBaseDigest,
      modulePath: moduleSelection.modulePath,
      rootProviderRequirements: moduleSelection.rootProviderRequirements,
    });
    const compatibilityRequest: InstallPlanCompatibilityCheckRequest = {
      sourceSnapshotId: snapshot.id,
      modulePath: moduleSelection.modulePath,
      installConfigId: base.installConfig.id,
      installPlanIdentity: {
        runId: evidence.runId,
        reportId: evidence.reportId,
        createdBy: evidence.createdBy,
      },
    };
    const compatibility = await deferredCompatibilityCheck(operations, source.id, compatibilityRequest, plan);
    if (!compatibility) {
      return progressed(plan, {
        installConfigBaseId: base.installConfig.id, installConfigBaseDigest,
        installModulePath: moduleSelection.modulePath, compatibilityRequestDigest: evidence.requestDigest,
        compatibilityCheckRunId: evidence.runId, compatibilityReportId: evidence.reportId,
      });
    }
    assertCompatibilityEvidenceMatches({
      compatibility,
      plan,
      source,
      snapshot,
      modulePath: moduleSelection.modulePath,
      evidence,
    });
    if (compatibility.run?.status !== "succeeded") {
      return failedPlan({
        ...plan, installConfigBaseId: base.installConfig.id, installConfigBaseDigest,
        installModulePath: moduleSelection.modulePath, compatibilityRequestDigest: evidence.requestDigest,
        compatibilityCheckRunId: evidence.runId, compatibilityReportId: evidence.reportId,
      }, {
        code: "generic_opentofu_compatibility_analysis_failed",
        message:
          "The generic OpenTofu compatibility analysis did not complete successfully.",
      });
    }
    if (compatibility.report.level !== "ready") {
      return failedPlan(plan, {
        code: "generic_opentofu_compatibility_not_ready",
        message:
          "The generic OpenTofu compatibility analysis is not ready for installation.",
      });
    }
    const declarations = compatibility.report.rootModuleVariableDeclarations;
    if (declarations === undefined) {
      return failedPlan(plan, {
        code: "generic_opentofu_variable_declarations_missing",
        message:
          "The generic OpenTofu compatibility analysis did not return variable declarations.",
      });
    }
    if (!declarationsAreCanonical(declarations)) {
      return failedPlan(plan, {
        code: "generic_opentofu_variable_declarations_invalid",
        message:
          "The generic OpenTofu compatibility analysis returned non-canonical variable declarations.",
      });
    }
    const genericVariableContractDigest =
      await genericOpenTofuVariableContractDigest({
        declarations,
        modulePath: moduleSelection.modulePath,
      });
    const installConfig = await materializeSelectedModuleInstallConfig({
      operations,
      plan,
      source,
      snapshot,
      baseConfig: base.installConfig,
      modulePath: moduleSelection.modulePath,
      rootProviderRequirements: moduleSelection.rootProviderRequirements,
      genericVariableContractDigest,
    });
    if (!installConfig.ok) {
      return failedPlan(plan, installConfig.diagnostic);
    }
    const analyzed = {
      installConfigId: installConfig.installConfig.id,
      installConfigBaseId: base.installConfig.id,
      installConfigBaseDigest,
      installModulePath: moduleSelection.modulePath,
      compatibilityRequestDigest: evidence.requestDigest,
      compatibilityCheckRunId: evidence.runId,
      compatibilityReportId: evidence.reportId,
    };
    if (plan.mode === "attempt") {
      const facts = attemptInputFacts({
        modulePath: moduleSelection.modulePath,
        report: compatibility.report,
        installConfig: installConfig.installConfig,
        baseConfig: base.installConfig,
        repositoryManifest: false,
      });
      if (!facts.ok) return failedPlan(plan, facts);
      return await pauseForAttemptInputs(
        progressed(plan, analyzed),
        operations,
        facts.facts,
      );
    }
    return progressed(plan, { ...analyzed, phase: "creating_capsule" });
  }
  const installConfigBaseDigest = await stableJsonDigest(base.installConfig);
  const evidence = await installPlanCompatibilityEvidence({
    plan,
    source,
    snapshot,
    installConfigBaseId: base.installConfig.id,
    installConfigBaseDigest,
    modulePath: moduleSelection.modulePath,
    rootProviderRequirements: moduleSelection.rootProviderRequirements,
  });
  // Persist the full exact analysis identity before invoking the read-only
  // runner. A committed Run/report followed by a lost acknowledgement can then
  // be recovered by direct id, without a paginated or semantic-near-match scan.
  return progressed(plan, {
    installConfigBaseId: base.installConfig.id,
    installConfigBaseDigest,
    installModulePath: moduleSelection.modulePath,
    compatibilityRequestDigest: evidence.requestDigest,
    compatibilityCheckRunId: evidence.runId,
    compatibilityReportId: evidence.reportId,
    phase: "analyzing_compatibility",
  });
}

async function analyzeAndCompileInstall(
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
): Promise<StoredGitInstallPlan> {
  const source = (await operations.getSource(plan.sourceId!)).source;
  const snapshot = await sourceSnapshotById(
    operations,
    source.id,
    plan.sourceSnapshotId!,
  );
  const base = await resolveStoreBaseInstallConfig(operations);
  if (!base.ok) return failedPlan(plan, base.diagnostic);
  const manifest = snapshot.repositoryManifest;
  if (!manifest || manifest.status !== "present") {
    throw permanent(
      "install_compilation_identity_changed",
      "The pinned repository source metadata changed after compilation was prepared.",
    );
  }
  const moduleSelection = resolveRepoOwnedInstallModulePath({
    sourceSnapshot: snapshot,
    modulePath: plan.options.modulePath,
  });
  if (!moduleSelection.ok) {
    return failedPlan(plan, moduleSelection.diagnostic);
  }
  const installConfigBaseDigest = await stableJsonDigest(base.installConfig);
  const evidence = await installPlanCompatibilityEvidence({
    plan,
    source,
    snapshot,
    installConfigBaseId: base.installConfig.id,
    installConfigBaseDigest,
    modulePath: moduleSelection.modulePath,
    rootProviderRequirements: moduleSelection.rootProviderRequirements,
  });
  if (
    plan.installConfigBaseId !== base.installConfig.id ||
    plan.installConfigBaseDigest !== installConfigBaseDigest ||
    plan.installModulePath !== moduleSelection.modulePath ||
    plan.compatibilityRequestDigest !== evidence.requestDigest ||
    plan.compatibilityCheckRunId !== evidence.runId ||
    plan.compatibilityReportId !== evidence.reportId
  ) {
    throw permanent(
      "install_compilation_identity_changed",
      "The generic host policy or repository module changed after compatibility analysis was prepared.",
    );
  }

  const compatibilityRequest: InstallPlanCompatibilityCheckRequest = {
    sourceSnapshotId: snapshot.id,
    modulePath: moduleSelection.modulePath,
    installConfigId: base.installConfig.id,
    installPlanIdentity: {
      runId: evidence.runId,
      reportId: evidence.reportId,
      createdBy: evidence.createdBy,
    },
  };
  const compatibility = await deferredCompatibilityCheck(operations, source.id, compatibilityRequest, plan);
  if (!compatibility) return progressed(plan, {});
  assertCompatibilityEvidenceMatches({
    compatibility,
    plan,
    source,
    snapshot,
    modulePath: moduleSelection.modulePath,
    evidence,
  });
  // An interrupted inspection produces a closed report, not an incompatibility verdict.
  if (compatibility.run?.status !== "succeeded") {
    return failedPlan(plan, {
      code: "install_module_inspection_failed",
      message: "The Runner could not complete the compatibility check for this module.",
    });
  }
  const preview = await previewRepoOwnedInstallConfig({
    operations,
    source,
    sourceSnapshot: snapshot,
    baseConfig: base.installConfig,
    modulePath: moduleSelection.modulePath,
    capsuleName: plan.capsule.name,
    workspaceId: plan.workspaceId,
    installingPrincipalId: plan.createdBy,
    compatibilityReport: compatibility.report,
    identityScope: plan.id,
    persist: false,
    // An attempt collects user values at its pause; analysis only proves the
    // manifest compiles for this exact snapshot.
    ...(plan.mode === "attempt" ? { requireReviewedValues: false } : {}),
  });
  if (preview.status === "invalid") {
    return failedPlan(plan, preview.diagnostic);
  }
  if (preview.status === "absent") {
    return failedPlan(plan, {
      code: "repository_install_manifest_unavailable",
      message: "The pinned repository install manifest could not be compiled.",
    });
  }
  if (plan.mode === "attempt") {
    if (compatibility.run?.status !== "succeeded" || compatibility.report.level !== "ready") {
      return failedPlan(plan, {
        code: "generic_opentofu_compatibility_not_ready",
        message:
          "The OpenTofu compatibility analysis is not ready for installation.",
      });
    }
    // Compilation already resolved the repository path against the selected subtree.
    const moduleSecretNames = preview.installConfig.moduleSecretNames ?? [];
    const facts = attemptInputFacts({
      modulePath: moduleSelection.modulePath,
      report: compatibility.report,
      installConfig: preview.installConfig,
      baseConfig: base.installConfig,
      repositoryManifest: true,
      moduleSecretNames,
    });
    if (!facts.ok) return failedPlan(plan, facts);
    return await pauseForAttemptInputs(
      progressed(plan, { installConfigId: preview.installConfig.id }),
      operations,
      facts.facts,
    );
  }
  return progressed(plan, {
    installConfigId: preview.installConfig.id,
    phase: "creating_capsule",
  });
}

/** Persist one value-free auto-selection observation when entering the sheet. */
async function pauseForAttemptInputs(
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
  facts: NonNullable<GitInstallAttemptFacts["inputs"]>,
): Promise<StoredGitInstallPlan> {
  const interfaces = await interfaceRequirements(operations, {
    ...plan,
    attemptFacts: { inputs: facts },
  });
  return pauseForInput(plan, "inputs", {
    inputs: {
      ...facts,
      ...(interfaces.length > 0
        ? { autoInterfaceCandidates: autoInterfaceCandidateSnapshot(interfaces) }
        : {}),
    },
  });
}

/** Enter `awaiting_input` with value-free facts; refreshes the expiry. */
function pauseForInput(
  plan: StoredGitInstallPlan,
  awaitingInput: "module" | "inputs",
  facts: GitInstallAttemptFacts,
  patch: Partial<StoredGitInstallPlan> = {},
): StoredGitInstallPlan {
  const paused = progressed(plan, {
    phase: "awaiting_input",
    awaitingInput,
    attemptFacts: facts,
  });
  return { ...paused, ...patch, expiresAt: attemptExpiry(paused.updatedAt) };
}

/**
 * Atomic initial creation. `transientVariables` are the reviewed values of
 * the request that started this step; they are passed straight into the
 * materialized InstallConfig and never written to the coordinator record.
 */
async function createCapsule(
  plan: StoredGitInstallPlan,
  ctx: ControlDispatchContext,
  transientVariables: Readonly<Record<string, JsonValue>> | undefined,
): Promise<StoredGitInstallPlan> {
  const operations = ctx.operations;
  if (
    plan.creationAttempted === true ||
    (plan.transientVariableNames?.length ?? 0) > 0
  ) {
    // A confirming request may have committed before its acknowledgement was
    // lost. Adopt that exact Capsule by its deterministic id before any
    // create; never re-create authority without the values it was created
    // with.
    const adopted = await adoptCommittedInitialCapsule(plan, ctx);
    if (adopted) return adopted;
    if (
      transientVariables === undefined &&
      (plan.transientVariableNames?.length ?? 0) > 0
    ) {
      return awaitingResubmission(plan, {
        code: "install_inputs_resubmission_required",
        message: "The reviewed values must be sent again.",
      });
    }
  }
  await assertPlanApplyApprovalForNewWork(plan, operations);
  const receivedVariables = transientVariables ?? plan.initialVariables;
  const source = (await operations.getSource(plan.sourceId!)).source;
  if (!sourceMatchesPlan(source, plan, true) || source.status !== "active") {
    throw permanent(
      "source_identity_changed",
      "The canonical Source no longer matches this immutable install plan.",
    );
  }
  // Claiming an ownerless Source for the new app must not adopt someone
  // else's credential: its connection must be the installer's own.
  await assertClaimableSourceConnection(source, plan, operations);
  const snapshot = await sourceSnapshotById(
    operations,
    source.id,
    plan.sourceSnapshotId!,
  );
  if (!snapshotMatchesPlan(snapshot, plan)) {
    throw permanent(
      "source_snapshot_scope_mismatch",
      "The SourceSnapshot no longer matches this immutable install plan.",
    );
  }
  const compatibility = await exactSuccessfulCompatibility(
    plan,
    operations,
    source,
    snapshot,
  );
  let reviewedVariables = receivedVariables;
  let moduleSecretValues: Readonly<Record<string, string>> | undefined;
  const manifest = snapshot.repositoryManifest;
  const selectedPath = plan.installModulePath ?? plan.options.modulePath ?? ".";
  const manifestPath = declaredRepositoryManifestModulePath(snapshot, selectedPath);
  if (manifest?.status === "present" && manifestPath) {
    const names = repositoryModuleSecretNames(
      remapRepositoryManifestModule(manifest.document, manifestPath, selectedPath),
      compatibility.report,
      selectedPath,
    );
    if (names === undefined) {
      throw permanent(
        "repository_install_ux_secret_contract_invalid",
        "The repository's secret input declaration does not match the analyzed module.",
      );
    }
    if (names.length > 0) {
      // The only plaintext secret path is the confirming attempt request. A
      // legacy stored initialVariables payload is never eligible for it.
      if (plan.mode !== "attempt" || transientVariables === undefined ||
        names.some((name) => typeof transientVariables[name] !== "string")) {
        throw permanent(
          "repository_install_ux_secret_input_required",
          "Enter the required secret settings again before installing.",
        );
      }
      const secretNameSet = new Set(names);
      moduleSecretValues = Object.fromEntries(
        names.map((name) => [name, transientVariables[name] as string]),
      );
      reviewedVariables = Object.fromEntries(
        Object.entries(transientVariables).filter(([name]) => !secretNameSet.has(name)),
      );
    }
  }
  // Every install mode checks the live name before the create-only commit. A
  // duplicate name is persisted state, so retrying never clears it: an attempt
  // reopens its sheet (reopenUserFixableFailure), any other install plan ends.
  if ((await nameProposal(operations, plan)).conflict) {
    return failedPlan(plan, capsuleNameConflictDiagnostic());
  }
  const materializedInstallConfig = plan.preflight
    ? await materializePreflightInitialInstallConfig({
        plan,
        operations,
        source,
        snapshot,
        compatibilityReport: compatibility.report,
        reviewedVariables: reviewedVariables ?? {},
      })
    : await materializeCoordinatorInitialInstallConfig({
        plan,
        operations,
        source,
        snapshot,
        compatibilityReport: compatibility.report,
        ...(reviewedVariables !== undefined ? { reviewedVariables } : {}),
      });
  const configuredInstallConfig = await applyInitialConfiguration(
    plan,
    materializedInstallConfig,
  );
  // The install-plan creation timestamp is part of the immutable coordinator
  // record. Re-materializing after an atomic commit acknowledgement is lost
  // must therefore reproduce the exact InstallConfig bytes accepted by the
  // create-only store CAS, rather than minting a new wall-clock timestamp.
  const installConfig: InstallConfig = {
    ...configuredInstallConfig,
    createdAt: plan.createdAt,
    updatedAt: plan.createdAt,
  };
  if (moduleSecretValues &&
    JSON.stringify([...Object.keys(moduleSecretValues)].sort()) !==
      JSON.stringify([...(installConfig.moduleSecretNames ?? [])].sort())) {
    throw permanent(
      "repository_install_ux_secret_contract_invalid",
      "The compiled secret input contract no longer matches the analyzed module.",
    );
  }
  if ((plan.options.interfaceLinks?.length ?? 0) > 0) {
    const requirements = installConfig.requiredInterfaces ?? [];
    if (plan.options.interfaceLinks!.some((answer) =>
      !requirements.some((requirement) => requirement.key === answer.requirementKey)
    )) {
      return failedPlan(plan, {
        code: "interface_link_invalid",
        message: "An Interface choice no longer names a requirement of this app.",
      });
    }
    const interfaces = await interfaceRequirements(operations, plan, requirements);
    if (duplicateSelectedInterface(interfaces)) {
      return failedPlan(plan, {
        code: "interface_choice_conflict",
        message: "An Interface provider was selected for more than one requirement of this app.",
      });
    }
    if (interfaces.some((row) => {
      const choice = row.choice;
      return choice?.kind === "interface" &&
        !row.candidates.some((candidate) => candidate.id === choice.interfaceId);
    })) {
      return failedPlan(plan, {
        code: "interface_candidate_unavailable",
        message: "A selected Interface provider is no longer available; choose another provider or configure it later.",
      });
    }
  }
  const requestedBindings = requestedProviderBindings(plan);
  const capsuleId = deterministicInitialCapsuleId(plan.id);
  // Match the owner that initial authority commits: the person who started
  // the install (TASK-0118 P9.1-c), also when a legacy Workspace route was
  // called by a Workspace admin who is not the Workspace's owner. Bindings
  // accept only that person's connections.
  let currentOwner = plan.createdBy;
  try {
    const existingCapsule = await operations.capsules.getCapsule(capsuleId);
    currentOwner = (await capsuleOwnerAuthority(operations, existingCapsule))
      .ownerAccountId ?? currentOwner;
  } catch (error) {
    if (controllerErrorCode(error) !== "not_found") throw error;
  }
  const resolved = await resolveProviderBindings(
    operations,
    plan.workspaceId,
    requestedBindings,
    currentOwner,
  );
  if (!resolved.ok) {
    return failedPlan(plan, {
      code: "provider_binding_invalid",
      message: "A referenced Provider Connection is unavailable to this Workspace.",
    });
  }
  const candidateCapsule: Capsule = {
    id: capsuleId,
    workspaceId: plan.workspaceId,
    projectId: defaultProjectId(plan.workspaceId),
    name: plan.capsule.name,
    slug: plan.capsule.name,
    environment: plan.capsule.environment,
    sourceId: source.id,
    installConfigId: installConfig.id,
    installingPrincipalId: plan.createdBy,
    currentStateGeneration: 0,
    status: "pending",
    createdAt: installConfig.createdAt,
    updatedAt: installConfig.updatedAt,
  };
  try {
    await operations.validateCapsuleConfigurationProviderBindings({
      capsule: candidateCapsule,
      installConfig,
      compatibilityReport: compatibility.report,
      providerBindings: resolved.bindings,
    });
  } catch (error) {
    if (error instanceof OpenTofuControllerError) {
      return failedPlan(plan, {
        code: "provider_binding_invalid",
        message:
          "The complete provider semantic preflight failed before initial authority was committed.",
        controllerCode: error.code,
        ...(structuredErrorReason(error)
          ? { reason: structuredErrorReason(error) }
          : {}),
      });
    }
    throw error;
  }
  let created: Awaited<ReturnType<typeof operations.capsules.createCapsuleInitialAuthority>>;
  try {
    created = await operations.capsules.createCapsuleInitialAuthority({
      capsuleId,
      workspaceId: plan.workspaceId,
      name: plan.capsule.name,
      environment: plan.capsule.environment,
      sourceId: source.id,
      installingPrincipalId: plan.createdBy,
      // The person who started the install owns the app (TASK-0118 P9.1-c).
      ownerAccountId: plan.createdBy,
      ...(plan.delegateCapsuleId ? { delegateCapsuleId: plan.delegateCapsuleId } : {}),
      expectedWorkspaceManagementAuthority: plan.workspaceManagementAuthority,
      installConfig,
      ...(moduleSecretValues ? { moduleSecretValues } : {}),
      providerBindingSetId: deterministicInitialBindingSetId(plan.id),
      providerBindings: resolved.bindings,
    });
  } catch (error) {
    if (structuredErrorReason(error) !== INITIAL_AUTHORITY_CONFLICT) throw error;
    return await settleInitialAuthorityConflict(plan, ctx, error);
  }
  const completedPlan = {
    ...plan,
    installConfigId: installConfig.id,
    capsuleId: created.capsule.id,
  };
  assertCapsuleMatches(created.capsule, completedPlan);
  return await finishInitialInterfaceLinks(completedPlan, ctx);
}

const INITIAL_AUTHORITY_CONFLICT = "capsule_initial_authority_conflict";

function capsuleNameConflictDiagnostic(): GitInstallPlanDiagnostic {
  return {
    code: "capsule_name_conflict",
    message: "Another app here already uses this name; choose a different name.",
  };
}

/**
 * The create-only commit decides a conflict by comparing persisted rows (an
 * exact replay is `replayed`), so retrying the same plan can never clear it.
 * Settle it terminally, in this order:
 *
 * 1. This plan's own deterministic Capsule exists: an earlier commit whose
 *    acknowledgement was lost, re-materialized with different bytes. Adopt it.
 * 2. A live app already uses the name (it committed after the pre-check).
 * 3. Otherwise fail, naming the precondition.
 */
async function settleInitialAuthorityConflict(
  plan: StoredGitInstallPlan,
  ctx: ControlDispatchContext,
  error: unknown,
): Promise<StoredGitInstallPlan> {
  const adopted = await adoptCommittedInitialCapsule(plan, ctx);
  if (adopted) return adopted;
  if ((await nameProposal(ctx.operations, plan)).conflict) {
    return failedPlan(plan, capsuleNameConflictDiagnostic());
  }
  return failedPlan(plan, {
    code: INITIAL_AUTHORITY_CONFLICT,
    message:
      "Existing app, configuration or connection records conflict with creating this app.",
    ...(error instanceof OpenTofuControllerError
      ? { controllerCode: error.code }
      : {}),
    reason: INITIAL_AUTHORITY_CONFLICT,
  });
}

async function adoptCommittedInitialCapsule(
  plan: StoredGitInstallPlan,
  ctx: ControlDispatchContext,
): Promise<StoredGitInstallPlan | undefined> {
  const operations = ctx.operations;
  const capsule = await getCapsuleIfPresent(
    operations,
    deterministicInitialCapsuleId(plan.id),
  );
  if (!capsule) return undefined;
  const adopted = {
    ...plan,
    installConfigId: capsule.installConfigId,
    capsuleId: capsule.id,
  };
  assertCapsuleMatches(capsule, adopted);
  return await finishInitialInterfaceLinks(adopted, ctx);
}

/** A committed Capsule is adopted before repairing its exact frozen links. */
async function finishInitialInterfaceLinks(
  plan: StoredGitInstallPlan,
  ctx: ControlDispatchContext,
): Promise<StoredGitInstallPlan> {
  const operations = ctx.operations;
  const selections = (plan.options.interfaceLinks ?? []).flatMap((answer) =>
    answer.choice.kind === "interface"
      ? [{
          requirementKey: answer.requirementKey,
          interfaceId: answer.choice.interfaceId,
          selection: plan.autoSelectedInterfaceKeys?.includes(answer.requirementKey)
            ? "auto_single" as const
            : "explicit" as const,
        }]
      : []
  );
  if (selections.length > 0) {
    try {
      const config = await operations.capsules.getInstallConfig(plan.installConfigId!);
      if (!operations.interfaces?.ensureCapsuleInterfaceLinks) {
        throw new Error("Interface link service is unavailable");
      }
      await operations.interfaces.ensureCapsuleInterfaceLinks({
        workspaceId: plan.workspaceId,
        capsuleId: plan.capsuleId!,
        requirements: config.requiredInterfaces ?? [],
        selections,
      }, { actorAccountId: plan.createdBy, roles: [], requestId: plan.id }, {
        assertCurrent: async () => {
          const auth = await requireResourceAccess({
            operations,
            store: ctx.store,
            session: ctx.session,
            workspaceId: plan.workspaceId,
            capsuleId: plan.capsuleId,
            action: "change_interface_link",
          });
          if (!auth.ok) {
            throw new OpenTofuControllerError("permission_denied", "Interface link access is no longer available.");
          }
          const authority = await operations.workspaces.captureManagementAuthority(plan.workspaceId);
          if (authority.managementEpoch !== plan.workspaceManagementAuthority?.managementEpoch) {
            throw new OpenTofuControllerError("failed_precondition", "Interface link management authority changed.");
          }
          const current = await operations.gitInstallPlans.get(plan.id);
          if (
            !current || current.generation !== plan.generation ||
            current.phase !== "creating_capsule" ||
            Date.now() >= Date.parse(plan.updatedAt) + GIT_INSTALL_PLAN_RECONCILE_LEASE_MS
          ) {
            throw new OpenTofuControllerError("failed_precondition", "Interface link install lease is no longer current.");
          }
          return authority;
        },
        // Same provider-side consent as PUT /capsules/:id/interface-links:
        // the link is approved only when the person continuing the install
        // is the plan's creator (recorded as the approver) and may change
        // links on the provider app. Otherwise it is created pending_approval.
        mayApproveProvider: async (provider) =>
          ctx.session.subject === plan.createdBy &&
          await mayApproveInterfaceProvider({
            operations,
            store: ctx.store,
            session: ctx.session,
            consumerCapsuleId: plan.capsuleId!,
            provider,
            ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
            ...(ctx.diagnostics ? { diagnostics: ctx.diagnostics } : {}),
          }),
      });
    } catch (error) {
      if (error instanceof InterfaceServiceError &&
        (error.code === "conflict" || error.code === "failed_precondition")) {
        return failedPlan(plan, {
          code: "interface_link_unavailable",
          message: "The selected Interface provider cannot be linked; choose another provider or configure it later.",
          controllerCode: error.code,
        });
      }
      // Initial authority is known committed. Keep it reconcileable without
      // asking for values that will never be used to recreate that Capsule.
      return progressed(plan, {
        phase: "creating_capsule",
        initialVariables: undefined,
        initialConfiguration: undefined,
        transientVariableNames: undefined,
        diagnostic: retryableDiagnostic(plan, error),
      });
    }
  }
  return progressed(plan, {
    initialVariables: undefined,
    initialConfiguration: undefined,
    transientVariableNames: undefined,
    phase: "planning",
  });
}

async function exactSuccessfulCompatibility(
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
  source: Source,
  snapshot: SourceSnapshot,
): Promise<CapsuleCompatibilityReportResponse> {
  if (!plan.compatibilityCheckRunId || !plan.compatibilityReportId) {
    throw permanent(
      "compatibility_evidence_missing",
      "The install plan has no exact compatibility declaration.",
    );
  }
  const [response, run] = await Promise.all([
    operations.getCompatibilityReport(plan.compatibilityReportId),
    operations.getRun(plan.compatibilityCheckRunId),
  ]);
  const report = response.report;
  if (
    run.id !== plan.compatibilityCheckRunId ||
    run.type !== "compatibility_check" ||
    run.status !== "succeeded" ||
    run.workspaceId !== plan.workspaceId ||
    run.sourceId !== source.id ||
    run.sourceSnapshotId !== snapshot.id ||
    run.compatibilityReportId !== report.id ||
    report.id !== plan.compatibilityReportId ||
    report.sourceId !== source.id ||
    report.sourceSnapshotId !== snapshot.id ||
    report.capsuleId !== undefined ||
    report.level !== "ready" ||
    normalizeCompatibilityReportModulePath(report.modulePath) !==
      normalizeCompatibilityReportModulePath(
        plan.installModulePath ?? plan.options.modulePath,
      )
  ) {
    throw permanent(
      "compatibility_evidence_identity_conflict",
      "The compatibility declaration is not a successful exact preflight for this install.",
    );
  }
  return { ...response, run };
}

async function materializePreflightInitialInstallConfig(input: {
  readonly plan: StoredGitInstallPlan;
  readonly operations: ControlPlaneOperations;
  readonly source: Source;
  readonly snapshot: SourceSnapshot;
  readonly compatibilityReport: CapsuleCompatibilityReportResponse["report"];
  readonly reviewedVariables: Readonly<Record<string, JsonValue>>;
}): Promise<InstallConfig> {
  if (
    !input.plan.preflightInstallConfigDigest ||
    !input.plan.installConfigBaseId ||
    !input.plan.installConfigBaseDigest
  ) {
    throw permanent(
      "install_preflight_config_authority_missing",
      "The install plan did not pin its reviewed InstallConfig authority.",
    );
  }
  const [reviewed, baseConfig] = await Promise.all([
    input.operations.capsules.getInstallConfig(
      input.plan.preflight!.installConfigId,
    ),
    input.operations.capsules.getInstallConfig(
      input.plan.installConfigBaseId,
    ),
  ]);
  if (
    (reviewed.workspaceId !== undefined &&
      reviewed.workspaceId !== input.plan.workspaceId) ||
    (await stableJsonDigest(reviewed)) !==
      input.plan.preflightInstallConfigDigest ||
    (await stableJsonDigest(baseConfig)) !== input.plan.installConfigBaseDigest
  ) {
    throw permanent(
      "install_preflight_config_identity_changed",
      "The exact reviewed InstallConfig authority changed after preflight.",
    );
  }
  const selection = resolveRepoOwnedInstallModulePath({
    sourceSnapshot: input.snapshot,
    modulePath: input.plan.options.modulePath,
  });
  if (!selection.ok) {
    throw permanent(selection.diagnostic.code, selection.diagnostic.message);
  }
  const manifest = input.snapshot.repositoryManifest;
  const manifestPolicyFailure = requiredManifestVersionFailure(input.snapshot, baseConfig);
  if (manifestPolicyFailure) throw permanent(manifestPolicyFailure.code, manifestPolicyFailure.message);
  if (manifest?.status === "present" && declaredRepositoryManifestModulePath(input.snapshot, selection.modulePath)) {
    if (
      reviewed.internal?.sourceSnapshotId !== input.snapshot.id ||
      reviewed.internal.repositoryInstallUxDigest !== manifest.digest ||
      normalizeCompatibilityReportModulePath(reviewed.modulePath) !==
        normalizeCompatibilityReportModulePath(selection.modulePath)
    ) {
      throw permanent(
        "install_preflight_config_identity_changed",
        "The reviewed repository InstallConfig is not bound to the exact preflight snapshot.",
      );
    }
    const baseline = await previewRepoOwnedInstallConfig({
      operations: input.operations,
      source: input.source,
      sourceSnapshot: input.snapshot,
      baseConfig,
      modulePath: selection.modulePath,
      capsuleName: input.plan.capsule.name,
      workspaceId: input.plan.workspaceId,
      installingPrincipalId: input.plan.createdBy,
      compatibilityReport: input.compatibilityReport,
      persist: false,
    });
    if (
      baseline.status !== "accepted" ||
      (await stableJsonDigest(stripInstallConfigTimestamps(reviewed))) !==
        (await stableJsonDigest(
          stripInstallConfigTimestamps(baseline.installConfig),
        ))
    ) {
      throw permanent(
        "install_preflight_config_identity_changed",
        "The reviewed repository InstallConfig no longer matches its pinned base authority.",
      );
    }
    const preview = await previewRepoOwnedInstallConfig({
      operations: input.operations,
      source: input.source,
      sourceSnapshot: input.snapshot,
      baseConfig,
      modulePath: selection.modulePath,
      capsuleName: input.plan.capsule.name,
      workspaceId: input.plan.workspaceId,
      installingPrincipalId: input.plan.createdBy,
      compatibilityReport: input.compatibilityReport,
      reviewedVariables: input.reviewedVariables,
      requireReviewedValues: true,
      identityScope: input.plan.id,
      persist: false,
    });
    if (preview.status !== "accepted") {
      throw permanent(
        preview.status === "invalid"
          ? preview.diagnostic.code
          : "repository_install_manifest_unavailable",
        preview.status === "invalid"
          ? preview.diagnostic.message
          : "The exact repository install declaration is unavailable.",
      );
    }
    return preview.installConfig;
  }
  const declarations = input.compatibilityReport.rootModuleVariableDeclarations;
  if (!declarations || !declarationsAreCanonical(declarations)) {
    throw permanent(
      "generic_opentofu_variable_declarations_missing",
      "The successful compatibility declaration has no canonical variable contract.",
    );
  }
  assertReviewedVariablesMatchDeclarations(
    input.reviewedVariables,
    baseConfig.variableMapping,
    declarations,
  );
  if (reviewed.id !== baseConfig.id) {
    throw permanent(
      "install_preflight_config_identity_changed",
      "A generic install must pin the exact generic host base configuration.",
    );
  }
  const genericVariableContractDigest =
    await genericOpenTofuVariableContractDigest({
      declarations,
      modulePath: selection.modulePath,
    });
  const materialized = await materializeSelectedModuleInstallConfig({
    operations: input.operations,
    plan: input.plan,
    source: input.source,
    snapshot: input.snapshot,
    baseConfig,
    modulePath: selection.modulePath,
    rootProviderRequirements: selection.rootProviderRequirements,
    genericVariableContractDigest,
    reviewedVariables: input.reviewedVariables,
  });
  if (!materialized.ok) {
    throw permanent(materialized.diagnostic.code, materialized.diagnostic.message);
  }
  return materialized.installConfig;
}

function assertReviewedVariablesMatchDeclarations(
  reviewed: Readonly<Record<string, JsonValue>>,
  base: InstallConfig["variableMapping"],
  declarations: readonly CapsuleRootModuleVariableDeclaration[],
): void {
  const byName = new Map(declarations.map((item) => [item.name, item]));
  for (const [name, value] of Object.entries(reviewed)) {
    const declaration = byName.get(name);
    // Generic installs have no transient module-secret authority. Omitted
    // HCL flags use OpenTofu defaults; explicit true/null cannot be stored.
    if (declaration && rootVariableRequiresProtection(declaration)) {
      throw permanent(
        "generic_opentofu_sensitive_variable_unsupported",
        "This setting cannot be safely stored during a generic install.",
      );
    }
    const typeMatches = declaration &&
      (declaration.type === "unknown" ||
        declaration.type === "json" ||
        (declaration.type === "string" && typeof value === "string") ||
        (declaration.type === "number" && typeof value === "number") ||
        (declaration.type === "boolean" && typeof value === "boolean"));
    if (!typeMatches) {
      throw permanent(
        "generic_opentofu_variable_invalid",
        "A reviewed variable is absent from or incompatible with the exact runner declaration.",
      );
    }
  }
  for (const declaration of declarations) {
    if (
      !declaration.hasDefault &&
      !Object.prototype.hasOwnProperty.call(reviewed, declaration.name) &&
      !Object.prototype.hasOwnProperty.call(base, declaration.name)
    ) {
      throw permanent(
        rootVariableRequiresProtection(declaration)
          ? "generic_opentofu_sensitive_variable_unsupported"
          : "generic_opentofu_required_variable_missing",
        rootVariableRequiresProtection(declaration)
          ? "This app requires a setting that cannot be safely stored during a generic install."
          : "A required variable from the exact runner declaration was not reviewed.",
      );
    }
  }
}

async function materializeCoordinatorInitialInstallConfig(input: {
  readonly plan: StoredGitInstallPlan;
  readonly operations: ControlPlaneOperations;
  readonly source: Source;
  readonly snapshot: SourceSnapshot;
  readonly compatibilityReport: CapsuleCompatibilityReportResponse["report"];
  /** Attempt mode only: the confirming request's values. */
  readonly reviewedVariables?: Readonly<Record<string, JsonValue>>;
}): Promise<InstallConfig> {
  const base = await resolveStoreBaseInstallConfig(input.operations);
  if (!base.ok) throw permanent(base.diagnostic.code, base.diagnostic.message);
  const baseDigest = await stableJsonDigest(base.installConfig);
  const selection = resolveRepoOwnedInstallModulePath({
    sourceSnapshot: input.snapshot,
    modulePath: input.plan.options.modulePath,
  });
  if (!selection.ok) {
    throw permanent(selection.diagnostic.code, selection.diagnostic.message);
  }
  if (
    input.plan.installConfigBaseId !== base.installConfig.id ||
    input.plan.installConfigBaseDigest !== baseDigest ||
    normalizeCompatibilityReportModulePath(input.plan.installModulePath) !==
      normalizeCompatibilityReportModulePath(selection.modulePath)
  ) {
    throw permanent(
      "install_compilation_identity_changed",
      "The exact host policy or repository module changed after review preparation.",
    );
  }
  const manifestPolicyFailure = requiredManifestVersionFailure(input.snapshot, base.installConfig);
  if (manifestPolicyFailure) throw permanent(manifestPolicyFailure.code, manifestPolicyFailure.message);
  if (declaredRepositoryManifestModulePath(input.snapshot, selection.modulePath)) {
    const preview = await previewRepoOwnedInstallConfig({
      operations: input.operations,
      source: input.source,
      sourceSnapshot: input.snapshot,
      baseConfig: base.installConfig,
      modulePath: selection.modulePath,
      capsuleName: input.plan.capsule.name,
      workspaceId: input.plan.workspaceId,
      installingPrincipalId: input.plan.createdBy,
      compatibilityReport: input.compatibilityReport,
      identityScope: input.plan.id,
      persist: false,
      ...(input.reviewedVariables !== undefined
        ? { reviewedVariables: input.reviewedVariables, requireReviewedValues: true }
        : {}),
    });
    if (preview.status !== "accepted") {
      throw permanent(
        preview.status === "invalid"
          ? preview.diagnostic.code
          : "repository_install_manifest_unavailable",
        preview.status === "invalid"
          ? preview.diagnostic.message
          : "The exact repository install declaration is unavailable.",
      );
    }
    return preview.installConfig;
  }
  const declarations = input.compatibilityReport.rootModuleVariableDeclarations;
  if (!declarations || !declarationsAreCanonical(declarations)) {
    throw permanent(
      "generic_opentofu_variable_declarations_missing",
      "The successful compatibility declaration has no canonical variable contract.",
    );
  }
  if (input.plan.mode === "attempt") {
    const reviewed = input.reviewedVariables ?? {};
    // Host-mapped values stay host-owned; an attempt never overrides them.
    if (
      Object.keys(reviewed).some((name) =>
        Object.prototype.hasOwnProperty.call(base.installConfig.variableMapping, name)
      )
    ) {
      throw permanent(
        "generic_opentofu_variable_invalid",
        "A reviewed variable is owned by the host configuration.",
      );
    }
    assertReviewedVariablesMatchDeclarations(
      reviewed,
      base.installConfig.variableMapping,
      declarations,
    );
  }
  const genericVariableContractDigest =
    await genericOpenTofuVariableContractDigest({
      declarations,
      modulePath: selection.modulePath,
    });
  const materialized = await materializeSelectedModuleInstallConfig({
    operations: input.operations,
    plan: input.plan,
    source: input.source,
    snapshot: input.snapshot,
    baseConfig: base.installConfig,
    modulePath: selection.modulePath,
    rootProviderRequirements: selection.rootProviderRequirements,
    genericVariableContractDigest,
    ...(input.reviewedVariables !== undefined
      ? { reviewedVariables: input.reviewedVariables }
      : {}),
  });
  if (!materialized.ok) {
    throw permanent(materialized.diagnostic.code, materialized.diagnostic.message);
  }
  return materialized.installConfig;
}

async function applyInitialConfiguration(
  plan: StoredGitInstallPlan,
  config: InstallConfig,
): Promise<InstallConfig> {
  const requested: CreateGitInstallPlanRequest["initialConfiguration"] =
    plan.mode === "attempt" && plan.options.runnerProfileId
      ? { runnerProfileId: plan.options.runnerProfileId }
      : plan.initialConfiguration;
  if (!requested) return config;
  const {
    id: _id,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...material
  } = config;
  const nextMaterial: Omit<InstallConfig, "id" | "createdAt" | "updatedAt"> = {
    ...material,
    ...(requested.runnerProfileId
      ? { runnerId: requested.runnerProfileId }
      : {}),
    ...(requested.outputAllowlist !== undefined
      ? { outputAllowlist: requested.outputAllowlist }
      : {}),
    ...(requested.interfaceBlueprints !== undefined
      ? {
          interfaceBlueprints:
            resolveCapsuleInterfaceBlueprintInstallingPrincipal(
              requested.interfaceBlueprints,
              plan.createdBy,
            ),
        }
      : {}),
    ...(requested.store !== undefined ? { store: requested.store } : {}),
    ...(requested.sourceBuild !== undefined
      ? { sourceBuild: requested.sourceBuild }
      : {}),
  };
  const digest = await stableJsonDigest({
    kind: "git_install_initial_configuration_v1",
    installPlanId: plan.id,
    sourceSnapshotId: plan.sourceSnapshotId,
    config: nextMaterial,
  });
  const now = new Date().toISOString();
  return {
    id: `icfg_${digest.replace(/^sha256:/u, "").slice(0, 16)}`,
    ...nextMaterial,
    createdAt: now,
    updatedAt: now,
  };
}

function deterministicInitialBindingSetId(planId: string): string {
  const suffix = planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16);
  return `dpf_${suffix.padStart(16, "0")}`;
}

/** A fresh final click by the installer. Neither a URL nor a delegate can request this. */
function canRequestBackgroundInstall(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan, prepared = false,
): boolean {
  const { session, operations } = ctx;
  return session.credential === "session" && !!session.reauthorizeBearer &&
    session.appIds === undefined && session.workspaceId === undefined && !plan.delegateCapsuleId &&
    plan.mode === "attempt" &&
    (!plan.options.runnerProfileId ||
      plan.operatorExecutionReview?.installBudget?.createWhenReady !== undefined ||
      (prepared && !!plan.operatorExecutionReview && !plan.operatorExecutionReview.installBudget)) &&
    (plan.operation ?? "install") === "install" &&
    plan.createdBy === session.subject && plan.actorSubject === session.subject &&
    plan.phase === "awaiting_input" && plan.awaitingInput === "inputs" &&
    !plan.creationAttempted && !plan.planRunId && !plan.capsuleId &&
    !!operations.appOwnership && !!operations.appAccess && !!operations.listCapsuleRunsPage &&
    !!operations.getApplyRun;
}

/** A private status read. Neither a GET nor a keyed replay can wake a job. */
async function backgroundPreparationStatus(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan,
): Promise<"active" | "paused" | "unknown" | undefined> {
  // If the preparation owner is unavailable, wait for the last possible
  // D1 lease to expire before offering manual review again.
  if (!plan.operatorExecutionReview?.installBudget?.createWhenReady?.completeInBackground ||
    plan.backgroundPreparationCutoff ||
    Date.now() >= Date.parse(plan.createdAt) + GIT_INSTALL_PREPARATION_WINDOW_MS +
      GIT_INSTALL_PLAN_RECONCILE_LEASE_MS ||
    plan.mode !== "attempt" || plan.operation !== "install" ||
    plan.createdBy !== ctx.session.subject || plan.actorSubject !== ctx.session.subject ||
    ctx.session.credential !== "session" || ctx.session.requireCurrentMembership !== true ||
    !ctx.session.federatedGrantSid || !ctx.session.reauthorizeBearer ||
    !ctx.session.installPreparation ||
    plan.phase === "reviewable" || plan.phase === "failed" || plan.phase === "discarded") return undefined;
  if (await ctx.session.reauthorizeBearer() !== "current") return undefined;
  try {
    const status = await ctx.session.installPreparation.status(plan.id);
    if (await ctx.session.reauthorizeBearer() !== "current") return undefined;
    return status === "active" || status === "paused" || status === "unknown" ? status : undefined;
  } catch {
    return "unknown";
  }
}

/**
 * Only a fresh session click may join the current Plan/Apply price with a
 * reviewed create-only scope. Nothing here starts work or changes the old
 * preparation consent. Preserve its receipt and the fixed SourceSnapshot.
 */
async function reviewPreparedCreation(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan, priceReviewId: string,
): Promise<NonNullable<StoredGitInstallPlan["operatorPlanApplyApproval"]>["preparedCreate"]> {
  const preparation = plan.operatorExecutionReview;
  const ref = plan.source.ref;
  if (!preparation || preparation.installBudget || plan.operatorPlanApplyApproval ||
    plan.backgroundPreparationCutoff || plan.customerPreparationConsent || plan.diagnostic ||
    !ctx.operations.readOperatorPreparedInstallReview || !ctx.session.reauthorizeBearer ||
    !plan.sourceSyncRunId || !plan.compatibilityCheckRunId || !plan.compatibilityReportId ||
    !plan.installConfigId || !plan.options.providerBindings?.length || !PRICE_REVIEW_ID.test(priceReviewId) ||
    !PRICE_REVIEW_ID.test(preparation.priceReviewId) || priceReviewId === preparation.priceReviewId ||
    !plan.workspaceManagementAuthority || !plan.sourceSnapshotId || !plan.installModulePath ||
    plan.source.authConnectionId || plan.source.path !== "." || !ref ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(ref) ||
    !canRequestBackgroundInstall(ctx, plan, true)) return undefined;
  const installSource = { url: plan.source.url, ref, path: plan.source.path, modulePath: plan.installModulePath };
  try {
    const input = {
      accountId: plan.actorSubject,
      ...(preparation.scope === "account" ? {} : { workspaceId: plan.workspaceId }),
      runnerProfileId: preparation.runnerProfileId,
      runnerPreferenceRevision: preparation.runnerPreferenceRevision,
      installPlanId: plan.id, capsuleId: deterministicInitialCapsuleId(plan.id),
      planRunId: deterministicPlanRunId(plan.id), installSource,
    };
    // Only the old preparation evidence is retained. The current session
    // grants the remaining work on the selected destination at today's price.
    const remaining = await ctx.operations.readOperatorPreparedInstallReview(input);
    if (remaining.status !== "ready" || remaining.maximumMicros !== 100_000 ||
      remaining.planApplyPriceReviewId !== priceReviewId ||
      !matchesInitialCreateOffer(remaining.createScope, preparation.runnerProfileId, ref) ||
      plan.options.providerBindings.some((binding) => binding.connectionId !== remaining.createScope.connectionId)) {
      return undefined;
    }
    const { connectionUpdatedAt } = remaining;
    // A new credential or a reconnected destination needs manual review.
    const revision = Date.parse(connectionUpdatedAt);
    if (!Number.isFinite(revision) || new Date(revision).toISOString() !== connectionUpdatedAt ||
      !(revision <= Date.parse(plan.createdAt))) return undefined;
    const proposed = { scope: remaining.createScope, installSource };
    const exact = await initialCreateScopeForPlan(ctx, plan, false, proposed);
    if (!exact || await ctx.session.reauthorizeBearer() !== "current") return undefined;
    const digest = await stableJsonDigest(["prepared-install/v2", plan.id, plan.generation,
      plan.actorSubject, plan.workspaceId, plan.workspaceManagementAuthority, preparation,
      plan.sourceSyncRunId, plan.sourceSnapshotId, plan.compatibilityCheckRunId,
      plan.compatibilityReportId, plan.installConfigId, requestedProviderBindings(plan),
      input.capsuleId, input.planRunId, connectionUpdatedAt, priceReviewId, installSource, exact]);
    return { ...proposed, reviewId: "pcr_" + digest.slice("sha256:".length) };
  } catch {
    // Missing review capability must not break the ordinary manual Plan.
    return undefined;
  }
}

/** A fixed release, one current deployment connection, and no unreviewed input surface. */
async function initialCreateScopeForPlan(
  ctx: ControlDispatchContext, plan: StoredGitInstallPlan, confirmed: boolean,
  proposed?: ReviewedInitialCreation,
) {
  const budget = plan.operatorExecutionReview?.installBudget;
  const prepared = confirmed ? plan.operatorPlanApplyApproval?.preparedCreate : proposed;
  if (prepared && budget) return undefined;
  const prior = prepared ?? budget?.createWhenReady;
  const scope = prior?.scope;
  const facts = plan.attemptFacts?.inputs;
  if (!prior || !scope || !facts || !plan.sourceId || !plan.sourceSnapshotId ||
    plan.mode !== "attempt" || plan.delegateCapsuleId ||
    plan.actorSubject !== ctx.session.subject || plan.createdBy !== ctx.session.subject ||
    plan.options.runnerProfileId !== scope.runnerProfileId ||
    facts.modulePath !== prior.installSource.modulePath ||
    plan.installModulePath !== prior.installSource.modulePath ||
    plan.source.url !== prior.installSource.url ||
    plan.source.ref !== prior.installSource.ref ||
    plan.source.path !== prior.installSource.path ||
    (plan.options.interfaceLinks?.length ?? 0) !== 0 ||
    facts.variables.some((variable) => variable.required || variable.sensitive) ||
    (plan.transientVariableNames?.length ?? 0) !== 0 ||
    (facts.requiredInterfaces?.length ?? 0) !== 0 ||
    !matchesInitialResourceReview(scope, facts.resources) ||
    (confirmed && (!plan.operatorPlanApplyApproval ||
      (!prepared && plan.operatorPlanApplyApproval.priceReviewId !== budget?.planApplyPriceReviewId)))) return undefined;
  try {
    const snapshot = await sourceSnapshotById(ctx.operations, plan.sourceId, plan.sourceSnapshotId);
    if (snapshot.workspaceId !== plan.workspaceId ||
      snapshot.resolvedCommit !== scope.sourceCommit ||
      snapshot.url !== prior.installSource.url || snapshot.ref !== prior.installSource.ref ||
      snapshot.path !== prior.installSource.path) return undefined;
    const rows = await connectionRequirements(ctx.operations, plan, personalInstallConnectionOwner(ctx, plan));
    if (rows.length === 0 || !connectionsReady(rows) ||
      rows.some((row) => row.selectedConnectionId !== scope.connectionId ||
        !scope.allowedResources.some((allowed) =>
          normalizeProviderSourceAddress(allowed.providerSource) ===
            normalizeProviderSourceAddress(row.provider)))) return undefined;
    return { ...scope, sourceSnapshotId: plan.sourceSnapshotId };
  } catch {
    return undefined;
  }
}

/** Re-check the original browser and the newly committed app at the Run boundary. */
async function initialInstallOptions(ctx: ControlDispatchContext, plan: StoredGitInstallPlan, capsule: Capsule) {
  const { operations, session } = ctx;
  const denied = () => permanent("install_authority_changed",
    "The current owner must review the install again.");
  if (capsule.id !== deterministicInitialCapsuleId(plan.id) ||
    capsule.installConfigId !== plan.installConfigId || !plan.sourceSnapshotId ||
    plan.actorSubject !== session.subject || plan.createdBy !== session.subject ||
    plan.delegateCapsuleId || plan.planRunId || !plan.workspaceManagementAuthority ||
    session.credential !== "session" || !session.reauthorizeBearer ||
    capsule.currentStateVersionId !== undefined || capsule.currentStateGeneration !== 0 ||
    capsule.status !== "pending") throw denied();
  const access = await requireAppAccess({
    operations, store: ctx.store, session, workspaceId: plan.workspaceId, capsuleId: capsule.id, capsule,
    action: "update", allowWorkspaceFallback: false,
  });
  if (!access.ok || access.authority !== "app" || access.access.role !== "owner" ||
    access.access.ownerAccountId !== session.subject) throw denied();
  const [owner, executionAuthorityEpoch] = await Promise.all([
    operations.appOwnership?.getOwnership(capsule.id),
    operations.capsules.getCapsuleExecutionAuthorityEpoch(capsule.id),
  ]);
  if (!owner || owner.capsuleId !== capsule.id || owner.managementState !== "active" ||
    owner.ownerAccountId !== session.subject || owner.ownershipEpoch !== access.access.ownershipEpoch ||
    !Number.isSafeInteger(executionAuthorityEpoch) || executionAuthorityEpoch < 1 ||
    await session.reauthorizeBearer() !== "current") throw denied();
  const reviewed = await initialCreateScopeForPlan(ctx, plan, true);
  if (reviewed && await session.reauthorizeBearer() !== "current") throw denied();
  const authorizedCreate = reviewed && {
    ...initialInstallRunScope(reviewed), sourceSnapshotId: reviewed.sourceSnapshotId,
  };
  return {
    actorOwnershipEpoch: owner.ownershipEpoch,
    requireInitialState: true as const,
    expectedCapsulePlanAuthority: {
      installConfigId: capsule.installConfigId, executionAuthorityEpoch,
      currentStateGeneration: 0, currentStateVersionId: undefined,
    },
    initialInstall: {
      attemptId: plan.id, ownerAccountId: owner.ownerAccountId,
      ownershipEpoch: owner.ownershipEpoch, managementEpoch: owner.managementEpoch,
      ...(authorizedCreate ? { authorizedCreate } : {}),
    },
  };
}

async function createOrObservePlanRun(
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
  click?: ControlDispatchContext,
): Promise<StoredGitInstallPlan> {
  const exactRunId = plan.planRunId ?? deterministicPlanRunId(plan.id);
  const capsule = await operations.capsules.getCapsule(plan.capsuleId!);
  assertCapsuleMatches(capsule, plan);
  const ownership = await capsuleOwnerAuthority(operations, capsule);
  // The install plan's creator is the authenticated Principal captured at
  // creation. A synthetic coordinator id is only valid for legacy Capsules.
  const planActor = !ownership.canonical
    ? installPlanRunActor(plan.id)
    : plan.createdBy;
  let run: Run | undefined;
  try {
    run = await operations.getRun(exactRunId);
  } catch (error) {
    if (!(error instanceof OpenTofuControllerError) || error.code !== "not_found") {
      throw error;
    }
  }
  const existingRun = run !== undefined;
  if (!run) {
    await assertPlanApplyApprovalForNewWork(plan, operations);
    const created = await operations.createCapsulePlan(plan.capsuleId!, {
      ...(click ? await initialInstallOptions(click, plan, capsule) : {}),
      sourceSnapshotId: plan.sourceSnapshotId,
      planRunId: exactRunId,
      expectedWorkspaceManagementAuthority:
        plan.workspaceManagementAuthority,
      actor: planActor,
    });
    run = await operations.getRun(created.planRun.id);
  }
  assertRunMatches(
    run,
    plan,
    exactRunId,
    planActor,
    existingRun && ownership.canonical,
  );
  if (
    run.status === "failed" ||
    run.status === "cancelled" ||
    run.status === "expired"
  ) {
    const diagnostic =
      run.status === "failed" && run.errorCode === "required_output_not_declared"
        ? {
            code: run.errorCode,
            message: "The selected version is missing a required output. Choose a compatible version or check the output mapping.",
          }
        : {
            code: "plan_run_failed",
            message: "The canonical Plan Run did not reach a reviewable state.",
          };
    return failedPlan(progressed(plan, { planRunId: run.id }), diagnostic);
  }
  if (run.backgroundInstall && plan.mode === "attempt" && run.createdBy === plan.createdBy &&
    plan.createdBy === plan.actorSubject && exactRunId === deterministicPlanRunId(plan.id)) {
    // The coordinator is finished. The Run now owns progress and the exact
    // Apply reservation. Its status, not this terminal phase, decides readiness.
    await enableInstallSourcePolling(plan, operations);
    return progressed(plan, {
      planRunId: run.id, phase: "reviewable", backgroundPlanAccepted: true,
      completedAt: new Date().toISOString(),
    });
  }
  if (run.status === "succeeded" || run.status === "waiting_approval") {
    await enableInstallSourcePolling(plan, operations);
    return progressed(plan, {
      planRunId: run.id,
      phase: "reviewable",
      completedAt: new Date().toISOString(),
    });
  }
  return progressed(plan, { planRunId: run.id });
}

async function capsuleOwnerAuthority(
  operations: ControlPlaneOperations,
  capsule: Capsule,
): Promise<{ readonly canonical: boolean; readonly ownerAccountId?: string }> {
  const ownership = await operations.appOwnership?.getOwnership(capsule.id);
  if (ownership) {
    return { canonical: true, ownerAccountId: ownership.ownerAccountId };
  }
  const workspace = await operations.workspaces.getWorkspace(capsule.workspaceId);
  return workspace.ownerUserId
    ? { canonical: false, ownerAccountId: workspace.ownerUserId }
    : { canonical: false };
}

/**
 * The install-owned Source follows its Git ref once the app is reviewable.
 * Retirement closes the Source on a discarded attempt.
 */
async function enableInstallSourcePolling(
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
): Promise<boolean> {
  if (operations.autoSyncDisabled === true) return false;
  const { source } = await operations.getSource(plan.sourceId!);
  // Never tune a Source whose ownership or immutable Git address changed.
  if (!sourceMatchesPlan(source, plan) || source.autoSync) return false;
  try {
    await operations.patchSource(source.id, { autoSync: true });
    return true;
  } catch (error) {
    if (
      error instanceof OpenTofuControllerError &&
      error.code === "permission_denied" &&
      structuredErrorReason(error) === AUTO_SYNC_DISABLED_REASON
    ) {
      return false;
    }
    throw error;
  }
}

function parseCreateRequest(
  body: Record<string, unknown>,
): CreateGitInstallPlanRequest | undefined {
  if (
    !hasOnlyKeys(body, [
      "source",
      "capsule",
      "options",
      "preflight",
      "variables",
      "initialConfiguration",
    ])
  ) return undefined;
  if (!isRecord(body.source) || !isRecord(body.capsule)) return undefined;
  if (
    !hasOnlyKeys(body.source, ["name", "url", "ref", "path", "authConnectionId"]) ||
    !hasOnlyKeys(body.capsule, ["name", "environment"])
  ) {
    return undefined;
  }
  const sourceName = boundedPlainString(body.source.name, 128);
  const rawUrl = boundedString(body.source.url, 2048);
  const ref = boundedPlainString(body.source.ref ?? "HEAD", 256);
  const rawPath = body.source.path ?? ".";
  const parsedPath = modulePathValue(rawPath);
  const capsuleName = boundedPlainString(body.capsule.name, 128);
  const environment = boundedPlainString(body.capsule.environment, 128);
  const authConnectionId = connectionReference(body.source.authConnectionId);
  if (
    !sourceName ||
    !rawUrl ||
    !ref ||
    parsedPath === undefined ||
    !capsuleName ||
    !/^[a-z0-9-]+$/u.test(capsuleName) ||
    !environment ||
    (body.source.authConnectionId !== undefined && !authConnectionId) ||
    !sourceUrlIsSafeToPersist(rawUrl)
  ) {
    return undefined;
  }
  const source: GitInstallPlanSourceRequest = {
    name: sourceName,
    url: normalizeInstallConfigSourceUrl(rawUrl),
    ref,
    path: parsedPath === "" ? "." : parsedPath,
    ...(authConnectionId ? { authConnectionId } : {}),
  };
  let options: NonNullable<CreateGitInstallPlanRequest["options"]> = {};
  if (body.options !== undefined) {
    if (!isRecord(body.options)) return undefined;
    if (
      !hasOnlyKeys(body.options, [
        "modulePath",
        "providerBindings",
        "interfaceLinks",
      ])
    ) {
      return undefined;
    }
    const rawModulePath = body.options.modulePath;
    const parsedModulePath =
      rawModulePath === undefined
        ? undefined
        : modulePathValue(rawModulePath);
    const modulePath =
      parsedModulePath === undefined
        ? undefined
        : parsedModulePath === ""
          ? "."
          : parsedModulePath;
    if (
      rawModulePath !== undefined &&
      (modulePath === undefined || rawModulePath !== modulePath)
    ) {
      return undefined;
    }
    const providerBindings = providerBindingRequests(
      body.options.providerBindings,
    );
    if (body.options.providerBindings !== undefined && !providerBindings) {
      return undefined;
    }
    const interfaceLinks = interfaceLinkRequests(body.options.interfaceLinks);
    if (body.options.interfaceLinks !== undefined && !interfaceLinks) return undefined;
    options = {
      ...(modulePath !== undefined ? { modulePath } : {}),
      ...(providerBindings !== undefined ? { providerBindings } : {}),
      ...(interfaceLinks !== undefined ? { interfaceLinks } : {}),
    };
  }
  let preflight: CreateGitInstallPlanRequest["preflight"];
  if (body.preflight !== undefined) {
    if (
      !isRecord(body.preflight) ||
      !hasOnlyKeys(body.preflight, [
        "sourceId",
        "sourceSnapshotId",
        "compatibilityCheckRunId",
        "compatibilityReportId",
        "installConfigId",
      ])
    ) {
      return undefined;
    }
    const sourceId = authorityId(body.preflight.sourceId, "src");
    const sourceSnapshotId = authorityId(
      body.preflight.sourceSnapshotId,
      "snap",
    );
    const compatibilityCheckRunId = authorityId(
      body.preflight.compatibilityCheckRunId,
      "ccr",
    );
    const compatibilityReportId = authorityId(
      body.preflight.compatibilityReportId,
      "caprep",
    );
    const installConfigId = authorityId(
      body.preflight.installConfigId,
      "(?:cfg|icfg)",
    );
    if (
      !sourceId ||
      !sourceSnapshotId ||
      !compatibilityCheckRunId ||
      !compatibilityReportId ||
      !installConfigId ||
      options.modulePath === undefined
    ) {
      return undefined;
    }
    preflight = {
      sourceId,
      sourceSnapshotId,
      compatibilityCheckRunId,
      compatibilityReportId,
      installConfigId,
    };
  }
  let variables: Readonly<Record<string, JsonValue>> | undefined;
  if (body.variables !== undefined) {
    variables = reviewedVariablesValue(body.variables);
    if (!variables) return undefined;
  }
  let initialConfiguration: CreateGitInstallPlanRequest["initialConfiguration"];
  if (body.initialConfiguration !== undefined) {
    if (
      !isRecord(body.initialConfiguration) ||
      !hasOnlyKeys(body.initialConfiguration, [
        "runnerProfileId",
        "outputAllowlist",
        "interfaceBlueprints",
        "store",
        "sourceBuild",
      ])
    ) {
      return undefined;
    }
    const runnerProfileId =
      body.initialConfiguration.runnerProfileId === undefined
        ? undefined
        : boundedPlainString(
            body.initialConfiguration.runnerProfileId,
            128,
          );
    const outputAllowlist = outputAllowlistValue(
      body.initialConfiguration.outputAllowlist,
    );
    const interfaceBlueprintsResult =
      body.initialConfiguration.interfaceBlueprints === undefined
        ? undefined
        : parseInterfaceBlueprintsValue(
            body.initialConfiguration.interfaceBlueprints,
          );
    const store = installConfigStoreValue(body.initialConfiguration.store);
    const sourceBuild = sourceBuildValue(
      body.initialConfiguration.sourceBuild,
    );
    if (
      (body.initialConfiguration.runnerProfileId !== undefined &&
        !runnerProfileId) ||
      (body.initialConfiguration.outputAllowlist !== undefined &&
        outputAllowlist === undefined) ||
      (interfaceBlueprintsResult !== undefined &&
        !interfaceBlueprintsResult.ok) ||
      (body.initialConfiguration.store !== undefined && store === undefined) ||
      (body.initialConfiguration.sourceBuild !== undefined &&
        sourceBuild === undefined)
    ) {
      return undefined;
    }
    initialConfiguration = {
      ...(runnerProfileId ? { runnerProfileId } : {}),
      ...(outputAllowlist !== undefined ? { outputAllowlist } : {}),
      ...(interfaceBlueprintsResult?.ok
        ? { interfaceBlueprints: interfaceBlueprintsResult.value }
        : {}),
      ...(store !== undefined ? { store } : {}),
      ...(sourceBuild !== undefined ? { sourceBuild } : {}),
    };
  }
  if (
    (variables !== undefined || initialConfiguration !== undefined) &&
    !preflight
  ) return undefined;
  return {
    source,
    capsule: {
      name: capsuleName,
      environment,
    },
    options,
    ...(preflight ? { preflight } : {}),
    ...(variables ? { variables } : {}),
    ...(initialConfiguration ? { initialConfiguration } : {}),
  };
}

/**
 * Normalize static defaults before digesting the request. Allocate the
 * omitted Capsule name only when inserting a new attempt.
 */
function parseCreateAttemptRequest(
  body: Record<string, unknown>,
):
  | (CreateGitInstallAttemptRequest & {
      readonly source: GitInstallPlanSourceRequest;
      readonly capsule: { readonly name?: string; readonly environment: string };
      readonly options: StoredGitInstallPlan["options"];
    })
  | undefined {
  if (
    body.mode !== "attempt" ||
    !hasOnlyKeys(body, ["mode", "source", "capsule", "options", "executionReview", "customerExecutionConsent"]) ||
    !isRecord(body.source) ||
    !hasOnlyKeys(body.source, ["name", "url", "ref", "path", "authConnectionId"]) ||
    (body.capsule !== undefined &&
      (!isRecord(body.capsule) ||
        !hasOnlyKeys(body.capsule, ["name", "environment"])))
  ) {
    return undefined;
  }
  const rawUrl = boundedString(body.source.url, 2048);
  if (!rawUrl || !sourceUrlIsSafeToPersist(rawUrl)) return undefined;
  const url = normalizeInstallConfigSourceUrl(rawUrl);
  const proposed = repositorySourceName(url);
  const sourceName = body.source.name === undefined
    ? proposed
    : boundedPlainString(body.source.name, 128);
  const ref = boundedPlainString(body.source.ref ?? "HEAD", 256);
  const parsedPath = modulePathValue(body.source.path ?? ".");
  const authConnectionId = connectionReference(body.source.authConnectionId);
  const capsule = isRecord(body.capsule) ? body.capsule : {};
  const capsuleName = capsule.name === undefined
    ? undefined
    : boundedPlainString(capsule.name, 128);
  const environment = capsule.environment === undefined
    ? "production"
    : boundedPlainString(capsule.environment, 128);
  if (
    !sourceName || !ref || parsedPath === undefined ||
    (capsule.name !== undefined && (!capsuleName || !/^[a-z0-9-]+$/u.test(capsuleName))) ||
    !environment ||
    (body.source.authConnectionId !== undefined && !authConnectionId)
  ) {
    return undefined;
  }
  const options = optionsValue(body.options);
  const executionReview = body.executionReview === undefined
    ? undefined
    : executionReviewValue(body.executionReview);
  const customerExecutionConsent = body.customerExecutionConsent === undefined
    ? undefined : parseCustomerExecutionConsent(body.customerExecutionConsent);
  if (!options || (body.executionReview !== undefined && !executionReview) ||
    (body.customerExecutionConsent !== undefined && !customerExecutionConsent)) return undefined;
  return {
    mode: "attempt",
    source: {
      name: sourceName,
      url,
      ref,
      path: parsedPath === "" ? "." : parsedPath,
      ...(authConnectionId ? { authConnectionId } : {}),
    },
    capsule: { ...(capsuleName ? { name: capsuleName } : {}), environment },
    options,
    ...(executionReview ? { executionReview } : {}),
    ...(customerExecutionConsent ? { customerExecutionConsent } : {}),
  };
}

function executionReviewValue(value: unknown): GitInstallExecutionReviewAcknowledgment | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    "runnerProfileId", "runnerPreferenceRevision", "payer", "priceReviewId", "acknowledged",
    "totalInstallMaximumMicros", "createWhenReady", "completeInBackground", "allowInstallerMcp",
  ]) || typeof value.runnerProfileId !== "string" || !RUNNER_CHOICE.test(value.runnerProfileId) ||
    typeof value.runnerPreferenceRevision !== "number" ||
    !Number.isSafeInteger(value.runnerPreferenceRevision) || value.runnerPreferenceRevision < 0 ||
    value.payer !== "operator" || value.acknowledged !== true ||
    typeof value.priceReviewId !== "string" || !PRICE_REVIEW_ID.test(value.priceReviewId) ||
    (value.totalInstallMaximumMicros !== undefined && value.totalInstallMaximumMicros !== 200_000) ||
    (value.createWhenReady !== undefined &&
      (value.createWhenReady !== true || value.totalInstallMaximumMicros !== 200_000)) ||
    (value.allowInstallerMcp !== undefined &&
      (value.allowInstallerMcp !== true || value.createWhenReady !== true)) ||
    (value.completeInBackground !== undefined &&
      (value.completeInBackground !== true || value.createWhenReady !== true))) return undefined;
  return {
    runnerProfileId: value.runnerProfileId,
    runnerPreferenceRevision: value.runnerPreferenceRevision,
    payer: "operator",
    priceReviewId: value.priceReviewId,
    acknowledged: true,
    ...(value.totalInstallMaximumMicros === 200_000 ? { totalInstallMaximumMicros: 200_000 } : {}),
    ...(value.createWhenReady === true ? { createWhenReady: true } : {}),
    ...(value.completeInBackground === true ? { completeInBackground: true } : {}),
    ...(value.allowInstallerMcp === true ? { allowInstallerMcp: true } : {}),
  };
}

function optionsValue(
  value: unknown,
): NonNullable<CreateGitInstallAttemptRequest["options"]> | undefined {
  if (value === undefined) return {};
  if (!isRecord(value) || !hasOnlyKeys(value, ["modulePath", "providerBindings", "interfaceLinks", "runnerProfileId"])) {
    return undefined;
  }
  const runnerProfileId = value.runnerProfileId;
  if (runnerProfileId !== undefined &&
    (typeof runnerProfileId !== "string" || !RUNNER_CHOICE.test(runnerProfileId))) return undefined;
  const modulePath = canonicalModulePathAnswer(value.modulePath);
  if (value.modulePath !== undefined && modulePath === undefined) return undefined;
  const providerBindings = providerBindingRequests(value.providerBindings);
  if (value.providerBindings !== undefined && !providerBindings) return undefined;
  const interfaceLinks = interfaceLinkRequests(value.interfaceLinks);
  if (value.interfaceLinks !== undefined && !interfaceLinks) return undefined;
  return {
    ...(runnerProfileId !== undefined ? { runnerProfileId } : {}),
    ...(modulePath !== undefined ? { modulePath } : {}),
    ...(providerBindings !== undefined ? { providerBindings } : {}),
    ...(interfaceLinks !== undefined ? { interfaceLinks } : {}),
  };
}

/** A module path must already be in canonical spelling (`.` for the root). */
function canonicalModulePathAnswer(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const parsed = modulePathValue(value);
  const modulePath = parsed === undefined ? undefined : parsed === "" ? "." : parsed;
  return modulePath !== undefined && value === modulePath ? modulePath : undefined;
}

function parsePatchRequest(
  body: Record<string, unknown>,
): PatchGitInstallPlanRequest | undefined {
  if (body.retryInspection !== undefined) {
    const expectedGeneration = generationValue(body.expectedGeneration);
    const customerExecutionConsent = parseCustomerExecutionConsent(body.customerExecutionConsent);
    if (body.retryInspection !== true || expectedGeneration === undefined || !customerExecutionConsent ||
      !hasOnlyKeys(body, ["expectedGeneration", "retryInspection", "customerExecutionConsent"])) return undefined;
    return { expectedGeneration, retryInspection: true, customerExecutionConsent };
  }
  if (
    !hasOnlyKeys(body, [
      "expectedGeneration",
      "modulePath",
      "capsuleName",
      "providerBindings",
      "interfaceLinks",
      "observedInterfaces",
      "variables",
      "continue",
      "installWhenReady",
      "preparedCreateReviewId",
      "allowInstallerMcp",
      "planExecutionReview",
      "customerExecutionConsent",
    ])
  ) return undefined;
  const expectedGeneration = generationValue(body.expectedGeneration);
  if (expectedGeneration === undefined) return undefined;
  const modulePath = canonicalModulePathAnswer(body.modulePath);
  if (body.modulePath !== undefined && modulePath === undefined) return undefined;
  const capsuleName = body.capsuleName === undefined
    ? undefined
    : boundedPlainString(body.capsuleName, 128);
  if (
    body.capsuleName !== undefined &&
    (!capsuleName || !/^[a-z0-9-]+$/u.test(capsuleName))
  ) return undefined;
  const providerBindings = providerBindingRequests(body.providerBindings);
  if (body.providerBindings !== undefined && !providerBindings) return undefined;
  const interfaceLinks = interfaceLinkRequests(body.interfaceLinks);
  if (body.interfaceLinks !== undefined && !interfaceLinks) return undefined;
  if (body.installWhenReady !== undefined &&
    (body.installWhenReady !== true || body.continue !== true)) return undefined;
  const planExecutionReview = body.planExecutionReview === undefined
    ? undefined : planApplyReviewValue(body.planExecutionReview);
  if (body.planExecutionReview !== undefined &&
    (planExecutionReview === undefined || body.continue !== true)) return undefined;
  const preparedCreateReviewId = body.preparedCreateReviewId;
  if (body.allowInstallerMcp !== undefined &&
    (body.allowInstallerMcp !== true || preparedCreateReviewId === undefined)) return undefined;
  if (preparedCreateReviewId !== undefined &&
    (typeof preparedCreateReviewId !== "string" || !/^pcr_[0-9a-f]{64}$/u.test(preparedCreateReviewId) ||
      body.installWhenReady !== true || !planExecutionReview ||
      !hasOnlyKeys(body, ["expectedGeneration", "continue", "installWhenReady", "preparedCreateReviewId", "allowInstallerMcp", "planExecutionReview"]))) {
    return undefined;
  }
  const customerExecutionConsent = body.customerExecutionConsent === undefined
    ? undefined : parseCustomerExecutionConsent(body.customerExecutionConsent);
  if (body.customerExecutionConsent !== undefined &&
    (customerExecutionConsent === undefined || body.continue !== true)) return undefined;
  const observedInterfaces = observedInterfaceRequests(body.observedInterfaces);
  if (body.observedInterfaces !== undefined &&
    (observedInterfaces === undefined || body.continue !== true)) return undefined;
  if (body.continue !== undefined && typeof body.continue !== "boolean") {
    return undefined;
  }
  const variables = body.variables === undefined
    ? undefined
    : reviewedVariablesValue(body.variables);
  if (body.variables !== undefined && (!variables || body.continue !== true)) {
    return undefined;
  }
  return {
    expectedGeneration,
    ...(modulePath !== undefined ? { modulePath } : {}),
    ...(capsuleName !== undefined ? { capsuleName } : {}),
    ...(providerBindings !== undefined ? { providerBindings } : {}),
    ...(interfaceLinks !== undefined ? { interfaceLinks } : {}),
    ...(observedInterfaces !== undefined ? { observedInterfaces } : {}),
    ...(variables !== undefined ? { variables } : {}),
    ...(body.continue === true ? { continue: true } : {}),
    ...(body.installWhenReady === true ? { installWhenReady: true } : {}),
    ...(preparedCreateReviewId ? { preparedCreateReviewId } : {}),
    ...(body.allowInstallerMcp === true ? { allowInstallerMcp: true } : {}),
    ...(planExecutionReview ? { planExecutionReview } : {}),
    ...(customerExecutionConsent ? { customerExecutionConsent } : {}),
  };
}

function planApplyReviewValue(value: unknown): GitInstallPlanApplyReviewAcknowledgment | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    "runnerProfileId", "runnerPreferenceRevision", "payer", "priceReviewId", "acknowledged",
    "capsuleId", "planRunId",
  ])) return undefined;
  const { capsuleId, planRunId, ...base } = value;
  const acknowledged = executionReviewValue(base);
  if (!acknowledged || typeof capsuleId !== "string" || !/^cap_[A-Za-z0-9]{16}$/u.test(capsuleId) ||
    typeof planRunId !== "string" || !/^plan_[A-Za-z0-9]{16}$/u.test(planRunId)) return undefined;
  return { ...acknowledged, capsuleId, planRunId };
}

/** Read observations only fence auto-selection; they are never stored or grant inputs. */
function observedInterfaceRequests(
  value: unknown,
): PatchGitInstallPlanRequest["observedInterfaces"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const keys = new Set<string>();
  const observations: NonNullable<PatchGitInstallPlanRequest["observedInterfaces"]>[number][] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ["requirementKey", "candidateIds"])) return undefined;
    const requirementKey = boundedPlainString(entry.requirementKey, 128);
    if (!requirementKey || keys.has(requirementKey) || !Array.isArray(entry.candidateIds) ||
      entry.candidateIds.length > 100) return undefined;
    const candidateIds = entry.candidateIds.map((id) => boundedPlainString(id, 132));
    if (candidateIds.some((id) => !id) || new Set(candidateIds).size !== candidateIds.length) return undefined;
    keys.add(requirementKey);
    observations.push({ requirementKey, candidateIds: (candidateIds as string[]).sort() });
  }
  return observations;
}

/** Choices contain identities only; repository requirements own permissions. */
function interfaceLinkRequests(value: unknown): readonly GitInstallPlanInterfaceLinkRequest[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const keys = new Set<string>();
  const answers: GitInstallPlanInterfaceLinkRequest[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ["requirementKey", "choice"])) return undefined;
    const requirementKey = boundedPlainString(entry.requirementKey, 128);
    if (!requirementKey || keys.has(requirementKey) || !isRecord(entry.choice)) return undefined;
    keys.add(requirementKey);
    if (entry.choice.kind === "later" && hasOnlyKeys(entry.choice, ["kind"])) {
      answers.push({ requirementKey, choice: { kind: "later" } });
    } else if (
      entry.choice.kind === "interface" &&
      hasOnlyKeys(entry.choice, ["kind", "interfaceId"])
    ) {
      const interfaceId = boundedPlainString(entry.choice.interfaceId, 132);
      if (!interfaceId) return undefined;
      answers.push({ requirementKey, choice: { kind: "interface", interfaceId } });
    } else return undefined;
  }
  return answers.sort((left, right) =>
    left.requirementKey < right.requirementKey ? -1 : left.requirementKey > right.requirementKey ? 1 : 0
  );
}

function reviewedVariablesValue(
  value: unknown,
): Readonly<Record<string, JsonValue>> | undefined {
  const parsed = jsonRecordValue(value);
  if (
    !parsed ||
    Object.keys(parsed).length > 256 ||
    Object.keys(parsed).some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) ||
    new TextEncoder().encode(JSON.stringify(parsed)).byteLength > 256 * 1024
  ) {
    return undefined;
  }
  return parsed;
}

function authorityId(value: unknown, prefix: string): string | undefined {
  const candidate = boundedPlainString(value, 132);
  return candidate && new RegExp(`^${prefix}[-_][0-9A-Za-z-]{3,120}$`, "u")
      .test(candidate)
    ? candidate
    : undefined;
}

function sourceUrlIsSafeToPersist(value: string): boolean {
  if (!evaluateSourceUrl(value).ok) return false;
  if (/^https?:\/\//iu.test(value) || /^ssh:\/\//iu.test(value)) {
    try {
      const parsed = new URL(value);
      return (
        parsed.username.length === 0 ||
        (parsed.protocol === "ssh:" && parsed.username === "git")
      ) && parsed.password.length === 0 && !parsed.search && !parsed.hash;
    } catch {
      return false;
    }
  }
  return !value.includes("?") && !value.includes("#");
}

interface InstallPlanCompatibilityEvidence {
  readonly requestDigest: string;
  readonly runId: string;
  readonly reportId: string;
  readonly createdBy: string;
}

/**
 * Materialize the scanner-selected module for a plain Git install. Generic
 * InstallConfig rows intentionally do not carry a module path, so without a
 * scoped row Core would infer Source.defaultPath at Plan time. The generated
 * row is deterministic and strips Store/source-selector presentation fields.
 * When compatibility analysis produced a terminal runner variable contract,
 * the exact declaration digest and SourceSnapshot id are retained as
 * value-free provenance; no provider or variable values become authority.
 * This preparation never persists a partial row. The initial-authority
 * coordinator commits the config together with the Capsule and bindings.
 */
async function materializeSelectedModuleInstallConfig(input: {
  readonly operations: ControlPlaneOperations;
  readonly plan: StoredGitInstallPlan;
  readonly source: Source;
  readonly snapshot: SourceSnapshot;
  readonly baseConfig: InstallConfig;
  readonly modulePath: string;
  readonly rootProviderRequirements: readonly RepositoryModuleRootProviderRequirement[];
  /** Digest of the exact runner-discovered generic variable declarations. */
  readonly genericVariableContractDigest: string;
  readonly reviewedVariables?: InstallConfig["variableMapping"];
}): Promise<
  | { readonly ok: true; readonly installConfig: InstallConfig }
  | { readonly ok: false; readonly diagnostic: GitInstallPlanDiagnostic }
> {
  const baseModulePath = modulePathValue(input.baseConfig.modulePath);
  if (
    baseModulePath !== undefined &&
    (baseModulePath === "" ? "." : baseModulePath) === input.modulePath &&
    input.baseConfig.workspaceId === input.plan.workspaceId &&
    input.baseConfig.internal?.genericOpenTofuVariableContractDigest ===
      input.genericVariableContractDigest &&
    input.baseConfig.internal?.genericOpenTofuSourceSnapshotId ===
      input.snapshot.id
  ) {
    return { ok: true, installConfig: input.baseConfig };
  }
  const {
    id: _baseId,
    name: _baseName,
    workspaceId: _baseWorkspaceId,
    internal: _baseInternal,
    modulePath: _baseModulePath,
    sourceSelector: _baseSourceSelector,
    store: _baseStore,
    createdAt: _baseCreatedAt,
    updatedAt: _baseUpdatedAt,
    ...baseMaterial
  } = input.baseConfig;
  const installConfigMaterial: Omit<
    InstallConfig,
    "id" | "createdAt" | "updatedAt"
  > = {
    ...baseMaterial,
    workspaceId: input.plan.workspaceId,
    name: `${input.plan.capsule.name}-repository-install`,
    internal: {
      reason: "per_install_overrides",
      genericOpenTofuVariableContractDigest:
        input.genericVariableContractDigest,
      genericOpenTofuSourceSnapshotId: input.snapshot.id,
    },
    modulePath: input.modulePath,
    ...(input.plan.mode === "attempt" ? {
      sourceSelector: { url: input.source.url, path: input.source.defaultPath },
    } : {}),
    variableMapping: {
      ...baseMaterial.variableMapping,
      ...(input.reviewedVariables ?? {}),
    },
  };
  const digest = await stableJsonDigest({
    kind: "git-install-module-config-v1",
    initialAuthorityId: input.plan.id,
    sourceId: input.source.id,
    sourceSnapshotId: input.snapshot.id,
    baseInstallConfigId: input.baseConfig.id,
    installConfig: installConfigMaterial,
    rootProviderRequirements: input.rootProviderRequirements,
  });
  const id = `icfg_${digest.replace(/^sha256:/u, "").slice(0, 16)}`;
  const now = new Date().toISOString();
  const expected: InstallConfig = {
    id,
    ...installConfigMaterial,
    createdAt: now,
    updatedAt: now,
  };
  try {
    const existing = await input.operations.capsules.getInstallConfig(id);
    if (
      (await stableJsonDigest(stripInstallConfigTimestamps(existing))) !==
      (await stableJsonDigest(stripInstallConfigTimestamps(expected)))
    ) {
      return {
        ok: false,
        diagnostic: {
          code: "repository_install_module_config_identity_conflict",
          message:
            "The deterministic module InstallConfig identity conflicts with another configuration.",
        },
      };
    }
    return { ok: true, installConfig: existing };
  } catch (error) {
    if (
      !(error instanceof OpenTofuControllerError) ||
      error.code !== "not_found"
    ) {
      throw error;
    }
  }
  return { ok: true, installConfig: expected };
}

function stripInstallConfigTimestamps(
  config: InstallConfig,
): Omit<InstallConfig, "createdAt" | "updatedAt"> {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...material } = config;
  return material;
}

async function installPlanCompatibilityEvidence(input: {
  readonly plan: StoredGitInstallPlan;
  readonly source: Source;
  readonly snapshot: SourceSnapshot;
  readonly installConfigBaseId: string;
  readonly installConfigBaseDigest: string;
  readonly modulePath: string;
  readonly rootProviderRequirements: readonly RepositoryModuleRootProviderRequirement[];
}): Promise<InstallPlanCompatibilityEvidence> {
  const requestDigest = await stableJsonDigest({
    kind: "git_install_plan_compatibility_v1",
    // No marker on original requests: their deterministic evidence remains valid.
    ...(input.plan.customerInspectionRetry ? { inspectionRetry: input.plan.customerInspectionRetry } : {}),
    installPlanId: input.plan.id,
    installPlanRequestDigest: input.plan.requestDigest,
    workspaceId: input.plan.workspaceId,
    sourceId: input.source.id,
    sourceSnapshotId: input.snapshot.id,
    installConfigBaseId: input.installConfigBaseId,
    installConfigBaseDigest: input.installConfigBaseDigest,
    modulePath: input.modulePath,
    rootProviderRequirements: input.rootProviderRequirements,
  });
  const suffix = requestDigest.replace(/^sha256:/u, "").slice(0, 16);
  return {
    requestDigest,
    runId: `ccr_${suffix}`,
    reportId: `caprep_${suffix}`,
    createdBy: `git-install-plan:${input.plan.id}:${suffix}`,
  };
}

function assertCompatibilityEvidenceMatches(input: {
  readonly compatibility: CapsuleCompatibilityReportResponse;
  readonly plan: StoredGitInstallPlan;
  readonly source: Source;
  readonly snapshot: SourceSnapshot;
  readonly modulePath: string;
  readonly evidence: InstallPlanCompatibilityEvidence;
}): void {
  const { report, run } = input.compatibility;
  if (
    report.id !== input.evidence.reportId ||
    report.sourceId !== input.source.id ||
    report.sourceSnapshotId !== input.snapshot.id ||
    report.capsuleId !== undefined ||
    normalizeCompatibilityReportModulePath(report.modulePath) !==
      normalizeCompatibilityReportModulePath(input.modulePath) ||
    !run ||
    run.id !== input.evidence.runId ||
    run.workspaceId !== input.plan.workspaceId ||
    run.sourceId !== input.source.id ||
    run.sourceSnapshotId !== input.snapshot.id ||
    run.type !== "compatibility_check" ||
    run.createdBy !== input.evidence.createdBy ||
    run.compatibilityReportId !== report.id ||
    (run.status !== "succeeded" && run.status !== "failed")
  ) {
    throw permanent(
      "compatibility_evidence_identity_conflict",
      "The deterministic compatibility Run or report is bound to different install evidence.",
    );
  }
}

async function sourceSnapshotById(
  operations: ControlPlaneOperations,
  sourceId: string,
  snapshotId: string,
): Promise<SourceSnapshot> {
  let snapshot: SourceSnapshot;
  try {
    snapshot = await operations.getSourceSnapshot(snapshotId);
  } catch (error) {
    if (!(error instanceof OpenTofuControllerError) || error.code !== "not_found") {
      throw error;
    }
    throw permanent(
      "source_snapshot_not_found",
      "The canonical Source snapshot is unavailable.",
    );
  }
  if (snapshot.sourceId !== sourceId) {
    throw permanent(
      "source_snapshot_scope_mismatch",
      "The canonical Source snapshot belongs to a different Source.",
    );
  }
  return snapshot;
}

function sourceMatchesPlan(
  source: Source,
  plan: StoredGitInstallPlan,
  allowUnclaimedPreflight = false,
): boolean {
  const recordedLegacySource = isRecordedLegacySource(plan);
  return (
    source.id === plan.sourceId &&
    source.workspaceId === plan.workspaceId &&
    (!recordedLegacySource || source.name === plan.source.name) &&
    (source.ownerCapsuleId === deterministicInitialCapsuleId(plan.id) ||
      (allowUnclaimedPreflight && plan.preflight !== undefined &&
        source.ownerCapsuleId === undefined) ||
      (recordedLegacySource && plan.capsuleId === undefined &&
        source.ownerCapsuleId === undefined)) &&
    normalizeInstallConfigSourceUrl(source.url) === plan.source.url &&
    source.defaultRef === plan.source.ref &&
    source.defaultPath === plan.source.path &&
    (source.authConnectionId ?? undefined) ===
      (plan.source.authConnectionId ?? undefined)
  );
}

/** A prior coordinator already persisted this random, name-scoped Source id. */
function isRecordedLegacySource(plan: StoredGitInstallPlan): boolean {
  return (plan.operation ?? "install") === "install" &&
    plan.preflight === undefined &&
    plan.sourceId !== undefined &&
    plan.sourceId !== deterministicInstallSourceId(plan.id);
}

function assertInstallSourceMatchesPlan(
  source: Source,
  plan: StoredGitInstallPlan,
  sourceId: string,
): void {
  if (
    source.id !== sourceId ||
    source.workspaceId !== plan.workspaceId ||
    source.ownerCapsuleId !== deterministicInitialCapsuleId(plan.id) ||
    normalizeInstallConfigSourceUrl(source.url) !== plan.source.url ||
    source.defaultRef !== plan.source.ref ||
    source.defaultPath !== plan.source.path ||
    (source.authConnectionId ?? undefined) !==
      (plan.source.authConnectionId ?? undefined)
  ) {
    throw permanent(
      "source_identity_conflict",
      "The deterministic Source id is bound to different install-plan ownership or Git address.",
    );
  }
}

async function assertLegacyPreflightSourceOwnership(
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
): Promise<void> {
  const sourceId = plan.sourceId;
  if (!sourceId || !plan.preflight) {
    throw permanent(
      "install_preflight_source_missing",
      "The reviewed preflight has no Source identity.",
    );
  }
  const { source } = await operations.getSource(sourceId);
  const intendedCapsuleId = deterministicInitialCapsuleId(plan.id);
  if (
    source.id !== sourceId ||
    source.workspaceId !== plan.workspaceId ||
    normalizeInstallConfigSourceUrl(source.url) !== plan.source.url ||
    source.defaultRef !== plan.source.ref ||
    source.defaultPath !== plan.source.path ||
    (source.authConnectionId ?? undefined) !==
      (plan.source.authConnectionId ?? undefined)
  ) {
    throw permanent(
      "source_identity_changed",
      "The reviewed preflight Source no longer matches its immutable Git address.",
    );
  }
  if (
    source.ownerCapsuleId !== undefined &&
    source.ownerCapsuleId !== intendedCapsuleId
  ) {
    throw permanent(
      "source_owned_by_another_app",
      "The reviewed preflight Source already belongs to another app.",
    );
  }
  await assertClaimableSourceConnection(source, plan, operations);
}

/**
 * The new app is owned by the person who started the install (TASK-0118
 * P9.1-c). A Source it claims (a reviewed preflight Source or a recorded
 * legacy Source, both ownerless until the app exists) may carry a Git
 * connection only when that connection is the installer's own; a legacy row
 * without a recorded owner counts as its Workspace owner's.
 */
async function assertClaimableSourceConnection(
  source: Source,
  plan: StoredGitInstallPlan,
  operations: ControlPlaneOperations,
): Promise<void> {
  const connectionId = source.authConnectionId;
  // Only an ownerless Source is claimed; the app's own Source was checked by
  // the Source service when it was written.
  if (!connectionId || source.ownerCapsuleId !== undefined) return;
  let owner: string | undefined;
  try {
    const connection = await operations.getConnection(connectionId);
    owner = connection.id !== connectionId || connection.scope === "operator" ? undefined
      : connection.ownerAccountId ??
        (connection.scope === "workspace" && connection.workspaceId === plan.workspaceId
          ? (await operations.workspaces.getWorkspace(plan.workspaceId)).ownerUserId
          : undefined);
  } catch (error) {
    if (controllerErrorCode(error) !== "not_found") throw error;
  }
  if (owner !== plan.createdBy) {
    throw permanent(
      "source_connection_not_installer_owned",
      "The Source's Git connection is not the installer's own connection.",
    );
  }
}

function snapshotMatchesPlan(
  snapshot: SourceSnapshot,
  plan: StoredGitInstallPlan,
): boolean {
  return (
    snapshot.workspaceId === plan.workspaceId &&
    snapshot.sourceId === plan.sourceId &&
    normalizeInstallConfigSourceUrl(snapshot.url) === plan.source.url &&
    snapshot.ref === plan.source.ref &&
    snapshot.path === plan.source.path
  );
}

function capsuleMatchesPlan(
  capsule: Capsule,
  plan: StoredGitInstallPlan,
): boolean {
  return (
    capsule.workspaceId === plan.workspaceId &&
    capsule.name === plan.capsule.name &&
    capsule.environment === plan.capsule.environment &&
    capsule.sourceId === plan.sourceId &&
    capsule.installConfigId === plan.installConfigId &&
    capsule.installingPrincipalId === plan.createdBy &&
    capsule.status !== "destroyed"
  );
}

function assertCapsuleMatches(
  capsule: Capsule,
  plan: StoredGitInstallPlan,
): void {
  if (!capsuleMatchesPlan(capsule, plan)) {
    throw permanent(
      "capsule_identity_changed",
      "The canonical Capsule no longer matches this immutable install plan.",
    );
  }
}

function assertRunMatches(
  run: Run,
  plan: StoredGitInstallPlan,
  exactRunId: string,
  planActor: string,
  allowLegacySyntheticActor: boolean,
): void {
  if (
    run.id !== exactRunId ||
    run.workspaceId !== plan.workspaceId ||
    run.capsuleId !== plan.capsuleId ||
    run.sourceSnapshotId !== plan.sourceSnapshotId ||
    run.type !== "plan" ||
    (run.createdBy !== planActor &&
      !(allowLegacySyntheticActor &&
        run.createdBy === installPlanRunActor(plan.id)))
  ) {
    throw permanent(
      "plan_run_identity_conflict",
      "The deterministic Plan Run identity is already bound to different canonical evidence.",
    );
  }
}

function requestedProviderBindings(
  plan: StoredGitInstallPlan,
): ProviderBindings {
  const requested = plan.options.providerBindings ?? [];
  return requested.map((binding) => ({
    provider: binding.provider,
    moduleLocalName: binding.moduleLocalName,
    ...(binding.childAlias !== undefined
      ? { childAlias: binding.childAlias }
      : {}),
    ...(binding.rootAlias !== undefined || binding.childAlias !== undefined
      ? { rootAlias: binding.rootAlias ?? binding.childAlias }
      : {}),
    connectionId: binding.connectionId,
  }));
}

function sameProviderBindings(
  left: ProviderBindings,
  right: ProviderBindings,
): boolean {
  const canonical = (bindings: ProviderBindings) =>
    bindings
      .map((binding) => ({
        provider: binding.provider,
        ...(binding.moduleLocalName !== undefined
          ? { moduleLocalName: binding.moduleLocalName }
          : {}),
        ...(binding.childAlias !== undefined
          ? { childAlias: binding.childAlias }
          : {}),
        ...(binding.rootAlias !== undefined
          ? { rootAlias: binding.rootAlias }
          : {}),
        connectionId: binding.connectionId,
      }))
      .sort(compareProviderBindingTuple);
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function progressed(
  plan: StoredGitInstallPlan,
  patch: Partial<StoredGitInstallPlan>,
): StoredGitInstallPlan {
  return {
    ...plan,
    ...patch,
    diagnostic: undefined,
    updatedAt: new Date().toISOString(),
  };
}

function withDiagnostic(
  plan: StoredGitInstallPlan,
  diagnostic: GitInstallPlanDiagnostic,
): StoredGitInstallPlan {
  return {
    ...plan,
    diagnostic: boundedDiagnostic(diagnostic),
    updatedAt: new Date().toISOString(),
  };
}

function failedPlan(
  plan: StoredGitInstallPlan,
  diagnostic: GitInstallPlanDiagnostic,
): StoredGitInstallPlan {
  const now = new Date().toISOString();
  // A terminal record never keeps legacy reviewed values.
  const {
    initialVariables: _initialVariables,
    transientVariableNames: _transientVariableNames,
    ...retained
  } = plan;
  return {
    ...retained,
    phase: "failed",
    diagnostic: boundedDiagnostic(diagnostic),
    updatedAt: now,
    completedAt: now,
  };
}

function retryableDiagnostic(
  plan: StoredGitInstallPlan,
  error: unknown,
  suppressReason = false,
): GitInstallPlanDiagnostic {
  const controllerCode =
    error instanceof OpenTofuControllerError ? error.code : undefined;
  const reason =
    !suppressReason && error instanceof OpenTofuControllerError
      ? structuredErrorReason(error)
      : undefined;
  return {
    code: "install_plan_reconcile_retryable",
    message:
      "Takosumi could not confirm the last coordinator step. Reconcile again to recover canonical state.",
    planCreationStage: planCreationStage(plan.phase),
    ...(controllerCode ? { controllerCode } : {}),
    ...(reason ? { reason } : {}),
  };
}

function permanentInstallControllerDiagnostic(
  error: unknown,
): GitInstallPlanDiagnostic | undefined {
  const reason = structuredErrorReason(error);
  switch (reason) {
    case "source_identity_conflict":
      return {
        code: "source_identity_conflict",
        message:
          "The deterministic Source id is bound to different install-plan ownership or Git address.",
      };
    case "source_owned_by_another_app":
      return {
        code: "source_owned_by_another_app",
        message: "This Source already belongs to another app.",
      };
    case "source_sync_identity_conflict":
      return {
        code: "source_sync_identity_conflict",
        message:
          "The deterministic Source sync identity is bound to different install-plan evidence.",
      };
    case "run_quota_daily_exceeded":
    case "run_quota_monthly_exceeded":
    case "free_quota_capsules_exceeded":
    case "free_quota_sources_exceeded":
    case "free_quota_connections_exceeded":
    case "source_build_disabled":
      return {
        code: reason,
        message:
          error instanceof OpenTofuControllerError && error.message.trim()
            ? error.message.trim()
            : reason,
      };
    default:
      return undefined;
  }
}

function planCreationStage(
  phase: StoredGitInstallPlan["phase"],
): NonNullable<GitInstallPlanDiagnostic["planCreationStage"]> {
  if (phase === "creating_capsule" || phase === "awaiting_input") {
    return "preparation";
  }
  if (phase === "syncing_source") return "source";
  if (phase === "planning" || phase === "reviewable") return "create";
  return "preparation";
}

class PermanentInstallPlanError extends Error {
  readonly diagnostic: GitInstallPlanDiagnostic;

  constructor(diagnostic: GitInstallPlanDiagnostic) {
    super(diagnostic.code);
    this.name = "PermanentInstallPlanError";
    this.diagnostic = boundedDiagnostic(diagnostic);
  }
}

function permanent(code: string, message: string): PermanentInstallPlanError {
  return new PermanentInstallPlanError({ code, message });
}

async function installPlanJson(
  ctx: ControlDispatchContext,
  stored: StoredGitInstallPlan,
  status = 200,
  acceptedPreparation?: "active" | "paused" | "unknown" | null,
): Promise<Response> {
  // A fresh receipt describes the accepted command. Do not race its
  // first alarm with a second read or replace it with a later observation.
  const body = await installPlanResponseFor(ctx, stored, true, true, acceptedPreparation);
  return json(body, status, {
    "cache-control": "no-store",
  });
}

/** Follow the accepted Run without replaying a mutation. A missing or mixed
 * receipt is an unavailable read, never permission to offer another Apply. */
async function readBackgroundInstall(
  operations: ControlPlaneOperations,
  stored: StoredGitInstallPlan,
): Promise<NonNullable<GitInstallPlanResponse["backgroundInstall"]>> {
  const unavailable = () => new OpenTofuControllerError(
    "internal_error", "The first install Run could not be verified.",
  );
  const { capsuleId, workspaceId, planRunId } = stored;
  if (!capsuleId || capsuleId !== deterministicInitialCapsuleId(stored.id) ||
    !planRunId || planRunId !== deterministicPlanRunId(stored.id) || !stored.sourceSnapshotId ||
    !operations.listCapsuleRunsPage) throw unavailable();
  const run = await operations.getRun(planRunId);
  assertRunMatches(run, stored, planRunId, stored.createdBy, false);
  if (run.backgroundInstall === "pending") return { stage: "preparing" };
  if (run.backgroundInstall !== "settled") throw unavailable();
  if (run.status === "failed" || run.status === "cancelled" || run.status === "expired") return { stage: "failed" };
  if (run.status !== "succeeded" && run.status !== "waiting_approval") throw unavailable();
  // The queued Apply is not necessarily the latest work on the app. Only
  // an exact child of this Plan may take over the install status.
  const page = await operations.listCapsuleRunsPage(capsuleId, {
    workspaceId, planRunId, types: ["apply"], limit: 2,
  });
  if (page.nextCursor || page.runs.length > 1) throw unavailable();
  const apply = page.runs[0];
  if (!apply) return { stage: "review" };
  if (run.status !== "succeeded" || !apply.id || apply.planRunId !== planRunId || apply.type !== "apply" ||
    apply.workspaceId !== workspaceId || apply.capsuleId !== capsuleId) throw unavailable();
  const applyRunId = apply.id;
  if (apply.status === "failed" || apply.status === "cancelled" || apply.status === "expired") {
    return { stage: "failed", applyRunId };
  }
  if (apply.status === "succeeded") {
    // Committed state and an authorized launch screen are separate. Never
    // manufacture an Open link from this status, a listing, or an input.
    // Use the original Apply receipt. Current state may have moved on to
    // a later update, restore or rollback while the browser was closed.
    if (!operations.getApplyRun) throw unavailable();
    const { applyRun } = await operations.getApplyRun(applyRunId);
    if (applyRun.id !== applyRunId || applyRun.operation !== "create" || applyRun.status !== "succeeded" ||
      applyRun.planRunId !== planRunId || applyRun.capsuleId !== capsuleId ||
      applyRun.workspaceId !== workspaceId || !applyRun.stateVersionId) throw unavailable();
    const { stateVersion } = await operations.getStateVersion(applyRun.stateVersionId);
    if (stateVersion.id !== applyRun.stateVersionId || stateVersion.capsuleId !== capsuleId ||
      stateVersion.workspaceId !== workspaceId || stateVersion.createdByRunId !== applyRunId) throw unavailable();
    return { stage: "complete", applyRunId };
  } else if (apply.status !== "queued" && apply.status !== "running") {
    throw unavailable();
  }
  return { stage: "installing", applyRunId };
}

async function installPlanResponseFor(
  ctx: ControlDispatchContext,
  stored: StoredGitInstallPlan,
  direct = false,
  includePlanReview = true,
  acceptedPreparation?: "active" | "paused" | "unknown" | null,
): Promise<GitInstallPlanResponse> {
  const invalidated = await attemptInvalidation(ctx, stored);
  const backgroundInstall = direct && !invalidated && stored.backgroundPlanAccepted &&
    stored.phase === "reviewable" && stored.mode === "attempt"
    ? await readBackgroundInstall(ctx.operations, stored)
    : undefined;
  // Home and Store need only the authenticated status. Skip the configuration,
  // connection list, bindings and Interface reads for these probes.
  const omitSummary = direct && ctx.request.method === "GET" && ctx.url.searchParams.get("summary") === "0";
  const reviewSummary = !omitSummary && backgroundInstall?.stage !== "preparing" && stored.mode === "attempt" &&
      (stored.phase === "planning" || stored.phase === "reviewable") &&
      stored.capsuleId && stored.installConfigId
    ? await committedReviewSummary(ctx.operations, stored)
    : undefined;
  const response = installPlanResponse(
    direct && !invalidated && canRetryCustomerInspection(ctx, stored)
      ? { ...publicGitInstallPlan(stored), canRetryInspection: true }
      : publicGitInstallPlan(stored),
    invalidated
      ? { kind: "retry", code: invalidated, restart: true }
      : await userActionFor(ctx.operations, stored, personalInstallConnectionOwner(ctx, stored)),
    invalidated,
    reviewSummary,
  );
  const planExecutionReview = includePlanReview && !omitSummary
    ? await planApplyReviewForSheet(ctx, stored) : undefined;
  const reviewed = planExecutionReview ? { ...response, planExecutionReview } : response;
  const budget = stored.operatorExecutionReview?.installBudget;
  const budgeted = budget?.totalMaximumMicros === 200_000
    ? { ...reviewed, totalInstallMaximumMicros: 200_000 as const,
        ...(planExecutionReview?.status === "ready" &&
            planExecutionReview.priceReviewId === budget.planApplyPriceReviewId
          ? { planExecutionPreapproved: true as const } : {}) }
    : reviewed;
  const backgroundPreparation = acceptedPreparation !== undefined
    ? acceptedPreparation
    : direct ? await backgroundPreparationStatus(ctx, stored) : undefined;
  const check = direct && !invalidated ? installCompatibilityCheck(stored) : undefined;
  const checkStarted = check &&
    await ctx.operations.followOwnedCompatibilityCheck?.(check, { readOnly: true }) !== undefined;
  const withPreparation = {
    ...budgeted,
    ...(backgroundPreparation ? { backgroundPreparation } : {}),
    ...(checkStarted ? { compatibilityCheckStarted: true as const } : {}),
  };
  if (backgroundInstall) return { ...withPreparation, backgroundInstall };
  if (backgroundPreparation) return withPreparation;
  if (direct && (ctx.request.method === "GET" || ctx.request.method === "PATCH") && !invalidated &&
    response.userAction.kind === "provide_inputs" && planExecutionReview?.status === "ready" && !budget) {
    const offer = await reviewPreparedCreation(ctx, stored, planExecutionReview.priceReviewId);
    if (offer) return {
      ...withPreparation, canInstallInBackground: true, preparedCreateReviewId: offer.reviewId,
      ...(offer.scope.installerMcp ? { preparedInstallerMcp: true as const } : {}),
    };
  }
  // A one-click preparation was requested only at creation. Once its owner
  // has stopped, this attempt may use ordinary manual review, never another
  // automatic handoff on the old spending consent.
  if (direct && !invalidated &&
    !stored.operatorExecutionReview?.installBudget?.createWhenReady?.completeInBackground &&
    canRequestBackgroundInstall(ctx, stored)) {
    if (!stored.options.runnerProfileId) return { ...withPreparation, canInstallInBackground: true };
    if (planExecutionReview?.status === "ready" &&
      planExecutionReview.priceReviewId === budget?.planApplyPriceReviewId &&
      await initialCreateScopeForPlan(ctx, stored, false) &&
      await ctx.session.reauthorizeBearer?.() === "current") {
      return { ...withPreparation, canInstallInBackground: true, canCreateInBackground: true };
    }
  }
  return withPreparation;
}

async function committedReviewSummary(
  operations: ControlPlaneOperations,
  plan: StoredGitInstallPlan,
): Promise<GitInstallPlanResponse["reviewSummary"]> {
  const capsuleId = plan.capsuleId;
  const installConfigId = plan.installConfigId;
  if (!capsuleId || !installConfigId) return undefined;
  // Summary enrichment is optional. Its reads must never make the canonical
  // attempt GET unavailable or discard the independently available sections.
  const [installConfig, baseConfig, bindingSet, listed, capsule] = await Promise.all([
    optionalReviewRead(() => operations.capsules.getInstallConfig(installConfigId)),
    optionalReviewRead(() => plan.installConfigBaseId
      ? operations.capsules.getInstallConfig(plan.installConfigBaseId)
      : Promise.resolve(undefined)),
    optionalReviewRead(() => operations.capsules.getProviderBindingSetByCapsule(
      capsuleId, plan.capsule.environment,
    )),
    optionalReviewRead(() => operations.connections.listProviderConnections(plan.workspaceId)),
    optionalReviewRead(() => operations.capsules.getCapsule(capsuleId)),
  ]);
  const owner = capsule?.id === capsuleId && capsule.workspaceId === plan.workspaceId
    ? await reviewOwnerAccountId(operations, capsule)
    : undefined;
  const connections = (listed ?? []).filter((connection) => !connection.ownerAccountId);
  const known = new Set(connections.map((connection) => connection.id));
  const selectedIds = [...new Set((bindingSet?.bindings ?? []).map((binding) => binding.connectionId))];
  const selectedInterfaceIds = [...new Set((plan.options.interfaceLinks ?? [])
    .flatMap((link) => link.choice.kind === "interface" ? [link.choice.interfaceId] : []))];
  const [personal, interfaces] = await Promise.all([
    Promise.all(selectedIds.filter((id) => !known.has(id) && owner !== undefined).map((id) =>
      optionalReviewRead(async () => {
        // Read committed IDs only; never enumerate the owner's personal inventory.
        const connection = await operations.getConnection(id);
        return connection.id === id && connection.scope !== "operator" &&
            connection.ownerAccountId === owner
          ? connection
          : undefined;
      })
    )),
    Promise.all(selectedInterfaceIds.map((id) => optionalReviewRead(async () => {
      const value = await operations.interfaces?.get?.(id);
      return value?.metadata.id === id && value.metadata.workspaceId === plan.workspaceId
        ? value
        : undefined;
    }))),
  ]);
  if (personal.some((connection) => connection !== undefined)) {
    const current = await optionalReviewRead(() => operations.capsules.getCapsule(capsuleId));
    if (current?.id === capsuleId && current.workspaceId === plan.workspaceId &&
      current.ownershipEpoch === capsule?.ownershipEpoch &&
      await reviewOwnerAccountId(operations, current) === owner) {
      connections.push(...personal.flatMap((connection) => connection ? [connection] : []));
    }
  }
  return committedAttemptReviewSummary({
    plan, installConfig, baseConfig, bindingSet, connections,
    interfaces: interfaces.flatMap((value) => value ? [value] : []),
  });
}

/** Catch only optional presentation reads, never attempt admission or authority. */
async function optionalReviewRead<T>(read: () => Promise<T>): Promise<T | undefined> {
  try { return await read(); } catch { return undefined; }
}

async function reviewOwnerAccountId(
  operations: ControlPlaneOperations,
  capsule: Capsule,
): Promise<string | undefined> {
  if (capsule.ownerAccountId) return capsule.ownerAccountId;
  const workspace = await optionalReviewRead(() => operations.workspaces.getWorkspace(capsule.workspaceId));
  return workspace?.id === capsule.workspaceId ? workspace.ownerUserId : undefined;
}

function installPlanResponse(
  plan: GitInstallPlan,
  userAction: GitInstallPlanResponse["userAction"],
  invalidated: GitInstallPlanInvalidation | undefined,
  reviewSummary?: GitInstallPlanResponse["reviewSummary"],
): GitInstallPlanResponse {
  const self = `/api/v1/install-plans/${encodeURIComponent(plan.id)}`;
  const reconcileable = invalidated === undefined &&
    isReconcileableGitInstallPlanPhase(plan.phase);
  return {
    installPlan: plan,
    nextAction:
      plan.phase === "reviewable"
        ? "review_run"
        : reconcileable
          ? "reconcile"
          : "none",
    userAction,
    ...(invalidated ? { invalidated } : {}),
    ...(reviewSummary ? { reviewSummary } : {}),
    links: {
      self,
      ...(reconcileable ? { reconcile: `${self}/reconcile` } : {}),
      ...(plan.planRunId
        ? { run: `/api/v1/runs/${encodeURIComponent(plan.planRunId)}` }
        : {}),
    },
  };
}

function installPlanRunActor(planId: string): string {
  return `git-install-plan:${planId}`;
}

function installPlanId(): string {
  return `gip_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function providerBindingRequests(
  value: unknown,
): readonly GitInstallPlanProviderBindingRequest[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_PROVIDER_BINDINGS) {
    return undefined;
  }
  const result: GitInstallPlanProviderBindingRequest[] = [];
  const identities = new Set<string>();
  for (const item of value) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, [
        "provider",
        "moduleLocalName",
        "childAlias",
        "rootAlias",
        "connectionId",
      ])
    ) {
      return undefined;
    }
    const provider = boundedPlainString(item.provider, 512);
    const moduleLocalName = boundedPlainString(item.moduleLocalName, 128);
    const childAlias =
      item.childAlias === undefined
        ? undefined
        : boundedPlainString(item.childAlias, 128);
    const connectionId = connectionReference(item.connectionId);
    const rootAlias =
      item.rootAlias === undefined
        ? undefined
        : boundedPlainString(item.rootAlias, 128);
    if (
      !provider ||
      item.provider !== provider ||
      !PROVIDER_SOURCE_PATTERN.test(provider) ||
      normalizeProviderSourceAddress(provider) !== provider ||
      isOpenTofuBuiltinProviderSource(provider) ||
      !moduleLocalName ||
      item.moduleLocalName !== moduleLocalName ||
      !isOpenTofuIdentifier(moduleLocalName) ||
      (item.childAlias !== undefined &&
        (childAlias === undefined ||
          item.childAlias !== childAlias ||
          !isOpenTofuIdentifier(childAlias))) ||
      (item.rootAlias !== undefined &&
        (rootAlias === undefined ||
          item.rootAlias !== rootAlias ||
          !isOpenTofuIdentifier(rootAlias))) ||
      !connectionId ||
      item.connectionId !== connectionId
    ) {
      return undefined;
    }
    // Core resolves one exact local/alias identity. Reject duplicates even if
    // callers point the duplicate identity at different Provider Connections.
    const identity = JSON.stringify([
      provider,
      moduleLocalName,
      childAlias ?? null,
    ]);
    if (identities.has(identity)) return undefined;
    identities.add(identity);
    result.push({
      provider,
      moduleLocalName,
      ...(childAlias !== undefined ? { childAlias } : {}),
      ...(rootAlias !== undefined ? { rootAlias } : {}),
      connectionId,
    });
  }
  result.sort(compareProviderBindingRequest);
  return result;
}

function compareProviderBindingRequest(
  left: GitInstallPlanProviderBindingRequest,
  right: GitInstallPlanProviderBindingRequest,
): number {
  return (
    compareString(left.provider, right.provider) ||
    compareString(left.moduleLocalName, right.moduleLocalName) ||
    compareString(left.childAlias ?? "", right.childAlias ?? "") ||
    compareString(left.rootAlias ?? "", right.rootAlias ?? "") ||
    compareString(left.connectionId, right.connectionId)
  );
}

function compareProviderBindingTuple(
  left: {
    readonly provider: string;
    readonly moduleLocalName?: string;
    readonly childAlias?: string;
    readonly rootAlias?: string;
    readonly connectionId: string;
  },
  right: {
    readonly provider: string;
    readonly moduleLocalName?: string;
    readonly childAlias?: string;
    readonly rootAlias?: string;
    readonly connectionId: string;
  },
): number {
  return (
    compareString(left.provider, right.provider) ||
    compareString(left.moduleLocalName ?? "", right.moduleLocalName ?? "") ||
    compareString(left.childAlias ?? "", right.childAlias ?? "") ||
    compareString(left.rootAlias ?? "", right.rootAlias ?? "") ||
    compareString(left.connectionId, right.connectionId)
  );
}

function compareString(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function boundedString(value: unknown, max: number): string | undefined {
  const string = stringValue(value)?.trim();
  return string && string.length <= max ? string : undefined;
}

function boundedPlainString(
  value: unknown,
  max: number,
): string | undefined {
  const string = boundedString(value, max);
  return string && !/[\u0000-\u001f\u007f]/u.test(string) ? string : undefined;
}

function connectionReference(value: unknown): string | undefined {
  const string = boundedString(value, 69);
  return string && CONNECTION_REFERENCE_PATTERN.test(string)
    ? string
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const set = new Set(allowed);
  return Object.keys(value).every((key) => set.has(key));
}
