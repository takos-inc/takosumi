/**
 * Store browse screen (`/new`), extracted from `InstallView.tsx` so direct
 * `/new?git=…` and `/new?installPlan=…` visits never download `StoreBrowser`,
 * TCS catalog aggregation, or browse CSS.
 */
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { useLocation } from "@solidjs/router";
import { ArrowRight } from "lucide-solid";
import { currentSessionCheck } from "../account/lib/session.ts";
import { markStoreEntry, StoreBrowser, type StoreCatalogCache } from "../store/StoreBrowser.tsx";
import { buildNewQuery } from "../store/store-link.ts";
import { locale, setDocumentTitle, t } from "../../i18n/index.ts";
import { tcsListingIdentity, type TcsListing } from "../../lib/tcs-client.ts";
import { GIT_INSTALL_ENTRY } from "../../lib/app-url.ts";
import { useOpenActivity } from "../../lib/install-activity-link.ts";
import { useTabBrowse } from "../../lib/tab-browse.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import type { createInstallActivityFeed, VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import {
  clearLegacyStoreInstallReceipts,
  relatedStoreInstalls,
  storeBase,
  type StoreDirectInstallHandoff,
  type StoreInstalledProjectionHandoff,
  useInstalledAppsSource,
  useInstalledAppTargets,
} from "./install-route.ts";
import "./install-browse.css";

function ordinaryClick(event: MouseEvent) {
  return !event.defaultPrevented && event.button === 0 && !event.ctrlKey && !event.metaKey &&
    !event.altKey && !event.shiftKey;
}

function storeEntryKey(state: unknown) {
  return state && typeof state === "object" && "takosumiStoreEntry" in state &&
    typeof state.takosumiStoreEntry === "string" ? state.takosumiStoreEntry : undefined;
}

export interface StoreListingHandoff {
  readonly target: string;
  readonly listing: TcsListing;
  readonly entryProjection?: StoreInstalledProjectionHandoff;
  readonly entryDirectInstall?: StoreDirectInstallHandoff;
}

export interface StorePageProps {
  readonly rejectedInstallLink: boolean;
  readonly catalogCache: StoreCatalogCache;
  readonly openChild: (target: string) => void;
  readonly onOpenListing: (handoff: StoreListingHandoff) => void;
  readonly onStoreCleanup: () => void;
  readonly onPreloadListing: () => void;
  readonly onPreloadGitInstall: () => void;
  readonly installActivity: ReturnType<typeof createInstallActivityFeed>;
  readonly principalId: string;
  readonly accountId: string;
}

export default function StorePage(props: StorePageProps) {
  const location = useLocation();
  // Changing search parameters can keep InstallRoute mounted across
  // distinct history entries. Discard an unrelated selection in that case,
  // and clear stale return focus on push navigations (!historyStep).
  const tab = useTabBrowse(location.state);
  const locationState = location.state && typeof location.state === "object"
    ? (location.state as Record<string, unknown>)
    : undefined;
  const browseTab = locationState?.browseTab === true;
  const activityReturnKey = typeof locationState?.takosumiStoreActivityReturn === "string"
    ? locationState.takosumiStoreActivityReturn
    : undefined;
  const returningFromStoreActivity = Boolean(
    activityReturnKey &&
    tab?.memory.activity?.key === activityReturnKey &&
    tab.memory.activity.isCurrent(),
  );
  if (tab?.historyStep) {
    if (storeEntryKey(location.state) !== props.catalogCache.historyEntryKey) {
      props.catalogCache.browse = undefined;
      props.catalogCache.entry = undefined;
      props.catalogCache.historyEntryKey = undefined;
    }
  } else if (returningFromStoreActivity) {
    props.catalogCache.historyEntryKey = undefined;
  } else {
    props.catalogCache.historyEntryKey = undefined;
    if (browseTab && props.catalogCache.browse) {
      const { search, store, sort } = props.catalogCache.browse;
      props.catalogCache.browse = { search, store, sort };
    } else {
      props.catalogCache.browse = undefined;
    }
  }
  onMount(() => {
    clearLegacyStoreInstallReceipts();
  });
  const openActivity = useOpenActivity("store");
  const installedAppsSource = useInstalledAppsSource(props);
  const [installedApps, { refetch: refreshInstalledApps }] = createResource(installedAppsSource, (scope) => scope.read());
  // Retain the last complete inventory for the exact same (principal, account,
  // workspace, session) while a background refresh runs so Store buttons never
  // blink out when another install completes. Initial load, scope changes, and
  // errors always clear it.
  type InstalledAppsResult = Awaited<ReturnType<NonNullable<Exclude<ReturnType<typeof installedAppsSource>, false>>["read"]>>;
  const retainedCompleteInstalled = createMemo<{
    readonly principalId: string;
    readonly accountId: string;
    readonly workspaceId: string | undefined;
    readonly sessionIsCurrent: () => boolean;
    readonly result: InstalledAppsResult;
  } | undefined>((previous) => {
    const scope = installedAppsSource();
    if (!scope || installedApps.error !== undefined) return undefined;
    if (installedApps.state === "ready") {
      const result = readyOrUndefined(installedApps);
      if (result?.complete === true) {
        return {
          principalId: scope.principalId,
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          sessionIsCurrent: currentSessionCheck(),
          result,
        };
      }
      return undefined;
    }
    if (
      installedApps.state === "refreshing" &&
      previous &&
      previous.principalId === scope.principalId &&
      previous.accountId === scope.accountId &&
      previous.workspaceId === scope.workspaceId &&
      previous.sessionIsCurrent()
    ) {
      return previous;
    }
    return undefined;
  });
  const visibleInstalled = () =>
    readyOrUndefined(installedApps) ?? retainedCompleteInstalled()?.result;
  const retainingDuringRefresh = () =>
    installedApps.state === "refreshing" && retainedCompleteInstalled() !== undefined;
  const installedAppsComplete = () =>
    (installedApps.state === "ready" && installedApps()?.complete === true) || retainingDuringRefresh();
  const installedAppsLoading = () => installedApps.loading && !retainingDuringRefresh();
  const installedCapsuleIds = createMemo(() =>
    new Set((visibleInstalled()?.installedApps ?? []).map((app) => app.capsuleId)),
  );
  createEffect(() => {
    const scope = installedAppsSource();
    const result = readyOrUndefined(installedApps);
    if (!scope || !result) return;
    if (result.complete !== true) {
      if (!props.catalogCache.spotlightInstalledHint?.isCurrent()) {
        props.catalogCache.spotlightInstalledHint = undefined;
      }
      return;
    }
    const sessionIsCurrent = currentSessionCheck();
    const { workspaceId, principalId, accountId } = scope;
    const coordinates = result.installedApps.flatMap((app) =>
      app.state !== "uninstalled" && app.state !== "installing" && app.installedFrom.matchable !== false
        ? [{ url: app.installedFrom.url, path: app.installedFrom.path }]
        : []
    );
    props.catalogCache.spotlightInstalledHint = {
      coordinates,
      isCurrent: () =>
        sessionIsCurrent() &&
        workspaceId === (currentWorkspaceId() || undefined) &&
        principalId === props.principalId &&
        accountId === props.accountId,
    };
  });
  // Keep completing background install rows in `refreshing` until the refreshed
  // inventory arrives (mirroring AppListView's handoff) so the card never flashes
  // back to Install between receipt removal and inventory update.
  const inventoryUpdate = props.installActivity.inventoryChange;
  const [settledInventoryUpdate, setSettledInventoryUpdate] = createSignal<ReturnType<typeof inventoryUpdate>>();
  const pendingCapsuleIds = new Set<string>();
  let requestedInventoryUpdate: ReturnType<typeof inventoryUpdate>;
  let unresolvedInventoryUpdate = false;
  createEffect(on([inventoryUpdate, () => installedApps.loading] as const, ([update, loading], previous) => {
    if (!update) {
      pendingCapsuleIds.clear();
      requestedInventoryUpdate = undefined;
      unresolvedInventoryUpdate = false;
      setSettledInventoryUpdate(undefined);
      return;
    }
    if (update === settledInventoryUpdate()) return;
    if (update !== previous?.[0]) {
      for (const id of update.capsuleIds) pendingCapsuleIds.add(id);
      unresolvedInventoryUpdate ||= !!update.unresolved;
    }
    if (loading) return;
    const ids = installedCapsuleIds();
    const needsRead = unresolvedInventoryUpdate || [...pendingCapsuleIds].some((id) => !ids.has(id));
    unresolvedInventoryUpdate = false;
    if (needsRead && requestedInventoryUpdate !== update && installedApps.error === undefined) {
      requestedInventoryUpdate = update;
      void refreshInstalledApps();
    } else {
      pendingCapsuleIds.clear();
      setSettledInventoryUpdate(update);
    }
  }));
  const storeInstallActivities = createMemo<readonly VerifiedInstallActivity[]>((previous) => {
    const ids = installedCapsuleIds();
    const rows = props.installActivity.activities().filter((item) => !item.capsuleId || !ids.has(item.capsuleId));
    const update = inventoryUpdate();
    if (update && update !== settledInventoryUpdate()) {
      let slot = 0;
      for (const item of previous) {
        const present = rows.findIndex((row) => row.attemptId === item.attemptId);
        if (present >= 0) {
          slot = present + 1;
        } else if (item.capsuleId && !ids.has(item.capsuleId) &&
          (item.stage === "refreshing" || update.capsuleIds.includes(item.capsuleId))) {
          rows.splice(slot++, 0, { ...item, stage: "refreshing" });
        }
      }
      // The first authorized read may already be complete, with no previous
      // activity to keep while the installed inventory catches up.
      const completed = update.completion;
      if (completed?.capsuleId && !ids.has(completed.capsuleId) &&
        !rows.some(row => row.attemptId === completed.attemptId)) rows.push(completed);
    }
    return rows;
  }, []);
  const { checkingRoutes, checkingRoute, openRoutes } = useInstalledAppTargets(
    () => visibleInstalled()?.installedApps,
    () => props.principalId,
    () => props.accountId,
  );
  onCleanup(() => {
    props.onStoreCleanup();
  });
  createEffect(() => {
    setDocumentTitle(t("installStore.title"));
  });
  const openStoreListing = (listing: TcsListing, directInstall: boolean) => {
    const target = `/new?${buildNewQuery(listing)}`;
    const projection = readyOrUndefined(installedApps);
    const base = storeBase(listing.primaryServer);
    let sourceIdentity: string | undefined;
    try {
      sourceIdentity = tcsListingIdentity(listing.source);
    } catch {
      // The destination will perform its normal source and installed reads.
    }
    const workspaceId = currentWorkspaceId() || undefined;
    const sessionIsCurrent = currentSessionCheck();
    const entryProjection: StoreInstalledProjectionHandoff | undefined = projection?.complete === true &&
      installedApps.state === "ready" && base && listing.id && sourceIdentity
      ? {
        route: target, base, listingId: listing.id, sourceIdentity,
        principalId: props.principalId, accountId: props.accountId,
        workspaceId, sessionIsCurrent, projection,
      }
      : undefined;
    const entryDirectInstall: StoreDirectInstallHandoff | undefined = directInstall && base && listing.id && sourceIdentity
      ? {
        route: target, base, listingId: listing.id, sourceIdentity,
        principalId: props.principalId, accountId: props.accountId,
        workspaceId, sessionIsCurrent,
      }
      : undefined;
    props.onOpenListing({ target, listing, entryProjection, entryDirectInstall });
  };
  // Selecting a listing card opens its read-only detail page.
  const choose = (listing: TcsListing) => openStoreListing(listing, false);
  // The primary action opens detail and rechecks the inventory before offering Install.
  const checkingInstalls = (listing: TcsListing) =>
    props.installActivity.loading(listing.source.url) || props.installActivity.unavailable(listing.source.url) ||
    relatedStoreInstalls(storeInstallActivities(),
      visibleInstalled()?.installedApps ?? [], listing.source).length > 0;
  const installFromStore = (listing: TcsListing) => openStoreListing(listing, !checkingInstalls(listing));
  return (
    <div class="iv-page iv-browse-page">
      <header class="iv-hero iv-page-heading">
        <h1>{t("installStore.title")}</h1>
        <a
          class="iv-git-link"
          href={GIT_INSTALL_ENTRY}
          title={t("installStore.gitHint")}
          onPointerEnter={props.onPreloadGitInstall}
          onFocus={props.onPreloadGitInstall}
          onTouchStart={props.onPreloadGitInstall}
          onClick={event => {
            if (!ordinaryClick(event)) return;
            event.preventDefault();
            markStoreEntry(props.catalogCache);
            props.openChild(GIT_INSTALL_ENTRY);
          }}
        >
          {t("installStore.fromGit")}
          <ArrowRight size={16} aria-hidden="true" />
        </a>
      </header>
      <Show when={props.rejectedInstallLink}>
        <div class="iv-error" role="alert" data-testid="install-link-refusal">
          <p>{t("installStore.invalidInstallLink")}</p>
        </div>
      </Show>
      <section class="iv-catalogue iv-catalogue-browse" aria-label={t("installStore.browseTitle")}>
        <StoreBrowser
          locale={locale()}
          catalogCache={props.catalogCache}
          installedApps={visibleInstalled()?.installedApps}
          installActivities={storeInstallActivities()}
          checkingInstalls={checkingInstalls}
          installedAppsLoading={installedAppsLoading()}
          installedAppsError={installedApps.error !== undefined}
          installedAppsComplete={installedAppsComplete()}
          onRetryInstalledApps={() => void refreshInstalledApps()}
          checkingRoutes={checkingRoutes()}
          checkingRoute={checkingRoute}
          openRoutes={openRoutes()}
          onConfigure={installFromStore}
          onOpenActivity={openActivity}
          onPreloadListing={props.onPreloadListing}
          onSelectListing={choose}
          showSourceControls={true}
          showSortControl={true}
        />
      </section>
    </div>
  );
}
