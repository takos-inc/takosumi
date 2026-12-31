/** Shared, read-only route inputs and installed-app target helpers for `/new`. */
import { createMemo, createResource, onCleanup } from "solid-js";
import type { InstalledAppSummary } from "takosumi-contract";
import { installConfigSourceCoordinateMatches, isCanonicalRepositoryDirectoryPath } from "takosumi-contract";
import type { VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import { pendingInstallChoices } from "../../lib/install-activity-link.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { type AccessibleApp, listAccessibleApps, listHomeAppsPage } from "../../lib/control-api-core.ts";
import { listInstalledApps } from "../../lib/control-api-installed-apps.ts";
import { openableScreens } from "../../lib/app-screens.ts";
import type { OpenRoute } from "../../lib/open-routing.ts";
import { screenOpenRoute } from "../../lib/open-choice-state.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { CHOOSE_STORE_CONFIGURATION_PARAM, withInstallAttempt } from "./install-attempt-url.ts";

// A listing with no module hint may have led to a later choice in the
// repository scan. Offer these receipts by their own id, never as an exact
// match for the root app or a different, explicitly chosen configuration.
export function relatedStoreInstalls(
  rows: readonly VerifiedInstallActivity[],
  installed: readonly InstalledAppSummary[],
  source: { readonly url: string; readonly path?: string; readonly ref?: string },
) {
  if (source.path || !rows.length) return [];
  return pendingInstallChoices(rows.filter(row =>
    row.modulePath !== "." && isCanonicalRepositoryDirectoryPath(row.modulePath) &&
    (!source.ref || row.source.ref === source.ref) &&
    installConfigSourceCoordinateMatches(row.source, { url: source.url, path: "." })
  ), installed);
}

export function storeBase(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.hash = "";
    url.search = "";
    return url.toString().replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

/** A Store hand-off (`tcsBase` + `tcsListing`), read-only presentation input. */
export function storeHandoff(search: string): { readonly base: string; readonly listingId: string } | undefined {
  const params = new URLSearchParams(search);
  const bases = params.getAll("tcsBase");
  const listings = params.getAll("tcsListing");
  if (bases.length !== 1 || listings.length !== 1) return undefined;
  const base = storeBase(bases[0]);
  const listingId = listings[0]?.trim();
  if (!base || !listingId || !/^[A-Za-z0-9_.:@/-]{1,256}$/u.test(listingId)) return undefined;
  return { base, listingId };
}

/** The catalogue and the new-install screen each own their inventory read.
 * Retire the old request on route or account changes, including on Retry. */
export function useInstalledAppsSource(
  owner: { readonly principalId: string; readonly accountId: string },
  enabled: () => boolean = () => true,
) {
  return createMemo(() => {
    if (!enabled()) return false;
    const workspaceId = currentWorkspaceId() || undefined;
    let current: AbortController | undefined;
    let disposed = false;
    onCleanup(() => {
      disposed = true;
      current?.abort();
    });
    return {
      principalId: owner.principalId,
      accountId: owner.accountId,
      workspaceId,
      read: () => {
        // Solid refetches the same source on Retry. Retire the transport too,
        // so even a late authentication error cannot affect the new read.
        current?.abort();
        const request = new AbortController();
        current = request;
        const sessionIsCurrent = currentSessionCheck();
        return listInstalledApps(workspaceId, {
          signal: request.signal,
          isCurrent: () => !disposed && request === current && sessionIsCurrent(),
        });
      },
    };
  });
}

export interface StoreInstalledProjectionHandoff {
  readonly projection: Awaited<ReturnType<typeof listInstalledApps>>;
  readonly route: string;
  readonly base: string;
  readonly listingId: string;
  readonly sourceIdentity: string;
  readonly principalId: string;
  readonly accountId: string;
  readonly workspaceId?: string;
  readonly sessionIsCurrent: () => boolean;
}

const NON_LAUNCHABLE_STATES = new Set([
  "installing",
  "updating",
  "needs_attention",
  "uninstalling",
  "uninstall_scheduled",
  "uninstalled",
  "stopped",
]);

type InstalledTargets = readonly Pick<InstalledAppSummary, "capsuleId" | "state">[];

/** Screens come from the same authorized launcher response as Home. Stop at
 * the last requested app, even if the account has many more pages. A server
 * that ignored the selector keeps its existing compatibility path. */
async function readInstalledTargets(
  targets: InstalledTargets,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  const remaining = new Set(targets.map(row => row.capsuleId));
  const found: AccessibleApp[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let index = 0; index < 100; index++) {
    const page = await listHomeAppsPage(cursor, signal);
    if (signal.aborted || !isCurrent() || !page) return undefined;
    if (page.projection !== "home") {
      if (index !== 0) return undefined;
      return (await listAccessibleApps(signal))?.filter(row => remaining.has(row.capsuleId));
    }
    for (const row of page.apps) {
      if (remaining.delete(row.capsuleId)) found.push(row);
    }
    if (!remaining.size || !page.nextCursor) return found;
    cursor = page.nextCursor;
    if (seen.has(cursor)) return undefined;
    seen.add(cursor);
  }
  return undefined;
}

export function useInstalledAppTargets(
  targets: () => InstalledTargets | undefined,
  principalId: () => string,
  accountId: () => string,
): {
  readonly checkingRoutes: () => boolean;
  readonly checkingRoute: (capsuleId: string) => boolean;
  readonly openRoutes: () => ReadonlyMap<string, OpenRoute>;
  readonly appUrls: () => ReadonlyMap<string, string>;
  /** Titles from the authorized launcher read, as Home shows them. */
  readonly appTitles: () => ReadonlyMap<string, AccessibleApp["displayName"]>;
} {
  // Retire the reader when the selection clears as well as on unmount. A
  // request for an earlier account must never follow cursors in a new one.
  const source = createMemo(() => {
    // A stopped or changing installation can still have an old screen.
    // Don't request launch targets for it, or restore it via a legacy list.
    const rows = targets()?.filter(row => !NON_LAUNCHABLE_STATES.has(row.state));
    if (!rows?.length) return false;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    return {
      rows,
      principalId: principalId(),
      accountId: accountId(),
      workspaceId: currentWorkspaceId(),
      signal: controller.signal,
    };
  });
  const [accessibleApps] = createResource(
    source,
    async ({ rows, workspaceId, signal }) => {
      const sessionIsCurrent = currentSessionCheck();
      const isCurrent = () => sessionIsCurrent() && workspaceId === currentWorkspaceId();
      const apps = await readInstalledTargets(rows, signal, isCurrent).catch(() => undefined);
      return apps && !signal.aborted && isCurrent() ? { apps, signal, sessionIsCurrent } : undefined;
    },
  );
  interface ResolvedTargets {
    readonly principalId?: string;
    readonly accountId?: string;
    readonly workspaceId?: string;
    readonly sessionIsCurrent?: () => boolean;
    readonly routes: ReadonlyMap<string, OpenRoute>;
    readonly urls: ReadonlyMap<string, string>;
    readonly titles: ReadonlyMap<string, AccessibleApp["displayName"]>;
    readonly checkedIds: ReadonlySet<string>;
  }
  const resolved = createMemo<ResolvedTargets>((previous) => {
    const empty: ResolvedTargets = {
      routes: new Map<string, OpenRoute>(),
      urls: new Map<string, string>(),
      titles: new Map(),
      checkedIds: new Set<string>(),
    };
    // Disabling a Solid resource retains its last value. Only the current
    // selection may supply launch links or handoff URLs, even after a retry.
    const selection = source();
    if (!selection) return empty;
    const result = readyOrUndefined(accessibleApps);
    if (result?.signal === selection.signal) {
      const routes = new Map<string, OpenRoute>();
      const urls = new Map<string, string>();
      const titles = new Map<string, AccessibleApp["displayName"]>();
      for (const app of result.apps) {
        if (NON_LAUNCHABLE_STATES.has(app.state)) continue;
        if (app.displayName) titles.set(app.capsuleId, app.displayName);
        const first = openableScreens(app.screens ?? [])[0];
        if (!first) continue;
        routes.set(app.capsuleId, screenOpenRoute(app.capsuleId, first));
        urls.set(app.capsuleId, first.url);
      }
      return {
        principalId: selection.principalId,
        accountId: selection.accountId,
        workspaceId: selection.workspaceId,
        sessionIsCurrent: result.sessionIsCurrent,
        routes,
        urls,
        titles,
        checkedIds: new Set(selection.rows.map((row) => row.capsuleId)),
      };
    }
    const sameScope =
      previous !== undefined &&
      previous.principalId === selection.principalId &&
      previous.accountId === selection.accountId &&
      previous.workspaceId === selection.workspaceId &&
      previous.sessionIsCurrent?.() === true;
    if (accessibleApps.loading && sameScope) {
      // Retain already-resolved same-scope routes during background additions
      // so existing apps stay Open while only newly arrived capsuleIds check.
      const activeIds = new Set(selection.rows.map((row) => row.capsuleId));
      const routes = new Map<string, OpenRoute>();
      const urls = new Map<string, string>();
      const titles = new Map<string, AccessibleApp["displayName"]>();
      const checkedIds = new Set<string>();
      for (const id of activeIds) {
        if (previous.checkedIds.has(id)) checkedIds.add(id);
        const route = previous.routes.get(id);
        if (route) routes.set(id, route);
        const url = previous.urls.get(id);
        if (url) urls.set(id, url);
        const title = previous.titles.get(id);
        if (title) titles.set(id, title);
      }
      return {
        principalId: previous.principalId,
        accountId: previous.accountId,
        workspaceId: previous.workspaceId,
        sessionIsCurrent: previous.sessionIsCurrent,
        routes,
        urls,
        titles,
        checkedIds,
      };
    }
    return empty;
  });
  return {
    checkingRoutes: () => !!source() && accessibleApps.loading,
    checkingRoute: (capsuleId: string) => {
      const selection = source();
      return Boolean(
        selection &&
        accessibleApps.loading &&
        selection.rows.some((row) => row.capsuleId === capsuleId) &&
        !resolved().checkedIds.has(capsuleId),
      );
    },
    openRoutes: () => resolved().routes,
    appUrls: () => resolved().urls,
    appTitles: () => resolved().titles,
  };
}

export function installPageIdentity(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.delete(CHOOSE_STORE_CONFIGURATION_PARAM);
  return `${pathname}${withInstallAttempt(params.toString(), undefined)}`;
}

const LEGACY_STORE_INSTALL_KEY_RE = /^takosumi\.store-install(?:-index)?:[a-f0-9]{64}$/u;

/**
 * Remove legacy Store resume receipts written by earlier dashboard builds so
 * stale browser state never hijacks Store cards or reopen flows. Co-located in
 * install-route so cold `/new` avoids a tiny 240 B chunk request.
 */
export function clearLegacyStoreInstallReceipts(storage?: Storage): void {
  try {
    const target = storage ?? window.localStorage;
    const keys: string[] = [];
    for (let i = 0; i < target.length; i += 1) {
      const key = target.key(i);
      if (key && LEGACY_STORE_INSTALL_KEY_RE.test(key)) keys.push(key);
    }
    for (const key of keys) target.removeItem(key);
  } catch {
    // Storage access is optional (e.g. private browsing or restricted iframes).
  }
}
