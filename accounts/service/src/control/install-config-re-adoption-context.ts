/** Read-only, Capsule-authorized user-input context for one existing revision. */
import type {
  CapsuleInstallConfigReAdoptionInputContext,
  CapsuleReAdoptionCurrentUserValue,
  CapsuleReAdoptionInputVariable,
} from "takosumi-contract";
import { normalizeInstallConfigSourceUrl, type Capsule, type InstallConfig } from "takosumi-contract/install-configs";
import type { SourceSnapshot } from "takosumi-contract/sources";
import { capsuleScopeRef, normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import { isSecretKey, REDACTED_VALUE } from "takosumi-contract/redaction";
import { compileRepositoryInstallUx } from "../../../../core/domains/capsules/repository_install_ux_compiler.ts";
import { redactedInstallConfigVariableMapping } from "../../../../core/domains/capsules/public_install_config.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import type { StoredGitInstallPlan } from "../../../../core/domains/install-plans/store.ts";
import { errorJson, json, methodNotAllowed } from "../http-helpers.ts";
import type { ControlDispatchContext } from "./shared.ts";
import {
  requireAppAccess,
  requireOwnerForDelegateCodeChange,
} from "./app-authorization.ts";
import {
  activeReAdoptionOwner,
  capsuleInstallConfigReAdoptionAuthoritySnapshot,
  compatibleReAdoptionSecretProfile,
  currentProtectedTargetEvidence,
  matchesCurrentRevision,
  resolveReAdoptionBaseInstallConfig,
  reviewedUserVariablesRecord,
} from "./install-config-re-adoptions.ts";
import { declaredRepositoryManifestModulePath, remapRepositoryManifestModule } from "./repo-owned-install-config.ts";
import { sameGitName } from "./git-source-identity.ts";

export async function handleCapsuleReAdoptionInputContext(
  ctx: ControlDispatchContext,
  authorizedCapsule: Capsule,
  method: string,
): Promise<Response> {
  if (method !== "GET") return methodNotAllowed("GET");
  const params = new URL(ctx.request.url).searchParams;
  const revisions = params.getAll("revisionPlanId");
  const targets = params.getAll("target");
  const currentTarget = targets.length === 1 && targets[0] === "current";
  const revisionPlanId = revisions[0];
  if (currentTarget
    ? revisions.length !== 0 || [...params.keys()].some((key) => key !== "target")
    : targets.length !== 0 || revisions.length !== 1 || !revisionPlanId ||
      revisionPlanId.trim() !== revisionPlanId || revisionPlanId.length > 256 ||
      [...params.keys()].some((key) => key !== "revisionPlanId")) {
    return errorJson("invalid_request", "One exact revisionPlanId or target=current is required.", 400, ctx.request);
  }
  const authority = await capsuleInstallConfigReAdoptionAuthoritySnapshot(ctx.operations, authorizedCapsule.id);
  const capsule = authority.capsule;
  if (capsule.workspaceId !== authorizedCapsule.workspaceId || capsule.sourceId !== authorizedCapsule.sourceId) {
    return refused(ctx, "re_adoption_input_context_stale");
  }
  const plan = currentTarget ? undefined : await ctx.operations.gitInstallPlans.get(revisionPlanId!);
  if (!currentTarget && (!plan || !matchesCurrentRevision(plan, capsule, authority.installConfigDigest))) {
    return refused(ctx, "re_adoption_input_context_target_mismatch");
  }
  if (currentTarget &&
    !await activeReAdoptionOwner(ctx.operations, capsule.id, ctx.session.subject)) {
    return errorJson("app_owner_only", "Only the current app owner can change protected settings.", 403, ctx.request);
  }
  const currentEvidence = currentTarget
    ? await currentProtectedTargetEvidence(ctx, capsule, authority.installConfig)
    : undefined;
  if (currentTarget && !currentEvidence) {
    return refused(ctx, "re_adoption_input_context_target_mismatch");
  }
  const source = (await ctx.operations.getSource(capsule.sourceId)).source;
  const selectedSnapshotId = currentTarget
    ? currentEvidence?.sourceSnapshotId
    : plan!.sourceSnapshotId;
  if (!selectedSnapshotId) return refused(ctx, "re_adoption_input_context_target_mismatch");
  const snapshot = await ctx.operations.getSourceSnapshot(selectedSnapshotId);
  if (source.id !== capsule.sourceId || source.workspaceId !== capsule.workspaceId || source.status !== "active" ||
    snapshot.id !== selectedSnapshotId || snapshot.sourceId !== source.id || snapshot.workspaceId !== capsule.workspaceId ||
    snapshot.origin !== "git" || normalizeInstallConfigSourceUrl(snapshot.url) !== normalizeInstallConfigSourceUrl(source.url) ||
    (currentTarget
      ? source.ownerCapsuleId !== capsule.id || snapshot.path !== source.defaultPath ||
        !sameGitName(snapshot.ref, source.defaultRef) ||
        snapshot.repositoryManifest?.status !== "present" ||
        authority.installConfig.internal?.repositoryInstallUxDigest !== snapshot.repositoryManifest.digest ||
        normalizeInstallConfigSourceUrl(currentEvidence!.gitUrl) !== normalizeInstallConfigSourceUrl(source.url) ||
        currentEvidence!.resolvedCommit !== snapshot.resolvedCommit ||
        (authority.installConfig.sourceSelector !== undefined &&
          (normalizeInstallConfigSourceUrl(authority.installConfig.sourceSelector.url) !== normalizeInstallConfigSourceUrl(source.url) ||
            authority.installConfig.sourceSelector.path !== source.defaultPath))
      : normalizeInstallConfigSourceUrl(plan!.source.url) !== normalizeInstallConfigSourceUrl(source.url) ||
        snapshot.path !== plan!.source.path || !sameGitName(snapshot.ref, plan!.revision!.targetRef)) ||
    !/^[0-9a-f]{40}$/iu.test(snapshot.resolvedCommit)) {
    return refused(ctx, "re_adoption_input_context_target_mismatch");
  }
  const resolved = await resolveReAdoptionBaseInstallConfig({ operations: ctx.operations, source, sourceSnapshot: snapshot, baseInstallConfigId: undefined });
  if (!resolved.ok || (currentTarget
    ? resolved.modulePath !== (authority.installConfig.modulePath ?? ".")
    : resolved.modulePath !== plan!.installModulePath)) {
    return refused(ctx, "re_adoption_input_context_module_unavailable");
  }
  const manifestPath = declaredRepositoryManifestModulePath(snapshot, resolved.modulePath);
  if (!manifestPath || snapshot.repositoryManifest?.status !== "present" ||
    (!currentTarget && !plan!.compatibilityReportId)) {
    return refused(ctx, "re_adoption_input_context_metadata_unavailable");
  }
  const report = currentTarget
    ? (await ctx.operations.getCompatibilityReport(currentEvidence!.compatibilityReportId)).report
    : (await ctx.operations.getCompatibilityReport(plan!.compatibilityReportId!)).report;
  if (!report || (currentTarget
    ? report.id !== currentEvidence!.compatibilityReportId
    : report.id !== plan!.compatibilityReportId) ||
    report.sourceId !== source.id || report.sourceSnapshotId !== snapshot.id ||
    (report.capsuleId !== undefined && report.capsuleId !== capsule.id) ||
    normalizeCompatibilityReportModulePath(report.modulePath) !== resolved.modulePath || report.level !== "ready") {
    return refused(ctx, "re_adoption_input_context_metadata_unavailable");
  }
  // This existing compiler is pure. In particular, do not call the adoption
  // wrapper: that wrapper may scan and write a preview InstallConfig.
  const compiled = compileRepositoryInstallUx({
    document: remapRepositoryManifestModule(snapshot.repositoryManifest.document, manifestPath, resolved.modulePath),
    sourceSnapshotId: snapshot.id,
    modulePath: resolved.modulePath,
    compatibilityReport: report,
    capsuleName: capsule.name,
    workspaceId: capsuleScopeRef(capsule),
    requireReviewedValues: false,
    policy: {
      ...resolved.baseConfig.policy.repositoryInstallUx,
      allowedInterfacePermissions: resolved.baseConfig.policy.repositoryInstallUx?.allowedInterfacePermissions ?? [],
    },
  });
  if (!compiled.ok) return refused(ctx, "re_adoption_input_context_metadata_unavailable");
  const module = snapshot.repositoryManifest.document.install.modules[manifestPath]!;
  const currentSnapshot = currentTarget
    ? snapshot
    : await currentConfigurationSnapshot(ctx, capsule, authority.installConfig);
  const variables: CapsuleReAdoptionInputVariable[] = [];
  let blockedReason: CapsuleInstallConfigReAdoptionInputContext["blockedReason"];
  const compatibleSecretProfile = compatibleReAdoptionSecretProfile({
    currentConfig: authority.installConfig,
    source,
    modulePath: resolved.modulePath,
    moduleSecretNames: compiled.compiled.moduleSecretNames,
  });
  const secretNames = compiled.compiled.moduleSecretNames;
  const owner = secretNames?.length
    ? await activeReAdoptionOwner(ctx.operations, capsule.id, ctx.session.subject)
    : undefined;
  const secretDeclarations = secretNames?.map((name) =>
    module.inputs.find((entry) => entry.name === name &&
      entry.source.kind === "user" && entry.required === true && entry.secret === true)
  );
  const moduleSecretInputs = secretNames?.length && compatibleSecretProfile && owner &&
      source.ownerCapsuleId === capsule.id &&
      secretDeclarations?.every((entry) => entry !== undefined)
    ? secretDeclarations.map((entry) => ({
        name: entry!.name,
        label: entry!.label,
        ...(entry!.helper ? { description: entry!.helper } : {}),
      }))
    : undefined;
  const moduleSecretInputRequired = moduleSecretInputs === undefined
    ? undefined
    : authority.installConfig.moduleSecretNames === undefined ||
      await ctx.operations.capsules.canReuseModuleSecretForOwner?.(capsule.id, owner!.ownerAccountId) !== true;
  if (!compatibleSecretProfile ||
    ((secretNames?.length || authority.installConfig.moduleSecretNames?.length) &&
      moduleSecretInputs === undefined)) blockedReason = "secret_inputs";
  for (const declaration of module.inputs) {
    if (declaration.source.kind !== "user") continue;
    const presentation = compiled.compiled.variablePresentation.find((entry) => entry.name === declaration.name);
    if (declaration.secret === true) {
      if (moduleSecretInputs?.some((entry) => entry.name === declaration.name)) continue;
      // An omitted, optional input can stay at its module default. It must
      // never become an editable field or silently replace an existing value.
      const hcl = report.rootModuleVariableDeclarations?.find((field) => field.name === declaration.name);
      const remainsOmitted = declaration.required !== true &&
        hcl?.hasDefault === true && hcl.sensitive === true &&
        !authority.installConfig.moduleSecretNames?.includes(declaration.name) &&
        ![authority.installConfig.variableMapping, authority.installConfig.installContextVariableMapping,
          resolved.baseConfig.variableMapping, resolved.baseConfig.installContextVariableMapping]
          .some((mapping) => Object.keys(mapping ?? {}).some((key) =>
            key === declaration.name || key.startsWith(`${declaration.name}.`)));
      if (!remainsOmitted) blockedReason = "secret_inputs";
      continue;
    }
    if (presentation?.secret === true || isSecretKey(declaration.name)) {
      blockedReason = "secret_inputs";
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(resolved.baseConfig.variableMapping, declaration.name)) {
      blockedReason ??= "host_policy_conflict";
      continue;
    }
    if (!presentation?.type || !["string", "number", "boolean", "json"].includes(presentation.type)) {
      blockedReason ??= "unsupported_inputs";
      continue;
    }
    variables.push({
      name: declaration.name, type: presentation.type,
      required: presentation.required === true, sensitive: false, userEditable: true,
      label: presentation.label,
      ...(presentation.helper ? { description: presentation.helper } : {}),
      ...(presentation.placeholder ? { placeholder: presentation.placeholder } : {}),
      ...(presentation.format &&
          !(presentation.format === "secret_revision" && declaration.role !== undefined)
        ? { format: presentation.format }
        : {}),
      ...(presentation.advanced !== undefined ? { advanced: presentation.advanced } : {}),
      currentValue: currentUserValue(authority.installConfig, currentSnapshot, resolved.modulePath, declaration.name, presentation.type),
    });
  }
  const [current, finalPlan] = await Promise.all([
    capsuleInstallConfigReAdoptionAuthoritySnapshot(ctx.operations, capsule.id),
    currentTarget ? Promise.resolve(undefined) : ctx.operations.gitInstallPlans.get(revisionPlanId!),
  ]);
  const finalEvidence = currentTarget
    ? await currentProtectedTargetEvidence(ctx, current.capsule, current.installConfig)
    : undefined;
  if (current.authorityGuard !== authority.authorityGuard ||
    (currentTarget
      ? !finalEvidence || JSON.stringify(finalEvidence) !== JSON.stringify(currentEvidence)
      : !finalPlan || revisionTargetIdentity(finalPlan) !== revisionTargetIdentity(plan!))) {
    return refused(ctx, "re_adoption_input_context_stale");
  }
  const liveAccess = await requireAppAccess({
    operations: ctx.operations,
    store: ctx.store,
    session: ctx.session,
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    capsule,
    action: "change_settings",
    ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
    ...(ctx.diagnostics ? { diagnostics: ctx.diagnostics } : {}),
  });
  if (!liveAccess.ok) return liveAccess.response;
  const liveOwnerFence = await requireOwnerForDelegateCodeChange({
    operations: ctx.operations,
    store: ctx.store,
    session: ctx.session,
    workspaceId: capsule.workspaceId,
    capsuleIds: [capsule.id],
    ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
    ...(ctx.diagnostics ? { diagnostics: ctx.diagnostics } : {}),
  });
  if (!liveOwnerFence.ok) return liveOwnerFence.response;
  if ((currentTarget || moduleSecretInputs !== undefined) &&
    !await activeReAdoptionOwner(ctx.operations, capsule.id, ctx.session.subject)) {
    return refused(ctx, "re_adoption_input_context_stale");
  }
  const context: CapsuleInstallConfigReAdoptionInputContext = {
    capsuleId: capsule.id,
    ...(currentTarget ? { target: "current" as const } : { revisionPlanId: plan!.id }),
    sourceId: source.id,
    sourceSnapshotId: snapshot.id, targetRef: currentTarget ? snapshot.ref : plan!.revision!.targetRef,
    resolvedCommit: snapshot.resolvedCommit, modulePath: resolved.modulePath,
    currentInstallConfigId: capsule.installConfigId,
    currentStateGeneration: capsule.currentStateGeneration,
    ...(capsule.currentStateVersionId ? { currentStateVersionId: capsule.currentStateVersionId } : {}),
    authorityGuard: authority.authorityGuard, baseInstallConfigId: resolved.baseConfig.id,
    variables,
    ...(moduleSecretInputs ? { moduleSecretInputs, moduleSecretInputRequired } : {}),
    ...(blockedReason ? { blockedReason } : {}),
  };
  const response = json({ installConfigReAdoptionContext: context });
  response.headers.set("cache-control", "no-store");
  return response;
}

export { matchesCurrentRevision };

export function revisionTargetIdentity(plan: StoredGitInstallPlan): string {
  return JSON.stringify([plan.operation, plan.workspaceId, plan.capsuleId, plan.sourceId,
    plan.sourceSnapshotId, plan.installModulePath, plan.compatibilityReportId, plan.installConfigId,
    plan.source, plan.capsule, plan.revision]);
}

async function currentConfigurationSnapshot(
  ctx: ControlDispatchContext, capsule: Capsule, config: InstallConfig,
): Promise<SourceSnapshot | undefined> {
  const id = config.internal?.sourceSnapshotId;
  if (!id) return undefined;
  try {
    const snapshot = await ctx.operations.getSourceSnapshot(id);
    return snapshot.id === id && snapshot.sourceId === capsule.sourceId && snapshot.workspaceId === capsule.workspaceId
      ? snapshot : undefined;
  } catch (error) {
    if (error instanceof OpenTofuControllerError && error.code === "not_found") return undefined;
    throw error;
  }
}

function currentUserValue(
  config: InstallConfig, snapshot: SourceSnapshot | undefined, targetModulePath: string,
  name: string, type: CapsuleReAdoptionInputVariable["type"],
): CapsuleReAdoptionCurrentUserValue {
  const modulePath = normalizeCompatibilityReportModulePath(config.modulePath ?? ".");
  if (!modulePath || modulePath !== targetModulePath || !snapshot) return { status: "unavailable" };
  const manifestPath = declaredRepositoryManifestModulePath(snapshot, modulePath);
  if (!manifestPath || snapshot.repositoryManifest?.status !== "present") return { status: "unavailable" };
  const declarations = snapshot.repositoryManifest.document.install.modules[manifestPath]!.inputs.filter((input) => input.name === name);
  if (declarations.length !== 1 || declarations[0]!.secret === true) return { status: "unavailable" };
  const previous = declarations[0]!;
  const hasMapping = Object.prototype.hasOwnProperty.call(config.variableMapping, name);
  // A released module may expose an old non-secret default as an optional
  // user input. An absent mapping is known to be unset, not a recovered value.
  if (previous.source.kind === "module_default" && !hasMapping &&
    previous.type === type && !Object.hasOwn(config.installContextVariableMapping ?? {}, name)) {
    return { status: "unset" };
  }
  if (previous.source.kind !== "user") return { status: "unavailable" };
  if (!hasMapping) return { status: "unset" };
  const value = config.variableMapping[name];
  // The same bounds and secret-like rejection as the mutation, then the exact
  // existing public projection (including generic write-only/secret priority).
  const accepted = reviewedUserVariablesRecord({ [name]: value });
  if (!accepted || !matchesType(accepted[name], type)) return { status: "unavailable" };
  const selected = { ...config, variableMapping: { [name]: value } };
  const publicValue = redactedInstallConfigVariableMapping(selected)[name];
  const encoded = JSON.stringify(accepted[name]);
  if (encoded.includes(JSON.stringify(REDACTED_VALUE)) || JSON.stringify(publicValue) !== encoded) return { status: "unavailable" };
  return { status: "present", value: accepted[name]! };
}

function matchesType(value: unknown, type: CapsuleReAdoptionInputVariable["type"]): boolean {
  return type === "json" || (type === "number" ? typeof value === "number" && Number.isFinite(value) : typeof value === type);
}

function refused(ctx: ControlDispatchContext, reason: string): Response {
  return errorJson("failed_precondition", "The exact revision input context is unavailable; read the current app and target again.", 409, ctx.request, {}, { reason });
}
