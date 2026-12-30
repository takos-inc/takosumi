/**
 * Control-plane App/Capsule read-only projections: app detail view, capsule
 * read, capsule activity, and installed-app inventory.
 *
 * Kept separate from transfer and management mutations so Home (`/`), Store
 * (`/new`), and Runs (`/runs/:id`) never download settings/uninstall/sharing
 * client code.
 */

import {
  controlFetch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import { routeModule } from "./route-module.ts";
import { safeInstalledAppIcon } from "./safe-app-icon.ts";
import type { ResolvedGitPlanPollCadence } from "./git-plan-reconcile.ts";
import {
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  fetchAllPages,
  isRecord,
  query,
  type ActivityEvent,
  type Capsule,
  type CapsuleStatus,
  type ProviderBindingSet,
  type PublicStateVersion,
  type PublicWorkspaceMember,
  type ResourceFetcherInfoCompatibility,
  type Workspace,
} from "./control-api-core.ts";

export { safeInstalledAppIcon };
export {
  getCapsuleApp,
  type CapsuleAppReadOptions,
} from "./control-api-app-view.ts";
export {
  listInstalledApps,
  type InstalledAppsResult,
} from "./control-api-installed-apps.ts";

const loadGitPlanReconcile = routeModule(() => import("./git-plan-reconcile.ts"));
const FALLBACK_TRANSIENT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

function fallbackTransientRetryDelayMs(attempt: number): number {
  return FALLBACK_TRANSIENT_RETRY_DELAYS_MS[
    Math.min(Math.max(0, attempt - 1), FALLBACK_TRANSIENT_RETRY_DELAYS_MS.length - 1)
  ]!;
}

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
    let delayMs: number;
    try {
      const { gitPlanReconcileDelayMs } = await loadGitPlanReconcile();
      delayMs = gitPlanReconcileDelayMs({
        stalledRounds: attempt,
        minDelayMs: cadence.minDelayMs,
        maxDelayMs: cadence.maxDelayMs,
        jitter: cadence.jitter(),
      });
    } catch {
      // Offline or chunk fetch failure must never poison the ES module cache or
      // abort transient read recovery.
      delayMs = fallbackTransientRetryDelayMs(attempt);
    }
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    await cadence.wait(delayMs);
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

export function isCapsuleResponse(value: unknown): value is Capsule {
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

export async function getCapsule(
  id: string,
  options: Pick<RequestOpts, "isCurrent" | "signal" | "cache" | "reuseRecentSharedAuthProbe"> = {},
): Promise<Capsule> {
  const body = await controlFetch<{ capsule: Capsule;
    customerApprovalRequired?: true | false | "unavailable";
    operatorApprovalRequired?: true | false | "unavailable" }>(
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
  if (body.customerApprovalRequired !== undefined &&
    body.customerApprovalRequired !== true && body.customerApprovalRequired !== false &&
    body.customerApprovalRequired !== "unavailable") {
    throw new ControlApiError(502, "invalid_capsule_response", "Capsule Runner admission was invalid.");
  }
  if (body.operatorApprovalRequired !== undefined &&
    body.operatorApprovalRequired !== true && body.operatorApprovalRequired !== false &&
    body.operatorApprovalRequired !== "unavailable") {
    throw new ControlApiError(502, "invalid_capsule_response", "Capsule operator admission was invalid.");
  }
  return { ...body.capsule, ...(body.customerApprovalRequired !== undefined
    ? { customerApprovalRequired: body.customerApprovalRequired } : {}),
    ...(body.operatorApprovalRequired !== undefined
      ? { operatorApprovalRequired: body.operatorApprovalRequired } : {}) };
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
    customerApprovalRequired?: true | false | "unavailable";
    operatorApprovalRequired?: true | false | "unavailable";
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
    (body.customerApprovalRequired !== undefined && body.customerApprovalRequired !== true &&
      body.customerApprovalRequired !== false && body.customerApprovalRequired !== "unavailable") ||
    (body.operatorApprovalRequired !== undefined && body.operatorApprovalRequired !== true &&
      body.operatorApprovalRequired !== false && body.operatorApprovalRequired !== "unavailable") ||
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
    capsule: { ...body.capsule,
      ...(body.customerApprovalRequired !== undefined
        ? { customerApprovalRequired: body.customerApprovalRequired } : {}),
      ...(body.operatorApprovalRequired !== undefined
        ? { operatorApprovalRequired: body.operatorApprovalRequired } : {}) },
    authorityGuard: body.installConfigReAdoption.authorityGuard,
    ...(body.installConfigReAdoption.configurationPlanResumable === true
      ? { configurationPlanResumable: true }
      : {}),
  };
}

/** Activity already authorized for one app, including a shared app. */
export async function listCapsuleActivity(
  capsuleId: string,
  limit = 100,
  opts: Pick<RequestOpts, "signal" | "isCurrent" | "reuseRecentSharedAuthProbe"> & {
    readonly stateVersionId?: string;
  } = {},
): Promise<readonly ActivityEvent[]> {
  const { stateVersionId, ...requestOpts } = opts;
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
    }>(`${BASE}/capsules/${encodeURIComponent(capsuleId)}/activity${query({ limit, stateVersionId, cursor })}`, requestOpts);
    if (!body || !Array.isArray(body.events) || body.incomplete === true) break;
    events.push(...body.events.slice(0, limit - events.length));
    if (events.length === limit || body.nextCursor === undefined) return events;
    if (typeof body.nextCursor !== "string" || !body.nextCursor || cursors.has(body.nextCursor)) break;
    cursor = body.nextCursor;
    cursors.add(cursor);
  }
  throw new ControlApiError(502, "incomplete_capsule_activity_response", "App activity window could not be read completely.");
}

// --- StateVersions reads ---------------------------------------------------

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
  let responseStatus: number | undefined;
  const body = await withControlDeadline("State version read", scope, (options) =>
    controlFetch<{ stateVersion: PublicStateVersion }>(
      `${BASE}/state-versions/${encodeURIComponent(stateVersionId)}`,
      { ...options, onResponseStatus: (status) => { responseStatus = status; } },
    )
  ).catch((failure: unknown) => {
    throwIfReadRetired(scope);
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  });
  return body.stateVersion;
}

export async function getWorkspace(
  workspaceId: string,
  options: ControlReadScope = {},
): Promise<Workspace> {
  const body = await controlFetch<{ readonly workspace: Workspace }>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}`,
    options,
  );
  return body.workspace;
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

export async function getCapsuleProviderBindingSet(
  capsuleId: string,
  options: Pick<
    RequestOpts,
    "signal" | "isCurrent" | "reuseRecentSharedAuthProbe"
  > = {},
): Promise<ProviderBindingSet | null> {
  const body = await controlFetch<{
    providerBindingSet: ProviderBindingSet | null;
  }>(`${BASE}/capsules/${encodeURIComponent(capsuleId)}/provider-bindings`, options);
  return body.providerBindingSet;
}
