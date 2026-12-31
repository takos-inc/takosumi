/**
 * Control-plane App/Capsule management APIs: configuration plans, re-adoption,
 * auto-update, uninstall/abandonment, backups, interface links, state versions,
 * resource inventory, rollback, sharing, and app connection choices.
 */

import {
  CAPSULE_CURRENT_RESOURCE_INVENTORY_KIND,
  type CapsuleConfigurationPlanRequest,
  type CapsuleConfigurationPlanResponse,
  type CapsuleCurrentResourceInventory as ContractCapsuleCurrentResourceInventory,
  type CapsuleInstallConfigReAdoptionInputContext,
  type CapsuleInstallConfigReAdoptionInputContextResponse,
  type CapsuleInstallConfigReAdoptionResponse,
  type CreateCapsuleInstallConfigReAdoptionRequest,
  type DestroyProviderConnectionReplacement,
  type InterfaceLink,
} from "takosumi-contract";
import { normalizeProviderSourceAddress } from "takosumi-contract/provider-env-rules";
import { randomUuid } from "./random-uuid.ts";
import { parseExecutionReview, type ExecutionReview } from "./execution-review-data.ts";
import {
  controlFetch,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import {
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  ControlApiIndeterminateError,
  extractRunId,
  fetchAllPages,
  isMissingControlRoute,
  isRecord,
  query,
  resetAppOwnershipCache,
  type BackupRecord,
  type Capsule,
  type CapsuleInterfaceMaterializationRetryReceipt,
  type CapsuleUsageSummary,
  type RetryCapsuleInterfaceMaterializationFailureInput,
} from "./control-api-core.ts";
import {
  isMutationOutcomeUnknown,
  submitBoundedControlWrite,
} from "./control-api-write.ts";
import { getCapsule, getCapsuleConfigurationContext, isCapsuleResponse } from "./control-api-apps-read.ts";

export { getCapsuleConfigurationContext };
import {
  listOwnershipTransfers,
  type AppOwnershipTransfer,
} from "./control-api-apps-transfers.ts";

/**
 * Queues one observed Interface materialization failure using the exact
 * failure/state identity shown by the app. An unknown outcome carries no receipt.
 */
export async function retryCapsuleInterfaceMaterializationFailure(
  capsuleId: string,
  intentId: string,
  input: RetryCapsuleInterfaceMaterializationFailureInput,
  scope: Pick<RequestOpts, "isCurrent"> = {},
): Promise<CapsuleInterfaceMaterializationRetryReceipt | undefined> {
  let response: { readonly retry?: CapsuleInterfaceMaterializationRetryReceipt } | undefined;
  try {
    response = await submitBoundedControlWrite<typeof response>(
      "Screen retry",
      `${BASE}/capsules/${encodeURIComponent(capsuleId)}/interface-materialization-failures/${encodeURIComponent(intentId)}/retries`,
      {
        ...scope,
        method: "POST",
        body: {
          failureDigest: input.failureDigest,
          stateVersionId: input.stateVersionId,
          stateGeneration: input.stateGeneration,
        },
      },
    );
  } catch (cause) {
    if (!isMutationOutcomeUnknown(cause)) throw cause;
  }
  throwIfReadRetired(scope);
  const receipt = response?.retry;
  if (receipt?.status === "pending" && receipt.id === intentId && receipt.capsuleId === capsuleId &&
    receipt.stateVersionId === input.stateVersionId && receipt.stateGeneration === input.stateGeneration) {
    return receipt;
  }
}

/** A listed failure may have disappeared or changed before its retry click. */
export function isInterfaceMaterializationRetryStale(
  error: unknown,
): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 404 || error.status === 409)
  );
}

export async function getCapsuleUsageSummary(
  capsuleId: string,
): Promise<CapsuleUsageSummary> {
  const body = await controlFetch<{ summary: CapsuleUsageSummary }>(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/usage-summary`,
  );
  return body.summary;
}

/** Creates one reviewed successor for the Capsule's complete configuration. */
export async function createCapsuleConfigurationPlan(
  capsuleId: string,
  request: CapsuleConfigurationPlanRequest,
  idempotencyKey: string = randomUuid(),
  options: Pick<RequestOpts, "isCurrent" | "headers"> = {},
): Promise<CapsuleConfigurationPlanResponse> {
  return await submitCapsuleConfigurationPlan(capsuleId, request, {
    ...options,
    headers: { ...options.headers, "idempotency-key": idempotencyKey },
  });
}

/** Prepares the review of the server's already-saved settings. */
export async function resumeCapsuleConfigurationPlan(
  capsuleId: string,
  resume: { readonly installConfigId: string; readonly authorityGuard: string },
  options: Pick<RequestOpts, "isCurrent" | "headers"> = {},
): Promise<CapsuleConfigurationPlanResponse> {
  return await submitCapsuleConfigurationPlan(capsuleId, { resume }, options);
}

async function submitCapsuleConfigurationPlan(
  capsuleId: string,
  request: CapsuleConfigurationPlanRequest | {
    readonly resume: { readonly installConfigId: string; readonly authorityGuard: string };
  },
  options: Pick<RequestOpts, "headers" | "isCurrent">,
): Promise<CapsuleConfigurationPlanResponse> {
  let responseStatus: number | undefined;
  let result: CapsuleConfigurationPlanResponse;
  try {
    result = await withControlDeadline("Settings Plan", options, (scope) =>
      controlFetch<CapsuleConfigurationPlanResponse>(
        `${BASE}/capsules/${encodeURIComponent(capsuleId)}/configuration-plans`,
        {
          ...scope,
          method: "POST",
          body: request,
          headers: options.headers,
          onResponseStatus: (status) => { responseStatus = status; },
        },
      ));
  } catch (failure) {
    throwIfReadRetired(options);
    // The issuer can save the configuration before Control reports a Plan
    // timeout as 409. An unreadable conflict body cannot confirm refusal.
    if (responseStatus === 409 && failure instanceof ControlApiError &&
      (failure.code === "request_timeout" ||
        (failure.status === 409 && failure.code === undefined && failure.isHttpStatusFallback))) {
      throw new ControlApiIndeterminateError("configuration_plan", "The saved settings Plan could not be confirmed.", failure);
    }
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  }
  const planRunId = result?.configurationPlan?.planRunId;
  if (typeof planRunId !== "string" || !planRunId.trim()) {
    throw new ControlApiError(502, "invalid_configuration_plan_response", "Configuration planning returned no Plan identifier.");
  }
  return result;
}

/** Explicit immutable configuration re-adoption; never plans or applies. */
export async function createCapsuleInstallConfigReAdoption(
  capsuleId: string,
  request: CreateCapsuleInstallConfigReAdoptionRequest,
  idempotencyKey: string,
  options: Pick<RequestOpts, "isCurrent" | "carriesExecutionApproval"> = {},
): Promise<CapsuleInstallConfigReAdoptionResponse> {
  return await submitBoundedControlWrite<CapsuleInstallConfigReAdoptionResponse>(
    "Install configuration re-adoption",
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/install-config-re-adoptions`,
    {
      ...options,
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      body: request,
    },
  );
}

/** Read-only, target-bound presentation; never fetches repository text. */
export async function getCapsuleInstallConfigReAdoptionContext(
  capsuleId: string,
  revisionPlanId: string | undefined,
  options: Pick<RequestOpts, "isCurrent"> & { readonly target?: "current" } = {},
): Promise<CapsuleInstallConfigReAdoptionInputContext> {
  if (Boolean(revisionPlanId) === (options.target === "current")) {
    throw new TypeError("Choose either a revision target or the current protected configuration");
  }
  const path = `${BASE}/capsules/${encodeURIComponent(capsuleId)}/install-config-re-adoption-context${query(
    revisionPlanId ? { revisionPlanId } : { target: "current" },
  )}`;
  const body = await withControlDeadline("Target inputs read", options, (scope) =>
    controlFetch<CapsuleInstallConfigReAdoptionInputContextResponse>(path, scope));
  const value = body?.installConfigReAdoptionContext;
  const nonempty = (field: unknown): field is string => typeof field === "string" && field.length > 0;
  const names = new Set<string>();
  const secretNames = new Set<string>();
  const localized = (text: unknown) => text === undefined || (isRecord(text) &&
    Object.keys(text).every(key => (key === "ja" || key === "en") && typeof text[key] === "string"));
  if (!isRecord(value) || value.capsuleId !== capsuleId ||
    (revisionPlanId ? value.revisionPlanId !== revisionPlanId || value.target !== undefined
      : value.target !== "current" || value.revisionPlanId !== undefined) ||
    ![value.sourceId, value.sourceSnapshotId, value.targetRef, value.resolvedCommit, value.modulePath,
      value.currentInstallConfigId, value.authorityGuard, value.baseInstallConfigId].every(nonempty) ||
    !Number.isSafeInteger(value.currentStateGeneration) || value.currentStateGeneration < 0 ||
    (value.currentStateVersionId !== undefined && !nonempty(value.currentStateVersionId)) ||
    (value.blockedReason !== undefined && !["secret_inputs", "unsupported_inputs", "host_policy_conflict"].includes(value.blockedReason)) ||
    !Array.isArray(value.variables) || !value.variables.every(variable => {
      if (!isRecord(variable) || !nonempty(variable.name) || names.has(variable.name) ||
        variable.userEditable !== true || variable.sensitive !== false || typeof variable.required !== "boolean" ||
        typeof variable.type !== "string" || !["string", "number", "boolean", "json"].includes(variable.type) || !isRecord(variable.currentValue)) return false;
      names.add(variable.name);
      return variable.currentValue.status === "present"
        ? Object.prototype.hasOwnProperty.call(variable.currentValue, "value")
        : variable.currentValue.status === "unset" || variable.currentValue.status === "unavailable";
    }) ||
    (value.moduleSecretInputRequired !== undefined && typeof value.moduleSecretInputRequired !== "boolean") ||
    (value.moduleSecretInputs !== undefined && (!Array.isArray(value.moduleSecretInputs) || !value.moduleSecretInputs.every(field => {
      if (!isRecord(field) || !nonempty(field.name) || secretNames.has(field.name) ||
        !localized(field.label) || !localized(field.description)) return false;
      secretNames.add(field.name);
      return true;
    }))) ||
    (value.moduleSecretInputRequired === true && secretNames.size === 0)) {
    throw new ControlApiError(502, "invalid_re_adoption_context", "The target inputs could not be confirmed.");
  }
  return value;
}

/** Sets the opt-in once. A lost response leaves the caller to read the app. */
export async function setCapsuleAutoUpdate(
  capsuleId: string,
  enabled: boolean,
  scope: Pick<RequestOpts, "isCurrent"> = {},
): Promise<void> {
  let dispatched = false;
  let responseStatus: number | undefined;
  try {
    await withControlDeadline("Automatic update setting", scope, (requestScope) => controlFetch<unknown>(
      `${BASE}/capsules/${encodeURIComponent(capsuleId)}`,
      {
        ...requestScope,
        method: "PATCH",
        body: { autoUpdate: enabled },
        beforeDispatch: () => { dispatched = true; },
        onResponseStatus: (status) => { responseStatus = status; },
      },
    ));
  } catch (failure) {
    throwIfReadRetired(scope);
    const rejection = clientRejectionOnDeadline(responseStatus, failure);
    if (rejection) throw rejection;
    if (!dispatched || !isMutationOutcomeUnknown(failure)) throw failure;
  }
  throwIfReadRetired(scope);
}

export interface ScheduleCapsuleUninstallResult {
  readonly capsule: Capsule;
  /** Operator grace period in whole days, when the host reports it. */
  readonly graceDays?: number;
  readonly alreadyDeleted?: boolean;
}

/**
 * Stage one of the two-stage uninstall: the service and its data stay until
 * the grace period ends, and the owner can cancel until then.
 */
export async function scheduleCapsuleUninstall(
  capsuleId: string,
): Promise<ScheduleCapsuleUninstallResult> {
  return await controlFetch<ScheduleCapsuleUninstallResult>(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/uninstall`,
    { method: "POST" },
  );
}

/** Cancels a scheduled uninstall during its grace period. */
export async function cancelCapsuleUninstall(
  capsuleId: string,
  expectedUninstallId: string,
  options: Pick<RequestOpts, "isCurrent"> = {},
): Promise<Capsule> {
  const body = await submitBoundedControlWrite<{ capsule: Capsule }>(
    "Cancel uninstall reservation",
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/cancel-uninstall-reservation`,
    { ...options, method: "POST", body: { expectedUninstallId } },
  );
  return body.capsule;
}

export interface DeleteCapsuleResult {
  readonly capsule?: Capsule;
  readonly run?: unknown;
  readonly graceDays?: number;
  readonly abandoned?: boolean;
  readonly forceRemoved?: boolean;
  readonly alreadyDeleted?: boolean;
  readonly projectionStatus?: string;
}

export type RemovalIntent =
  | { readonly action: "uninstall"; readonly graceDays: number }
  | { readonly action: "remove-now"; readonly idempotencyKey: string };

/** Query an exact removal without ever probing the DELETE route. Previewing
 * an already committed operation cannot start or redeliver that operation. */
export async function readRemovalOffer(
  capsule: Capsule, intent: RemovalIntent, scope: ControlReadScope,
): Promise<{ review: ExecutionReview | null } | { existingPlanRunId: string }> {
  const invalid = () => new ControlApiError(409, "app_execution_review_changed",
    "The removal terms changed. Reload the app and try again.");
  if (!capsule.currentStateVersionId || !Number.isSafeInteger(capsule.currentStateGeneration) ||
    capsule.currentStateGeneration < 1 || (intent.action === "remove-now" ? !intent.idempotencyKey
      : !Number.isSafeInteger(intent.graceDays) || intent.graceDays < 0)) throw invalid();
  const reply = await withControlDeadline("Removal review", scope, options => controlFetch<unknown>(
    `${BASE}/capsules/${encodeURIComponent(capsule.id)}/uninstall-review`, {
      ...options, method: "POST", cache: "no-store",
      ...(intent.action === "remove-now" ? { headers: { "idempotency-key": intent.idempotencyKey } } : {}),
      body: {
        action: intent.action, expectedStateVersionId: capsule.currentStateVersionId,
        expectedStateGeneration: capsule.currentStateGeneration,
        ...(intent.action === "uninstall" ? { graceDays: intent.graceDays } : {}),
      },
    },
  ));
  throwIfReadRetired(scope);
  if (!isRecord(reply) || Object.keys(reply).length !== 1) throw invalid();
  if (intent.action === "remove-now" && typeof reply.existingPlanRunId === "string" &&
    /^plan_[0-9a-f]{64}$/u.test(reply.existingPlanRunId)) return { existingPlanRunId: reply.existingPlanRunId };
  if (reply.executionReview === null) return { review: null };
  const review = parseExecutionReview(reply.executionReview, intent.action, capsule.id);
  if (!review) throw invalid();
  return { review };
}

export interface DeleteCapsuleOptions extends Pick<RequestOpts, "isCurrent"> {
  /** Create the legacy reviewable destroy Plan instead of scheduling deletion. */
  readonly immediate?: boolean;
  readonly idempotencyKey?: string;
  readonly approvalHeader?: string;
}

export interface CapsuleAbandonmentExpectation {
  readonly id: string;
  readonly workspaceId?: string;
}

function matchesAbandonedCapsule(
  capsule: Capsule,
  expected: CapsuleAbandonmentExpectation,
): boolean {
  return (
    capsule.id === expected.id &&
    capsule.workspaceId === expected.workspaceId &&
    capsule.status === "destroyed" &&
    capsule.currentStateGeneration === 0 &&
    capsule.currentStateVersionId === undefined
  );
}

/**
 * Accepts only the authoritative terminal readback for an unapplied Capsule
 * abandonment.
 */
export function capsuleAbandonmentCompleted(
  value: unknown,
  expected: CapsuleAbandonmentExpectation,
): boolean {
  if (!isRecord(value) || !isCapsuleResponse(value.capsule)) return false;
  const firstAcknowledgement =
    value.abandoned === true && value.alreadyDeleted === undefined;
  const lostAcknowledgementRetry =
    value.alreadyDeleted === true && value.abandoned === undefined;
  return (firstAcknowledgement || lostAcknowledgementRetry) &&
    matchesAbandonedCapsule(value.capsule, expected);
}

/**
 * Atomically abandons only a never-applied Capsule.
 */
export async function abandonUnappliedCapsule(
  expected: CapsuleAbandonmentExpectation,
  { beforeDispatch, ...options }: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> = {},
): Promise<boolean> {
  let responseStatus: number | undefined;
  let receipt: unknown;
  const acknowledged = () => responseStatus === 202 || responseStatus === 200;
  try {
    receipt = await withControlDeadline("Discard unfinished install", options, (scope) =>
      controlFetch(`${BASE}/capsules/${encodeURIComponent(expected.id)}/abandon`, {
        ...scope,
        method: "POST",
        beforeDispatch,
        onResponseStatus: (status) => { responseStatus = status; },
      }),
    );
  } catch (failure) {
    throwIfReadRetired(options);
    if (!(acknowledged() && failure instanceof ControlApiError && failure.code === "request_timeout")) {
      throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
    }
  }
  if (receipt !== undefined || !acknowledged()) {
    return capsuleAbandonmentCompleted(receipt, expected);
  }
  // The ledger can reach destroyed before terminal cleanup completes. Only
  // the endpoint's success status can authorize confirming its result by GET.
  const capsule = await withControlDeadline("Unfinished install read", { ...options, cache: "no-store" },
    (scope) => getCapsule(expected.id, scope));
  return matchesAbandonedCapsule(capsule, expected);
}

export async function forceRemoveCapsule(
  capsuleId: string,
  options: Pick<RequestOpts, "isCurrent"> & {
    readonly expected?: Capsule;
    readonly expectedUndispatchedDestroyRunId?: string;
  } = {},
): Promise<DeleteCapsuleResult> {
  const { expected, isCurrent, expectedUndispatchedDestroyRunId } = options;
  if ((expected && expected.id !== capsuleId) ||
    (expectedUndispatchedDestroyRunId !== undefined && (!expected || !expectedUndispatchedDestroyRunId.trim())))
    throw new ControlApiError(409, "capsule_lifecycle_busy", "The app changed before removal.");
  return await controlFetch<DeleteCapsuleResult>(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/force-remove`,
    { method: "POST", isCurrent, ...(expected ? { body: {
      expectedStateVersionId: expected.currentStateVersionId ?? null,
      expectedStateGeneration: expected.currentStateGeneration,
      expectedInstallConfigId: expected.installConfigId,
      expectedUpdatedAt: expected.updatedAt,
      ...(expectedUndispatchedDestroyRunId ? { expectedUndispatchedDestroyRunId } : {}),
    } } : {}) },
  );
}

/**
 * Schedules deletion by default. Passing `immediate: true` creates the legacy
 * reviewable destroy Plan.
 */
export async function deleteCapsule(
  capsuleId: string,
  options: DeleteCapsuleOptions = {},
): Promise<DeleteCapsuleResult> {
  const immediate = options.immediate === undefined
    ? ""
    : `?immediate=${options.immediate}`;
  const path = `${BASE}/capsules/${encodeURIComponent(capsuleId)}${immediate}`;
  const request = { method: "DELETE", isCurrent: options.isCurrent,
    headers: {
      ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
      ...(options.approvalHeader ? { "X-Takosumi-Execution-Approval": options.approvalHeader } : {}),
    },
  };
  if (options.immediate !== true) {
    return await submitBoundedControlWrite<DeleteCapsuleResult>("Schedule uninstall", path, request);
  }
  return await controlFetch<DeleteCapsuleResult>(path, request);
}

export function createCapsuleDestroyRecoveryPlan(
  capsuleId: string,
  replacements: readonly DestroyProviderConnectionReplacement[],
  options: Pick<RequestOpts, "isCurrent" | "beforeDispatch" | "headers"> = {},
): Promise<unknown> {
  return controlFetch(`${BASE}/capsules/${encodeURIComponent(capsuleId)}/destroy-plan`, {
    method: "POST",
    body: { destroyProviderConnectionReplacements: replacements },
    ...options,
  });
}

export async function createCapsuleBackup(
  capsuleId: string,
): Promise<BackupRecord> {
  const body = await controlFetch<{ backup: BackupRecord }>(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/backups`,
    { method: "POST" },
  );
  return body.backup;
}

export interface InterfaceLinkCandidate {
  readonly interfaceId: string;
  readonly providerCapsuleId: string;
  readonly providerCapsuleName: string;
  readonly interfaceName: string;
}

const interfaceLinkPath = (capsuleId: string, requirementKey: string) =>
  `${BASE}/capsules/${encodeURIComponent(capsuleId)}/interface-links/${encodeURIComponent(requirementKey)}`;

export function getInterfaceLinkCandidates(
  capsuleId: string,
  requirementKey: string,
  options: Pick<RequestOpts, "isCurrent"> = {},
): Promise<{
  readonly candidates: readonly InterfaceLinkCandidate[];
  readonly generation: number;
}> {
  return controlFetch(`${interfaceLinkPath(capsuleId, requirementKey)}/candidates`, options);
}

export function setInterfaceLink(capsuleId: string, requirementKey: string, input: {
  readonly interfaceId: string;
  readonly expectedGeneration: number;
}, options: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> = {}): Promise<{ readonly link: InterfaceLink }> {
  return controlFetch(interfaceLinkPath(capsuleId, requirementKey), { ...options, method: "PUT", body: input });
}

export function revokeInterfaceLink(
  capsuleId: string,
  requirementKey: string,
  expectedGeneration: number,
  options: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> = {},
): Promise<{
  readonly link: InterfaceLink;
}> {
  return controlFetch(interfaceLinkPath(capsuleId, requirementKey), {
    ...options, method: "DELETE", body: { expectedGeneration },
  });
}

/**
 * The provider app's consent to a pending link (`approve`) or its refusal
 * (`decline`).
 */
export function decideInterfaceLink(
  providerCapsuleId: string,
  linkId: string,
  decision: "approve" | "decline",
  expectedGeneration: number,
  options: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> = {},
): Promise<{
  readonly link: InterfaceLink;
}> {
  return controlFetch(
    `${BASE}/capsules/${encodeURIComponent(providerCapsuleId)}/interface-links/${encodeURIComponent(linkId)}/${decision}`,
    { ...options, method: "POST", body: { expectedGeneration } },
  );
}

// --- Current Resource Inventory & Rollback ---------------------------------

export type CapsuleCurrentResourceInventory =
  ContractCapsuleCurrentResourceInventory;

/**
 * Reads the value-free OpenTofu resource inventory recorded by the current
 * Capsule apply lineage.
 */
export async function getCurrentResourceInventory(
  capsuleId: string,
  options: ControlReadScope & { readonly workspaceId?: string } = {},
): Promise<CapsuleCurrentResourceInventory> {
  let refusalStatus: number | undefined;
  const path = `${BASE}/capsules/${encodeURIComponent(capsuleId)}/current-resource-inventory`;
  const body = await withControlDeadline("Resource inventory read", options, (scope) =>
    controlFetch<{ readonly inventory?: CapsuleCurrentResourceInventory }>(path, {
      ...scope,
      onResponseStatus: (status) => {
        if (status === 403 || status === 404) refusalStatus = status;
      },
    })).catch((failure: unknown) => {
    throwIfReadRetired(options);
    throw clientRejectionOnDeadline(refusalStatus, failure) ?? failure;
  });
  const inventory = body?.inventory;
  if (
    inventory?.kind !== CAPSULE_CURRENT_RESOURCE_INVENTORY_KIND ||
    inventory.capsuleId !== capsuleId ||
    (options.workspaceId !== undefined && inventory.workspaceId !== options.workspaceId) ||
    (inventory.availability === "recorded"
      ? !Array.isArray(inventory.resources)
      : inventory.availability !== "legacy_unavailable" && inventory.availability !== "recovery_unknown")
  ) {
    throw new ControlApiError(502, "invalid_resource_inventory_response", "Resource inventory read returned an invalid response.");
  }
  return inventory;
}

/** Creates a rollback PLAN run from a StateVersion's creating Run provenance. */
export async function createStateVersionRollbackPlan(
  stateVersionId: string,
  options: {
    readonly idempotencyKey?: string;
    readonly requireCurrentState?: true;
    readonly isCurrent?: () => boolean;
    readonly approvalHeader?: string;
  } = {},
): Promise<unknown> {
  const action = options.requireCurrentState ? "rollback-plan-if-current" : "rollback-plan";
  let responseStatus: number | undefined;
  try {
    const result = await withControlDeadline("Rollback Plan", { isCurrent: options.isCurrent }, (scope) =>
      controlFetch<unknown>(`${BASE}/state-versions/${encodeURIComponent(stateVersionId)}/${action}`, {
        ...scope,
        method: "POST",
        onResponseStatus: (status) => { responseStatus = status; },
        ...(options.idempotencyKey === undefined && !options.approvalHeader ? {} : { headers: {
          ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey }),
          ...(options.approvalHeader ? { "X-Takosumi-Execution-Approval": options.approvalHeader } : {}),
        } }),
      }),
    );
    if (!extractRunId(result)) {
      throw new ControlApiIndeterminateError("rollback_plan", "The saved rollback Plan could not be confirmed.");
    }
    return result;
  } catch (failure) {
    throwIfReadRetired(options);
    if (responseStatus === 409 && failure instanceof ControlApiError &&
      (failure.code === "request_timeout" ||
        (failure.status === 409 && failure.code === undefined && failure.isHttpStatusFallback))) {
      throw new ControlApiIndeterminateError("rollback_plan", "The saved rollback Plan could not be confirmed.", failure);
    }
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  }
}

/** Dismiss a warning-level failed read-only plan on a healthy running app. */
export async function dismissCapsulePlan(
  capsuleId: string,
  runId?: string,
  options: Pick<RequestOpts, "isCurrent"> = {},
): Promise<{ readonly dismissed: true; readonly capsuleId: string; readonly runId: string; readonly dismissedAt: string }> {
  return await controlFetch(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/dismiss-plan`,
    {
      ...options,
      method: "POST",
      body: runId ? { runId } : {},
    },
  );
}

// --- Sharing, Ownership Transfer Management & App Connection Labels --------

export interface AppMember {
  readonly accountId: string;
  readonly displayName: string;
  readonly email?: string;
  readonly status: "active" | "invited";
}
export interface AppMembers {
  readonly owner: { readonly accountId: string; readonly displayName: string; readonly email?: string };
  readonly members: readonly AppMember[];
}
export async function getAppMembers(
  id: string,
  owner: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<AppMembers | undefined> {
  try {
    const members = await controlFetch<AppMembers>(`${BASE}/capsules/${encodeURIComponent(id)}/members`, owner);
    throwIfReadRetired(owner);
    return members;
  } catch (error) {
    throwIfReadRetired(owner);
    if (isMissingControlRoute(error)) return undefined;
    throw error;
  }
}
export async function inviteAppMember(
  id: string,
  email: string,
  consent: "connections_and_code",
  owner: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<void> {
  await controlFetch(`${BASE}/capsules/${encodeURIComponent(id)}/members`, { ...owner, method: "POST", body: { email, consent } });
  resetAppOwnershipCache();
}
export async function removeAppMember(
  id: string,
  accountId: string,
  owner: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<void> {
  await controlFetch(`${BASE}/capsules/${encodeURIComponent(id)}/members/${encodeURIComponent(accountId)}`, {
    ...owner, method: "DELETE",
  });
  resetAppOwnershipCache();
}
export async function transferAppOwnership(
  id: string,
  toAccountId: string,
  owner: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<{ readonly transferId: string; readonly state: "pending" }> {
  const transfer = await controlFetch<{ readonly transferId: string; readonly state: "pending" }>(
    `${BASE}/capsules/${encodeURIComponent(id)}/ownership-transfers`, { ...owner, method: "POST", body: { toAccountId } });
  resetAppOwnershipCache();
  return transfer;
}
export async function cancelAppOwnershipTransfer(
  id: string,
  owner: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<void> {
  await controlFetch(`${BASE}/ownership-transfers/${encodeURIComponent(id)}`, { ...owner, method: "DELETE" });
  resetAppOwnershipCache();
}

export async function listAppOwnershipTransfers(
  capsuleId: string,
  signal?: AbortSignal,
  owner: Pick<RequestOpts, "isCurrent"> = {},
): Promise<readonly AppOwnershipTransfer[] | undefined> {
  return await listOwnershipTransfers(`${BASE}/capsules/${encodeURIComponent(capsuleId)}/ownership-transfers?state=pending`, { signal, ...owner });
}

/** The app-authorized label projection never carries credential/owner metadata. */
export interface AppConnectionChoice {
  readonly id: string;
  readonly displayName?: string;
  readonly providerSource: string;
}
export async function getAppConnectionChoices(capsuleId: string): Promise<readonly AppConnectionChoice[] | undefined> {
  try {
    return await fetchAllPages<AppConnectionChoice>(`${BASE}/connections${query({ capsuleId, projection: "labels" })}`, (body) => {
      if (!isRecord(body) || Object.keys(body).some((key) => key !== "connections" && key !== "nextCursor") ||
        !Array.isArray(body.connections) || (body.nextCursor !== undefined && typeof body.nextCursor !== "string")) {
        throw new ControlApiError(502, "invalid_connection_labels_response", "Connection labels returned an invalid response.");
      }
      return body.connections.map((row: unknown) => {
        // Old servers may ignore projection=labels and return complete rows.
        // Reject that response rather than treating private metadata as labels.
        if (!isRecord(row) || Object.keys(row).some((key) => !["id", "provider", "displayName"].includes(key)) ||
          typeof row.id !== "string" || row.id.trim() === "" || typeof row.provider !== "string" || row.provider.trim() === "" ||
          (row.displayName !== undefined && typeof row.displayName !== "string")) {
          throw new ControlApiError(502, "invalid_connection_labels_response", "Connection labels returned an invalid response.");
        }
        return {
          id: row.id,
          providerSource: normalizeProviderSourceAddress(row.provider),
          ...(typeof row.displayName === "string" ? { displayName: row.displayName } : {}),
        };
      });
    });
  } catch (error) {
    if (isMissingControlRoute(error)) return undefined;
    throw error;
  }
}

export const getAppConnectionLabels = getAppConnectionChoices;
