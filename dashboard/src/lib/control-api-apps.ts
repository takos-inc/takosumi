/**
 * Control-plane App/Capsule detail, installed-app projection, settings,
 * sharing, ownership transfers, interface links, uninstall, and state versions.
 */

import {
  CAPSULE_CURRENT_RESOURCE_INVENTORY_KIND,
  hasCredentialQueryParams,
  INSTALLED_APP_PROJECTION,
  installedAppSourceIsMatchable,
  installedAppSourceUrl,
  isCanonicalRepositoryDirectoryPath,
  normalizeInstallConfigSourcePath,
  type CapsuleConfigurationPlanRequest,
  type CapsuleConfigurationPlanResponse,
  type CapsuleCurrentResourceInventory as ContractCapsuleCurrentResourceInventory,
  type CapsuleInstallConfigReAdoptionInputContext,
  type CapsuleInstallConfigReAdoptionInputContextResponse,
  type CapsuleInstallConfigReAdoptionResponse,
  type CreateCapsuleInstallConfigReAdoptionRequest,
  type DestroyProviderConnectionReplacement,
  type InstalledAppSummary,
  type InterfaceLink,
  type ListInstalledAppsResponse,
} from "takosumi-contract";
import { normalizeProviderSourceAddress } from "takosumi-contract/provider-env-rules";
import { randomUuid } from "./random-uuid.ts";
import {
  controlFetch,
  getControlSessionEpoch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import { isKnownSharedAuthRouteAbsent } from "./shared-auth-session-preflight.ts";
import {
  gitPlanReconcileDelayMs,
  resolveGitPlanPollCadence,
  type ResolvedGitPlanPollCadence,
} from "./git-plan-reconcile.ts";
import {
  appsReadCache,
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  ControlApiIndeterminateError,
  extractRunId,
  fetchAllPages,
  getAppOwnershipEpoch,
  getCapsuleProviderBindingSet,
  isMissingControlRoute,
  isMutationOutcomeUnknown,
  isRecord,
  legacyWorkspaceFor404,
  listCapsules,
  normalizeAppsRouteError,
  query,
  readCachedAppsPage,
  resetAppOwnershipCache,
  submitBoundedControlWrite,
  withAppReadScope,
  withAppReadSignal,
  type ActivityEvent,
  type BackupRecord,
  type Capsule,
  type CapsuleAppView,
  type CapsuleInterfaceMaterializationRetryReceipt,
  type CapsuleStatus,
  type CapsuleUsageSummary,
  type ProviderBindingSet,
  type PublicStateVersion,
  type ResourceFetcherInfoCompatibility,
  type RetryCapsuleInterfaceMaterializationFailureInput,
} from "./control-api-core.ts";

export { getCapsuleProviderBindingSet, listCapsules };
export type { AccessibleApp, AppRole, Capsule, CapsuleAppView, CapsuleStatus, CapsuleUsageSummary } from "./control-api-core.ts";

/** Retry a read without repeating the write that prompted it. The caller owns the deadline. */
export async function retryTransientControlRead<T>(
  scope: ControlReadScope,
  read: () => Promise<T>,
  cadence: ResolvedGitPlanPollCadence,
): Promise<T> {
  const maxReads = 4;
  for (let attempt = 1; ; attempt += 1) {
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    try {
      return await read();
    } catch (failure) {
      throwIfAborted(scope.signal);
      throwIfReadRetired(scope);
      const transient = failure instanceof ControlApiError
        ? failure.status === 0 || failure.status >= 500
        : failure instanceof TypeError;
      if (!transient || attempt === maxReads) throw failure;
    }
    await cadence.wait(gitPlanReconcileDelayMs({
      stalledRounds: attempt,
      minDelayMs: cadence.minDelayMs,
      maxDelayMs: cadence.maxDelayMs,
      jitter: cadence.jitter(),
    }));
  }
}

const CAPSULE_STATUSES: ReadonlySet<CapsuleStatus> = /*#__PURE__*/ new Set([
  "pending",
  "active",
  "stale",
  "error",
  "disabled",
  "uninstalled",
  "destroyed",
]);

function isCapsuleResponse(value: unknown): value is Capsule {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    (value.workspaceId === undefined || (typeof value.workspaceId === "string" && value.workspaceId.length > 0)) &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.slug === "string" &&
    value.slug.length > 0 &&
    (value.sourceId === undefined ||
      (typeof value.sourceId === "string" && value.sourceId.length > 0)) &&
    typeof value.installConfigId === "string" &&
    value.installConfigId.length > 0 &&
    typeof value.environment === "string" &&
    value.environment.length > 0 &&
    typeof value.currentStateGeneration === "number" &&
    Number.isFinite(value.currentStateGeneration) &&
    CAPSULE_STATUSES.has(value.status as CapsuleStatus) &&
    typeof value.createdAt === "string" &&
    value.createdAt.length > 0 &&
    typeof value.updatedAt === "string" &&
    value.updatedAt.length > 0 &&
    (value.projectId === undefined ||
      (typeof value.projectId === "string" && value.projectId.length > 0))
  );
}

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

export async function getCapsule(id: string, options: Pick<RequestOpts, "isCurrent" | "signal" | "cache" | "reuseRecentSharedAuthProbe"> = {}): Promise<Capsule> {
  const body = await controlFetch<{ capsule: Capsule }>(
    `${BASE}/capsules/${encodeURIComponent(id)}`,
    {
      isCurrent: options.isCurrent, signal: options.signal, cache: options.cache,
      reuseRecentSharedAuthProbe: options.reuseRecentSharedAuthProbe,
    },
  );
  if (!isCapsuleResponse(body.capsule)) {
    throw new ControlApiError(
      502,
      "invalid_capsule_response",
      "Capsule read returned an invalid response.",
    );
  }
  return body.capsule;
}

/**
 * Reads the Capsule and its exact deployment-intent CAS guard from one server
 * snapshot. Settings must echo this guard into the single Configuration Plan
 * request; separate GETs could accidentally combine different authorities.
 */
export async function getCapsuleConfigurationContext(
  id: string,
  options: Pick<RequestOpts, "signal" | "isCurrent" | "cache" | "reuseRecentSharedAuthProbe"> = {},
): Promise<{
  readonly capsule: Capsule;
  readonly authorityGuard: string;
  readonly configurationPlanResumable?: true;
}> {
  let responseStatus: number | undefined;
  const body = await withControlDeadline("App settings read", options, (scope) => controlFetch<{
    capsule: Capsule;
    installConfigReAdoption: {
      readonly authorityGuard: string;
      readonly configurationPlanResumable?: true;
    };
  }>(`${BASE}/capsules/${encodeURIComponent(id)}`, {
    ...scope, reuseRecentSharedAuthProbe: options.reuseRecentSharedAuthProbe,
    onResponseStatus: (status) => {
      if (status === 403 || status === 404) responseStatus = status;
    },
  })).catch((failure: unknown) => {
    throwIfReadRetired(options);
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  });
  if (
    !isCapsuleResponse(body.capsule) ||
    typeof body.installConfigReAdoption?.authorityGuard !== "string" ||
    body.installConfigReAdoption.authorityGuard.length === 0
  ) {
    throw new ControlApiError(
      502,
      "invalid_capsule_authority_response",
      "Capsule authority read returned an invalid response.",
    );
  }
  return {
    capsule: body.capsule,
    authorityGuard: body.installConfigReAdoption.authorityGuard,
    ...(body.installConfigReAdoption.configurationPlanResumable === true
      ? { configurationPlanResumable: true }
      : {}),
  };
}

/** Creates one reviewed successor for the Capsule's complete configuration. */
export async function createCapsuleConfigurationPlan(
  capsuleId: string,
  request: CapsuleConfigurationPlanRequest,
  idempotencyKey: string = randomUuid(),
  options: Pick<RequestOpts, "isCurrent"> = {},
): Promise<CapsuleConfigurationPlanResponse> {
  return await submitCapsuleConfigurationPlan(capsuleId, request, {
    headers: { "idempotency-key": idempotencyKey },
    ...options,
  });
}

/** Prepares the review of the server's already-saved settings. */
export async function resumeCapsuleConfigurationPlan(
  capsuleId: string,
  resume: { readonly installConfigId: string; readonly authorityGuard: string },
  options: Pick<RequestOpts, "isCurrent"> = {},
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
  options: Pick<RequestOpts, "isCurrent"> = {},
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
  revisionPlanId: string,
  options: Pick<RequestOpts, "isCurrent"> = {},
): Promise<CapsuleInstallConfigReAdoptionInputContext> {
  const path = `${BASE}/capsules/${encodeURIComponent(capsuleId)}/install-config-re-adoption-context${query({ revisionPlanId })}`;
  const body = await withControlDeadline("Target inputs read", options, (scope) =>
    controlFetch<CapsuleInstallConfigReAdoptionInputContextResponse>(path, scope));
  const value = body?.installConfigReAdoptionContext;
  const nonempty = (field: unknown): field is string => typeof field === "string" && field.length > 0;
  const names = new Set<string>();
  if (!isRecord(value) || value.capsuleId !== capsuleId || value.revisionPlanId !== revisionPlanId ||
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
    })) {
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
  readonly alreadyDeleted?: boolean;
  readonly projectionStatus?: string;
}

export interface DeleteCapsuleOptions extends Pick<RequestOpts, "isCurrent"> {
  /** Create the legacy reviewable destroy Plan instead of scheduling deletion. */
  readonly immediate?: boolean;
  readonly idempotencyKey?: string;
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
  const request = { method: "DELETE", isCurrent: options.isCurrent };
  if (options.immediate !== true) {
    return await submitBoundedControlWrite<DeleteCapsuleResult>("Schedule uninstall", path, request);
  }
  return await controlFetch<DeleteCapsuleResult>(path, {
    ...request,
    ...(options.idempotencyKey ? { headers: { "idempotency-key": options.idempotencyKey } } : {}),
  });
}

export function createCapsuleDestroyRecoveryPlan(
  capsuleId: string,
  replacements: readonly DestroyProviderConnectionReplacement[],
  options: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> = {},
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

/** Activity already authorized for one app, including a shared app. */
export async function listCapsuleActivity(
  capsuleId: string,
  limit = 100,
  opts: Pick<RequestOpts, "signal" | "isCurrent" | "reuseRecentSharedAuthProbe"> = {},
): Promise<readonly ActivityEvent[]> {
  const events: ActivityEvent[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  // App Activity can return sparse or empty pages while scanning a partition.
  // Keep this read bounded; an unfinished window is unavailable, never empty.
  for (let page = 0; page < 10; page++) {
    const body = await controlFetch<{
      events?: readonly ActivityEvent[];
      nextCursor?: unknown;
      incomplete?: boolean;
    }>(`${BASE}/capsules/${encodeURIComponent(capsuleId)}/activity${query({ limit, cursor })}`, opts);
    if (!body || !Array.isArray(body.events) || body.incomplete === true) break;
    events.push(...body.events.slice(0, limit - events.length));
    if (events.length === limit || body.nextCursor === undefined) return events;
    if (typeof body.nextCursor !== "string" || !body.nextCursor || cursors.has(body.nextCursor)) break;
    cursor = body.nextCursor;
    cursors.add(cursor);
  }
  throw new ControlApiError(502, "incomplete_capsule_activity_response", "App activity window could not be read completely.");
}

// --- Installed-app view (TASK-0115 Phase 3a) ---------------------------------

const INSTALLED_APP_LIST_LIMIT = 200;
const INSTALLED_APP_PAGE_LIMIT = 50;
const INSTALLED_APP_READ_CONCURRENCY = 4;
const INSTALLED_APP_STATES = /*#__PURE__*/ new Set([
  "installing", "installed", "updating", "needs_attention", "stopped",
  "uninstall_scheduled", "uninstalling", "uninstalled", "update_available",
]);

export function safeInstalledAppIcon(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      !hasCredentialQueryParams(url.searchParams) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

type StoreInstalledApp = InstalledAppSummary & { readonly updateAvailable?: true };

function invalidInstalledAppResponse(): ControlApiError {
  return new ControlApiError(502, "invalid_installed_apps_response", "Installed apps returned an invalid response.");
}

function isStoreInstalledApp(app: unknown): app is StoreInstalledApp {
  if (!isRecord(app) || typeof app.capsuleId !== "string" || !app.capsuleId ||
    typeof app.name !== "string" || !INSTALLED_APP_STATES.has(app.state as string) ||
    app.state === "update_available" || (app.updateAvailable !== undefined && app.updateAvailable !== true) ||
    (app.displayName !== undefined && (!isRecord(app.displayName) ||
      typeof app.displayName.ja !== "string" || typeof app.displayName.en !== "string")) ||
    (app.iconUrl !== undefined && !safeInstalledAppIcon(app.iconUrl)) ||
    !isRecord(app.installedFrom)) return false;
  const source = app.installedFrom;
  return typeof source.url === "string" && source.url !== "" &&
    installedAppSourceUrl(source.url) === source.url &&
    isCanonicalRepositoryDirectoryPath(source.path) &&
    (source.matchable === undefined || source.matchable === false);
}

interface InstalledAppsResult {
  readonly installedApps: readonly StoreInstalledApp[];
  readonly complete: boolean;
}

/** Bound the whole inventory check, including cursors and older servers' detail reads. */
export function listInstalledApps(
  workspaceId?: string,
  options: Pick<ControlReadScope, "signal" | "isCurrent"> = {},
): Promise<InstalledAppsResult> {
  return withControlDeadline("Installed apps read", options, (scope) => readInstalledApps(workspaceId, scope));
}

async function readInstalledApps(workspaceId: string | undefined, scope: ControlReadScope): Promise<InstalledAppsResult> {
  const installedApps: StoreInstalledApp[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let complete = true;
  for (let page = 0; page < INSTALLED_APP_LIST_LIMIT / INSTALLED_APP_PAGE_LIMIT; page++) {
    const path = `${BASE}/apps${query({ projection: INSTALLED_APP_PROJECTION, limit: INSTALLED_APP_PAGE_LIMIT, cursor })}`;
    try {
      const body = await controlFetch<unknown>(path, { ...scope, cache: "no-store", reuseRecentSharedAuthProbe: true });
      throwIfReadRetired(scope);
      if (page === 0 && isKnownSharedAuthRouteAbsent() && isRecord(body) &&
        body.projection === undefined && Array.isArray(body.apps)) {
        // Older stock OSS understands /apps but ignores the projection.
        return listLegacyInstalledApps(workspaceId, scope, body);
      }
      if (!isRecord(body) || body.projection !== INSTALLED_APP_PROJECTION ||
        typeof body.complete !== "boolean" || !Array.isArray(body.installedApps) ||
        body.installedApps.length > INSTALLED_APP_PAGE_LIMIT ||
        !body.installedApps.every(isStoreInstalledApp) ||
        new Set(body.installedApps.map((app) => app.capsuleId)).size !== body.installedApps.length ||
        body.installedApps.some((app) => seenIds.has(app.capsuleId)) ||
        (body.nextCursor !== undefined && (typeof body.nextCursor !== "string" ||
          !body.nextCursor || body.nextCursor.length > 4096 || seenCursors.has(body.nextCursor)))) {
        throw invalidInstalledAppResponse();
      }
      for (const app of body.installedApps) {
        seenIds.add(app.capsuleId);
        installedApps.push(app);
      }
      complete &&= body.complete;
      cursor = body.nextCursor;
      if (cursor === undefined) return { installedApps, complete };
      seenCursors.add(cursor);
    } catch (error) {
      throwIfReadRetired(scope);
      if (page === 0 && isKnownSharedAuthRouteAbsent() &&
        isMissingControlRoute(normalizeAppsRouteError(path, error))) return listLegacyInstalledApps(workspaceId, scope);
      if (installedApps.length === 0 ||
        (error instanceof ControlApiError && (error.status === 401 || error.status === 403))) throw error;
      return { installedApps, complete: false };
    }
  }
  return { installedApps, complete: false };
}

async function listLegacyInstalledApps(
  workspaceId: string | undefined,
  scope: ControlReadScope,
  firstPage?: Record<string, unknown>,
): Promise<InstalledAppsResult> {
  const cache = appsReadCache("account");
  const apps: Pick<StoreInstalledApp, "capsuleId" | "state" | "updateAvailable">[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let inspected = 0;
  let complete = true;
  let cursor: string | undefined;
  for (;;) {
    let body: unknown;
    try {
      body = cursor === undefined && firstPage
        ? firstPage
        : await withAppReadSignal(
          readCachedAppsPage(cache, `${BASE}/apps${cursor ? query({ cursor }) : ""}`),
          scope.signal,
        );
      throwIfReadRetired(scope);
    } catch (error) {
      throwIfReadRetired(scope);
      if (isMissingControlRoute(error) && cursor === undefined) {
        const legacyId = await legacyWorkspaceFor404(workspaceId, scope);
        if (!legacyId) return { installedApps: [], complete: false };
        const legacy = await controlFetch<ListInstalledAppsResponse>(
          `${BASE}/workspaces/${encodeURIComponent(legacyId)}/installed-apps`, scope,
        );
        if (!Array.isArray(legacy.installedApps) || typeof legacy.complete !== "boolean") {
          throw new ControlApiError(502, "invalid_installed_apps_response", "Installed apps returned an invalid response.");
        }
        return legacy;
      }
      if (cursor === undefined ||
        (error instanceof ControlApiError && (error.status === 401 || error.status === 403))) throw error;
      complete = false;
      break;
    }
    if (!isRecord(body) || !Array.isArray(body.apps) ||
      (body.nextCursor !== undefined && typeof body.nextCursor !== "string")) {
      if (cursor === undefined) {
        throw new ControlApiError(502, "invalid_installed_apps_response", "Installed apps returned an invalid response.");
      }
      complete = false;
      break;
    }
    for (const raw of body.apps) {
      if (inspected === INSTALLED_APP_LIST_LIMIT) {
        complete = false;
        break;
      }
      inspected += 1;
      if (!isRecord(raw) || typeof raw.capsuleId !== "string" || !raw.capsuleId ||
        !INSTALLED_APP_STATES.has(raw.state as string) ||
        (raw.role !== "owner" && raw.role !== "member") ||
        typeof raw.name !== "string" || typeof raw.ownerDisplayName !== "string" ||
        typeof raw.primaryAction !== "string") {
        if (cursor === undefined) {
          throw new ControlApiError(502, "invalid_installed_apps_response", "Installed apps returned an invalid response.");
        }
        complete = false;
        continue;
      }
      if (seenIds.has(raw.capsuleId)) {
        if (cursor === undefined) {
          throw new ControlApiError(502, "invalid_installed_apps_response", "Installed apps returned an invalid response.");
        }
        complete = false;
        continue;
      }
      seenIds.add(raw.capsuleId);
      apps.push({
        capsuleId: raw.capsuleId,
        state: raw.state === "update_available" ? "installed" : raw.state as InstalledAppSummary["state"],
        ...(raw.state === "update_available" ? { updateAvailable: true } : {}),
      });
    }
    if (inspected === INSTALLED_APP_LIST_LIMIT) {
      if (body.nextCursor !== undefined && body.nextCursor !== "") complete = false;
      break;
    }
    if (body.nextCursor === undefined || body.nextCursor === "") break;
    if (typeof body.nextCursor !== "string" || seenCursors.has(body.nextCursor)) {
      complete = false;
      break;
    }
    cursor = body.nextCursor;
    seenCursors.add(cursor);
  }

  if (apps.length === 0) return { installedApps: [], complete };
  const { getInstallConfig, getSource } = await import("./control-api-install.ts");
  throwIfReadRetired(scope);

  const rows: (StoreInstalledApp | undefined)[] = new Array(apps.length);
  let next = 0;
  const readOne = async (index: number) => {
    const app = apps[index]!;
    try {
      const capsule = await getCapsule(app.capsuleId, scope);
      if (capsule.id !== app.capsuleId || capsule.status === "destroyed") {
        complete = false;
        return;
      }
      const config = await getInstallConfig(capsule.installConfigId, scope);
      if (!isRecord(config) || config.id !== capsule.installConfigId ||
        (capsule.workspaceId && config.workspaceId && config.workspaceId !== capsule.workspaceId)) {
        complete = false;
        return;
      }
      const selector = config.sourceSelector;
      const needsSource = !selector?.url || !selector.path;
      const source = needsSource && capsule.sourceId ? await getSource(capsule.sourceId, scope) : undefined;
      if (needsSource && !source ||
        (source && capsule.workspaceId && source.workspaceId !== capsule.workspaceId)) {
        complete = false;
        return;
      }
      const sourceUrl = selector?.url ?? source!.url;
      const displaySourceUrl = installedAppSourceUrl(sourceUrl);
      if (!displaySourceUrl) {
        complete = false;
        return;
      }
      const sourcePath = normalizeInstallConfigSourcePath(selector?.path ?? source!.defaultPath);
      const modulePath = normalizeInstallConfigSourcePath(config.modulePath ?? ".");
      const path = [sourcePath, modulePath].filter((part) => part !== ".").join("/") || ".";
      const storeName = config.store?.name;
      const displayName = storeName && typeof storeName.ja === "string" && typeof storeName.en === "string"
        ? storeName : undefined;
      if (storeName && !displayName) complete = false;
      const iconUrl = safeInstalledAppIcon(config.store?.iconUrl);
      rows[index] = {
        capsuleId: capsule.id,
        name: capsule.name,
        ...(displayName ? { displayName } : {}),
        ...(iconUrl ? { iconUrl } : {}),
        state: app.state,
        ...(app.updateAvailable ? { updateAvailable: true } : {}),
        installedFrom: {
          url: displaySourceUrl,
          path,
          ...(installedAppSourceIsMatchable(sourceUrl) ? {} : { matchable: false as const }),
        },
      };
    } catch (error) {
      throwIfReadRetired(scope);
      if (error instanceof ControlApiError && error.status === 401) throw error;
      complete = false;
    }
  };
  const workers = Array.from({ length: Math.min(INSTALLED_APP_READ_CONCURRENCY, apps.length) }, async () => {
    while (next < apps.length) {
      throwIfReadRetired(scope);
      await readOne(next++);
    }
  });
  await Promise.all(workers);
  return { installedApps: rows.filter((row): row is StoreInstalledApp => row !== undefined), complete };
}

/** The view kind this dashboard build understands. */
const CAPSULE_APP_VIEW_KIND = "takosumi.capsule-app@v1";

/** Scope and optional retry policy for one installed app projection read. */
export type CapsuleAppReadOptions = ControlReadScope & {
  readonly workspaceId?: string;
  readonly retryTransient?: true;
  readonly reuseRecentSharedAuthProbe?: boolean;
};

/** Reads the server-computed view of one installed app. */
export async function getCapsuleApp(
  capsuleId: string,
  options: CapsuleAppReadOptions = {},
): Promise<CapsuleAppView> {
  let responseStatus: number | undefined;
  const path = `${BASE}/capsules/${encodeURIComponent(capsuleId)}/app`;
  const read = async (scope: ControlReadScope, reuseRecentSharedAuthProbe?: boolean) => {
    const body = await controlFetch<{ app?: CapsuleAppView }>(path, {
      ...scope,
      ...(reuseRecentSharedAuthProbe ? { reuseRecentSharedAuthProbe: true } : {}),
      onResponseStatus: (status) => {
        if (status === 403 || status === 404) responseStatus = status;
      },
    });
    if (!body) throw new ControlApiError(502, "invalid_capsule_app_response", "App read returned an invalid response.");
    return body;
  };
  const baseScope: ControlReadScope = {
    signal: options.signal,
    cache: options.cache,
    isCurrent: options.isCurrent,
  };
  const body = await withControlDeadline("App read", baseScope, (scope) =>
    options.retryTransient
      ? retryTransientControlRead(scope, () => read({ ...scope, cache: "no-store" }), resolveGitPlanPollCadence(undefined))
      : read(scope, options.reuseRecentSharedAuthProbe),
  ).catch((failure: unknown) => {
    throwIfReadRetired({ signal: undefined, ...options });
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  });
  throwIfReadRetired({ signal: undefined, ...options });
  const app = body.app;
  if (
    !isRecord(app) ||
    app.kind !== CAPSULE_APP_VIEW_KIND ||
    app.capsuleId !== capsuleId ||
    (options.workspaceId !== undefined && app.workspaceId !== options.workspaceId) ||
    (app.viewerRole !== undefined && app.viewerRole !== null && app.viewerRole !== "owner" && app.viewerRole !== "member") ||
    typeof app.state !== "string" ||
    typeof app.primaryAction !== "string" ||
    !Array.isArray(app.problems) ||
    !Array.isArray(app.screens) ||
    !isRecord(app.version) ||
    !isRecord(app.progress) ||
    !isRecord(app.uninstall)
  ) {
    throw new ControlApiError(
      502,
      "invalid_capsule_app_response",
      "App read returned an invalid response.",
    );
  }
  return app;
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

// --- StateVersions & Current Resource Inventory ----------------------------

type ListStateVersionsOptions = Pick<RequestOpts, "signal" | "cache" | "isCurrent" | "reuseRecentSharedAuthProbe"> & {
  /** One deadline for the whole dashboard read, including every page body. */
  readonly withDeadline?: boolean;
};

export function listStateVersions(
  capsuleId: string,
  opts?: ListStateVersionsOptions,
): Promise<readonly PublicStateVersion[]>;
export function listStateVersions(
  capsuleId: string,
  info: ResourceFetcherInfoCompatibility,
): Promise<readonly PublicStateVersion[]>;
export async function listStateVersions(
  capsuleId: string,
  optsOrInfo?: ListStateVersionsOptions | ResourceFetcherInfoCompatibility,
): Promise<readonly PublicStateVersion[]> {
  const opts = optsOrInfo && "refetching" in optsOrInfo ? undefined : optsOrInfo;
  const path = `${BASE}/capsules/${encodeURIComponent(capsuleId)}/state-versions`;
  const extract = (body: Record<string, unknown>) => (body.stateVersions as readonly PublicStateVersion[]) ?? [];
  if (!opts?.withDeadline) return await fetchAllPages(path, extract, opts);

  let refusalStatus: number | undefined;
  try {
    return await withControlDeadline("Version history read", opts, (scope) =>
      fetchAllPages(path, extract, {
        readPage: (page) => {
          refusalStatus = undefined;
          return controlFetch(page, {
            ...scope, reuseRecentSharedAuthProbe: opts.reuseRecentSharedAuthProbe,
            onResponseStatus: (status) => {
              if (status === 403 || status === 404) refusalStatus = status;
            },
          });
        },
      }));
  } catch (failure) {
    throwIfReadRetired(opts);
    throw clientRejectionOnDeadline(refusalStatus, failure) ?? failure;
  }
}

/** Reads one browser-safe StateVersion ledger record by id. */
export async function getStateVersion(
  stateVersionId: string,
  scope: ControlReadScope = {},
): Promise<PublicStateVersion> {
  const body = await controlFetch<{ stateVersion: PublicStateVersion }>(
    `${BASE}/state-versions/${encodeURIComponent(stateVersionId)}`,
    scope,
  );
  return body.stateVersion;
}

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
        ...(options.idempotencyKey === undefined ? {} : { headers: { "idempotency-key": options.idempotencyKey } }),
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
): Promise<{ readonly dismissed: true; readonly capsuleId: string; readonly runId: string; readonly dismissedAt: string }> {
  return await controlFetch(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/dismiss-plan`,
    {
      method: "POST",
      body: runId ? { runId } : {},
    },
  );
}

// --- Sharing, Ownership Transfers & App Connection Labels ------------------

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
export async function acceptAppOwnershipTransfer(
  id: string,
  owner: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<void> {
  await controlFetch(`${BASE}/ownership-transfers/${encodeURIComponent(id)}/accept`, { ...owner, method: "POST" });
  throwIfReadRetired(owner);
  resetAppOwnershipCache();
}
export async function cancelAppOwnershipTransfer(
  id: string,
  owner: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<void> {
  await controlFetch(`${BASE}/ownership-transfers/${encodeURIComponent(id)}`, { ...owner, method: "DELETE" });
  resetAppOwnershipCache();
}

export interface AppOwnershipTransfer {
  readonly transferId: string;
  readonly capsuleId: string;
  readonly fromAccountId: string;
  readonly toAccountId: string;
  readonly state: "pending";
  readonly createdAt?: string;
  readonly expiresAt?: string;
}

const INCOMING_TRANSFERS_CACHE_MS = 10_000;
let incomingTransfersCache:
  | { readonly value: readonly AppOwnershipTransfer[] | undefined; readonly cachedAt: number }
  | undefined;
let incomingTransfersInflight: Promise<readonly AppOwnershipTransfer[] | undefined> | undefined;
let incomingTransfersSeq = 0;
let incomingTransfersEpoch = -1;

function syncIncomingTransfersEpoch(): number {
  const epoch = getAppOwnershipEpoch();
  if (incomingTransfersEpoch !== epoch) {
    incomingTransfersCache = undefined;
    incomingTransfersInflight = undefined;
    incomingTransfersSeq += 1;
    incomingTransfersEpoch = epoch;
  }
  return epoch;
}

async function listOwnershipTransfers(
  path: string,
  options: Pick<RequestOpts, "signal" | "isCurrent" | "reuseRecentSharedAuthProbe">,
): Promise<readonly AppOwnershipTransfer[] | undefined> {
  try {
    const transfers = await fetchAllPages<AppOwnershipTransfer>(path, (body) => {
      if (!Array.isArray(body.ownershipTransfers)) {
        throw new ControlApiError(502, "invalid_ownership_transfers_response", "Ownership transfers returned an invalid response.");
      }
      return body.ownershipTransfers.filter((row): row is AppOwnershipTransfer => isRecord(row) && row.state === "pending" &&
        [row.transferId, row.capsuleId, row.fromAccountId, row.toAccountId].every((value) => typeof value === "string" && value.length > 0));
    }, options);
    throwIfReadRetired(options);
    return transfers;
  } catch (error) {
    throwIfReadRetired(options);
    if (isMissingControlRoute(error)) return undefined;
    throw error;
  }
}

export async function listAppOwnershipTransfers(
  capsuleId: string,
  signal?: AbortSignal,
  owner: Pick<RequestOpts, "isCurrent"> = {},
): Promise<readonly AppOwnershipTransfer[] | undefined> {
  return await listOwnershipTransfers(`${BASE}/capsules/${encodeURIComponent(capsuleId)}/ownership-transfers?state=pending`, { signal, ...owner });
}

export async function listIncomingOwnershipTransfers(
  owner: Pick<RequestOpts, "signal" | "isCurrent" | "cache"> = {},
): Promise<readonly AppOwnershipTransfer[] | undefined> {
  throwIfAborted(owner.signal);
  throwIfReadRetired(owner);
  const epoch = syncIncomingTransfersEpoch();
  const bypass = owner.cache === "no-store";
  if (
    !bypass &&
    incomingTransfersCache &&
    Date.now() - incomingTransfersCache.cachedAt < INCOMING_TRANSFERS_CACHE_MS
  ) {
    return incomingTransfersCache.value;
  }
  if (!bypass && incomingTransfersInflight) {
    return await withAppReadScope(incomingTransfersInflight, owner);
  }
  const transportEpoch = getControlSessionEpoch();
  const requestSeq = ++incomingTransfersSeq;
  const path = `${BASE}/ownership-transfers?state=pending`;
  if (bypass) {
    const transfers = await listOwnershipTransfers(path, owner);
    if (
      epoch === getAppOwnershipEpoch() &&
      transportEpoch === getControlSessionEpoch() &&
      requestSeq === incomingTransfersSeq &&
      !owner.signal?.aborted &&
      (owner.isCurrent?.() ?? true)
    ) {
      incomingTransfersCache = { value: transfers, cachedAt: Date.now() };
    }
    return transfers;
  }
  const request = listOwnershipTransfers(path, {
    reuseRecentSharedAuthProbe: true,
  })
    .then((transfers) => {
      if (
        epoch === getAppOwnershipEpoch() &&
        transportEpoch === getControlSessionEpoch() &&
        requestSeq === incomingTransfersSeq
      ) {
        incomingTransfersCache = { value: transfers, cachedAt: Date.now() };
      }
      return transfers;
    })
    .finally(() => {
      if (incomingTransfersInflight === request) {
        incomingTransfersInflight = undefined;
      }
    });
  incomingTransfersInflight = request;
  return await withAppReadScope(request, owner);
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
