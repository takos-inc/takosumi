/**
 * Modern installed-app inventory read (`GET /api/v1/apps?projection=installed`).
 *
 * Kept separate from `control-api-apps-read.ts` and `control-api-install.ts` so
 * cold `/new` Store never downloads capsule-detail, state-version, or install
 * mutation clients. Legacy compatibility fallback is loaded lazily via
 * `routeModule` only on older stock OSS servers where the projection route is
 * absent or ignored.
 */

import {
  INSTALLED_APP_PROJECTION,
  installedAppSourceUrl,
  isCanonicalRepositoryDirectoryPath,
  type InstalledAppSummary,
} from "takosumi-contract";
import {
  controlFetch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
} from "./control-transport.ts";
import { isKnownSharedAuthRouteAbsent } from "./shared-auth-session-preflight.ts";
import { routeModule } from "./route-module.ts";
import { safeInstalledAppIcon } from "./safe-app-icon.ts";
import {
  BASE,
  ControlApiError,
  isMissingControlRoute,
  isRecord,
  normalizeAppsRouteError,
  query,
} from "./control-api-core.ts";

const loadLegacyInstalledApps = routeModule(
  () => import("./control-api-installed-apps-legacy.ts"),
);

const INSTALLED_APP_LIST_LIMIT = 200;
const INSTALLED_APP_PAGE_LIMIT = 50;
const INSTALLED_APP_STATES = /*#__PURE__*/ new Set([
  "installing",
  "installed",
  "updating",
  "needs_attention",
  "stopped",
  "uninstall_scheduled",
  "uninstalling",
  "uninstalled",
  "update_available",
]);

type StoreInstalledApp = InstalledAppSummary & {
  readonly updateAvailable?: true;
};

export interface InstalledAppsResult {
  readonly installedApps: readonly StoreInstalledApp[];
  readonly complete: boolean;
}

function invalidInstalledAppResponse(): ControlApiError {
  return new ControlApiError(
    502,
    "invalid_installed_apps_response",
    "Installed apps returned an invalid response.",
  );
}

function isStoreInstalledApp(app: unknown): app is StoreInstalledApp {
  if (
    !isRecord(app) ||
    typeof app.capsuleId !== "string" ||
    !app.capsuleId ||
    typeof app.name !== "string" ||
    !INSTALLED_APP_STATES.has(app.state as string) ||
    app.state === "update_available" ||
    (app.updateAvailable !== undefined && app.updateAvailable !== true) ||
    (app.displayName !== undefined &&
      (!isRecord(app.displayName) ||
        typeof app.displayName.ja !== "string" ||
        typeof app.displayName.en !== "string")) ||
    (app.iconUrl !== undefined && !safeInstalledAppIcon(app.iconUrl)) ||
    !isRecord(app.installedFrom)
  ) {
    return false;
  }
  const source = app.installedFrom;
  return (
    typeof source.url === "string" &&
    source.url !== "" &&
    installedAppSourceUrl(source.url) === source.url &&
    isCanonicalRepositoryDirectoryPath(source.path) &&
    (source.matchable === undefined || source.matchable === false)
  );
}

async function runLegacyFallback(
  workspaceId: string | undefined,
  scope: ControlReadScope,
  firstPage?: Record<string, unknown>,
): Promise<InstalledAppsResult> {
  const { listLegacyInstalledApps } = await loadLegacyInstalledApps();
  throwIfAborted(scope.signal);
  throwIfReadRetired(scope);
  return await listLegacyInstalledApps(workspaceId, scope, firstPage);
}

/** Bound the whole inventory check, including cursors and older servers' detail reads. */
export function listInstalledApps(
  workspaceId?: string,
  options: Pick<ControlReadScope, "signal" | "isCurrent"> = {},
): Promise<InstalledAppsResult> {
  return withControlDeadline("Installed apps read", options, (scope) =>
    readInstalledApps(workspaceId, scope),
  );
}

async function readInstalledApps(
  workspaceId: string | undefined,
  scope: ControlReadScope,
): Promise<InstalledAppsResult> {
  const installedApps: StoreInstalledApp[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let complete = true;
  for (
    let page = 0;
    page < INSTALLED_APP_LIST_LIMIT / INSTALLED_APP_PAGE_LIMIT;
    page++
  ) {
    const path = `${BASE}/apps${query({
      projection: INSTALLED_APP_PROJECTION,
      limit: INSTALLED_APP_PAGE_LIMIT,
      cursor,
    })}`;
    try {
      const body = await controlFetch<unknown>(path, {
        ...scope,
        cache: "no-store",
        reuseRecentSharedAuthProbe: true,
      });
      throwIfReadRetired(scope);
      if (
        page === 0 &&
        isKnownSharedAuthRouteAbsent() &&
        isRecord(body) &&
        body.projection === undefined &&
        Array.isArray(body.apps)
      ) {
        // Older stock OSS understands /apps but ignores the projection.
        return runLegacyFallback(workspaceId, scope, body);
      }
      if (
        !isRecord(body) ||
        body.projection !== INSTALLED_APP_PROJECTION ||
        typeof body.complete !== "boolean" ||
        !Array.isArray(body.installedApps) ||
        body.installedApps.length > INSTALLED_APP_PAGE_LIMIT ||
        !body.installedApps.every(isStoreInstalledApp) ||
        new Set(body.installedApps.map((app) => app.capsuleId)).size !==
          body.installedApps.length ||
        body.installedApps.some((app) => seenIds.has(app.capsuleId)) ||
        (body.nextCursor !== undefined &&
          (typeof body.nextCursor !== "string" ||
            !body.nextCursor ||
            body.nextCursor.length > 4096 ||
            seenCursors.has(body.nextCursor)))
      ) {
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
      if (
        page === 0 &&
        isKnownSharedAuthRouteAbsent() &&
        isMissingControlRoute(normalizeAppsRouteError(path, error))
      ) {
        return await runLegacyFallback(workspaceId, scope);
      }
      if (
        installedApps.length === 0 ||
        (error instanceof ControlApiError &&
          (error.status === 401 || error.status === 403))
      ) {
        throw error;
      }
      return { installedApps, complete: false };
    }
  }
  return { installedApps, complete: false };
}
