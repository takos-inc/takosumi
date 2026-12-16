/**
 * `/new`: the Store and an app's page while it is not installed yet
 * (TASK-0115).
 *
 * - `/new` lists the Store with Google Play-simple cards and 1-tap install.
 * - `/new?tcsBase&tcsListing…`, `/new?git=…` (and `/install`, `/store`, which
 *   forward here) show one app, not installed. Opening it creates nothing.
 * - Clicking 「インストール」 starts one attempt. Only that explicit action
 *   can request server continuation. Its id joins the URL (`installPlan=gip_…`) so a reload
 *   reopens the same attempt strictly read-only until the person acts again.
 * - Safe, free, zero-input installs complete in one tap and offer 「開く」
 *   plus the app's own management page.
 */
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  lazy,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
} from "solid-js";
import { Navigate, useLocation, useNavigate } from "@solidjs/router";
import { ArrowLeft, ArrowRight } from "lucide-solid";
import Page from "../account/components/auth/Page.tsx";
import { currentSessionCheck } from "../account/lib/session.ts";
import AppFace from "../../components/AppFace.tsx";
import { appMonogramTone } from "../../lib/app-face.ts";
import { Button, FormField, Input } from "../../components/ui/index.ts";
import { markStoreEntry, StoreBrowser, type StoreCatalogCache } from "../store/StoreBrowser.tsx";
import { buildNewQuery } from "../store/store-link.ts";
import { ensurePageMessages, locale, setDocumentTitle, t } from "../../i18n/index.ts";
import {
  GIT_INSTALL_ENTRY,
  hasInstallPrefillParams,
  isSafeHttpsGitUrl,
  parseInstallPrefill,
  parseInstallPrefillFromInput,
} from "../../lib/install-link.ts";
import {
  installReturnPathFromPrefill,
  PROVIDER_CONNECTIONS_PATH,
  providerConnectionsHrefForInstallReturn,
} from "../../lib/install-return-context.ts";
import { tcsListingIdentity, type TcsListing } from "../../lib/tcs-client.ts";
import { appPageHref } from "../../lib/app-links.ts";
import { useOpenActivity } from "../../lib/install-activity-link.ts";
import { useTabBrowse } from "../../lib/tab-browse.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { createInstallActivityFeed, type VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import { routeModule } from "../../lib/route-module.ts";
import { activityReturn, installAttemptId, legacyCapsuleLocator, withoutInstallContext, hasGitInstallEntry } from "./install-attempt-url.ts";
import { clearLegacyStoreInstallReceipts } from "./install-legacy-receipts.ts";
import {
  gitDraftOrigin,
  gitDraftScope,
  installPageIdentity,
  relatedStoreInstalls,
  storeBase,
  storeHandoff,
  type StoreDirectInstallHandoff,
  type StoreInstalledProjectionHandoff,
  useInstalledAppsSource,
  useInstalledAppTargets,
  useInstallHistoryDraft,
} from "./install-route.ts";
import { InstallAttemptRunner } from "./install-runner.ts";
import { InstallScreen } from "./install-screen.ts";
import InstallProgressCard, { HomeLinkInInstallHeader } from "./InstallProgressCard.tsx";
import "./install-browse.css";

const AppInstallPage = lazy(routeModule(() => import("./AppInstallPage.tsx"), ensurePageMessages));

/** The most recent selection lets its page render while the detail is read. */
let pickedListing: TcsListing | undefined;

// One verified, read-only projection may cross one explicit Store -> detail
// SPA navigation. A deep link, reload, or different actor reads fresh.
let pendingStoreInstalledProjection: StoreInstalledProjectionHandoff | undefined;

// Strictly in-memory one-shot handoff set ONLY when the user explicitly clicks
// the Store card's primary Install button. Never written to URL or web storage.
let pendingStoreDirectInstall: StoreDirectInstallHandoff | undefined;

export default function InstallView() {
  return (
    <Page title={t("installStore.title")}>
      {(session) => <InstallRoute principalId={session().subject} accountId={session().primaryAccountId ?? session().subject} />}
    </Page>
  );
}

/** The selected listing stays recognizable and Back works during the download. */
function PendingStoreApp(props: {
  readonly listing: TcsListing;
  readonly installing: boolean;
  readonly backToStore: (event: MouseEvent) => void;
}) {
  const name = () =>
    props.listing.name[locale()]?.trim() ||
    props.listing.name.en?.trim() ||
    props.listing.name.ja?.trim() ||
    props.listing.suggestedName ||
    t("app.pageTitle");
  return (
    <div class="iv-page iv-configure-page" data-testid="pending-store-app">
      <a class="iv-back-link" href="/new" onClick={props.backToStore}>
        <ArrowLeft size={18} aria-hidden="true" />{t("installStore.back")}
      </a>
      <div class="iv-app-surface">
        <div class="iv-app-identity iv-app-head">
          <AppFace
            name={name()}
            iconUrl={props.listing.iconUrl}
            class="iv-app-icon"
            monogramFrameClass={`iv-app-monogram iv-app-tone-${appMonogramTone(props.listing.category)}`}
          />
          <div class="iv-app-intro">
            <h1>{name()}</h1>
          </div>
        </div>
        <InstallProgressCard
          stage="preparing"
          statusText={t(props.installing ? "installStore.progress.checkingApps" : "common.loading")}
        />
      </div>
    </div>
  );
}

function ordinaryClick(event: MouseEvent) {
  return !event.defaultPrevented && event.button === 0 && !event.ctrlKey && !event.metaKey &&
    !event.altKey && !event.shiftKey;
}

function storeEntryKey(state: unknown) {
  return state && typeof state === "object" && "takosumiStoreEntry" in state &&
    typeof state.takosumiStoreEntry === "string" ? state.takosumiStoreEntry : undefined;
}

function InstallRoute(props: { readonly principalId: string; readonly accountId: string }) {
  const location = useLocation();
  const browse = useTabBrowse(location.state);
  // Keep the same public listing through Store → details → app → Back.
  // A fresh tab selection can borrow filters but never another entry's focus.
  const prior = browse?.memory.catalogue;
  const key = storeEntryKey(location.state);
  const returning = browse?.historyStep && key && key === prior?.historyEntryKey;
  const tabVisit = !browse?.historyStep || (!key && !prior?.historyEntryKey);
  const previous = browse?.returning && tabVisit && !location.search ? prior : undefined;
  const filters = previous?.browse;
  const catalogCache: StoreCatalogCache = returning && prior ? prior : {
    entry: previous?.entry,
    browse: filters && { search: filters.search, store: filters.store, sort: filters.sort },
    spotlightInstalledHint: prior?.spotlightInstalledHint?.isCurrent() ? prior.spotlightInstalledHint : undefined,
  };
  if (browse) browse.memory.catalogue = catalogCache;
  const navigate = useNavigate();
  // Only a child pushed here, from the plain catalogue in this document,
  // can pop back to it. The configuration and attempt can change in that
  // same entry via replace. A bookmark or reload keeps the normal /new link.
  let visit: { key: string; route: string; isCurrent: () => boolean } | undefined;
  const openChild = (target: string) => {
    const key = catalogCache.historyEntryKey;
    visit = undefined;
    if (!key) {
      navigate(target);
      return;
    }
    if (location.pathname + location.search + location.hash === "/new" &&
      storeEntryKey(window.history.state) === key) {
      const session = currentSessionCheck();
      const workspace = currentWorkspaceId();
      visit = { key, route: target, isCurrent: () => session() && workspace === currentWorkspaceId() };
    }
    navigate(target, { state: { takosumiStoreEntry: key } });
  };
  const createStoreBack = () => {
    let pending = false;
    return (event: MouseEvent) => {
      if (!ordinaryClick(event) || !visit || !visit.isCurrent() ||
        visit.key !== catalogCache.historyEntryKey || visit.key !== storeEntryKey(location.state) ||
        visit.key !== storeEntryKey(window.history.state) ||
        location.hash || visit.route !== installPageIdentity(location.pathname, location.search)) return;
      event.preventDefault();
      if (pending) return;
      pending = true;
      navigate(-1);
    };
  };
  // Share status reads between the Store and candidate details. An exact
  // attempt URL has its own read and must never start another attempt.
  const showActivities = createMemo(() =>
    !installAttemptId(location.search) && !legacyCapsuleLocator(location.search) &&
    location.pathname + location.search !== GIT_INSTALL_ENTRY
  );
  const installActivity = createInstallActivityFeed(() => ({
    principalId: props.principalId, accountId: props.accountId,
    workspaceId: currentWorkspaceId() || undefined,
  }), currentSessionCheck, showActivities);
  const namesApp = () =>
    Boolean(
      installAttemptId(location.search) ||
        (!hasGitInstallEntry(new URLSearchParams(location.search)) && storeHandoff(location.search)) ||
        parseInstallPrefill(withoutInstallContext(location.search)),
    );
  const pageIdentity = () => installPageIdentity(location.pathname, location.search);
  return (
    <Switch fallback={
      <StorePage
        catalogCache={catalogCache}
        openChild={openChild}
        installActivity={installActivity}
        rejectedInstallLink={hasInstallPrefillParams(withoutInstallContext(location.search))}
        principalId={props.principalId}
        accountId={props.accountId}
      />
    }>
      <Match when={legacyCapsuleLocator(location.search)}>
        {(capsuleId) => <Navigate href={appPageHref(capsuleId())} />}
      </Match>
      <Match when={namesApp()}>
        {/* The locator and configuration preference can change within one
          install page. A different link gets a fresh controller. */}
        <Show keyed when={pageIdentity()}>
          {(_installLocation) => {
            // Consume the one-shot click before the Store unmounts. A slow
            // download or interrupted navigation cannot arm a later visit.
            const selection = {
              pickedListing,
              backToStore: createStoreBack(),
              entryProjection: pendingStoreInstalledProjection,
              entryDirectInstall: pendingStoreDirectInstall,
            };
            pendingStoreInstalledProjection = undefined;
            pendingStoreDirectInstall = undefined;
            const installing = selection.entryDirectInstall?.route === location.pathname + location.search;
            if ((installing || installAttemptId(location.search)) &&
              (typeof navigator === "undefined" || navigator.onLine !== false)) {
              void InstallAttemptRunner.preload().catch(() => {});
              void InstallScreen.preload().catch(() => {});
            }
            const detail = () => (
              <HomeLinkInInstallHeader.Provider value={() => activityReturn(location) === "/"}>
                <AppInstallPage principalId={props.principalId} accountId={props.accountId} selection={selection} installActivity={installActivity} />
              </HomeLinkInInstallHeader.Provider>
            );
            const picked = selection.pickedListing;
            // Commit this history entry immediately. Keeping the Store in a
            // pending router transition would let a quick Back skip the list.
            return picked && location.pathname + location.search === `/new?${buildNewQuery(picked)}`
              ? <Suspense fallback={<PendingStoreApp listing={picked} installing={installing} backToStore={selection.backToStore} />}>{detail()}</Suspense>
              : detail();
          }}
        </Show>
      </Match>
      <Match when={`${location.pathname}${location.search}` === GIT_INSTALL_ENTRY}>
        <GitInstallPage principalId={props.principalId} accountId={props.accountId} backToStore={createStoreBack()} />
      </Match>
    </Switch>
  );
}

// --- The Store -------------------------------------------------------------------

function StorePage(props: {
  readonly rejectedInstallLink: boolean;
  readonly catalogCache: StoreCatalogCache;
  readonly openChild: (target: string) => void;
  readonly installActivity: ReturnType<typeof createInstallActivityFeed>;
  readonly principalId: string;
  readonly accountId: string;
}) {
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
    }
    return rows;
  }, []);
  const { checkingRoutes, checkingRoute, openRoutes } = useInstalledAppTargets(
    () => visibleInstalled()?.installedApps,
    () => props.principalId,
    () => props.accountId,
  );
  onCleanup(() => {
    // A cancelled navigation must never make a later direct detail visit look
    // like the Store click that created this one-document handoff.
    const pending = pendingStoreInstalledProjection;
    if (pending) setTimeout(() => {
      if (pendingStoreInstalledProjection === pending) pendingStoreInstalledProjection = undefined;
    }, 0);
    const pendingDirect = pendingStoreDirectInstall;
    if (pendingDirect) setTimeout(() => {
      if (pendingStoreDirectInstall === pendingDirect) pendingStoreDirectInstall = undefined;
    }, 0);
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
    pendingStoreInstalledProjection = projection?.complete === true &&
      installedApps.state === "ready" && base && listing.id && sourceIdentity
      ? {
        route: target, base, listingId: listing.id, sourceIdentity,
        principalId: props.principalId, accountId: props.accountId,
        workspaceId, sessionIsCurrent, projection,
      }
      : undefined;
    pendingStoreDirectInstall = directInstall && base && listing.id && sourceIdentity
      ? {
        route: target, base, listingId: listing.id, sourceIdentity,
        principalId: props.principalId, accountId: props.accountId,
        workspaceId, sessionIsCurrent,
      }
      : undefined;
    pickedListing = listing;
    props.openChild(target);
  };
  const preloadListing = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void AppInstallPage.preload().catch(() => {});
  };
  // Selecting a listing card opens its read-only detail page.
  const choose = (listing: TcsListing) => openStoreListing(listing, false);
  // Clicking the card's primary Install button arms a 1-tap direct install.
  const checkingInstalls = (listing: TcsListing) =>
    props.installActivity.loading(listing.source.url) || props.installActivity.unavailable(listing.source.url) ||
    relatedStoreInstalls(storeInstallActivities(),
      visibleInstalled()?.installedApps ?? [], listing.source).length > 0;
  const installFromStore = (listing: TcsListing) => openStoreListing(listing, !checkingInstalls(listing));
  return (
    <div class="iv-page iv-browse-page">
      <header class="iv-hero iv-page-heading">
        <h1>{t("installStore.title")}</h1>
        <a class="iv-git-link" href={GIT_INSTALL_ENTRY} title={t("installStore.gitHint")} onClick={event => {
          if (!ordinaryClick(event)) return;
          event.preventDefault();
          markStoreEntry(props.catalogCache);
          props.openChild(GIT_INSTALL_ENTRY);
        }}>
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
          onPreloadListing={preloadListing}
          onSelectListing={choose}
          showSourceControls={true}
          showSortControl={true}
        />
      </section>
    </div>
  );
}

// Direct Git URL install entry.
function GitInstallPage(props: {
  readonly principalId: string;
  readonly accountId: string;
  readonly backToStore: (event: MouseEvent) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [gitUrl, setGitUrl] = useInstallHistoryDraft(
    () => gitDraftScope(props),
    () => "",
    (value) => {
      const parsed = parseInstallPrefillFromInput(value);
      if (parsed) return parsed.git;
      return isSafeHttpsGitUrl(value) ? value.trim() : "";
    },
  );
  const [invalid, setInvalid] = createSignal(false);
  let gitInput: HTMLInputElement | undefined;
  createEffect(() => {
    setDocumentTitle(t("installStore.fromGit"));
  });
  const connectionsHref = () => {
    const returnPath = installReturnPathFromPrefill(
      parseInstallPrefillFromInput(gitUrl()) ?? { git: gitUrl() },
    );
    return returnPath
      ? providerConnectionsHrefForInstallReturn(returnPath)
      : PROVIDER_CONNECTIONS_PATH;
  };
  return (
    <div class="iv-page iv-browse-page iv-git-entry">
      <a class="iv-back-link" href="/new" onClick={props.backToStore}>
        <ArrowLeft size={18} aria-hidden="true" />{t("installStore.back")}
      </a>
      <header class="iv-hero iv-page-heading"><h1>{t("installStore.fromGit")}</h1></header>
      <form class="iv-form" novalidate onSubmit={(event) => {
        event.preventDefault();
        const parsed = parseInstallPrefillFromInput(gitUrl());
        const path = installReturnPathFromPrefill(parsed ?? { git: gitUrl() });
        if (!path) {
          setInvalid(true);
          gitInput?.focus();
          return;
        }
        navigate(path, { state: gitDraftOrigin(location) });
      }}>
        <FormField label={t("installStore.sourceUrl")} error={invalid() ? t("installStore.invalidSource") : undefined}>
          <Input
            ref={(el) => { gitInput = el; }}
            type="url"
            inputmode="url"
            name="gitUrl"
            value={gitUrl()}
            onInput={(event) => { setGitUrl(event.currentTarget.value); setInvalid(false); }}
            placeholder="https://github.com/example/service.git"
            autocomplete="off"
            spellcheck={false}
          />
        </FormField>
        <Button type="submit" variant="primary">{t("installStore.continue")}</Button>
      </form>
      <p class="iv-muted iv-git-example">
        <a href={connectionsHref()}>{t("installStore.connectFirst")}</a>
      </p>
    </div>
  );
}
