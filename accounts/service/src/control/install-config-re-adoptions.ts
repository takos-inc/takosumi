import type { JsonValue } from "takosumi-contract";
import type {
  Capsule,
  CapsuleInstallConfigReAdoptionResponse,
  CreateCapsuleInstallConfigReAdoptionRequest,
  InstallConfig,
  InstallConfigCommittedPostApplyRecoveryProof,
} from "takosumi-contract/install-configs";
import { normalizeInstallConfigSourceUrl } from "takosumi-contract/install-configs";
import type { ProviderBindingSet } from "takosumi-contract/connections";
import type { CapsuleOwnership } from "../../../../core/domains/app-ownership/store.ts";
import type { RepositoryManifestDocument } from "takosumi-contract/repository-manifest";
import type { Source, SourceSnapshot } from "takosumi-contract/sources";
import { capsuleScopeRef, normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";

import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import {
  containsSecretLikeString,
  isSecretKey,
} from "../../../../contract/redaction.ts";
import {
  CAPSULE_UPDATE_HELD_MESSAGE, CAPSULE_UPDATE_HELD_REASON,
} from "../../../../core/domains/deploy-control/capsule_update_hold.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import {
  providerBindingSetAuthorityDigest,
  type WorkspaceManagementAuthority,
} from "../../../../core/domains/deploy-control/store.ts";
import type { ControlPlaneOperations } from "../control-operations.ts";
import { activeGitRevisionPreparation, type StoredGitInstallPlan } from "../../../../core/domains/install-plans/store.ts";
import {
  errorJson,
  json,
  methodNotAllowed,
  readJsonObject,
} from "../http-helpers.ts";
import {
  publicCapsule,
  type ControlDispatchContext,
} from "./shared.ts";
import { isPlainJsonObject, modulePathValue } from "./parse.ts";
import { sameGitName } from "./git-source-identity.ts";
import { DEFAULT_CAPSULE_INSTALL_CONFIG_ID } from "../../../../core/domains/capsules/default_install_config.ts";
import { hasValidDerivedTargetSeal, installConfigSuccessorDigest, pendingRepositoryReAdoptionReceipt, reAdoptionTargetInstallConfigId } from "../../../../core/domains/capsules/repository_re_adoption.ts";
import {
  adoptRepoOwnedInstallConfig,
  resolveRepoOwnedInstallModulePath,
} from "./repo-owned-install-config.ts";
import {
  parsePlanIdempotencyKey,
  planIdempotencyKeyRequiredResponse,
} from "./idempotency-key.ts";

const MAX_REASON_BYTES = 256;
const MAX_REVIEWED_USER_VARIABLE_JSON_DEPTH = 32;
const MAX_REVIEWED_USER_VARIABLE_JSON_NODES = 4_096;
const MAX_REVIEWED_USER_VARIABLE_JSON_KEY_BYTES = 256;
const MAX_REVIEWED_USER_VARIABLE_JSON_STRING_BYTES = 32 * 1_024;
const MAX_MODULE_SECRET_VALUE_BYTES = 32 * 1_024;
const MAX_MODULE_SECRET_TOTAL_BYTES = 1_048_576;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const EMPTY_DERIVED_TARGET_DIGEST = `sha256:${"0".repeat(64)}`;
const UTF8_ENCODER = new TextEncoder();

export interface ReAdoptionReceipt {
  readonly capsuleId: string;
  readonly actorSubject: string;
  readonly reason: string;
  readonly idempotencyKeyHash: string;
  readonly requestDigest: string;
  readonly previousInstallConfigId: string;
  readonly previousInstallConfigDigest: string;
  readonly previousCapsuleStatus: Capsule["status"];
  readonly previousStateGeneration: number;
  readonly previousStateVersionId?: string;
  readonly previousExecutionAuthorityEpoch: number;
  readonly previousOwnerAccountId?: string;
  readonly previousOwnershipEpoch?: number;
  readonly previousManagementEpoch?: number;
  /** Exact value-free ProviderBindingSet slot pinned by the GET-issued guard. */
  readonly previousProviderBindingSetAuthorityDigest?: string;
  /** Exact value-free successor authority, present for configuration Plans. */
  readonly targetProviderBindingSet?: ProviderBindingSet;
  readonly targetProviderBindingSetDigest?: string;
  readonly authorityGuard: string;
  readonly committedPostApplyRecovery?:
    InstallConfigCommittedPostApplyRecoveryProof;
  readonly derivedTargetDigest: string;
  /** Exact predecessor/base row used to derive the immutable successor. */
  readonly baseInstallConfigId: string;
  /** Digest of that exact predecessor/base row when sealed. */
  readonly baseInstallConfigDigest?: string;
  readonly sourceSnapshotId: string;
}

export interface ReAdoptionAuthoritySnapshot {
  readonly capsule: Capsule;
  readonly installConfig: InstallConfig;
  readonly installConfigDigest: string;
  readonly executionAuthorityEpoch: number;
  readonly providerBindingSetAuthorityDigest: string;
  readonly committedPostApplyRecovery?:
    InstallConfigCommittedPostApplyRecoveryProof;
  readonly authorityGuard: string;
}

export interface ReAdoptionCasExpected {
  readonly installConfigId: string;
  readonly installConfigDigest: string;
  readonly currentStateGeneration: number;
  readonly currentStateVersionId: string | undefined;
  readonly status: Capsule["status"];
  readonly executionAuthorityEpoch: number;
  readonly committedPostApplyRecovery?:
    InstallConfigCommittedPostApplyRecoveryProof;
}

type CurrentProtectedTargetEvidence = {
  readonly sourceSnapshotId: string;
  readonly compatibilityReportId: string;
  readonly gitUrl: string;
  readonly resolvedCommit: string;
  readonly applyRunId: string;
  readonly planRunId: string;
};

/** The applied Plan, rather than a reused InstallConfig, chooses the current code. */
export async function currentProtectedTargetEvidence(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  config: InstallConfig,
): Promise<CurrentProtectedTargetEvidence | undefined> {
  const stateId = capsule.currentStateVersionId;
  if (capsule.status !== "active" || !stateId || capsule.currentStateGeneration < 1 ||
    !config.internal?.repositoryInstallUxDigest || !config.moduleSecretNames?.length ||
    await activeGitRevisionPreparation(ctx.operations.gitInstallPlans, capsule, Date.now()) !== undefined ||
    await readPendingRepositoryReAdoptionReceipt(ctx.operations, capsule, config) !== undefined) return undefined;
  const { stateVersion } = await ctx.operations.getStateVersion(stateId);
  if (stateVersion.id !== stateId || stateVersion.capsuleId !== capsule.id ||
    stateVersion.workspaceId !== capsule.workspaceId ||
    stateVersion.environment !== capsule.environment ||
    stateVersion.generation !== capsule.currentStateGeneration) return undefined;
  const applied = await ctx.operations.getRun(stateVersion.createdByRunId);
  if (applied.id !== stateVersion.createdByRunId || applied.type !== "apply" ||
    applied.status !== "succeeded" || applied.capsuleId !== capsule.id ||
    applied.workspaceId !== capsule.workspaceId ||
    applied.environment !== capsule.environment ||
    !applied.planRunId || !applied.sourceSnapshotId) return undefined;
  const { planRun } = await ctx.operations.getPlanRun(applied.planRunId);
  if (planRun.id !== applied.planRunId || planRun.status !== "succeeded" ||
    planRun.operation === "destroy" || planRun.capsuleId !== capsule.id ||
    planRun.workspaceId !== capsule.workspaceId ||
    planRun.capsuleContext?.environment !== capsule.environment ||
    planRun.appliedApplyRunId !== applied.id ||
    planRun.sourceSnapshotId !== applied.sourceSnapshotId ||
    !planRun.compatibilityReportId || planRun.source.kind !== "git" ||
    // Apply summaries can omit the module path. Its immutable Plan must name
    // the exact same module, including for non-root Store applications.
    (planRun.source.modulePath ?? ".") !== (config.modulePath ?? ".") ||
    (applied.modulePath !== undefined && applied.modulePath !== (planRun.source.modulePath ?? ".")) ||
    typeof planRun.source.commit !== "string" ||
    !/^[0-9a-f]{40}$/iu.test(planRun.source.commit) ||
    (planRun.sourceCommit !== undefined &&
      planRun.sourceCommit !== planRun.source.commit)) return undefined;
  const list = ctx.operations.listCapsuleRunsPage;
  if (!list) return undefined;
  const epoch = await ctx.operations.capsules.getCapsuleExecutionAuthorityEpoch(capsule.id);
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const result = await list(capsule.id, {
      workspaceId: capsule.workspaceId, limit: 100, types: ["plan"],
      ...(cursor ? { cursor } : {}),
    });
    for (const run of result.runs) {
      if (run.type !== "plan") return undefined;
      if (run.status !== "queued" && run.status !== "running" &&
        run.status !== "waiting_approval" && run.status !== "succeeded") continue;
      const { planRun: candidate } = await ctx.operations.getPlanRun(run.id);
      if (candidate.capsuleId === capsule.id &&
        candidate.capsuleCurrentStateVersionId === stateId &&
        (candidate.capsuleExecutionAuthorityEpoch ?? 1) === epoch &&
        candidate.appliedApplyRunId === undefined) return undefined;
    }
    if (!result.nextCursor) return {
      sourceSnapshotId: planRun.sourceSnapshotId,
      compatibilityReportId: planRun.compatibilityReportId,
      gitUrl: planRun.source.url,
      resolvedCommit: planRun.source.commit,
      applyRunId: applied.id,
      planRunId: planRun.id,
    };
    if (cursor === result.nextCursor) return undefined;
    cursor = result.nextCursor;
  }
  return undefined;
}

export function matchesCurrentRevision(plan: StoredGitInstallPlan, capsule: Capsule, configDigest: string): boolean {
  return plan.operation === "revision" && plan.workspaceId === capsule.workspaceId &&
    plan.capsuleId === capsule.id && plan.sourceId === capsule.sourceId &&
    plan.installConfigId === capsule.installConfigId && !!plan.sourceSnapshotId && !!plan.installModulePath &&
    typeof plan.revision?.targetRef === "string" &&
    plan.source.ref === plan.revision.targetRef && plan.capsule.name === capsule.name &&
    plan.capsule.environment === capsule.environment &&
    plan.revision.base.installConfigId === capsule.installConfigId &&
    plan.revision.base.installConfigDigest === configDigest &&
    plan.revision.base.capsuleStateGeneration === capsule.currentStateGeneration &&
    plan.revision.base.capsuleStateVersionId === capsule.currentStateVersionId;
}

export async function handleCapsuleInstallConfigReAdoption(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  method: string,
): Promise<Response> {
  if (method !== "POST") return methodNotAllowed("POST");
  const key = parsePlanIdempotencyKey(ctx.request.headers.get("idempotency-key"));
  if (!key) return planIdempotencyKeyRequiredResponse(ctx.request);
  const body = await readJsonObject(ctx.request);
  const request = body ? parseRequest(body) : undefined;
  if (!request) {
    return errorJson(
      "invalid_request",
      "Re-adoption requires a SourceSnapshot, bounded reason, exact current Capsule authority guard, and an optional JSON reviewed-user-variable record.",
      400,
      ctx.request,
    );
  }
  const actorSubject = ctx.session.subject;
  const moduleSecretValues = request.moduleSecretValues;
  const replacementOwner = moduleSecretValues === undefined
    ? undefined
    : await activeReAdoptionOwner(ctx.operations, capsule.id, actorSubject);
  if (moduleSecretValues !== undefined && !replacementOwner) {
    return ownerOnly(ctx.request);
  }
  const idempotencyKeyHash = await stableJsonDigest(key);
  const { moduleSecretValues: _transientValues, ...valueFreeRequest } = request;
  const requestDigest = await stableJsonDigest({
    operation: "capsule_install_config_re_adoption_v1",
    capsuleId: capsule.id,
    ...valueFreeRequest,
    ...(moduleSecretValues === undefined ? {} : {
      moduleSecretChange: {
        kind: "replace",
        names: Object.keys(moduleSecretValues).sort(),
      },
    }),
  });
  const targetInstallConfigId = await reAdoptionTargetInstallConfigId({
    scopeRef: capsuleScopeRef(capsule),
    capsuleId: capsule.id,
    actorSubject,
    idempotencyKeyHash,
  });

  const replay = await existingTarget(
    ctx.operations,
    targetInstallConfigId,
  );
  if (replay) {
    if (
      replay.capsuleId !== capsule.id ||
      replay.actorSubject !== actorSubject ||
      replay.idempotencyKeyHash !== idempotencyKeyHash ||
      replay.requestDigest !== requestDigest
    ) {
      return idempotencyConflict(ctx.request);
    }
    const replayTarget = await ctx.operations.capsules.getInstallConfig(
      targetInstallConfigId,
    );
    if (!(await hasValidDerivedTargetSeal(replayTarget))) {
      return idempotencyConflict(ctx.request);
    }
    if ((replayTarget.moduleSecretGeneration === replayTarget.id) !==
      (moduleSecretValues !== undefined)) return idempotencyConflict(ctx.request);
    return await rebindResponse({
      operations: ctx.operations,
      capsule,
      targetInstallConfigId,
      target: replayTarget,
      actorSubject,
      requestDigest,
      reason: replay.reason,
      ...(moduleSecretValues ? { moduleSecretValues } : {}),
      expected: {
        installConfigId: replay.previousInstallConfigId,
        installConfigDigest: replay.previousInstallConfigDigest,
        currentStateGeneration: replay.previousStateGeneration,
        currentStateVersionId: replay.previousStateVersionId,
        status: replay.previousCapsuleStatus,
        executionAuthorityEpoch: replay.previousExecutionAuthorityEpoch,
        ...(replay.committedPostApplyRecovery
          ? {
            committedPostApplyRecovery:
              replay.committedPostApplyRecovery,
          }
          : {}),
      },
    });
  }

  const authority = await capsuleInstallConfigReAdoptionAuthoritySnapshot(
    ctx.operations,
    capsule.id,
  );
  if (authority.authorityGuard !== request.expected.authorityGuard) {
    return errorJson(
      "failed_precondition",
      "The Capsule authority guard changed before re-adoption.",
      409,
      ctx.request,
      {},
      { reason: "capsule_install_config_rebind_conflict" },
    );
  }
  const current = authority.capsule;
  const currentConfig = authority.installConfig;
  const currentDigest = authority.installConfigDigest;
  if (current.status === "uninstalled") {
    return errorJson(
      "failed_precondition",
      "The Capsule is scheduled for deletion; cancel the uninstall first.",
      409,
      ctx.request,
      {},
      { reason: "capsule_uninstalled" },
    );
  }
  if (moduleSecretValues !== undefined && current.status !== "active") {
    return errorJson("failed_precondition", "The app must be active for a protected setting change.", 409, ctx.request);
  }
  if (
    current.status === "destroyed" ||
    current.status === "disabled" ||
    (await activeGitRevisionPreparation(
      ctx.operations.gitInstallPlans,
      current,
      Date.now(),
    )) !== undefined
  ) {
    return errorJson(
      "failed_precondition",
      "The Capsule is not available for InstallConfig re-adoption.",
      409,
      ctx.request,
      {},
      { reason: "capsule_install_config_rebind_busy" },
    );
  }
  // A re-adoption miss creates a new Workspace-owned successor. Capture the
  // exact active management authority before asynchronous Source, manifest,
  // compatibility, or provider preparation and retain it through the durable
  // insert-only write; never refresh it after preparation starts.
  const expectedWorkspaceManagementAuthority =
    await ctx.operations.workspaces.captureManagementAuthority(
      current.workspaceId,
    );

  const { source } = await ctx.operations.getSource(current.sourceId);
  const sourceSnapshot = await ctx.operations.getSourceSnapshot(
    request.sourceSnapshotId,
  );
  if (
    source.id !== current.sourceId ||
    source.workspaceId !== current.workspaceId ||
    source.status !== "active" ||
    sourceSnapshot.id !== request.sourceSnapshotId ||
    sourceSnapshot.sourceId !== source.id ||
    sourceSnapshot.workspaceId !== current.workspaceId
  ) {
    return errorJson(
      "failed_precondition",
      "The SourceSnapshot is not current authority for this Capsule Source.",
      409,
      ctx.request,
    );
  }
  // Saved settings pin their version. Never save them for a held one.
  if (await ctx.operations.isCapsuleUpdateHeld?.(current.id, sourceSnapshot.resolvedCommit)) {
    return errorJson("failed_precondition", CAPSULE_UPDATE_HELD_MESSAGE, 409, ctx.request, {},
      { reason: CAPSULE_UPDATE_HELD_REASON });
  }
  // A re-adoption may use the generic host InstallConfig or an operator-
  // explicitly supplied generic shared config. Legacy Store deployment
  // profiles are intentionally not read here; their source-URL catalog is
  // historical data and cannot contribute provider, policy, or module
  // authority.
  const resolved = await resolveReAdoptionBaseInstallConfig({
    operations: ctx.operations,
    source,
    sourceSnapshot,
    baseInstallConfigId: request.baseInstallConfigId,
  });
  if (!resolved.ok) {
    return errorJson(
      "failed_precondition",
      resolved.message,
      409,
      ctx.request,
    );
  }
  const { baseConfig, modulePath } = resolved;
  if (baseConfig.runnerId !== undefined && baseConfig.runnerId !== currentConfig.runnerId) {
    return errorJson("failed_precondition",
      "The selected host policy requires a different execution destination.", 409, ctx.request);
  }
  const reviewedVariables = jsonRecord(currentConfig.variableMapping);
  if (!reviewedVariables) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "The current InstallConfig variable mapping is not re-adoptable.",
    );
  }
  const reviewedUserVariables = reAdoptionReviewedUserVariables({
    document:
      sourceSnapshot.repositoryManifest?.status === "present"
        ? sourceSnapshot.repositoryManifest.document
        : undefined,
    // The scanner/compatibility modulePath is relative to Source.path, while
    // repository manifest keys are repository-root-relative. Translate only
    // for this optional input-assistance lookup; execution keeps `modulePath`.
    modulePath: repositoryManifestModulePath(sourceSnapshot, modulePath) ??
      modulePath,
    values: reviewedVariables,
    requested: request.reviewedUserVariables,
    baseValues: baseConfig.variableMapping,
  });
  if (!reviewedUserVariables.ok) {
    return errorJson(
      "failed_precondition",
      reviewedUserVariables.message,
      409,
      ctx.request,
    );
  }
  // A dashboard review already has an immutable, paid inspection. Resolve
  // the report from its own applied Plan or revision, never from a caller's
  // report ID or an unapproved second runner invocation.
  let reviewedReportId: string | undefined;
  if (request.target === "current") {
    const evidence = await currentProtectedTargetEvidence(ctx, current, currentConfig);
    if (!evidence || !await activeReAdoptionOwner(ctx.operations, current.id, actorSubject) ||
      evidence.sourceSnapshotId !== sourceSnapshot.id ||
      source.ownerCapsuleId !== current.id || sourceSnapshot.origin !== "git" ||
      sourceSnapshot.path !== source.defaultPath ||
      !sameGitName(sourceSnapshot.ref, source.defaultRef) ||
      sourceSnapshot.resolvedCommit !== evidence.resolvedCommit ||
      normalizeInstallConfigSourceUrl(sourceSnapshot.url) !== normalizeInstallConfigSourceUrl(source.url) ||
      normalizeInstallConfigSourceUrl(evidence.gitUrl) !== normalizeInstallConfigSourceUrl(source.url) ||
      sourceSnapshot.repositoryManifest?.status !== "present" ||
      sourceSnapshot.repositoryManifest.digest !== currentConfig.internal?.repositoryInstallUxDigest ||
      modulePath !== (currentConfig.modulePath ?? ".")) {
      return staleReviewedContext(ctx);
    }
    reviewedReportId = evidence.compatibilityReportId;
  } else if (request.revisionPlanId) {
    const revision = await ctx.operations.gitInstallPlans.get(request.revisionPlanId);
    if (!revision || revision.id !== request.revisionPlanId ||
      !matchesCurrentRevision(revision, current, currentDigest) ||
      revision.sourceSnapshotId !== sourceSnapshot.id || revision.installModulePath !== modulePath ||
      sourceSnapshot.origin !== "git" || !revision.compatibilityReportId ||
      sourceSnapshot.path !== revision.source.path || !sameGitName(sourceSnapshot.ref, revision.revision!.targetRef) ||
      normalizeInstallConfigSourceUrl(revision.source.url) !== normalizeInstallConfigSourceUrl(source.url) ||
      normalizeInstallConfigSourceUrl(sourceSnapshot.url) !== normalizeInstallConfigSourceUrl(source.url)) {
      return staleReviewedContext(ctx);
    }
    reviewedReportId = revision.compatibilityReportId;
  }
  const compatibility = reviewedReportId
    ? await ctx.operations.getCompatibilityReport(reviewedReportId)
    : await ctx.operations.createSourceCompatibilityCheck(
        source.id,
        { sourceSnapshotId: sourceSnapshot.id, modulePath, installConfigId: baseConfig.id },
        { kind: "captured", authority: expectedWorkspaceManagementAuthority },
      );
  if (reviewedReportId && (compatibility.report.id !== reviewedReportId ||
    compatibility.report.sourceId !== source.id ||
    compatibility.report.sourceSnapshotId !== sourceSnapshot.id ||
    (compatibility.report.capsuleId !== undefined && compatibility.report.capsuleId !== current.id) ||
    normalizeCompatibilityReportModulePath(compatibility.report.modulePath) !== modulePath ||
    compatibility.report.level !== "ready")) {
    return staleReviewedContext(ctx);
  }
  const adoption = await adoptRepoOwnedInstallConfig({
    operations: ctx.operations,
    source,
    sourceSnapshot,
    baseConfig,
    modulePath,
    capsuleName: current.name,
    workspaceId: current.workspaceId,
    derivationScopeRef: capsuleScopeRef(current),
    reviewedVariables: reviewedUserVariables.values,
    reviewedInterfaceBlueprints: currentConfig.interfaceBlueprints,
    reviewedOutputAllowlist: currentConfig.outputAllowlist,
    installingPrincipalId:
      current.installingPrincipalId ?? actorSubject,
    compatibilityReport: compatibility.report,
    requireReviewedValues: request.reviewedUserVariables === undefined
      ? false
      : true,
  });
  if (adoption.status !== "accepted") {
    return errorJson(
      "failed_precondition",
      adoption.status === "invalid"
        ? adoption.diagnostic.message
        : "The repository has no re-adoptable InstallConfig declaration.",
      409,
      ctx.request,
    );
  }
  // A protected profile may be retained or introduced only for the same app,
  // Source, and executable module. Values never enter compiled configuration.
  if (!compatibleReAdoptionSecretProfile({
    currentConfig,
    source,
    modulePath: adoption.modulePath,
    moduleSecretNames: adoption.moduleSecretNames,
  })) {
    return errorJson(
      "failed_precondition",
      "The repository secret inputs changed; this app requires separate secret authority.",
      409,
      ctx.request,
    );
  }
  const secretNames = adoption.moduleSecretNames;
  const owner = secretNames?.length
    ? replacementOwner ?? await activeReAdoptionOwner(ctx.operations, current.id, actorSubject)
    : undefined;
  if (secretNames?.length && !owner) return ownerOnly(ctx.request);
  if (secretNames?.length && source.ownerCapsuleId !== current.id) {
    return errorJson("failed_precondition", "The app no longer owns its reviewed Source.", 409, ctx.request);
  }
  if (secretNames?.length && moduleSecretValues === undefined &&
    (currentConfig.moduleSecretNames === undefined ||
      await ctx.operations.capsules.canReuseModuleSecretForOwner?.(current.id, owner!.ownerAccountId) !== true)) {
    return errorJson("failed_precondition", "The protected settings require current owner re-entry.", 409, ctx.request);
  }
  if (moduleSecretValues !== undefined &&
    (!secretNames?.length || JSON.stringify(Object.keys(moduleSecretValues).sort()) !==
      JSON.stringify(secretNames))) {
    return errorJson("failed_precondition", "The protected setting names do not match the reviewed module.", 409, ctx.request);
  }
  // This timestamp only orders immutable InstallConfig authority and stays
  // deterministic for same-key callers. OIDC activation is fenced separately
  // by the Capsule epoch + exact config/profile digest, never by wall-clock
  // ordering against an Accounts row.
  const now = nextInstallConfigAuthorityTimestamp([
    current.updatedAt,
    currentConfig.updatedAt,
    baseConfig.updatedAt,
    sourceSnapshot.fetchedAt,
  ]);
  const receiptCore: Omit<ReAdoptionReceipt, "derivedTargetDigest"> = {
    capsuleId: current.id,
    actorSubject,
    reason: request.reason,
    idempotencyKeyHash,
    requestDigest,
    previousInstallConfigId: currentConfig.id,
    previousInstallConfigDigest: currentDigest,
    previousCapsuleStatus: current.status,
    previousStateGeneration: current.currentStateGeneration,
    ...(current.currentStateVersionId
      ? { previousStateVersionId: current.currentStateVersionId }
      : {}),
    previousExecutionAuthorityEpoch: authority.executionAuthorityEpoch,
    ...(moduleSecretValues !== undefined && owner ? {
      previousOwnerAccountId: owner.ownerAccountId,
      previousOwnershipEpoch: owner.ownershipEpoch,
      previousManagementEpoch: owner.managementEpoch,
    } : {}),
    previousProviderBindingSetAuthorityDigest:
      authority.providerBindingSetAuthorityDigest,
    authorityGuard: authority.authorityGuard,
    ...(authority.committedPostApplyRecovery
      ? {
        committedPostApplyRecovery: authority.committedPostApplyRecovery,
      }
      : {}),
    baseInstallConfigId: baseConfig.id,
    baseInstallConfigDigest: await stableJsonDigest(baseConfig),
    sourceSnapshotId: sourceSnapshot.id,
  };
  const target = await buildSealedReAdoptionTarget({
    id: targetInstallConfigId,
    // An app settings review cannot move execution to a different provider
    // or discard the payer's selected runner when the generic base has none.
    baseConfig: currentConfig.runnerId ? { ...baseConfig, runnerId: currentConfig.runnerId } : baseConfig,
    adoption,
    sourceUrl: source.url,
    sourcePath: source.defaultPath,
    capsuleName: current.name,
    workspaceId: current.workspaceId,
    ...(moduleSecretValues !== undefined
      ? { moduleSecretGeneration: targetInstallConfigId }
      : currentConfig.moduleSecretGeneration
        ? { moduleSecretGeneration: currentConfig.moduleSecretGeneration }
        : {}),
    receiptCore,
    now,
  });
  const created = await ctx.operations.capsules.createInstallConfigIfAbsent(
    target,
    expectedWorkspaceManagementAuthority,
  );
  const canonicalTarget = created
    ? target
    : await ctx.operations.capsules.getInstallConfig(target.id);
  const canonicalReceipt = canonicalTarget.internal?.reAdoption;
  if (
    !canonicalReceipt ||
    canonicalReceipt.capsuleId !== current.id ||
    canonicalReceipt.actorSubject !== actorSubject ||
    canonicalReceipt.idempotencyKeyHash !== idempotencyKeyHash ||
    canonicalReceipt.requestDigest !== requestDigest
  ) {
    return idempotencyConflict(ctx.request);
  }
  const [canonicalTargetDigest, expectedTargetDigest] = await Promise.all([
    stableJsonDigest(canonicalTarget),
    stableJsonDigest(target),
  ]);
  if (
    canonicalTargetDigest !== expectedTargetDigest ||
    !(await hasValidDerivedTargetSeal(canonicalTarget))
  ) {
    return idempotencyConflict(ctx.request);
  }
  return await rebindResponse({
    operations: ctx.operations,
    capsule: current,
    expectedWorkspaceManagementAuthority,
    targetInstallConfigId: canonicalTarget.id,
    target: canonicalTarget,
    actorSubject,
    requestDigest,
    reason: request.reason,
    ...(moduleSecretValues ? { moduleSecretValues } : {}),
    expected: {
      installConfigId: currentConfig.id,
      installConfigDigest: currentDigest,
      currentStateGeneration: current.currentStateGeneration,
      currentStateVersionId: current.currentStateVersionId,
      status: current.status,
      executionAuthorityEpoch: authority.executionAuthorityEpoch,
      ...(authority.committedPostApplyRecovery
        ? {
          committedPostApplyRecovery: authority.committedPostApplyRecovery,
        }
        : {}),
    },
  });
}

export { hasValidDerivedTargetSeal };

/**
 * Seals an already-composed insert-only InstallConfig successor.
 *
 * Re-adoption compiles a successor from repository metadata, while ordinary
 * configuration changes clone the exact current private config and patch only
 * the user-owned values. Both transitions use the same immutable receipt and
 * seal so replay cannot silently swap policy, runtime material, or bindings.
 */
export async function sealInstallConfigSuccessor(input: {
  readonly target: Omit<InstallConfig, "internal"> & {
    readonly internal: Omit<NonNullable<InstallConfig["internal"]>, "reAdoption">;
  };
  readonly receiptCore: Omit<ReAdoptionReceipt, "derivedTargetDigest">;
}): Promise<InstallConfig> {
  // Seal the JSON that will actually be persisted. Optional undefined fields
  // in a freshly composed draft disappear in PG/D1 storage; hashing them
  // before serialization would make the first readback fail its own seal.
  // This applies only to new targets, never to historical receipt validation.
  const provisional = JSON.parse(JSON.stringify({
    ...input.target,
    internal: {
      ...input.target.internal,
      reAdoption: {
        ...input.receiptCore,
        derivedTargetDigest: EMPTY_DERIVED_TARGET_DIGEST,
      },
    },
  })) as InstallConfig;
  const derivedTargetDigest = await installConfigSuccessorDigest(provisional);
  return {
    ...provisional,
    internal: {
      ...provisional.internal!,
      reAdoption: { ...provisional.internal!.reAdoption!, derivedTargetDigest },
    },
  };
}

function derivedTarget(input: {
  readonly id: string;
  readonly baseConfig: InstallConfig;
  readonly adoption: Extract<
    Awaited<ReturnType<typeof adoptRepoOwnedInstallConfig>>,
    { readonly status: "accepted" }
  >;
  readonly sourceUrl: string;
  readonly sourcePath: string;
  readonly capsuleName: string;
  readonly workspaceId: string;
  readonly moduleSecretGeneration?: string;
  readonly receipt: ReAdoptionReceipt;
  readonly now: string;
}): InstallConfig {
  const {
    id: _id,
    name: _name,
    workspaceId: _workspaceId,
    internal: _internal,
    sourceSelector: _sourceSelector,
    modulePath: _modulePath,
    moduleSecretNames: _moduleSecretNames,
    moduleSecretGeneration: _moduleSecretGeneration,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...baseMaterial
  } = input.baseConfig;
  return {
    ...baseMaterial,
    id: input.id,
    workspaceId: input.workspaceId,
    name: `${input.capsuleName}-repository-re-adoption`,
    sourceSelector: { url: input.sourceUrl, path: input.sourcePath },
    modulePath: input.adoption.modulePath,
    ...(input.adoption.moduleSecretNames?.length
      ? { moduleSecretNames: input.adoption.moduleSecretNames }
      : {}),
    ...(input.moduleSecretGeneration
      ? { moduleSecretGeneration: input.moduleSecretGeneration }
      : {}),
    internal: {
      reason: "per_install_overrides",
      sourceSnapshotId: input.adoption.sourceSnapshotId,
      repositoryInstallUxDigest: input.adoption.digest,
      reAdoption: input.receipt,
    },
    variablePresentation: input.adoption.variablePresentation,
    installExperience: input.adoption.installExperience,
    variableMapping: input.adoption.variableMapping,
    ...(input.adoption.installContextVariableMapping
      ? { installContextVariableMapping: input.adoption.installContextVariableMapping }
      : {}),
    interfaceBlueprints: input.adoption.interfaceBlueprints,
    ...(input.adoption.requiredInterfaces
      ? { requiredInterfaces: input.adoption.requiredInterfaces }
      : {}),
    ...(input.adoption.runtimeBindingMaterialization !== undefined
      ? {
          runtimeBindingMaterialization:
            input.adoption.runtimeBindingMaterialization,
        }
      : {}),
    outputAllowlist: input.adoption.outputAllowlist,
    ...(input.adoption.sourceBuild
      ? { sourceBuild: input.adoption.sourceBuild }
      : {}),
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/** Value-free scope check shared by the reviewed mutation and input context. */
export function compatibleReAdoptionSecretProfile(input: {
  readonly currentConfig: InstallConfig;
  readonly source: Source;
  readonly modulePath: string;
  readonly moduleSecretNames: readonly string[] | undefined;
}): boolean {
  const currentNames = input.currentConfig.moduleSecretNames;
  const targetNames = input.moduleSecretNames;
  if (targetNames === undefined) return currentNames === undefined &&
    input.currentConfig.moduleSecretGeneration === undefined;
  if (!targetNames.length ||
    (input.currentConfig.modulePath ?? ".") !== input.modulePath ||
    (input.currentConfig.sourceSelector !== undefined &&
      (input.currentConfig.sourceSelector.path !== input.source.defaultPath ||
        normalizeInstallConfigSourceUrl(input.currentConfig.sourceSelector.url) !==
          normalizeInstallConfigSourceUrl(input.source.url)))) return false;
  if (currentNames !== undefined &&
    (currentNames.length !== targetNames.length || !currentNames.length)) return false;
  const ordinaryKeys = [
    ...Object.keys(input.currentConfig.variableMapping),
    ...Object.keys(input.currentConfig.installContextVariableMapping ?? {}),
  ];
  for (let index = 0; index < targetNames.length; index += 1) {
    const name = targetNames[index];
    if (!name || (index > 0 && targetNames[index - 1]! >= name) ||
      (currentNames !== undefined && currentNames[index] !== name) ||
      ordinaryKeys.some((key) => key === name || key.startsWith(`${name}.`))) return false;
  }
  return currentNames !== undefined ||
    input.currentConfig.moduleSecretGeneration === undefined;
}

/**
 * Builds the exact insert-only InstallConfig successor and seals all of its
 * immutable material, including the value-free authority receipt. The caller
 * owns only persistence/replay; neither route may hand-assemble a weaker row.
 */
export async function buildSealedReAdoptionTarget(input: {
  readonly id: string;
  readonly baseConfig: InstallConfig;
  readonly adoption: Extract<
    Awaited<ReturnType<typeof adoptRepoOwnedInstallConfig>>,
    { readonly status: "accepted" }
  >;
  readonly sourceUrl: string;
  readonly sourcePath: string;
  readonly capsuleName: string;
  readonly workspaceId: string;
  readonly moduleSecretGeneration?: string;
  readonly receiptCore: Omit<ReAdoptionReceipt, "derivedTargetDigest">;
  readonly now: string;
}): Promise<InstallConfig> {
  const provisional = derivedTarget({
    ...input,
    receipt: {
      ...input.receiptCore,
      derivedTargetDigest: EMPTY_DERIVED_TARGET_DIGEST,
    },
  });
  const {
    reAdoption: _provisionalReceipt,
    ...provisionalInternal
  } = provisional.internal!;
  return await sealInstallConfigSuccessor({
    target: {
      ...provisional,
      internal: provisionalInternal,
    },
    receiptCore: input.receiptCore,
  });
}

async function rebindResponse(input: {
  readonly operations: ControlPlaneOperations;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  readonly capsule: Capsule;
  readonly targetInstallConfigId: string;
  readonly target: InstallConfig;
  readonly actorSubject: string;
  readonly requestDigest: string;
  readonly reason: string;
  readonly moduleSecretValues?: Readonly<Record<string, string>>;
  readonly expected: ReAdoptionCasExpected;
}): Promise<Response> {
  const sourceSnapshotId = input.target.internal?.reAdoption?.sourceSnapshotId;
  if (!sourceSnapshotId) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "The immutable re-adoption target has no SourceSnapshot authority.",
    );
  }
  const result = await input.operations.capsules.rebindInstallConfig({
    capsuleId: input.capsule.id,
    targetInstallConfigId: input.targetInstallConfigId,
    ...(input.expectedWorkspaceManagementAuthority
      ? { expectedWorkspaceManagementAuthority: input.expectedWorkspaceManagementAuthority }
      : {}),
    expected: input.expected,
    actorSubject: input.actorSubject,
    reason: input.reason,
    requestDigest: input.requestDigest,
    ...(input.moduleSecretValues
      ? { moduleSecretValues: input.moduleSecretValues }
      : {}),
  });
  return json({
    capsule: publicCapsule(result.capsule),
    installConfigReAdoption: {
      replayed: result.replayed,
      previousInstallConfigId: input.expected.installConfigId,
      previousInstallConfigDigest: input.expected.installConfigDigest,
      targetInstallConfigId: input.target.id,
      targetInstallConfigDigest: result.targetInstallConfigDigest,
      sourceSnapshotId,
    },
  } satisfies CapsuleInstallConfigReAdoptionResponse);
}

async function existingTarget(
  operations: ControlPlaneOperations,
  id: string,
): Promise<ReAdoptionReceipt | undefined> {
  try {
    const target = await operations.capsules.getInstallConfig(id);
    return target.internal?.reAdoption;
  } catch (error) {
    if (error instanceof OpenTofuControllerError && error.code === "not_found") {
      return undefined;
    }
    throw error;
  }
}

/** Require a physical app owner; Workspace fallback cannot authorize re-entry. */
export async function activeReAdoptionOwner(
  operations: ControlPlaneOperations,
  capsuleId: string,
  actorSubject: string,
): Promise<CapsuleOwnership | undefined> {
  const store = operations.appOwnership;
  if (!store) return undefined;
  const fence = store.readOwnershipFence
    ? await store.readOwnershipFence(capsuleId)
    : { schemaAvailable: true, ownership: await store.getOwnership(capsuleId) };
  const owner = fence.schemaAvailable ? fence.ownership : undefined;
  return owner?.capsuleId === capsuleId &&
      owner.ownerAccountId === actorSubject &&
      owner.managementState === "active"
    ? owner
    : undefined;
}

function ownerOnly(request: Request): Response {
  return errorJson("app_owner_only", "Only the current app owner can change protected settings.", 403, request);
}

export type ReAdoptionBaseInstallConfigResolution =
  | {
      readonly ok: true;
      readonly baseConfig: InstallConfig;
      readonly modulePath: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export async function resolveReAdoptionBaseInstallConfig(input: {
  readonly operations: ControlPlaneOperations;
  readonly source: Source;
  readonly sourceSnapshot: SourceSnapshot;
  readonly baseInstallConfigId: string | undefined;
}): Promise<ReAdoptionBaseInstallConfigResolution> {
  const configId = input.baseInstallConfigId ?? DEFAULT_CAPSULE_INSTALL_CONFIG_ID;
  let baseConfig: InstallConfig;
  try {
    baseConfig = await input.operations.capsules.getInstallConfig(configId);
  } catch (error) {
    if (
      !(error instanceof OpenTofuControllerError) ||
      error.code !== "not_found"
    ) {
      throw error;
    }
    return {
      ok: false,
      message:
        input.baseInstallConfigId === undefined
          ? "The generic host InstallConfig is unavailable."
          : "The requested generic host InstallConfig is unavailable.",
    };
  }
  // Explicit base configs are an operator choice only when they are genuinely
  // generic shared policy. Source-URL/Store rows (including legacy profile
  // rows) are rejected before any provider or policy fields are read.
  if (
    baseConfig.workspaceId !== undefined ||
    baseConfig.internal !== undefined ||
    baseConfig.sourceSelector !== undefined ||
    baseConfig.store !== undefined ||
    baseConfig.moduleSecretNames !== undefined
  ) {
    return {
      ok: false,
      message:
        "The requested InstallConfig is not a generic host policy configuration.",
    };
  }
  const moduleSelection = resolveRepoOwnedInstallModulePath({
    sourceSnapshot: input.sourceSnapshot,
  });
  // Re-adoption must never recover a module from Source.defaultPath or any
  // legacy InstallConfig/manifest key. A missing, malformed, stale, or
  // ambiguous source-sync index is a hard fail-closed condition.
  if (!moduleSelection.ok) {
    return {
      ok: false,
      message: moduleSelection.diagnostic.message,
    };
  }
  return {
    ok: true,
    baseConfig,
    modulePath: moduleSelection.modulePath,
  };
}

export async function capsuleInstallConfigReAdoptionAuthoritySnapshot(
  operations: ControlPlaneOperations,
  capsuleId: string,
): Promise<ReAdoptionAuthoritySnapshot> {
  const capsule = await operations.capsules.getCapsule(capsuleId);
  const installConfig = await operations.capsules.getInstallConfig(
    capsule.installConfigId,
  );
  const [
    installConfigDigest,
    executionAuthorityEpoch,
    committedPostApplyRecovery,
    providerBindingSet,
  ] = await Promise.all([
    stableJsonDigest(installConfig),
    operations.capsules.getCapsuleExecutionAuthorityEpoch(capsule.id),
    operations.capsules.getInstallConfigReAdoptionRecoveryProof?.(capsule.id) ??
      Promise.resolve(undefined),
    (
      operations.capsules.getProviderBindingSetByCapsule as
        | ((capsuleId: string, environment: string) =>
          Promise<ProviderBindingSet | undefined>)
        | undefined
    )?.(capsule.id, capsule.environment) ?? Promise.resolve(undefined),
  ]);
  const currentProviderBindingSetAuthorityDigest =
    await providerBindingSetAuthorityDigest(providerBindingSet);
  const authorityGuard = await stableJsonDigest({
    contract: "takosumi.capsule-install-config-re-adoption-guard/v2",
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    installConfigId: capsule.installConfigId,
    installConfigDigest,
    status: capsule.status,
    currentStateGeneration: capsule.currentStateGeneration,
    currentStateVersionId: capsule.currentStateVersionId ?? null,
    executionAuthorityEpoch,
    providerBindingSetAuthorityDigest:
      currentProviderBindingSetAuthorityDigest,
    committedPostApplyRecovery: committedPostApplyRecovery ?? null,
  });
  return {
    capsule,
    installConfig,
    installConfigDigest,
    executionAuthorityEpoch,
    providerBindingSetAuthorityDigest:
      currentProviderBindingSetAuthorityDigest,
    ...(committedPostApplyRecovery
      ? { committedPostApplyRecovery }
      : {}),
    authorityGuard,
  };
}

export { reAdoptionTargetInstallConfigId };

export function readPendingRepositoryReAdoptionReceipt(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  config: InstallConfig,
) {
  return operations.readPendingRepositoryReAdoptionReceipt
    ? operations.readPendingRepositoryReAdoptionReceipt(capsule, config)
    : pendingRepositoryReAdoptionReceipt(capsule, config);
}

/** The exact source of a repository re-adoption that still awaits its Apply. */
export async function readPendingRepositoryReAdoption(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  config: InstallConfig,
  source: Source,
  executionEpoch?: number,
): Promise<SourceSnapshot | undefined> {
  const receipt = await readPendingRepositoryReAdoptionReceipt(operations, capsule, config);
  if (!receipt) return undefined;

  const epoch = executionEpoch ?? await operations.capsules.getCapsuleExecutionAuthorityEpoch(capsule.id);
  const snapshot = await operations.getSourceSnapshot(receipt.sourceSnapshotId).catch((error: unknown) => {
    if (error instanceof OpenTofuControllerError && error.code === "not_found") return undefined;
    throw error;
  });
  if (!snapshot || config.workspaceId !== capsule.workspaceId ||
    receipt.previousExecutionAuthorityEpoch + 1 !== epoch || !await hasValidDerivedTargetSeal(config) ||
    capsule.status === "uninstalled" || capsule.status === "disabled" || capsule.status === "destroyed" ||
    config.internal?.sourceSnapshotId !== receipt.sourceSnapshotId ||
    source.id !== capsule.sourceId || source.workspaceId !== capsule.workspaceId || source.status !== "active" ||
    snapshot.id !== receipt.sourceSnapshotId || snapshot.origin !== "git" ||
    snapshot.workspaceId !== capsule.workspaceId || snapshot.sourceId !== source.id ||
    normalizeInstallConfigSourceUrl(snapshot.url) !== normalizeInstallConfigSourceUrl(source.url)) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "The saved repository settings no longer match the app's source and state.",
      { reason: "re_adoption_target_changed" },
    );
  }
  return snapshot;
}

function staleReviewedContext(ctx: ControlDispatchContext): Response {
  return errorJson("failed_precondition", "Read the current app and its reviewed version again.",
    409, ctx.request, {}, { reason: "re_adoption_input_context_stale" });
}

function parseRequest(
  value: Readonly<Record<string, unknown>>,
): CreateCapsuleInstallConfigReAdoptionRequest | undefined {
  const allowed = new Set([
    "baseInstallConfigId",
    "sourceSnapshotId",
    "reason",
    "reviewedUserVariables",
    "moduleSecretValues",
    "target",
    "revisionPlanId",
    "expected",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return undefined;
  if (!isPlainJsonObject(value.expected)) return undefined;
  const expected = value.expected;
  const expectedAllowed = new Set(["authorityGuard"]);
  if (Object.keys(expected).some((key) => !expectedAllowed.has(key))) {
    return undefined;
  }
  const baseInstallConfigId =
    value.baseInstallConfigId === undefined
      ? undefined
      : exactString(value.baseInstallConfigId);
  if (
    value.baseInstallConfigId !== undefined &&
    baseInstallConfigId === undefined
  ) {
    return undefined;
  }
  const revisionPlanId = exactString(value.revisionPlanId);
  if ((value.target !== undefined && value.target !== "current") ||
    (value.revisionPlanId !== undefined && (!revisionPlanId || revisionPlanId.length > 256 ||
      value.target !== undefined))) return undefined;
  const sourceSnapshotId = exactString(value.sourceSnapshotId);
  const reason = exactString(value.reason);
  const reviewedUserVariables = value.reviewedUserVariables === undefined
    ? undefined
    : reviewedUserVariablesRecord(value.reviewedUserVariables);
  const moduleSecretValues = value.moduleSecretValues === undefined
    ? undefined
    : moduleSecretValuesRecord(value.moduleSecretValues);
  const authorityGuard = exactString(expected.authorityGuard);
  if (
    (value.reviewedUserVariables !== undefined &&
      reviewedUserVariables === undefined) ||
    (value.moduleSecretValues !== undefined && moduleSecretValues === undefined) ||
    !sourceSnapshotId ||
    !reason ||
    new TextEncoder().encode(reason).byteLength > MAX_REASON_BYTES ||
    /[\u0000-\u001f\u007f]/u.test(reason) ||
    containsSecretLikeString(reason) ||
    !authorityGuard ||
    !DIGEST.test(authorityGuard)
  ) {
    return undefined;
  }
  return {
    ...(baseInstallConfigId ? { baseInstallConfigId } : {}),
    sourceSnapshotId,
    reason,
    ...(value.target === "current" ? { target: "current" as const } : {}),
    ...(revisionPlanId ? { revisionPlanId } : {}),
    ...(reviewedUserVariables ? { reviewedUserVariables } : {}),
    ...(moduleSecretValues ? { moduleSecretValues } : {}),
    expected: {
      authorityGuard,
    },
  };
}

/** Bound transient values without interpreting or formatting any of them. */
function moduleSecretValuesRecord(
  value: unknown,
): Readonly<Record<string, string>> | undefined {
  if (!isPlainJsonObject(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length < 1 || entries.length > 64) return undefined;
  let totalBytes = 0;
  for (const [name, secret] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) || name.length > 128 ||
      typeof secret !== "string" || secret.length < 8) return undefined;
    const bytes = UTF8_ENCODER.encode(secret).byteLength;
    if (bytes > MAX_MODULE_SECRET_VALUE_BYTES) return undefined;
    totalBytes += bytes;
    if (totalBytes > MAX_MODULE_SECRET_TOTAL_BYTES) return undefined;
  }
  return Object.fromEntries(entries) as Readonly<Record<string, string>>;
}

function jsonRecord(
  value: unknown,
): Readonly<Record<string, JsonValue>> | undefined {
  try {
    const roundTrip = JSON.parse(JSON.stringify(value)) as unknown;
    return isPlainJsonObject(roundTrip)
      ? (roundTrip as Readonly<Record<string, JsonValue>>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Validate caller-owned JSON iteratively before it can enter a request digest.
 * Top-level keys are manifest variable names; nested keys are user JSON and
 * therefore participate in the ordinary secret-key vocabulary.
 */
export function reviewedUserVariablesRecord(
  value: unknown,
): Readonly<Record<string, JsonValue>> | undefined {
  if (!isPlainJsonObject(value)) return undefined;
  const pending: {
    readonly value: unknown;
    readonly depth: number;
    readonly inspectObjectKeys: boolean;
  }[] = [{ value, depth: 0, inspectObjectKeys: false }];
  let discoveredNodes = 1;

  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.depth > MAX_REVIEWED_USER_VARIABLE_JSON_DEPTH) {
      return undefined;
    }
    if (current.value === null || typeof current.value === "boolean") {
      continue;
    }
    if (typeof current.value === "number") {
      if (!Number.isFinite(current.value)) return undefined;
      continue;
    }
    if (typeof current.value === "string") {
      if (
        UTF8_ENCODER.encode(current.value).byteLength >
          MAX_REVIEWED_USER_VARIABLE_JSON_STRING_BYTES ||
        containsSecretLikeString(current.value)
      ) {
        return undefined;
      }
      continue;
    }
    if (!current.value || typeof current.value !== "object") return undefined;

    if (Array.isArray(current.value)) {
      if (
        discoveredNodes + current.value.length >
          MAX_REVIEWED_USER_VARIABLE_JSON_NODES
      ) {
        return undefined;
      }
      discoveredNodes += current.value.length;
      for (let index = current.value.length - 1; index >= 0; index -= 1) {
        pending.push({
          value: current.value[index],
          depth: current.depth + 1,
          inspectObjectKeys: true,
        });
      }
      continue;
    }
    if (!isPlainJsonObject(current.value)) return undefined;
    const entries = Object.entries(current.value);
    if (
      discoveredNodes + entries.length >
        MAX_REVIEWED_USER_VARIABLE_JSON_NODES
    ) {
      return undefined;
    }
    discoveredNodes += entries.length;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [key, child] = entries[index]!;
      if (
        UTF8_ENCODER.encode(key).byteLength >
          MAX_REVIEWED_USER_VARIABLE_JSON_KEY_BYTES ||
        (current.inspectObjectKeys && isSecretKey(key))
      ) {
        return undefined;
      }
      pending.push({
        value: child,
        depth: current.depth + 1,
        inspectObjectKeys: true,
      });
    }
  }
  return value as Readonly<Record<string, JsonValue>>;
}

/**
 * An explicit request replaces every required non-secret user input plus the
 * exact selected optional set declared by the pinned repository module.
 * Optional omission therefore clears a prior mapping. The omitted-field
 * legacy path instead removes only values explicitly declared as non-user-
 * owned; undeclared current values remain so the compiler still rejects them.
 * In both paths Capsule/workspace names, module defaults, and host-materialized
 * values are compiled again from current authority.
 */
type ReAdoptionReviewedUserVariablesResult =
  | {
      readonly ok: true;
      readonly values: Readonly<Record<string, JsonValue>>;
    }
  | { readonly ok: false; readonly message: string };

function reAdoptionReviewedUserVariables(input: {
  readonly document: RepositoryManifestDocument | undefined;
  readonly modulePath: string;
  readonly values: Readonly<Record<string, JsonValue>>;
  readonly requested: Readonly<Record<string, JsonValue>> | undefined;
  readonly baseValues: Readonly<Record<string, unknown>>;
}): ReAdoptionReviewedUserVariablesResult {
  const modulePath = input.modulePath === "" ? "." : input.modulePath;
  const modules = input.document?.install.modules;
  if (!modules || !Object.prototype.hasOwnProperty.call(modules, modulePath)) {
    return input.requested === undefined
      ? { ok: true, values: input.values }
      : {
          ok: false,
          message:
            "The selected repository module does not declare a reviewable user-variable set.",
        };
  }
  const module = modules[modulePath];
  if (!module) {
    return input.requested === undefined
      ? { ok: true, values: input.values }
      : {
          ok: false,
          message:
            "The selected repository module does not declare a reviewable user-variable set.",
        };
  }
  const inputOwnershipByName = new Map(
    module.inputs.map(
      (declaration) => [declaration.name, declaration] as const,
    ),
  );
  if (input.requested !== undefined) {
    for (const declaration of module.inputs) {
      if (
        declaration.source.kind === "user" &&
        Object.prototype.hasOwnProperty.call(
          input.baseValues,
          declaration.name,
        )
      ) {
        return {
          ok: false,
          message:
            `The generic host policy mapping collides with the user input ${boundedVariableName(declaration.name)}.`,
        };
      }
    }
    for (const name of Object.keys(input.requested)) {
      const declaration = inputOwnershipByName.get(name);
      if (
        !declaration ||
        declaration.source.kind !== "user" ||
        declaration.secret === true
      ) {
        return {
          ok: false,
          message:
            `The reviewed value ${boundedVariableName(name)} is not a declared non-secret user input.`,
        };
      }
    }
    for (const declaration of module.inputs) {
      if (
        declaration.source.kind !== "user" ||
        declaration.secret === true ||
        declaration.required !== true ||
        Object.prototype.hasOwnProperty.call(
          input.requested,
          declaration.name,
        )
      ) {
        continue;
      }
      return {
        ok: false,
        message:
          `The complete reviewed user-variable set is missing ${boundedVariableName(declaration.name)}.`,
      };
    }
    return { ok: true, values: input.requested };
  }
  return {
    ok: true,
    values: Object.fromEntries(
      Object.entries(input.values).filter(([name]) => {
        const declaration = inputOwnershipByName.get(name);
        // Preserve undeclared values so the compiler can reject them. Only a
        // manifest declaration that explicitly assigns a non-user source is
        // re-derived during re-adoption.
        return declaration === undefined || declaration.source.kind === "user";
      }),
    ),
  };
}

function boundedVariableName(value: string): string {
  return JSON.stringify(
    value.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 96),
  );
}

function repositoryManifestModulePath(
  snapshot: SourceSnapshot,
  modulePath: string,
): string | undefined {
  const parsedScopePath = modulePathValue(snapshot.path);
  const scopePath = parsedScopePath === "" ? "." : parsedScopePath;
  if (!scopePath) return undefined;
  if (scopePath === ".") return modulePath;
  return modulePath === "." ? scopePath : `${scopePath}/${modulePath}`;
}

function exactString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() === value && value !== ""
    ? value
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : exactString(value);
}

function idempotencyConflict(request: Request): Response {
  return errorJson(
    "idempotency_conflict",
    "The Idempotency-Key is already bound to another InstallConfig re-adoption request.",
    409,
    request,
  );
}

export function nextInstallConfigAuthorityTimestamp(
  authorities: readonly (string | number)[],
): string {
  const millis = authorities.map((authority) =>
    typeof authority === "number" ? authority : Date.parse(authority),
  );
  if (
    millis.length === 0 ||
    millis.some(
      (value) =>
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        value >= 8_640_000_000_000_000,
    )
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "InstallConfig re-adoption authority timestamp is invalid.",
    );
  }
  return new Date(Math.max(...millis) + 1).toISOString();
}
