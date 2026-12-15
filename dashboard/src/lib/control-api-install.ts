/**
 * Control-plane Install Attempts, InstallConfigs, Revision Plans, Sources,
 * Source Snapshots, and Stable Tag Resolution APIs.
 */

import {
  hasCredentialQueryParams,
  installedAppSourceIsMatchable,
  type CreateGitInstallAttemptRequest,
  type DiscardGitInstallPlanRequest,
  type GitInstallPlanResponse,
  type ListOpenGitInstallPlansResponse,
  type PatchGitInstallPlanRequest,
  type StableSourceTagResolutionResponse,
} from "takosumi-contract";
import { randomUuid } from "./random-uuid.ts";
import {
  controlFetch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import {
  createSourceSnapshotWait,
  sameGitRef,
  sourceRevisionMismatch,
  type SourceSnapshotWaitProgress,
} from "./source-snapshot-wait.ts";
import {
  driveGitPlanReconcile,
  gitPlanReconcileDelayMs,
  resolveGitPlanPollCadence,
  withGitPlanDeadline,
  type GitPlanPollCadence,
} from "./git-plan-reconcile.ts";
import {
  createGitRevisionPlanClient,
  isRevisionAlreadyCurrent,
  requireReviewableRevisionPlan,
} from "./git-revision-plan.ts";
import {
  appOwnershipAvailable,
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  createWorkspace,
  extractRunId,
  fetchAllPages,
  getAppOwnershipEpoch,
  isAbortError,
  isMissingControlRoute,
  isMutationOutcomeUnknown,
  isRecord,
  legacyWorkspaceFor404,
  query,
  submitBoundedControlWrite,
  type Capsule,
  type CapsuleSourceIdentity,
  type InstallConfig,
  type Source,
  type SourcePatchRequest,
  type SourceSnapshot,
} from "./control-api-core.ts";
import { getCapsule, retryTransientControlRead } from "./control-api-apps.ts";
import { getRunLogs, getRunWithOptions, planCapsule } from "./control-api-runs.ts";

export {
  gitPlanReconcileDelayMs,
  isRevisionAlreadyCurrent,
  requireReviewableRevisionPlan,
  type GitPlanPollCadence,
  type SourceSnapshotWaitProgress,
};

/** Git's canonical immutable commit spelling accepted by the Workload flow. */
const IMMUTABLE_SOURCE_REVISION = /^[0-9a-f]{40}$/iu;

/** True only for an exact 40-hex Git commit. */
export function isImmutableSourceRevision(value: string): boolean {
  return IMMUTABLE_SOURCE_REVISION.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSourceResponse(value: unknown): value is Source {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.workspaceId) &&
    isNonEmptyString(value.name) &&
    isNonEmptyString(value.url) &&
    isNonEmptyString(value.defaultRef) &&
    isNonEmptyString(value.defaultPath) &&
    (value.authConnectionId === undefined ||
      isNonEmptyString(value.authConnectionId)) &&
    (value.status === "active" ||
      value.status === "disabled" ||
      value.status === "error") &&
    typeof value.autoSync === "boolean" &&
    isNonEmptyString(value.createdAt) &&
    isNonEmptyString(value.updatedAt)
  );
}

function decodeSourceEnvelope(body: unknown): Source {
  if (!isRecord(body) || !isSourceResponse(body.source)) {
    throw new ControlApiError(
      502,
      "invalid_source_response",
      "Source returned an invalid response.",
    );
  }
  return body.source;
}

// --- Legacy install workspace bootstrap ------------------------------------

let legacyInstallWorkspace: Promise<string> | undefined;
let legacyInstallWorkspaceEpoch = -1;

function syncLegacyInstallWorkspaceEpoch(): number {
  const epoch = getAppOwnershipEpoch();
  if (legacyInstallWorkspaceEpoch !== epoch) {
    legacyInstallWorkspace = undefined;
    legacyInstallWorkspaceEpoch = epoch;
  }
  return epoch;
}

/** Only a legacy server may create the Workspace needed by its install route. */
export async function legacyInstallWorkspaceId(
  workspaceId?: string,
  scope: Pick<RequestOpts, "isCurrent"> = {},
): Promise<string | undefined> {
  throwIfReadRetired(scope);
  if (await appOwnershipAvailable()) return undefined;
  throwIfReadRetired(scope);
  const existing = await legacyWorkspaceFor404(workspaceId, scope);
  throwIfReadRetired(scope);
  if (existing) return existing;
  const epoch = syncLegacyInstallWorkspaceEpoch();
  if (!legacyInstallWorkspace) {
    // The current page may begin the shared bootstrap. Its acknowledgement
    // remains available to other current callers after the page leaves.
    const request = createWorkspace({
      handle: `personal-${randomUuid().replaceAll("-", "").slice(0, 16)}`,
      type: "personal",
    }, { beforeDispatch: () => throwIfReadRetired(scope) }).then((workspace) => workspace.id).catch((error: unknown) => {
      if (legacyInstallWorkspace === request) legacyInstallWorkspace = undefined;
      throw error;
    });
    if (epoch === getAppOwnershipEpoch()) {
      legacyInstallWorkspace = request;
    }
    const id = await request;
    throwIfReadRetired(scope);
    return id;
  }
  const id = await legacyInstallWorkspace;
  throwIfReadRetired(scope);
  return id;
}

// --- Install attempts (TASK-0115 Phase 3b) ---------------------------------

/**
 * Starts an install attempt. The key makes an unconfirmed POST safe to resend
 * unchanged: the same key and request return the same attempt.
 */
export async function createGitInstallAttempt(
  workspaceId: string | undefined,
  request: CreateGitInstallAttemptRequest,
  idempotencyKey: string,
  { isCurrent, beforeDispatch }: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> = {},
): Promise<GitInstallPlanResponse> {
  const scope = isCurrent ? { isCurrent } : {};
  const options = {
    ...scope,
    ...(beforeDispatch ? { beforeDispatch } : {}),
    method: "POST",
    headers: { "idempotency-key": idempotencyKey },
    body: request,
  } as const;
  throwIfReadRetired(scope);
  if (!await appOwnershipAvailable()) {
    const legacyId = await legacyInstallWorkspaceId(workspaceId, scope);
    if (!legacyId) throw new ControlApiError(404, "feature_unavailable", "Legacy installation is unavailable on this server.");
    return await submitBoundedControlWrite<GitInstallPlanResponse>(
      "Install attempt start", `${BASE}/workspaces/${encodeURIComponent(legacyId)}/install-plans`, options,
    );
  }
  return await submitBoundedControlWrite<GitInstallPlanResponse>("Install attempt start", `${BASE}/install-plans`, options);
}

/** Answers an attempt that waits for input (generation CAS). */
export async function answerGitInstallAttempt(
  installPlanId: string,
  answer: PatchGitInstallPlanRequest,
  options: Pick<RequestOpts, "signal" | "isCurrent" | "beforeDispatch"> = {},
): Promise<GitInstallPlanResponse> {
  return await submitBoundedControlWrite<GitInstallPlanResponse>(
    "Install answer",
    `${BASE}/install-plans/${encodeURIComponent(installPlanId)}`,
    {
      ...options, method: "PATCH", body: answer,
      ...(answer.continue && answer.installWhenReady ? { keepalive: true } : {}),
    },
  );
}

/** Discards an attempt and the never-applied app it created. */
export async function discardGitInstallAttempt(
  installPlanId: string,
  expectedGeneration: number,
  options: Pick<RequestOpts, "isCurrent"> = {},
): Promise<GitInstallPlanResponse> {
  const body: DiscardGitInstallPlanRequest = { expectedGeneration };
  let responseStatus: number | undefined;
  try {
    return await withControlDeadline("Install attempt discard", options, (scope) =>
      controlFetch<GitInstallPlanResponse>(`${BASE}/install-plans/${encodeURIComponent(installPlanId)}`, {
        ...scope,
        method: "DELETE",
        body,
        onResponseStatus: (status) => { responseStatus = status; },
      }),
    );
  } catch (failure) {
    throwIfReadRetired(options);
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  }
}

/** The caller's own unfinished attempts in one Workspace, newest first. */
export async function listOpenGitInstallAttempts(
  workspaceId?: string,
): Promise<readonly GitInstallPlanResponse[]> {
  const legacyId = await legacyWorkspaceFor404(workspaceId);
  if (!legacyId) return [];
  const body = await controlFetch<Partial<ListOpenGitInstallPlansResponse>>(
    `${BASE}/workspaces/${encodeURIComponent(legacyId)}/install-plans?open=1`,
  );
  return (body.installPlans ?? []).filter(
    (entry) => entry.installPlan?.workspaceId === legacyId,
  );
}

/** Advances exactly one durable install coordinator phase. */
export async function reconcileGitInstallPlan(
  installPlanId: string,
  options: Pick<RequestOpts, "signal" | "isCurrent"> & { readonly boundResponse?: boolean } = {},
): Promise<GitInstallPlanResponse> {
  const path = `${BASE}/install-plans/${encodeURIComponent(installPlanId)}/reconcile`;
  const request = { method: "POST", signal: options.signal, isCurrent: options.isCurrent };
  if (!options.boundResponse) {
    throwIfAborted(options.signal);
    throwIfReadRetired(options);
  }
  const response = options.boundResponse
    ? await submitBoundedControlWrite<GitInstallPlanResponse>("Install progress", path, request)
    : await controlFetch<GitInstallPlanResponse>(path, request);
  // A success status alone cannot confirm the command when its body was lost.
  if (!response?.installPlan || !response.userAction) {
    throw new ControlApiError(502, "invalid_install_reconcile_response", "Install progress returned no readable attempt.");
  }
  return response;
}

/** Read one acknowledged coordinator without advancing or claiming it. */
export async function getGitInstallPlan(
  installPlanId: string,
  options: Pick<RequestOpts, "signal" | "isCurrent"> & {
    readonly retryTransient?: boolean;
    /** Status-only callers do not need committed settings or connection labels. */
    readonly omitReviewSummary?: boolean;
  } = {},
): Promise<GitInstallPlanResponse> {
  const base = `${BASE}/install-plans/${encodeURIComponent(installPlanId)}`;
  const path = options.omitReviewSummary ? base + "?summary=0" : base;
  return await withControlDeadline("Install attempt read", options, (scope) =>
    options.retryTransient
      ? retryTransientControlRead(scope, async () => {
        const stored = await controlFetch<GitInstallPlanResponse>(path, { ...scope, cache: "no-store" });
        if (stored?.installPlan && stored.userAction) return stored;
        throw new ControlApiError(502, "invalid_install_read_response", "The stored install attempt could not be read.");
      }, resolveGitPlanPollCadence(undefined))
      : controlFetch<GitInstallPlanResponse>(path, scope));
}

type GitRevisionPlanClient = ReturnType<typeof createGitRevisionPlanClient>;
let cachedGitRevisionPlanClient: GitRevisionPlanClient | undefined;
function gitRevisionPlanClient(): GitRevisionPlanClient {
  return (cachedGitRevisionPlanClient ??= createGitRevisionPlanClient({
    basePath: BASE,
    controlFetch,
    submitBoundedControlWrite,
    retryTransientControlRead,
  }));
}

export const createGitRevisionPlan: GitRevisionPlanClient["createGitRevisionPlan"] = (
  ...args
) => gitRevisionPlanClient().createGitRevisionPlan(...args);
export const reconcileGitRevisionPlan: GitRevisionPlanClient["reconcileGitRevisionPlan"] = (
  ...args
) => gitRevisionPlanClient().reconcileGitRevisionPlan(...args);
export const createReviewableGitRevisionPlan: GitRevisionPlanClient["createReviewableGitRevisionPlan"] = (
  ...args
) => gitRevisionPlanClient().createReviewableGitRevisionPlan(...args);
export const advanceGitRevisionPlan: GitRevisionPlanClient["advanceGitRevisionPlan"] = (
  ...args
) => gitRevisionPlanClient().advanceGitRevisionPlan(...args);

/**
 * Advances an install attempt bound to a never-applied app through its own
 * reconciliation until it asks for a review (`continue_install`).
 */
export async function advanceGitInstallPlan(
  installPlanId: string,
  options: {
    readonly expectedCapsuleId: string;
    readonly timeoutMs?: number;
    readonly pollCadence?: GitPlanPollCadence;
    readonly isCurrent?: () => boolean;
  },
): Promise<GitInstallPlanResponse> {
  const cadence = resolveGitPlanPollCadence(options.pollCadence);
  return await withGitPlanDeadline("install", options.timeoutMs, async (signal) => {
    const requestScope = { signal, isCurrent: options.isCurrent };
    const reconcile = async (): Promise<GitInstallPlanResponse> => {
      try {
        return await reconcileGitInstallPlan(installPlanId, { ...requestScope, boundResponse: true });
      } catch (failure) {
        const peerReconcile = failure instanceof ControlApiError && failure.status === 409 &&
          (failure.code === "reconcile_in_progress" || failure.code === "reconcile_conflict");
        if (isAbortError(failure) || (!peerReconcile && !isMutationOutcomeUnknown(failure))) throw failure;
        const saved = await getGitInstallPlan(installPlanId, requestScope);
        const plan = saved?.installPlan;
        if (plan?.id === installPlanId && plan.operation === "install" &&
          plan.capsuleId === options.expectedCapsuleId && plan.phase === "reviewable" &&
          saved.nextAction === "review_run" && typeof plan.planRunId === "string" && plan.planRunId.length > 0 &&
          saved.userAction?.kind === "review_run" && saved.userAction.planRunId === plan.planRunId &&
          saved.userAction.capsuleId === options.expectedCapsuleId) return saved;
        throw failure;
      }
    };
    const first = await reconcile();
    throwIfAborted(signal);
    throwIfReadRetired(requestScope);
    const response = await driveGitPlanReconcile<GitInstallPlanResponse>({
      kind: "install",
      maxReconciles: 120,
      checkAbort: () => throwIfAborted(signal),
      cadence,
      initial: first,
      reconcile,
    });
    throwIfReadRetired(requestScope);
    return response;
  });
}

// --- Capsule configs -------------------------------------------------------

export const STORE_VIEW = "store" as const;

export type InstallConfigView = typeof STORE_VIEW;

export async function listInstallConfigs(
  workspaceId?: string,
  options: { readonly view?: InstallConfigView } = {},
): Promise<readonly InstallConfig[]> {
  return await fetchAllPages<InstallConfig>(
    `${BASE}/capsule-configs${query({
      workspaceId: workspaceId,
      view: options.view,
    })}`,
    (body) => (body.installConfigs as readonly InstallConfig[]) ?? [],
  );
}

export type GetInstallConfigOptions = {
  readonly signal?: AbortSignal;
  readonly isCurrent?: () => boolean;
  readonly reuseRecentSharedAuthProbe?: boolean;
};

export function getInstallConfig(
  id: string,
  options?: GetInstallConfigOptions,
): Promise<InstallConfig>;
export function getInstallConfig(
  id: string,
  options?: object,
): Promise<InstallConfig>;
export async function getInstallConfig(
  id: string,
  options?: object,
): Promise<InstallConfig> {
  const signal = isRecord(options)
    ? (options.signal as AbortSignal | undefined)
    : undefined;
  const isCurrent = isRecord(options) && typeof options.isCurrent === "function"
    ? options.isCurrent as () => boolean
    : undefined;
  const body = await controlFetch<{ installConfig: InstallConfig }>(
    `${BASE}/capsule-configs/${encodeURIComponent(id)}`,
    { signal, isCurrent, reuseRecentSharedAuthProbe: isRecord(options) && options.reuseRecentSharedAuthProbe === true },
  );
  return body.installConfig;
}

// --- Sources ---------------------------------------------------------------

export async function listSources(
  workspaceId: string,
): Promise<readonly Source[]> {
  return await fetchAllPages<Source>(
    `${BASE}/sources${query({ workspaceId: workspaceId })}`,
    (body) => (body.sources as readonly Source[]) ?? [],
  );
}

export async function getSource(
  sourceId: string,
  options: Pick<RequestOpts, "isCurrent" | "signal"> = {},
): Promise<Source> {
  const body = await controlFetch<unknown>(
    `${BASE}/sources/${encodeURIComponent(sourceId)}`,
    options,
  );
  return decodeSourceEnvelope(body);
}

export async function patchSource(
  sourceId: string,
  patch: SourcePatchRequest,
): Promise<Source> {
  const body = await controlFetch<unknown>(
    `${BASE}/sources/${encodeURIComponent(sourceId)}`,
    { method: "PATCH", body: patch },
  );
  return decodeSourceEnvelope(body);
}

function sourceIdentityMatches(
  source: Source,
  capsule: Capsule,
  identity: CapsuleSourceIdentity,
): boolean {
  return (
    capsule.workspaceId === identity.workspaceId &&
    capsule.sourceId === identity.sourceId &&
    source.workspaceId === identity.workspaceId &&
    source.id === identity.sourceId &&
    source.url === identity.url &&
    source.defaultPath === identity.defaultPath
  );
}

/** Kick a `source_sync` run. Returns the opaque run envelope. */
export async function syncSource(
  sourceId: string,
  options: {
    readonly signal?: AbortSignal;
    readonly intent?: "observe" | "manual_plan";
    readonly expectedRef?: string;
  } = {},
): Promise<unknown> {
  return await controlFetch<unknown>(
    `${BASE}/sources/${encodeURIComponent(sourceId)}/sync`,
    {
      method: "POST",
      signal: options.signal,
      body: {
        ...(options.intent ? { intent: options.intent } : {}),
        ...(options.expectedRef === undefined
          ? {}
          : { expectedRef: options.expectedRef }),
      },
    },
  );
}

export async function listSourceSnapshots(
  sourceId: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<readonly SourceSnapshot[]> {
  return await fetchAllPages<SourceSnapshot>(
    `${BASE}/sources/${encodeURIComponent(sourceId)}/snapshots`,
    (body) => (body.snapshots as readonly SourceSnapshot[]) ?? [],
    { signal: options.signal },
  );
}

/** Read only as far as needed to name the snapshots already pinned by Runs. */
export async function findSourceSnapshotsByIds(
  sourceId: string,
  ids: readonly string[],
  scope: ControlReadScope = {},
): Promise<readonly SourceSnapshot[]> {
  const remaining = new Set(ids);
  const found: SourceSnapshot[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 8 && remaining.size > 0; page += 1) {
    const body = await controlFetch<{
      readonly nextCursor?: string;
      readonly snapshots?: readonly SourceSnapshot[];
    }>(`${BASE}/sources/${encodeURIComponent(sourceId)}/snapshots${query({ cursor })}`, { ...scope, cache: "no-store" });
    for (const snapshot of body.snapshots ?? []) {
      if (snapshot.sourceId === sourceId && remaining.delete(snapshot.id)) found.push(snapshot);
    }
    if (!body.nextCursor || seenCursors.has(body.nextCursor)) break;
    cursor = body.nextCursor;
    seenCursors.add(cursor);
  }
  return found;
}

async function findSourceSnapshotById(
  sourceId: string,
  sourceSnapshotId: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<SourceSnapshot | undefined> {
  const basePath = `${BASE}/sources/${encodeURIComponent(sourceId)}/snapshots`;
  let cursor: string | undefined;
  for (let guard = 0; guard < 10_000; guard += 1) {
    const sep = basePath.includes("?") ? "&" : "?";
    const path =
      cursor === undefined
        ? basePath
        : `${basePath}${sep}cursor=${encodeURIComponent(cursor)}`;
    const body = await controlFetch<{
      nextCursor?: string;
      snapshots?: readonly SourceSnapshot[];
    }>(path, { signal: options.signal });
    const found = (body.snapshots ?? []).find(
      (snapshot) => snapshot.id === sourceSnapshotId,
    );
    if (found) return found;
    if (typeof body.nextCursor !== "string" || body.nextCursor === "") {
      return undefined;
    }
    cursor = body.nextCursor;
  }
  return undefined;
}

export async function resolveStableSourceTag(
  workspaceId: string | undefined,
  url: string,
): Promise<StableSourceTagResolutionResponse> {
  let publicUrl: URL;
  try {
    publicUrl = new URL(url.trim());
  } catch {
    throw new ControlApiError(400, "invalid_request", "A public HTTPS Git URL is required.");
  }
  if (publicUrl.protocol !== "https:" || publicUrl.username || publicUrl.password || publicUrl.hash ||
    hasCredentialQueryParams(publicUrl.searchParams) || !installedAppSourceIsMatchable(url)) {
    throw new ControlApiError(400, "invalid_request", "A public HTTPS Git URL is required.");
  }
  const safeUrl = publicUrl.toString();
  const options = { method: "POST", body: { url: safeUrl } } as const;
  if (!await appOwnershipAvailable()) {
    const legacyId = await legacyInstallWorkspaceId(workspaceId);
    if (!legacyId) throw new ControlApiError(404, "feature_unavailable", "Legacy source resolution is unavailable on this server.");
    return await controlFetch<StableSourceTagResolutionResponse>(
      `${BASE}/workspaces/${encodeURIComponent(legacyId)}/source-ref-resolutions/stable-semver`, options,
    );
  }
  try {
    return await controlFetch<StableSourceTagResolutionResponse>(
      `${BASE}/source-ref-resolutions${query({ url: safeUrl })}`,
    );
  } catch (error) {
    if (!isMissingControlRoute(error)) throw error;
    const legacyId = await legacyWorkspaceFor404(workspaceId);
    if (!legacyId) throw error;
    return await controlFetch<StableSourceTagResolutionResponse>(
      `${BASE}/workspaces/${encodeURIComponent(legacyId)}/source-ref-resolutions/stable-semver`,
      options,
    );
  }
}

type SourceSnapshotWait = ReturnType<typeof createSourceSnapshotWait>;
let cachedWaitForLatestSourceSnapshot: SourceSnapshotWait | undefined;
export const waitForLatestSourceSnapshot: SourceSnapshotWait = (...args) =>
  (cachedWaitForLatestSourceSnapshot ??= createSourceSnapshotWait({
    readRun: getRunWithOptions,
    readSnapshot: findSourceSnapshotById,
    listSnapshots: listSourceSnapshots,
    readRunLogs: getRunLogs,
  }))(...args);

/**
 * Refreshes a Git-backed Capsule and creates an update plan pinned to the
 * exact SourceSnapshot produced by that manual refresh.
 */
export async function planCapsuleUpdate(
  capsuleId: string,
  options: {
    readonly timeoutMs?: number;
    /** Require this exact Source revision before starting sync/plan. */
    readonly sourceRevision?: string;
    /** Verify that the existing Source identity remains unchanged. */
    readonly sourceIdentity?: CapsuleSourceIdentity;
  } = {},
): Promise<unknown> {
  const capsule = await getCapsule(capsuleId);
  if (options.sourceRevision !== undefined) {
    if (!isImmutableSourceRevision(options.sourceRevision)) {
      throw new ControlApiError(
        400,
        "invalid_source_revision",
        "Source revision must be an exact 40-character hexadecimal commit.",
      );
    }
    if (!capsule.sourceId) {
      throw sourceRevisionMismatch(
        "This Capsule has no existing Git Source to update.",
      );
    }
    const source = await getSource(capsule.sourceId);
    const identity = options.sourceIdentity ?? {
      workspaceId: capsule.workspaceId,
      sourceId: capsule.sourceId,
      url: source.url,
      defaultPath: source.defaultPath,
    };
    if (!sourceIdentityMatches(source, capsule, identity)) {
      throw sourceRevisionMismatch(
        "The Source URL, path, or Workspace changed; review the current service again.",
      );
    }
    if (!sameGitRef(source.defaultRef, options.sourceRevision)) {
      throw sourceRevisionMismatch(
        "The requested exact Source revision is not the current readback.",
      );
    }
  }
  if (!capsule.sourceId) return await planCapsule(capsuleId, options);

  const syncEnvelope = await syncSource(capsule.sourceId, {
    intent: "manual_plan",
    ...(options.sourceRevision
      ? { expectedRef: options.sourceRevision }
      : {}),
  });
  const sourceSyncRunId = extractRunId(syncEnvelope);
  if (!sourceSyncRunId) {
    throw new ControlApiError(
      500,
      "invalid_source_sync_response",
      "Source sync did not return a Run id.",
      syncEnvelope,
    );
  }
  const snapshot = await waitForLatestSourceSnapshot(capsule.sourceId, {
    runId: sourceSyncRunId,
    ...(options.sourceRevision
      ? { expectedRef: options.sourceRevision }
      : {}),
  });
  const compatibility = await controlFetch<{
    readonly report: { readonly id: string };
  }>(
    `${BASE}/sources/${encodeURIComponent(capsule.sourceId)}/compatibility-check`,
    {
      method: "POST",
      body: {
        sourceSnapshotId: snapshot.id,
        capsuleId,
      },
    },
  );
  return await planCapsule(capsuleId, {
    ...options,
    compatibilityReportId: compatibility.report.id,
  });
}
