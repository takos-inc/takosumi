/**
 * Control-plane App/Capsule read-only projections: app detail view, capsule
 * read, capsule activity, and installed-app inventory.
 *
 * Kept separate from transfer and management mutations so Home (`/`), Store
 * (`/new`), and Runs (`/runs/:id`) never download settings/uninstall/sharing
 * client code.
 */

import {
  INSTALLED_APP_PROJECTION,
  installedAppSourceIsMatchable,
  installedAppSourceUrl,
  isCanonicalRepositoryDirectoryPath,
  normalizeInstallConfigSourcePath,
  type InstalledAppSummary,
  type ListInstalledAppsResponse,
} from "takosumi-contract";
import {
  controlFetch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import { isKnownSharedAuthRouteAbsent } from "./shared-auth-session-preflight.ts";
import { routeModule } from "./route-module.ts";
import { safeInstalledAppIcon } from "./safe-app-icon.ts";
import type { ResolvedGitPlanPollCadence } from "./git-plan-reconcile.ts";
import {
  appsReadCache,
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  fetchAllPages,
  isMissingControlRoute,
  isRecord,
  legacyWorkspaceFor404,
  normalizeAppsRouteError,
  query,
  readCachedAppsPage,
  withAppReadSignal,
  type ActivityEvent,
  type Capsule,
  type CapsuleAppView,
  type CapsuleStatus,
  type PublicStateVersion,
  type ResourceFetcherInfoCompatibility,
} from "./control-api-core.ts";

export { safeInstalledAppIcon };

const loadGitPlanReconcile = routeModule(() => import("./git-plan-reconcile.ts"));
const loadControlApiInstall = routeModule(() => import("./control-api-install.ts"));
const FALLBACK_TRANSIENT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

function fallbackTransientRetryDelayMs(attempt: number): number {
  return FALLBACK_TRANSIENT_RETRY_DELAYS_MS[
    Math.min(Math.max(0, attempt - 1), FALLBACK_TRANSIENT_RETRY_DELAYS_MS.length - 1)
  ]!;
}

function defaultTransientPollCadence(): ResolvedGitPlanPollCadence {
  return {
    minDelayMs: 250,
    maxDelayMs: 2_000,
    jitter: Math.random,
    wait: (milliseconds: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds);
      }),
  };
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
  const { getInstallConfig, getSource } = await loadControlApiInstall();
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
  const body = await withControlDeadline("App read", baseScope, async (scope) => {
    if (!options.retryTransient) return await read(scope, options.reuseRecentSharedAuthProbe);
    let cadence: ResolvedGitPlanPollCadence;
    try {
      const { resolveGitPlanPollCadence } = await loadGitPlanReconcile();
      cadence = resolveGitPlanPollCadence(undefined);
    } catch {
      cadence = defaultTransientPollCadence();
    }
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    return await retryTransientControlRead(
      scope,
      () => read({ ...scope, cache: "no-store" }),
      cadence,
    );
  }).catch((failure: unknown) => {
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
  const body = await controlFetch<{ stateVersion: PublicStateVersion }>(
    `${BASE}/state-versions/${encodeURIComponent(stateVersionId)}`,
    scope,
  );
  return body.stateVersion;
}
