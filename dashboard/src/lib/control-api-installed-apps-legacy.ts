/**
 * Legacy compatibility fallback for `listInstalledApps` on older stock OSS
 * servers that ignore `projection=installed` or lack `/api/v1/apps`.
 *
 * Loaded lazily via `routeModule` from `control-api-installed-apps.ts` only
 * when legacy fallback is triggered. Uses `control-api-source-read.ts` instead
 * of `control-api-install.ts` so even legacy servers never pull
 * `git-revision-plan.ts`, `git-plan-reconcile.ts`, or `control-api-runs.ts`.
 */

import {
  declaredStoreTitle,
  installedAppSourceIsMatchable,
  installedAppSourceUrl,
  normalizeInstallConfigSourcePath,
  type InstalledAppSummary,
  type ListInstalledAppsResponse,
} from "takosumi-contract";
import {
  controlFetch,
  throwIfReadRetired,
  type ControlReadScope,
} from "./control-transport.ts";
import { safeInstalledAppIcon } from "./safe-app-icon.ts";
import {
  appsReadCache,
  BASE,
  ControlApiError,
  isMissingControlRoute,
  isRecord,
  legacyWorkspaceFor404,
  query,
  readCachedAppsPage,
  withAppReadSignal,
} from "./control-api-core.ts";
import { getCapsule } from "./control-api-apps-read.ts";
import { getInstallConfig, getSource } from "./control-api-source-read.ts";

const INSTALLED_APP_LIST_LIMIT = 200;
const INSTALLED_APP_READ_CONCURRENCY = 4;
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

interface InstalledAppsResult {
  readonly installedApps: readonly StoreInstalledApp[];
  readonly complete: boolean;
}

export async function listLegacyInstalledApps(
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
          `${BASE}/workspaces/${encodeURIComponent(legacyId)}/installed-apps`,
          scope,
        );
        if (!Array.isArray(legacy.installedApps) || typeof legacy.complete !== "boolean") {
          throw new ControlApiError(
            502,
            "invalid_installed_apps_response",
            "Installed apps returned an invalid response.",
          );
        }
        return legacy;
      }
      if (
        cursor === undefined ||
        (error instanceof ControlApiError && (error.status === 401 || error.status === 403))
      ) {
        throw error;
      }
      complete = false;
      break;
    }
    if (
      !isRecord(body) ||
      !Array.isArray(body.apps) ||
      (body.nextCursor !== undefined && typeof body.nextCursor !== "string")
    ) {
      if (cursor === undefined) {
        throw new ControlApiError(
          502,
          "invalid_installed_apps_response",
          "Installed apps returned an invalid response.",
        );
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
      if (
        !isRecord(raw) ||
        typeof raw.capsuleId !== "string" ||
        !raw.capsuleId ||
        !INSTALLED_APP_STATES.has(raw.state as string) ||
        (raw.role !== "owner" && raw.role !== "member") ||
        typeof raw.name !== "string" ||
        typeof raw.ownerDisplayName !== "string" ||
        typeof raw.primaryAction !== "string"
      ) {
        if (cursor === undefined) {
          throw new ControlApiError(
            502,
            "invalid_installed_apps_response",
            "Installed apps returned an invalid response.",
          );
        }
        complete = false;
        continue;
      }
      if (seenIds.has(raw.capsuleId)) {
        if (cursor === undefined) {
          throw new ControlApiError(
            502,
            "invalid_installed_apps_response",
            "Installed apps returned an invalid response.",
          );
        }
        complete = false;
        continue;
      }
      seenIds.add(raw.capsuleId);
      apps.push({
        capsuleId: raw.capsuleId,
        state:
          raw.state === "update_available"
            ? "installed"
            : (raw.state as InstalledAppSummary["state"]),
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
      if (
        !isRecord(config) ||
        config.id !== capsule.installConfigId ||
        (capsule.workspaceId &&
          config.workspaceId &&
          config.workspaceId !== capsule.workspaceId)
      ) {
        complete = false;
        return;
      }
      const selector = config.sourceSelector;
      const needsSource = !selector?.url || !selector.path;
      const source =
        needsSource && capsule.sourceId
          ? await getSource(capsule.sourceId, scope)
          : undefined;
      if (
        (needsSource && !source) ||
        (source && capsule.workspaceId && source.workspaceId !== capsule.workspaceId)
      ) {
        complete = false;
        return;
      }
      const sourceUrl = selector?.url ?? source!.url;
      const displaySourceUrl = installedAppSourceUrl(sourceUrl);
      if (!displaySourceUrl) {
        complete = false;
        return;
      }
      const sourcePath = normalizeInstallConfigSourcePath(
        selector?.path ?? source!.defaultPath,
      );
      const modulePath = normalizeInstallConfigSourcePath(config.modulePath ?? ".");
      const path =
        [sourcePath, modulePath].filter((part) => part !== ".").join("/") || ".";
      const storeName = config.store?.name;
      const displayName =
        storeName &&
        typeof storeName.ja === "string" &&
        typeof storeName.en === "string"
          ? storeName
          : undefined;
      if (storeName && !displayName) complete = false;
      const title = displayName && declaredStoreTitle(config.store);
      const iconUrl = safeInstalledAppIcon(config.store?.iconUrl);
      rows[index] = {
        capsuleId: capsule.id,
        name: capsule.name,
        ...(title ? { displayName: title } : {}),
        ...(iconUrl ? { iconUrl } : {}),
        state: app.state,
        ...(app.updateAvailable ? { updateAvailable: true } : {}),
        installedFrom: {
          url: displaySourceUrl,
          path,
          ...(installedAppSourceIsMatchable(sourceUrl)
            ? {}
            : { matchable: false as const }),
        },
      };
    } catch (error) {
      throwIfReadRetired(scope);
      if (error instanceof ControlApiError && error.status === 401) throw error;
      complete = false;
    }
  };
  const workers = Array.from(
    { length: Math.min(INSTALLED_APP_READ_CONCURRENCY, apps.length) },
    async () => {
      while (next < apps.length) {
        throwIfReadRetired(scope);
        await readOne(next++);
      }
    },
  );
  await Promise.all(workers);
  return {
    installedApps: rows.filter(
      (row): row is StoreInstalledApp => row !== undefined,
    ),
    complete,
  };
}
