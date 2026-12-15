/**
 * Core transport, error types, shared DTO mirrors, ownership probe caches, and
 * lightweight workspace/usage/activity reads for `/api/v1/*`.
 *
 * Kept free of runtime `takosumi-contract` imports so shell, account,
 * notifications, connections, and run screens stay lean.
 */

import type { Run, RunLogs, SourceSnapshot } from "./run-source-read-models.ts";
import { ControlApiError } from "./control-api-error.ts";
import {
  beginControlSessionVerification,
  clearControlSessionProjections,
  controlFetch,
  getControlSessionEpoch,
  registerControlSessionReset,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import { SharedAuthSessionPreflightError } from "./shared-auth-session-preflight.ts";
import type {
  ActivityEvent as ContractActivityEvent,
  BackupRecord as ContractBackupRecord,
  CredentialRecipe as ContractCredentialRecipe,
  InstallConfig as ContractInstallConfig,
  Capsule as ContractCapsule,
  CapsuleProviderPackage as ContractCapsuleProviderPackage,
  CapsuleRootProviderRequirement as ContractCapsuleRootProviderRequirement,
  JsonValue as ContractJsonValue,
  ProviderBinding as ContractProviderBinding,
  ProviderBindings as ContractProviderBindings,
  ProviderBindingSet as ContractProviderBindingSet,
  ProviderConnection as ContractProviderConnection,
  ConnectionUsageBudget,
  ConnectionUsageQuotaItem,
  ConnectionUsageSummary,
  ProviderResolution as ContractProviderResolution,
  RepositoryInstallUxCompatibilityResult as ContractRepositoryInstallUxCompatibilityResult,
  PublicStateVersion as ContractPublicStateVersion,
  Run as ContractRun,
  RunCostInfo as ContractRunCostInfo,
  RunLogsResponse as ContractRunLogsResponse,
  Source as ContractSource,
  SourceBuildConfig,
  SourceSnapshot as ContractSourceSnapshot,
  Workspace as ContractWorkspace,
  PublicWorkspaceListPage as ContractPublicWorkspaceListPage,
  UsageEvent as ContractUsageEvent,
  CapsuleAppView as ContractCapsuleAppView,
  RunPlanOrigin as ContractRunPlanOrigin,
  RunPolicyReason as ContractRunPolicyReason,
} from "takosumi-contract";

export { ControlApiError };
export { beginControlSessionVerification, clearControlSessionProjections, controlFetch };
export { ControlReadTransportError } from "./control-transport.ts";

export type {
  RunType,
  RunStatus,
  RunPolicyStatus,
  RunChangeSummary,
  RunPlanResource,
  RunApplyExpectedGuard,
  RunServiceDataRestoreResult,
  Run,
  RunDiagnostic,
  RunAuditEvent,
  RunLogs,
  SourceSnapshotOrigin,
  SourceSnapshot,
} from "./run-source-read-models.ts";

export type {
  CapsuleAppAction,
  CapsuleAppIncompleteSection,
  CapsuleAppProblem,
  CapsuleAppProblemCode,
  CapsuleAppRunSummary,
  CapsuleAppScreen,
  CapsuleAppState,
  CapsuleAppUninstall,
  CapsuleAppVersion,
  RunPolicyLayer,
  RunPolicyReasonCode,
} from "takosumi-contract";

export type CapsuleAppView = ContractCapsuleAppView;
export type RunPolicyReason = ContractRunPolicyReason;
export type RunPlanOrigin = ContractRunPlanOrigin;

export interface ControlApiErrorSummary {
  readonly category: "http" | "timeout" | "transport" | "unknown";
  readonly status: number;
  readonly code?: string;
}

function summarizeControlError(error: unknown): ControlApiErrorSummary {
  if (error instanceof ControlApiError) {
    return {
      category:
        error.status === 0 || error.code === "request_timeout"
          ? "timeout"
          : "http",
      status: error.status,
      ...(error.code ? { code: error.code } : {}),
    };
  }
  if (error instanceof Error) {
    return { category: "transport", status: 0 };
  }
  return { category: "unknown", status: 0 };
}

/**
 * The server may have committed a mutation even though its response was not
 * observed. Callers must reconcile the exact operation rather than blindly
 * issuing another mutation.
 */
export class ControlApiIndeterminateError extends ControlApiError {
  readonly operation: "apply" | "source_create" | "source_patch" | "rollback_plan" | "configuration_plan";
  readonly isIndeterminate = true;
  readonly causeSummary?: ControlApiErrorSummary;

  constructor(
    operation: ControlApiIndeterminateError["operation"],
    message: string,
    cause?: unknown,
  ) {
    super(0, "request_indeterminate", message);
    this.name = "ControlApiIndeterminateError";
    this.operation = operation;
    if (cause !== undefined) this.causeSummary = summarizeControlError(cause);
  }
}

export const BASE = "/api/v1";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Keep a received client rejection when its response body never finishes. */
export function clientRejectionOnDeadline(status: number | undefined, failure: unknown): ControlApiError | undefined {
  if (status !== undefined && status >= 400 && status < 500 &&
    failure instanceof ControlApiError && failure.code === "request_timeout") {
    return new ControlApiError(status, undefined, `HTTP ${status}`, undefined, true);
  }
}

export function query(
  params: Record<string, string | number | boolean | undefined>,
): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? "?" + s : "";
}

/**
 * Follows the keyset `nextCursor` of a now-capped list endpoint (spec §30
 * pagination) until it is exhausted, concatenating every page so the dashboard
 * keeps its previous "load the whole list" behaviour. `extract` pulls the array
 * field out of each page body. A defensive page ceiling guards against a server
 * that never stops returning a cursor.
 */
export async function fetchAllPages<T>(
  basePath: string,
  extract: (
    body: { nextCursor?: string } & Record<string, unknown>,
  ) => readonly T[],
  opts: Pick<RequestOpts, "signal" | "cache" | "isCurrent" | "reuseRecentSharedAuthProbe"> & {
    readonly readPage?: (path: string) => Promise<{ nextCursor?: string } & Record<string, unknown>>;
  } = {},
): Promise<readonly T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 10_000; guard += 1) {
    const sep = basePath.includes("?") ? "&" : "?";
    const path =
      cursor === undefined
        ? basePath
        : `${basePath}${sep}cursor=${encodeURIComponent(cursor)}`;
    const body = opts.readPage ? await opts.readPage(path) : await controlFetch<
      { nextCursor?: string } & Record<string, unknown>
    >(path, opts);
    all.push(...extract(body));
    if (typeof body.nextCursor !== "string" || body.nextCursor === "") break;
    cursor = body.nextCursor;
  }
  return all;
}

export function isMutationOutcomeUnknown(error: unknown): boolean {
  // The guarded transport has not dispatched the mutation if health failed.
  if (error instanceof SharedAuthSessionPreflightError) return false;
  if (error instanceof ControlApiIndeterminateError) return true;
  if (error instanceof ControlApiError) {
    return error.status === 0 || error.status >= 500;
  }
  // `fetch` rejects with a transport error when no HTTP response was
  // observed. A definite HTTP rejection is always represented by
  // ControlApiError and is handled above.
  return true;
}

/** Bound the write and preserve a client rejection even if its body stalls. */
export async function submitBoundedControlWrite<T>(label: string, path: string, options: RequestOpts): Promise<T> {
  let responseStatus: number | undefined;
  try {
    return await withControlDeadline(label, options, (scope) => controlFetch<T>(path, {
      ...options,
      ...scope,
      onResponseStatus: (status) => { responseStatus = status; },
    }));
  } catch (failure) {
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export function normalizedWorkspaceId(value: string): string {
  return typeof value === "string" ? value.trim() : "";
}

// Existing dashboard resources pass Solid's fetcher info as argument two.
export type ResourceFetcherInfoCompatibility = {
  readonly value: unknown;
  readonly refetching: unknown;
};

// ===========================================================================
// Wire shapes (local mirror of the deploy-control contract)
// ===========================================================================

export type WorkspaceType = "personal" | "organization";

export type PlanScopeScalar = string | number | boolean;

export interface ScopeBoundaryDimension {
  readonly selector: string;
  readonly allowedValues: readonly PlanScopeScalar[];
}

export interface ScopeBoundaryRule {
  readonly resourceTypePattern: string;
  readonly dimensions: Readonly<Record<string, ScopeBoundaryDimension>>;
}

export interface ScopeBoundaryPolicy {
  readonly mode?: "permissive" | "strict";
  readonly rules: readonly ScopeBoundaryRule[];
}

export type PolicyConfig = ContractInstallConfig["policy"];

export interface Workspace {
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly type: WorkspaceType;
  readonly ownerUserId: string;
  readonly billingSettings?: BillingSettings;
  readonly policy?: PolicyConfig;
  /** Set when the workspace is archived (restore via updateWorkspace). */
  readonly archivedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type BillingMode = "disabled" | "showback";

export type BillingSettings = { readonly mode: BillingMode };

export interface BackupRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly capsuleId?: string;
  readonly environment?: string;
  readonly ref: string;
  readonly digest: string;
  readonly sizeBytes: number;
  readonly serviceData?: {
    readonly ref: string;
    readonly digest: string;
    readonly sizeBytes: number;
    readonly exportedCount: number;
    readonly unsupportedCount: number;
    readonly missingCount: number;
  };
  readonly createdByRunId?: string;
  readonly createdAt: string;
}

export type UsageEventKind = string;

export interface UsageEvent {
  readonly id: string;
  readonly workspaceId: string;
  readonly capsuleId?: string;
  readonly runId?: string;
  readonly meterId?: string;
  readonly resourceFamily?: string;
  readonly resourceId?: string;
  readonly operation?: string;
  readonly resourceMetadata?: Readonly<Record<string, unknown>>;
  readonly kind: UsageEventKind;
  readonly quantity: number;
  readonly usdMicros: number;
  readonly ratingStatus: "rated" | "unrated";
  readonly source: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface RunQuotaUsageSummary {
  /** Rounded personal estimate. Only the server can decide run admission. */
  readonly rollingSlotEstimateAt?: string;
  readonly active: number;
  readonly maxConcurrent?: number;
  readonly usedToday: number;
  readonly maxPerDay?: number;
  readonly usedMonth: number;
  readonly maxPerMonth?: number;
  readonly maxDurationMs?: number;
  readonly disableAutoSync?: boolean;
  readonly resources?: {
    readonly capsules: number;
    readonly maxCapsules?: number;
    readonly sources: number;
    readonly maxSources?: number;
    readonly connections: number;
    readonly maxConnections?: number;
  };
}

export interface UsageEventsPage {
  readonly appliedOrder?: "created_desc";
  readonly usageEvents: readonly UsageEvent[];
  readonly nextCursor?: string;
  readonly runQuota?: RunQuotaUsageSummary;
}

export interface WorkspaceBilling {
  readonly settings: BillingSettings;
}

/**
 * Value-free projection of one durable Interface materialization failure.
 *
 * The control API deliberately exposes digests and counters only. In
 * particular, the dashboard never receives Interface values or diagnostic
 * payloads through this projection.
 */
export interface CapsuleInterfaceMaterializationFailure {
  readonly id: string;
  readonly capsuleId: string;
  readonly stateVersionId: string;
  readonly outputId: string;
  readonly stateGeneration: number;
  readonly blueprintsDigest: string;
  readonly totalItems: number;
  readonly nextItemIndex: number;
  readonly attempts: number;
  readonly error: {
    readonly code: string;
    readonly detailDigest: string;
    readonly recordedAt: string;
  };
  readonly deadLetteredAt: string;
  readonly failureDigest: string;
}

export interface RetryCapsuleInterfaceMaterializationFailureInput {
  readonly failureDigest: string;
  readonly stateVersionId: string;
  readonly stateGeneration: number;
}

export interface CapsuleInterfaceMaterializationRetryReceipt {
  readonly id: string;
  readonly capsuleId: string;
  readonly stateVersionId: string;
  readonly stateGeneration: number;
  readonly blueprintsDigest: string;
  readonly status: "pending";
  readonly nextItemIndex: number;
  readonly totalItems: number;
  readonly nextRetryAt: string;
}

export interface InterfaceMaterializationFailureListOptions {
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export type CapsuleStatus =
  | "pending"
  | "active"
  | "stale"
  | "error"
  | "disabled"
  | "uninstalled"
  | "destroyed";

/** Two-stage uninstall progress (see `uninstall` on the public Capsule). */
export type CapsuleUninstall = NonNullable<ContractCapsule["uninstall"]>;

export interface Capsule {
  readonly id: string;
  readonly workspaceId?: string;
  /** Exact compatibility evidence pinned by the retained install configuration. */
  readonly compatibilityReportId?: string;
  /** Owning Project, when exposed by the public Capsule projection. */
  readonly projectId?: string;
  readonly name: string;
  readonly displayName?: ContractCapsule["displayName"];
  readonly slug: string;
  readonly sourceId?: string;
  readonly installConfigId: string;
  /** Applied SourceSnapshot provenance; absent before the first successful Apply. */
  readonly adoptedSourceRevision?: NonNullable<
    ContractCapsule["adoptedSourceRevision"]
  >;
  readonly environment: string;
  readonly currentStateVersionId?: string;
  readonly currentStateGeneration: number;
  readonly status: CapsuleStatus;
  readonly freshness?: "fresh" | "stale";
  readonly autoUpdate?: boolean;
  readonly uninstall?: CapsuleUninstall;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ProviderBinding = ContractProviderBinding;
export type ProviderBindings = ContractProviderBindings;
export type ProviderBindingSet = ContractProviderBindingSet;

export type ProviderResolution = ContractProviderResolution;

export interface InstallConfig {
  readonly id: string;
  readonly workspaceId?: string;
  readonly name: string;
  readonly sourceSelector?: ContractInstallConfig["sourceSelector"];
  readonly modulePath?: string;
  readonly sourceBuild?: SourceBuildConfig;
  readonly lifecycleActions?: ContractInstallConfig["lifecycleActions"];
  readonly policy: ContractInstallConfig["policy"];
  readonly variableMapping: Readonly<Record<string, unknown>>;
  readonly variablePresentation?: ContractInstallConfig["variablePresentation"];
  readonly installExperience?: ContractInstallConfig["installExperience"];
  readonly outputAllowlist: Readonly<Record<string, OutputAllowlistEntry>>;
  readonly interfaceBlueprints?: ContractInstallConfig["interfaceBlueprints"];
  readonly store?: ContractInstallConfig["store"];
  readonly createdAt: string;
  readonly updatedAt: string;
}

type OutputAllowlistEntry = ContractInstallConfig["outputAllowlist"][string];

/** Provider-neutral plan showback projection. */
export interface RunCostInfo {
  readonly runId: string;
  readonly billingMode: "disabled" | "showback";
  readonly estimatedUsdMicros: number;
  readonly ratingStatus: "not_applicable" | "rated" | "unrated";
  readonly blocked: boolean;
  readonly reasons: readonly string[];
  readonly extension?: Readonly<Record<string, ContractJsonValue>>;
}

export type RunGroupStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled";

/** `GET|POST /api/v1/run-groups/:id` body (RunGroupWithRuns projection). */
export interface RunGroupWithRuns {
  readonly runGroup: {
    readonly id: string;
    readonly workspaceId: string;
    readonly status?: RunGroupStatus;
    readonly type?: string;
    /** Recorded member graph; the dashboard reads recognized pre-plan failures. */
    readonly graphJson?: string;
  };
  readonly runs: readonly Run[];
}

export interface Source {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly url: string;
  readonly defaultRef: string;
  readonly defaultPath: string;
  readonly authConnectionId?: string;
  readonly status: "active" | "disabled" | "error";
  readonly autoSync: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SourcePatchRequest {
  readonly name?: string;
  readonly defaultRef?: string;
  readonly defaultPath?: string;
  readonly authConnectionId?: string | null;
  readonly status?: Source["status"];
  readonly autoSync?: boolean;
}

export interface CapsuleSourceIdentity {
  readonly workspaceId?: string;
  readonly sourceId: string;
  readonly url: string;
  readonly defaultPath: string;
}

/**
 * Browser-safe StateVersion ledger projection. State refs and digests
 * remain on the internal runner seam.
 */
export interface PublicStateVersion {
  readonly id: string;
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly environment: string;
  readonly generation: number;
  readonly createdByRunId: string;
  readonly createdAt: string;
}

export interface ActivityEvent {
  readonly id: string;
  readonly workspaceId: string;
  readonly actorId?: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly runId?: string;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: string;
}

export type ConnectionStatus = ContractProviderConnection["status"];
export type ConnectionScopeKind = ContractProviderConnection["scope"];
export type ConnectionScopeHints = NonNullable<
  ContractProviderConnection["scopeHints"]
>;
export type ProviderConnectionMaterialization =
  ContractProviderConnection["materialization"];
export type ProviderConnection = ContractProviderConnection;
export type {
  ConnectionUsageBudget,
  ConnectionUsageQuotaItem,
  ConnectionUsageSummary,
};

export type CredentialRecipe = ContractCredentialRecipe;

export type CapsuleCompatibilityLevel = "ready" | "needs_patch" | "unsupported";

export interface CapsuleCompatibilityDiagnostic {
  readonly code?: string;
  readonly severity: "info" | "warning" | "error";
  readonly compatibilityImpact?: "none" | "needs_patch" | "unsupported";
  readonly message: string;
  readonly detail?: string;
  readonly path?: string;
  readonly context?: Readonly<Record<string, string>>;
}

export type CapsuleCompatibilityProviderPackage =
  ContractCapsuleProviderPackage;
export type CapsuleCompatibilityRootProviderRequirement =
  ContractCapsuleRootProviderRequirement;

export interface CapsuleCompatibilityResource {
  readonly type: string;
  readonly count?: number;
  readonly allowed: boolean;
}

export type RepositoryInstallUxPreview =
  ContractRepositoryInstallUxCompatibilityResult;

export interface CapsuleCompatibilityResult {
  readonly reportId?: string;
  readonly compatibilityCheckRunId?: string;
  readonly sourceSnapshotId?: string;
  readonly level: CapsuleCompatibilityLevel;
  readonly summary: string;
  readonly diagnostics: readonly CapsuleCompatibilityDiagnostic[];
  readonly providerPackages: readonly CapsuleCompatibilityProviderPackage[];
  readonly rootProviderRequirements: readonly CapsuleCompatibilityRootProviderRequirement[];
  readonly resources: readonly CapsuleCompatibilityResource[];
  readonly rootModuleVariables: readonly string[];
  readonly installConfigId?: string;
  readonly repositoryInstallUx?: RepositoryInstallUxPreview;
  readonly sourceId?: string;
  readonly source?: "api";
}

type AssertAssignable<Expected, Actual extends Expected> = true;

type _ContractResponseAssignableToDashboardMirrors = [
  AssertAssignable<Workspace, ContractWorkspace>,
  AssertAssignable<Capsule, ContractCapsule>,
  AssertAssignable<InstallConfig, ContractInstallConfig>,
  AssertAssignable<Run, ContractRun>,
  AssertAssignable<RunLogs, ContractRunLogsResponse>,
  AssertAssignable<Source, ContractSource>,
  AssertAssignable<SourceSnapshot, ContractSourceSnapshot>,
  AssertAssignable<PublicStateVersion, ContractPublicStateVersion>,
  AssertAssignable<ActivityEvent, ContractActivityEvent>,
  AssertAssignable<ProviderConnection, ContractProviderConnection>,
  AssertAssignable<UsageEvent, ContractUsageEvent>,
  AssertAssignable<RunCostInfo, ContractRunCostInfo>,
  AssertAssignable<BackupRecord, ContractBackupRecord>,
  AssertAssignable<ProviderBinding, ContractProviderBinding>,
  AssertAssignable<ProviderBindingSet, ContractProviderBindingSet>,
];

// ===========================================================================
// Workspaces, Usage, Members, Activity & Notification Ack
// ===========================================================================

export interface WorkspaceListPage {
  readonly workspaces: readonly Workspace[];
  readonly total?: number;
  readonly returned: number;
  readonly limit: number;
  readonly truncated: boolean;
  readonly nextCursor?: string;
  readonly pinnedWorkspaceId?: string;
}
type WorkspaceEnvelope = {
  readonly workspace: Workspace;
};

export const DASHBOARD_WORKSPACE_LIST_LIMIT = 50;

export async function listWorkspacePage(
  options: {
    readonly includeArchived?: boolean;
    readonly limit?: number;
    readonly cursor?: string;
    readonly order?: "created_asc" | "updated_desc";
    readonly selectedWorkspaceId?: string;
    readonly includeTotal?: boolean;
  } = {},
  scope: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<WorkspaceListPage> {
  return await controlFetch<ContractPublicWorkspaceListPage>(
    `${BASE}/workspaces${query({
      includeArchived: options.includeArchived,
      limit: options.limit ?? DASHBOARD_WORKSPACE_LIST_LIMIT,
      cursor: options.cursor,
      order: options.order ?? "updated_desc",
      selectedWorkspaceId: options.selectedWorkspaceId,
      includeTotal: options.includeTotal,
    })}`,
    scope,
  );
}

export async function listWorkspaces(
  options: {
    readonly selectedWorkspaceId?: string;
    readonly limit?: number;
  } = {},
  scope: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<readonly Workspace[]> {
  return (
    await listWorkspacePage({
      limit: options.limit,
      order: "updated_desc",
      selectedWorkspaceId: options.selectedWorkspaceId,
    }, scope)
  ).workspaces;
}

export async function createWorkspace(input: {
  readonly handle: string;
  readonly displayName?: string;
  readonly type?: WorkspaceType;
}, options: Pick<RequestOpts, "beforeDispatch"> = {}): Promise<Workspace> {
  const body = await controlFetch<WorkspaceEnvelope>(`${BASE}/workspaces`, {
    ...options,
    method: "POST",
    body: {
      handle: input.handle,
      displayName: input.displayName ?? input.handle,
      type: input.type ?? "personal",
    },
  });
  return body.workspace;
}

export async function getWorkspace(workspaceId: string, options: ControlReadScope = {}): Promise<Workspace> {
  const body = await controlFetch<WorkspaceEnvelope>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}`,
    options,
  );
  return body.workspace;
}

export async function getWorkspaceBilling(
  workspaceId: string,
): Promise<WorkspaceBilling> {
  const body = await controlFetch<{ billing: WorkspaceBilling }>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/billing`,
  );
  return body.billing;
}

export async function listWorkspaceUsagePage(
  workspaceId: string,
  options: {
    readonly cursor?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<UsageEventsPage> {
  const body = await controlFetch<UsageEventsPage>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/usage${query({
      cursor: options.cursor,
      limit: options.limit,
    })}`,
    { signal: options.signal, identifyReadTransportFailure: !!options.cursor },
  );
  return {
    usageEvents: body.usageEvents ?? [],
    ...(typeof body.nextCursor === "string" && body.nextCursor !== ""
      ? { nextCursor: body.nextCursor }
      : {}),
    ...(body.runQuota ? { runQuota: body.runQuota } : {}),
  };
}

/** Per-app showback aggregate (sum of the Capsule's recorded usage). */
export interface CapsuleUsageSummary {
  readonly capsuleId: string;
  readonly usdMicros: number;
  readonly eventCount: number;
  readonly ratedEventCount: number;
  readonly unratedEventCount: number;
}

export type ControlWorkspaceRole = "owner" | "admin" | "member" | "viewer";
export type ControlMembershipStatus = "active" | "invited" | "suspended";

export interface PublicWorkspaceMember {
  readonly id: string;
  readonly workspaceId: string;
  readonly accountId: string;
  readonly roles: readonly ControlWorkspaceRole[];
  readonly status: ControlMembershipStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Account profile name; absent when the account has none. */
  readonly displayName?: string;
  /** Present only for owner/admin callers of the member list. */
  readonly email?: string;
}

export async function listMembers(
  workspaceId: string,
  options: ControlReadScope = {},
): Promise<readonly PublicWorkspaceMember[]> {
  const body = await controlFetch<{
    members?: readonly PublicWorkspaceMember[];
  }>(`${BASE}/workspaces/${encodeURIComponent(workspaceId)}/members`, options);
  return body.members ?? [];
}

export async function listActivity(
  workspaceId: string,
  limit?: number,
  opts: { readonly signal?: AbortSignal } = {},
): Promise<readonly ActivityEvent[]> {
  const body = await controlFetch<{ events?: readonly ActivityEvent[] }>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/activity${query({ limit })}`,
    { signal: opts.signal },
  );
  return body.events ?? [];
}

/** Persist the signed-in account's notification acknowledgement watermark on the server. */
export async function acknowledgeNotificationsOnServer(
  acknowledgedAt?: string,
): Promise<{ readonly acknowledgedAt: string }> {
  return await controlFetch(`${BASE}/dashboard/notifications/acknowledge`, {
    method: "POST",
    body: acknowledgedAt ? { acknowledgedAt } : {},
  });
}

export async function listPersonalUsagePage(workspaceId?: string, options: {
  readonly cursor?: string;
  readonly limit?: number;
  readonly order?: "created_desc";
  readonly signal?: AbortSignal;
  readonly reuseRecentSharedAuthProbe?: boolean;
} = {}): Promise<UsageEventsPage> {
  // Kept as a positional compatibility argument for existing views only.
  void workspaceId;
  const body = await controlFetch<UsageEventsPage>(
    `${BASE}/usage${query({ cursor: options.cursor, limit: options.limit, order: options.order })}`,
    {
      signal: options.signal,
      identifyReadTransportFailure: !!options.cursor,
      ...(options.reuseRecentSharedAuthProbe ? { reuseRecentSharedAuthProbe: true } : {}),
    },
  );
  return {
    usageEvents: body.usageEvents ?? [],
    ...(body.appliedOrder === "created_desc" ? { appliedOrder: body.appliedOrder } : {}),
    ...(body.nextCursor ? { nextCursor: body.nextCursor } : {}),
    ...(body.runQuota ? { runQuota: body.runQuota } : {}),
  };
}

// ===========================================================================
// Shared Helpers & App Ownership Probe Cache
// ===========================================================================

/** A best-effort run id extractor for the opaque plan/sync run envelopes. */
export function extractRunId(envelope: unknown): string | undefined {
  if (typeof envelope !== "object" || envelope === null) return undefined;
  const obj = envelope as Record<string, unknown>;
  // Current public response: { run: { id } }. Older/internal wrappers stay here
  // for operator-only seams and tests; a bare { id } is accepted too.
  for (const wrap of ["planRun", "applyRun", "planPreview", "run"] as const) {
    const nested = obj[wrap];
    if (nested && typeof nested === "object") {
      const id = (nested as Record<string, unknown>).id;
      if (typeof id === "string") return id;
    }
  }
  return typeof obj.id === "string" ? obj.id : undefined;
}

export async function legacyWorkspaceFor404(
  workspaceId?: string,
  scope: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<string | undefined> {
  const explicit = normalizedWorkspaceId(workspaceId ?? "");
  if (explicit) return explicit;
  try {
    return (await listWorkspaces({}, scope)).find((workspace) => !workspace.archivedAt)?.id;
  } catch (error) {
    if (isMissingControlRoute(error)) return undefined;
    throw error;
  }
}

export function isMissingControlRoute(error: unknown): boolean {
  if (!(error instanceof ControlApiError) || error.status !== 404) return false;
  if (error.code === "route_not_found" || error.code === "fixture_route_not_found") return true;
  if (error.code === "not_found" && isRecord(error.body) && error.body.error === "not_found") return true;
  // Generic not_found is also used for business/resource lookup failures.
  // Compatibility requires an explicit machine-readable route marker.
  return error.code === "not_found" && isRecord(error.details) &&
    error.details.reason === "route_not_found";
}

// TASK-0118 additive app ownership client. Compatibility is selected only by
// an absent route (404), never an authorization or service failure.
export type AppRole = "owner" | "member";
export interface AccessibleApp {
  readonly capsuleId: string;
  readonly name: string;
  readonly displayName?: string | Readonly<Record<string, string>>;
  readonly iconUrl?: string;
  readonly role: AppRole;
  readonly ownerDisplayName: string;
  /** Whether the app has persisted deployment state; absent on older servers. */
  readonly applied?: boolean;
  readonly state: CapsuleAppView["state"] | "update_available";
  readonly primaryAction: CapsuleAppView["primaryAction"];
  /** Authorized launcher metadata, absent only on older servers. */
  readonly screens?: CapsuleAppView["screens"];
  readonly incomplete?: CapsuleAppView["incomplete"];
}

let appOwnershipCache: Promise<boolean> | undefined;
let appOwnershipResolved: boolean | undefined;
let appOwnershipEpoch = 0;
const ACCESSIBLE_APPS_CACHE_MS = 10_000;

export function getAppOwnershipEpoch(): number {
  return appOwnershipEpoch;
}

export function getAppOwnershipCached(): {
  readonly resolved: boolean | undefined;
  readonly inflight: Promise<boolean> | undefined;
} {
  return { resolved: appOwnershipResolved, inflight: appOwnershipCache };
}

export function setAppOwnershipResolved(available: boolean): void {
  appOwnershipResolved = available;
  appOwnershipCache = Promise.resolve(available);
}

type AppsPageBody = { nextCursor?: string } & Record<string, unknown>;
export interface AppsReadCache {
  readonly pages: Map<string, Promise<AppsPageBody>>;
  expiresAt?: number;
  all?: Promise<readonly AccessibleApp[] | undefined>;
}

type AppsReadKind = "home" | "account" | "probe";
const appsReadCaches = new Map<AppsReadKind, AppsReadCache>();

// A slow Store fallback must not renew Home, or discard a fresh account read
// when Home expires. Cursors in one list share the first response's deadline.
export function appsReadCache(kind: AppsReadKind): AppsReadCache {
  const cached = appsReadCaches.get(kind);
  if (cached && (cached.expiresAt === undefined || Date.now() < cached.expiresAt)) return cached;
  const next: AppsReadCache = { pages: new Map() };
  appsReadCaches.set(kind, next);
  return next;
}

export function normalizeAppsRouteError(path: string, error: unknown): unknown {
  // The old first-page dispatcher has no resource id and predates route_not_found.
  const appUrl = new URL(path, "https://dashboard.invalid");
  if (appUrl.pathname === `${BASE}/apps` && !appUrl.searchParams.has("cursor") &&
    error instanceof ControlApiError && error.status === 404 &&
    error.code === "not_found" && error.details === undefined && isRecord(error.body) && isRecord(error.body.error)) {
    return new ControlApiError(404, "route_not_found", error.message, error.body, error.isHttpStatusFallback);
  }
  return error;
}

/** Validate fields consumed by Home, allowing old role-only summary records. */
function isHomeAppSummary(value: unknown): boolean {
  if (!isRecord(value) || typeof value.capsuleId !== "string" || !value.capsuleId ||
    (value.role !== "owner" && value.role !== "member")) return false;
  for (const field of ["name", "state", "ownerDisplayName", "iconUrl"]) {
    if (value[field] !== undefined && typeof value[field] !== "string") return false;
  }
  if (value.applied !== undefined && typeof value.applied !== "boolean") return false;
  if (value.displayName !== undefined && typeof value.displayName !== "string" &&
    (!isRecord(value.displayName) || !Object.values(value.displayName).every((label) => typeof label === "string"))) return false;
  if (value.incomplete !== undefined && (!Array.isArray(value.incomplete) ||
    !value.incomplete.every((part) => typeof part === "string"))) return false;
  return value.screens === undefined || (Array.isArray(value.screens) && value.screens.every((screen) =>
    isRecord(screen) && typeof screen.url === "string" && typeof screen.interfaceId === "string" &&
    (screen.title === undefined || typeof screen.title === "string") &&
    (screen.category === undefined || typeof screen.category === "string") &&
    (screen.clients === undefined || (isRecord(screen.clients) &&
      (screen.clients.preferred === "web" || screen.clients.preferred === "native") &&
      (screen.clients.ios === undefined || isRecord(screen.clients.ios)) &&
      (screen.clients.android === undefined || isRecord(screen.clients.android)))) &&
    (screen.icon === undefined || (isRecord(screen.icon) &&
      (screen.icon.kind === "image" ? typeof screen.icon.url === "string" :
        screen.icon.kind === "glyph" && typeof screen.icon.glyph === "string")))));
}

export function readCachedAppsPage(cache: AppsReadCache, path: string): Promise<AppsPageBody> {
  const cached = cache.pages.get(path);
  if (cached) return cached;
  // Bound the shared transport, so every waiter sees the same result and an
  // expired request is evicted. Each view still cancels only its own wait.
  const request = withControlDeadline("Apps read", {}, (scope) =>
    controlFetch<AppsPageBody>(path, { ...scope, reuseRecentSharedAuthProbe: true }),
  ).then((body) => {
    cache.expiresAt ??= Date.now() + ACCESSIBLE_APPS_CACHE_MS;
    return body;
  }).catch((error: unknown) => {
    error = normalizeAppsRouteError(path, error);
    if (isMissingControlRoute(error)) cache.expiresAt ??= Date.now() + ACCESSIBLE_APPS_CACHE_MS;
    else if (cache.pages.get(path) === request) cache.pages.delete(path);
    throw error;
  });
  cache.pages.set(path, request);
  return request;
}

/** Reset after signing out, changing accounts, or changing app access. */
export function resetAppOwnershipCache(): void {
  appOwnershipEpoch += 1;
  appOwnershipCache = undefined;
  appOwnershipResolved = undefined;
  appsReadCaches.clear();
}

/** Read one page of account summaries. Only a missing first-page route means legacy. */
export async function listAccessibleAppsPage(
  cursor?: string,
  signal?: AbortSignal,
  q = "",
  { limit, ...owner }: Pick<RequestOpts, "cache" | "isCurrent"> & { readonly limit?: 1 } = {},
  projection?: "home",
): Promise<{
  readonly apps: readonly AccessibleApp[];
  readonly nextCursor?: string;
  /** Absent on legacy servers that ignore q. */
  readonly appliedQuery?: string;
  /** Absent only when an older server ignored the Home selector. */
  readonly projection?: "home";
} | undefined> {
  throwIfAborted(signal);
  const search = q.trim().toLowerCase();
  const path = `${BASE}/apps${query({ cursor, q: search || undefined, projection, limit })}`;
  // Keep typed searches and scoped reads out of the account-wide cache.
  const cache = search || owner.cache === "no-store" || owner.isCurrent
    ? undefined : appsReadCache(limit ? "probe" : projection ?? "account");
  const shared = cache && readCachedAppsPage(cache, path);
  let body;
  try {
    body = shared
      ? await withAppReadSignal(shared, signal)
      : await withControlDeadline("Apps read", { signal, ...owner }, (scope) =>
        controlFetch<AppsPageBody>(path, { ...scope, reuseRecentSharedAuthProbe: true }),
      );
  } catch (error) {
    throwIfReadRetired({ signal, ...owner });
    error = normalizeAppsRouteError(path, error);
    if (!isMissingControlRoute(error)) throw error;
    if (cursor === undefined) return undefined;
    throw new ControlApiError(502, "invalid_apps_response", "Apps pagination became unavailable.");
  }
  throwIfAborted(signal);
  throwIfReadRetired({ signal, ...owner });
  if (!isRecord(body) || !Array.isArray(body.apps) || !body.apps.every(isHomeAppSummary) ||
    (body.nextCursor !== undefined && (typeof body.nextCursor !== "string" || !body.nextCursor)) ||
    (body.appliedQuery !== undefined && body.appliedQuery !== search) ||
    (projection === "home" && body.projection !== undefined && body.projection !== "home")) {
    if (cache && cache.pages.get(path) === shared) cache.pages.delete(path);
    throw new ControlApiError(502, "invalid_apps_response", "Apps returned an invalid response.");
  }
  return { apps: body.apps as readonly AccessibleApp[], nextCursor: body.nextCursor || undefined,
    ...(typeof body.appliedQuery === "string" ? { appliedQuery: body.appliedQuery } : {}),
    ...(body.projection === "home" ? { projection: "home" as const } : {}) };
}

/** Home's optimized read model; the base account projection remains available to other callers. */
export function listHomeAppsPage(cursor?: string, signal?: AbortSignal, q = "") {
  return listAccessibleAppsPage(cursor, signal, q, {}, "home");
}

/** One account app read is shared by role, provider and OAuth consumers. */
export async function listAccessibleApps(
  signal?: AbortSignal,
  owner: Pick<RequestOpts, "cache" | "isCurrent"> = {},
): Promise<readonly AccessibleApp[] | undefined> {
  throwIfAborted(signal);
  if (owner.cache === "no-store" || owner.isCurrent) {
    const apps: AccessibleApp[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
      const page = await listAccessibleAppsPage(cursor, signal, "", owner);
      if (!page) return undefined;
      for (const app of page.apps) apps.push(app);
      cursor = page.nextCursor;
      if (!cursor) return apps;
      if (seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
    }
    // Removal can describe unknown impact, but never from a partial list.
    throw new ControlApiError(502, "invalid_apps_response", "Apps pagination did not finish.");
  }
  const cache = appsReadCache("account");
  if (!cache.all) {
    const request = fetchAllPages<AccessibleApp>(`${BASE}/apps`, (body) => {
      if (!Array.isArray(body.apps)) {
        throw new ControlApiError(502, "invalid_apps_response", "Apps returned an invalid response.");
      }
      return body.apps as readonly AccessibleApp[];
    }, { readPage: async (path) => {
      try {
        return await readCachedAppsPage(cache, path);
      } catch (error) {
        if (path !== `${BASE}/apps` && isMissingControlRoute(error)) {
          throw new ControlApiError(502, "invalid_apps_response", "Apps pagination became unavailable.");
        }
        throw error;
      }
    } }).catch((error: unknown) => {
      if (isMissingControlRoute(error)) return undefined;
      if (cache.all === request) cache.all = undefined;
      throw error;
    });
    cache.all = request;
  }
  return await withAppReadSignal(cache.all, signal);
}

export async function withAppReadSignal<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return await request;
  // A view leaving must not abort the shared account capability read.
  return await new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(new DOMException("Request was aborted.", "AbortError")); };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    request.then((apps) => { cleanup(); resolve(apps); }, (error: unknown) => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });
}

export async function withAppReadScope<T>(
  request: Promise<T>,
  scope: Pick<RequestOpts, "signal" | "isCurrent">,
): Promise<T> {
  throwIfAborted(scope.signal);
  throwIfReadRetired(scope);
  try {
    const result = await withAppReadSignal(request, scope.signal);
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    return result;
  } catch (error) {
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    throw error;
  }
}

export async function appOwnershipAvailable(
  signal?: AbortSignal,
  options: { readonly probeOnly?: boolean } = {},
): Promise<boolean> {
  throwIfAborted(signal);
  if (appOwnershipResolved !== undefined) return appOwnershipResolved;
  if (!appOwnershipCache) {
    const epoch = appOwnershipEpoch;
    const transportEpoch = getControlSessionEpoch();
    // Home and Store use the first launcher page. Elsewhere the shell only
    // needs to know which routes exist, even for accounts with many apps.
    const firstPage = options.probeOnly && !appsReadCache("home").pages.has(`${BASE}/apps?projection=home`)
      ? listAccessibleAppsPage(undefined, undefined, "", { limit: 1 }, "home")
      : listHomeAppsPage();
    const request = firstPage.then((page) => {
      const available = page !== undefined;
      if (
        appOwnershipCache === request &&
        epoch === appOwnershipEpoch &&
        transportEpoch === getControlSessionEpoch()
      ) {
        appOwnershipResolved = available;
      }
      return available;
    }).catch((error: unknown) => {
      if (appOwnershipCache === request) appOwnershipCache = undefined;
      throw error;
    });
    appOwnershipCache = request;
  }
  return await withAppReadSignal(appOwnershipCache, signal);
}

export async function listCapsules(
  workspaceId: string,
  options: { readonly includeDestroyed?: boolean } = {},
): Promise<readonly Capsule[]> {
  const qs = query({
    ...(options.includeDestroyed === false
      ? { includeDestroyed: "false" }
      : {}),
  });
  return await fetchAllPages<Capsule>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/capsules${qs}`,
    (body) => (body.capsules as readonly Capsule[]) ?? [],
  );
}

export async function getCapsuleProviderBindingSet(
  capsuleId: string,
  options: Pick<RequestOpts, "signal" | "isCurrent" | "reuseRecentSharedAuthProbe"> = {},
): Promise<ProviderBindingSet | null> {
  const body = await controlFetch<{
    providerBindingSet: ProviderBindingSet | null;
  }>(`${BASE}/capsules/${encodeURIComponent(capsuleId)}/provider-bindings`, options);
  return body.providerBindingSet;
}

registerControlSessionReset(resetAppOwnershipCache);
