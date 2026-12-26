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
  createMemo,
  createResource,
  ErrorBoundary,
  lazy,
  Match,
  Show,
  Suspense,
  Switch,
} from "solid-js";
import { Navigate, useLocation, useNavigate } from "@solidjs/router";
import Page from "../account/components/auth/Page.tsx";
import { currentSessionCheck } from "../account/lib/session.ts";
import type { StoreCatalogCache } from "../store/StoreBrowser.tsx";
import { ensurePageMessages, t } from "../../i18n/index.ts";
import type { TcsListing } from "../../lib/tcs-client.ts";
import { appPageHref, GIT_INSTALL_ENTRY } from "../../lib/app-url.ts";
import { useTabBrowse } from "../../lib/tab-browse.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { createInstallActivityFeed } from "../../lib/install-activity-feed.ts";
import { routeModule } from "../../lib/route-module.ts";
import { installAttemptId, legacyCapsuleLocator, withoutInstallContext, hasGitInstallEntry } from "./install-attempt-url.ts";
import {
  installPageIdentity,
  storeHandoff,
  type StoreDirectInstallHandoff,
  type StoreInstalledProjectionHandoff,
} from "./install-route.ts";
import { ensureStoreMeta, ensureTcsDetail } from "./install-store-loaders.ts";
import type { StoreListingHandoff } from "./StorePage.tsx";

const StorePage = lazy(routeModule(() => import("./StorePage.tsx")));
const AppInstallPage = lazy(routeModule(() => import("./AppInstallPage.tsx"), ensurePageMessages));
const GitInstallPage = lazy(routeModule(() => import("./GitInstallPage.tsx")));
const PendingStoreApp = lazy(routeModule(() => import("./PendingStoreApp.tsx")));
const loadInstallLink = routeModule(() => import("../../lib/install-link.ts"));
let cachedParseInstallPrefill:
  | typeof import("../../lib/install-link.ts")["parseInstallPrefill"]
  | undefined;

export function preloadStorePage(): Promise<unknown> {
  return StorePage.preload();
}

function hasInstallPrefillParams(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.has("git") || params.has("source");
}

/** The most recent selection lets its page render while the detail is read. */
let pickedListing: TcsListing | undefined;
let pickedListingRoute: string | undefined;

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
  const openStoreListing = (handoff: StoreListingHandoff) => {
    pendingStoreInstalledProjection = handoff.entryProjection;
    pendingStoreDirectInstall = handoff.entryDirectInstall;
    pickedListing = handoff.listing;
    pickedListingRoute = handoff.target;
    openChild(handoff.target);
  };
  const clearPendingStoreHandoffs = () => {
    // A cancelled navigation must never make a later direct detail visit look
    // like the Store click that created this one-document handoff.
    const pending = pendingStoreInstalledProjection;
    if (pending) {
      setTimeout(() => {
        if (pendingStoreInstalledProjection === pending) pendingStoreInstalledProjection = undefined;
      }, 0);
    }
    const pendingDirect = pendingStoreDirectInstall;
    if (pendingDirect) {
      setTimeout(() => {
        if (pendingStoreDirectInstall === pendingDirect) pendingStoreDirectInstall = undefined;
      }, 0);
    }
  };
  const preloadListing = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void AppInstallPage.preload().catch(() => {});
    void PendingStoreApp.preload().catch(() => {});
    void ensureStoreMeta().catch(() => {});
    void ensureTcsDetail().catch(() => {});
  };
  const preloadGitInstall = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void GitInstallPage.preload().catch(() => {});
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
  // The Store reserves its existing card action while the bounded, owner-
  // scoped reader checks submitted attempts. No receipt creates a new card
  // or starts work. A direct attempt owns its own read, and the empty Git
  // form has no repository to match.
  const showActivities = createMemo(() =>
    !installAttemptId(location.search) && !legacyCapsuleLocator(location.search) &&
    location.pathname + location.search !== GIT_INSTALL_ENTRY
  );
  const installActivity = createInstallActivityFeed(() => ({
    principalId: props.principalId, accountId: props.accountId,
    workspaceId: currentWorkspaceId() || undefined,
  }), currentSessionCheck, showActivities);
  const strippedSearch = createMemo(() => withoutInstallContext(location.search));
  const hasPrefillParams = createMemo(() => hasInstallPrefillParams(strippedSearch()));
  const directNamesApp = createMemo(() =>
    Boolean(
      installAttemptId(location.search) ||
        (!hasGitInstallEntry(new URLSearchParams(location.search)) && storeHandoff(location.search)),
    ),
  );
  const prefillValidationSource = createMemo(() => {
    if (legacyCapsuleLocator(location.search) || directNamesApp() || !hasPrefillParams()) return false as const;
    return strippedSearch();
  });
  const [prefillValidation] = createResource(
    () => (cachedParseInstallPrefill ? (false as const) : prefillValidationSource()),
    async (search) => {
      const mod = await loadInstallLink();
      cachedParseInstallPrefill = mod.parseInstallPrefill;
      return { search, valid: Boolean(mod.parseInstallPrefill(search)) };
    },
  );
  const prefillStatus = createMemo(() => {
    const search = prefillValidationSource();
    if (!search) return "none" as const;
    if (cachedParseInstallPrefill) {
      return cachedParseInstallPrefill(search) ? ("valid" as const) : ("invalid" as const);
    }
    // Read the resource directly so the route shell's <Suspense> stays continuous
    // (preserving [data-route-pending], footer position, and focus) and
    // OfflineRouteError/import failures propagate straight to <RouteErrorBoundary>.
    const resolved = prefillValidation();
    if (!resolved || resolved.search !== search) return "pending" as const;
    return resolved.valid ? ("valid" as const) : ("invalid" as const);
  });
  const namesApp = () => directNamesApp() || prefillStatus() === "valid";
  const pageIdentity = () => installPageIdentity(location.pathname, location.search);
  return (
    <Show when={prefillStatus() !== "pending"}>
      <Switch fallback={
        <StorePage
          catalogCache={catalogCache}
          openChild={openChild}
          onOpenListing={openStoreListing}
          onStoreCleanup={clearPendingStoreHandoffs}
          onPreloadListing={preloadListing}
          onPreloadGitInstall={preloadGitInstall}
          installActivity={installActivity}
          rejectedInstallLink={hasPrefillParams()}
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
              const pickedRoute = pickedListingRoute;
              pendingStoreInstalledProjection = undefined;
              pendingStoreDirectInstall = undefined;
              const installing = selection.entryDirectInstall?.route === location.pathname + location.search;
              const existingAttemptId = installAttemptId(location.search);
              if (storeHandoff(location.search) &&
                (typeof navigator === "undefined" || navigator.onLine !== false)) {
                void ensureStoreMeta().catch(() => {});
                void ensureTcsDetail().catch(() => {});
              }
              if ((installing || existingAttemptId) &&
                (typeof navigator === "undefined" || navigator.onLine !== false)) {
                void import("./install-runner.ts").then(({ InstallAttemptRunner }) => InstallAttemptRunner.preload()).catch(() => {});
                void import("./install-screen.ts").then(({ InstallScreen }) => InstallScreen.preload()).catch(() => {});
                if (existingAttemptId) {
                  void import("./InstallExecution.tsx").catch(() => {});
                  void ensurePageMessages("install-execution").catch(() => {});
                  void ensurePageMessages("runs").catch(() => {});
                }
              }
              const detail = () => (
                <AppInstallPage principalId={props.principalId} accountId={props.accountId} selection={selection} installActivity={installActivity} />
              );
              const picked = selection.pickedListing;
              // Commit this history entry immediately. Keeping the Store in a
              // pending router transition would let a quick Back skip the list.
              return picked && pickedRoute && location.pathname + location.search === pickedRoute
                ? (
                  <Suspense
                    fallback={
                      <ErrorBoundary fallback={() => null}>
                        <Suspense>
                          <PendingStoreApp
                            listing={picked}
                            installing={installing}
                            backToStore={selection.backToStore}
                          />
                        </Suspense>
                      </ErrorBoundary>
                    }
                  >
                    {detail()}
                  </Suspense>
                )
                : detail();
            }}
          </Show>
        </Match>
        <Match when={`${location.pathname}${location.search}` === GIT_INSTALL_ENTRY}>
          <GitInstallPage principalId={props.principalId} accountId={props.accountId} backToStore={createStoreBack()} />
        </Match>
      </Switch>
    </Show>
  );
}
