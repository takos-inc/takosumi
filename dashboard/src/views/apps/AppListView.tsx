import "../../styles/app-views.css";
import {
  batch,
  createMemo,
  createRoot,
  createSelector,
  createEffect,
  createSignal,
  createUniqueId,
  ErrorBoundary,
  For,
  type JSX,
  lazy,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  type Signal,
  Suspense,
  Switch,
  untrack,
} from "solid-js";
import { A, useBeforeLeave, useIsRouting, useLocation, useNavigate, useSearchParams } from "@solidjs/router";
import { Inbox, MoreVertical, Plus, Search, Settings2, Users, X } from "lucide-solid";
import HomeAppGrid from "./HomeAppGrid.tsx";
import type { HomeInstallation } from "./HomeInstallTile.tsx";
import HomeLauncherSkeleton from "./HomeLauncherSkeleton.tsx";
import { createHomeLibrary, type HomeApp } from "../../lib/home-apps.ts";
import Page from "../account/components/auth/Page.tsx";
import IncomingOwnershipTransfers from "./IncomingOwnershipTransfers.tsx";
import AppFace from "../../components/AppFace.tsx";
import { resolveAppIcon } from "../../lib/app-face.ts";
import { type AppState } from "../../lib/app-screens.ts";
import { homeAppOpens, homeAppWaiting } from "../../lib/home-launcher.ts";
import { locale, type MessageKey, t } from "../../i18n/index.ts";
import { Button, Input, Spinner, Toast } from "../../components/ui/index.ts";
import { appPageHref, PROVIDER_CONNECTIONS_PATH } from "../../lib/app-url.ts";
import { screenOpenRoute } from "../../lib/open-choice-state.ts";
import { openRouteAnchor, openRouteAria } from "../../lib/app-launch-link.ts";
import { onListInteraction, restoreListFocus } from "../../lib/list-return.ts";
import { HOME_RETURN_FOCUS, matchingHomeApp, useTabBrowse } from "../../lib/tab-browse.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { syncLiveNeedsAttentionAppsCount } from "../../lib/live-attention.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { createInstallActivityFeed, installActivityLabel, type VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
} from "../../lib/chunk-reload.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";

const loadHomeInstallTile = routeModule(() => import("./HomeInstallTile.tsx"));
const HomeInstallTile = lazy(loadHomeInstallTile);
const HomeTileContextMenu = lazy(routeModule(() => import("./HomeTileContextMenu.tsx")));
const preloadTileContextMenu = () => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void HomeTileContextMenu.preload().catch(() => {});
};

type MarkKind = "alert" | "info" | "warn" | "quiet";
type HomeFocus = {
  readonly capsuleId?: string;
  readonly receiptHref?: string;
  readonly query: string;
  readonly top: number;
  readonly pages: number;
};
const HOME_TOAST_KEY = "takosumiHomeToast";

function readHomeToast(state: unknown): string | undefined {
  if (!state || typeof state !== "object" || !(HOME_TOAST_KEY in state)) return;
  const value = (state as Record<string, unknown>)[HOME_TOAST_KEY];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

const STATE_MARK: Readonly<Partial<Record<AppState, { readonly label: MessageKey; readonly kind: MarkKind }>>> = {
  needs_attention: { label: "apps.state.needsAttention", kind: "alert" },
  update_available: { label: "apps.state.updateAvailable", kind: "info" },
  installing: { label: "apps.state.installing", kind: "info" },
  uninstalling: { label: "apps.state.uninstalling", kind: "warn" },
  stopped: { label: "apps.state.stopped", kind: "quiet" },
};

export default function AppListView() {
  return <Page title={t("apps.title")}>{(session) => <Inner
    principalId={session().subject}
    accountId={session().primaryAccountId ?? session().subject}
  />}</Page>;
}

function Inner(props: { readonly principalId: string; readonly accountId: string }) {
  const location = useLocation();
  const browse = useTabBrowse(location.state);
  const navigate = useNavigate();
  const homeFocus = (state: unknown): HomeFocus | undefined => matchingHomeApp(browse?.memory.homeApp, state);
  // Browser Back revisits the original Home entry. The app's Home link
  // restores the same selection in launch mode, even after opening a section.
  // History carries only an opaque key, never the search term or app data.
  function rememberHomeFocus(event: MouseEvent, capsuleId: string) {
    if (!browse || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
      event.shiftKey || event.altKey) return;
    const link = event.currentTarget;
    if (!(link instanceof HTMLAnchorElement) || link.target || link.origin !== window.location.origin ||
      link.pathname !== appPageHref(capsuleId)) return;
    const sameSession = currentSessionCheck();
    const workspaceId = currentWorkspaceId();
    const tile = link.closest("[data-capsule-id]")?.querySelector(".av-tile");
    const key = randomUuid();
    const state = { [HOME_RETURN_FOCUS]: key };
    try {
      window.history.replaceState({ ...window.history.state, ...state }, "");
    } catch {
      // Keep the original anchor usable if the browser declines this entry.
      return;
    }
    browse.memory.homeApp = {
      capsuleId, query: query(), pages: pageCount(), top: tile?.getBoundingClientRect().top ?? 0, key,
      isCurrent: () => sameSession() && workspaceId === currentWorkspaceId(),
    };
    event.preventDefault();
    navigate(link.pathname + link.search + link.hash, { state });
  }
  const returned = browse?.homeReturn;
  const entry = location.state;
  const activityFocus: HomeFocus | undefined = returned?.homeTop === undefined ? undefined : {
    capsuleId: returned.activity.capsuleId, receiptHref: returned.activity.href,
    query: browse?.memory.homeQuery ?? "", top: returned.homeTop, pages: 1,
  };
  const initialQuery = activityFocus?.query ?? homeFocus(entry)?.query ??
    (browse?.returning && !location.search && !readHomeToast(entry) ? browse.memory.homeQuery : undefined);
  const { home, firstPage, cursor, pageCount, apps, names, draftRecoveries, installFace, query, setQuery, term, matches,
    setVisible, screens, loadingMore, moreFailed, failedScreens, retryVisible, refresh, loadNext,
    searching, searchComplete } = createHomeLibrary(initialQuery);
  type ScreenEntry = ReturnType<typeof screens> extends Map<string, infer V> ? V : never;
  type ScreenDetail = NonNullable<ScreenEntry["detail"]>;
  // Bridge the home library's screen Map into a per-key signal map so each arriving
  // readScreen updates only that single tile in O(1) without pulling solid-js/store.
  const screenDetailSignals = new Map<string, Signal<ScreenDetail | undefined>>();
  const getScreenDetailSignal = (id: string) => {
    let signal = screenDetailSignals.get(id);
    if (!signal) {
      signal = createSignal<ScreenDetail | undefined>(undefined);
      screenDetailSignals.set(id, signal);
    }
    return signal;
  };
  const readScreenDetail = (id: string) => getScreenDetailSignal(id)[0]();
  const setScreenDetail = (id: string, detail: ScreenDetail | undefined) => {
    const signal = screenDetailSignals.get(id);
    if (signal) signal[1](detail);
    else if (detail !== undefined) screenDetailSignals.set(id, createSignal<ScreenDetail | undefined>(detail));
  };
  const [retryingHome, setRetryingHome] = createSignal(false);
  const [retryingScreens, setRetryingScreens] = createSignal(false);
  const [retryingScreenIds, setRetryingScreenIds] = createSignal<ReadonlySet<string>>(new Set());
  const [retryingMore, setRetryingMore] = createSignal(false);
  let currentVisibleApps: readonly HomeApp[] = [];
  let prevScreens = new Map<string, ScreenEntry>();
  const screenRetryBaseline = new Map<string, ScreenEntry>();
  createEffect(() => {
    const current = screens();
    const previous = prevScreens;
    prevScreens = current;
    batch(() => {
      for (const id of previous.keys()) {
        if (!current.has(id)) setScreenDetail(id, undefined);
      }
      for (const [id, entry] of current) {
        if (previous.get(id) !== entry) {
          setScreenDetail(id, entry.detail);
        }
      }
      const retrying = untrack(() => retryingScreenIds());
      if (retrying.size > 0) {
        if (current.size === 0) {
          screenRetryBaseline.clear();
          setRetryingScreenIds(new Set<string>());
        } else {
          const next = new Set(retrying);
          for (const id of retrying) {
            const entry = current.get(id);
            if (!entry || entry !== screenRetryBaseline.get(id)) {
              next.delete(id);
              screenRetryBaseline.delete(id);
            }
          }
          if (next.size !== retrying.size) setRetryingScreenIds(next);
        }
      }
    });
  });
  createEffect(() => {
    if (!failedScreens() && retryingScreenIds().size > 0) {
      screenRetryBaseline.clear();
      setRetryingScreenIds(new Set<string>());
    }
  });
  const handleVisibleApps = (items: readonly HomeApp[]) => {
    currentVisibleApps = items;
    if (retryingScreenIds().size > 0) {
      const visibleIds = new Set(items.map((item) => item.id));
      const next = new Set([...retryingScreenIds()].filter((id) => visibleIds.has(id)));
      if (next.size !== retryingScreenIds().size) setRetryingScreenIds(next);
    }
    setVisible(items);
  };
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    screenDetailSignals.clear();
  });
  const retryHome = async (button?: HTMLButtonElement) => {
    if (retryingHome() || home.loading) return;
    setRetryingHome(true);
    try {
      await refresh();
    } finally {
      if (!disposed) {
        setRetryingHome(false);
        if (!home.error && button) {
          queueMicrotask(() => {
            if (disposed || button.isConnected) return;
            const active = document.activeElement;
            if (!active || active === document.body || active === document.documentElement) {
              const heading = library?.querySelector<HTMLElement>("h1");
              if (heading) {
                if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
                heading.focus({ preventScroll: true });
              }
            }
          });
        }
      }
    }
  };
  const retryIncompleteScreens = async () => {
    if (retryingScreens() || retryingScreenIds().size > 0 || home.loading) return;
    if (firstPage()?.surfacesFailed || currentVisibleApps.some((app) => app.screensFailed)) {
      setRetryingScreens(true);
      try {
        await refresh();
      } finally {
        if (!disposed) setRetryingScreens(false);
      }
      return;
    }
    const map = screens();
    const pendingIds = new Set<string>();
    screenRetryBaseline.clear();
    for (const app of currentVisibleApps) {
      const entry = map.get(app.id);
      if (entry?.failed) {
        pendingIds.add(app.id);
        screenRetryBaseline.set(app.id, entry);
      }
    }
    if (pendingIds.size > 0) setRetryingScreenIds(pendingIds);
    retryVisible();
  };
  const retryMore = async () => {
    if (retryingMore() || loadingMore() || home.loading) return;
    setRetryingMore(true);
    try {
      await loadNext();
    } finally {
      if (!disposed) setRetryingMore(false);
    }
  };
  if (browse) createEffect(() => { browse.memory.homeQuery = query(); });
  const installActivity = createInstallActivityFeed(() => ({
    principalId: props.principalId,
    accountId: props.accountId,
    workspaceId: currentWorkspaceId() || undefined,
  }), currentSessionCheck);
  // Several installs can finish while a single inventory read is pending.
  // Share that read, keeping every affected id until the response arrives.
  // A second notification may describe the first row returned, not the last.
  const inventoryUpdate = installActivity.inventoryChange;
  const [settled, setSettled] = createSignal<ReturnType<typeof inventoryUpdate>>();
  const [installCompletedToast, setInstallCompletedToast] = createSignal<{
    readonly capsuleId: string;
    readonly fallbackName?: string;
  }>();
  const completedInstallLabels = new Map<string, string>();
  const completedCandidates = new Map<
    string,
    { readonly fallbackName?: string; readonly verified: boolean }
  >();
  const pending = new Set<string>();
  let requested: ReturnType<typeof inventoryUpdate>;
  let unresolved = false;
  createEffect(on([inventoryUpdate, () => home.loading] as const, ([update, loading], previous) => {
    if (!update) {
      pending.clear();
      completedCandidates.clear();
      requested = undefined;
      unresolved = false;
      setSettled(undefined);
      setInstallCompletedToast(undefined);
      return;
    }
    if (update === settled()) return;
    if (update !== previous?.[0]) {
      const verified = update.verifiedCompleted === true;
      for (const id of update.capsuleIds) {
        pending.add(id);
        const prev = completedCandidates.get(id);
        const fallbackName = completedInstallLabels.get(id) ?? prev?.fallbackName;
        completedCandidates.set(id, {
          fallbackName,
          verified: (prev?.verified ?? false) || verified,
        });
      }
      unresolved ||= !!update.unresolved;
    }
    if (loading) return;
    const needsRead = unresolved || [...pending].some((id) => !names().has(id));
    unresolved = false;
    // One read per notification at most, even if an app is inaccessible
    // or outside the current page. Never turn missing rows into a retry loop.
    if (needsRead && requested !== update && !home.error) {
      requested = update;
      void refresh();
    } else {
      if (!home.error && firstPage()) {
        const candidates = [...completedCandidates.entries()].reverse();
        const confirmed = candidates.find(([id]) => names().has(id));
        const offPage = !confirmed && Boolean(cursor())
          ? candidates.find(([, entry]) => entry.verified === true && Boolean(entry.fallbackName))
          : undefined;
        const picked = confirmed ?? offPage;
        if (picked) {
          const [capsuleId, entry] = picked;
          setInstallCompletedToast({ capsuleId, fallbackName: entry.fallbackName });
        }
      }
      pending.clear();
      completedCandidates.clear();
      setSettled(update);
    }
  }));
  const [searchParams, setSearchParams] = useSearchParams<{ manage?: string }>();
  const routing = useIsRouting();
  // During a slow in-app transition the launcher stays interactive. Mark
  // only the selected tile, never a hover, a new tab or an external app.
  const [opening, setOpening] = createSignal<string>();
  const openingTile = createSelector(opening);
  const openingName = () => {
    const id = opening();
    return id && names().get(id);
  };
  let feedback: ReturnType<typeof setTimeout> | undefined;
  let requestedApp: string | undefined;
  const clearOpening = () => {
    clearTimeout(feedback);
    requestedApp = undefined;
    setOpening(undefined);
  };
  useBeforeLeave(event => {
    const target = matchingHomeApp(browse?.memory.homeApp, event.options?.state);
    if (!target || typeof event.to !== "string" || event.to.split(/[?#]/u, 1)[0] !== appPageHref(target.capsuleId)) {
      clearOpening();
      return;
    }
    if (requestedApp === target.capsuleId && routing()) return;
    clearOpening();
    requestedApp = target.capsuleId;
    feedback = setTimeout(() => {
      if (!event.defaultPrevented && routing() && target.isCurrent()) setOpening(target.capsuleId);
    }, 180);
  });
  createEffect(on(routing, active => { if (!active) clearOpening(); }, { defer: true }));
  onCleanup(clearOpening);
  const [homeToast, setHomeToast] = createSignal<string | undefined>(readHomeToast(location.state));
  createEffect(() => {
    const incoming = readHomeToast(location.state);
    if (!incoming) return;
    setHomeToast(incoming);
    if (typeof window !== "undefined" && window.history.state && typeof window.history.state === "object") {
      const next = { ...(window.history.state as Record<string, unknown>) };
      delete next[HOME_TOAST_KEY];
      window.history.replaceState(next, "");
    }
  });
  const [handledRestore, setHandledRestore] = createSignal<unknown>();
  const restoreKey = () => activityFocus && location.state === entry ? activityFocus : location.state;
  const restoreFocus = createMemo(() => {
    const state = restoreKey();
    if (routing() || location.pathname !== "/" || state === handledRestore()) return;
    return state === activityFocus && returned?.isCurrent() ? activityFocus : homeFocus(state);
  });
  let library: HTMLDivElement | undefined;
  createEffect(() => {
    if (!restoreFocus()) return;
    // Explicit input takes priority even if the library is still loading.
    const state = restoreKey();
    onCleanup(onListInteraction(() => setHandledRestore(state)));
  });
  createEffect(() => {
    const target = restoreFocus();
    if (!target || home.loading || loadingMore()) return;
    const state = restoreKey();
    if (home.error || moreFailed() || query() !== target.query) {
      setHandledRestore(state);
      return;
    }
    const receipt = target.receiptHref && installations().find((item) =>
      item.href === target.receiptHref && (!target.capsuleId || item.capsuleId === target.capsuleId));
    if (!receipt && !matches().some((app) => app.id === target.capsuleId)) {
      if (target.receiptHref && installActivity.loading()) return;
      // Follow only the current response's cursors and at most as far as
      // we already browsed. Never use a prior session's tile as data.
      if (cursor() && pageCount() < target.pages) void loadNext();
      else setHandledRestore(state);
      return;
    }
    // Wait for the router's main-area focus and measured grid positions.
    const frame = requestAnimationFrame(() => {
      const tile = library?.querySelector<HTMLElement>(receipt
        ? `a.av-install-tile[href="${CSS.escape(receipt.href)}"]`
        : `[data-capsule-id="${CSS.escape(target.capsuleId!)}"] .av-tile`);
      const active = document.activeElement;
      if (tile && (active === document.body || active === library?.closest("main"))) {
        restoreListFocus(tile, target.top);
      }
      setHandledRestore(state);
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const managing = createMemo(() => searchParams.manage === "1");
  let manageToggle: HTMLButtonElement | undefined;
  createEffect(() => {
    if (!managing()) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return;
      const target = event.target;
      const active = document.activeElement;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      if (
        (target instanceof Element && target.closest(".user-menu, .user-menu-pop")) ||
        (active instanceof Element && active.closest(".user-menu, .user-menu-pop"))
      ) {
        return;
      }
      const main = library?.closest("main");
      const inHomeScope = (node: EventTarget | null) =>
        !node ||
        node === document ||
        node === window ||
        node === document.body ||
        node === document.documentElement ||
        (main != null && node === main) ||
        (node instanceof Node && Boolean(library?.contains(node)));
      if (!inHomeScope(target) || !inHomeScope(active)) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open], .av-tile-context-menu, .user-menu-pop')) return;
      event.preventDefault();
      setSearchParams({ manage: undefined }, { replace: true, scroll: false });
      queueMicrotask(() => {
        if (manageToggle?.isConnected && !manageToggle.disabled) {
          manageToggle.focus({ preventScroll: true });
        } else {
          library?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
        }
      });
    };
    document.addEventListener("keydown", onKeyDown);
    onCleanup(() => document.removeEventListener("keydown", onKeyDown));
  });
  const loadingFirstPage = () => {
    if (!home.loading || firstPage() || retryingHome()) return false;
    // During a route transition, keep the previous screen in the shell until
    // Home has a result. In-place search and recovery still own their UI.
    if (routing() && !term()) home();
    return true;
  };
  const titleId = createUniqueId();
  const transferSectionId = createUniqueId();
  const [pendingTransfer, setPendingTransfer] = createSignal(false);
  createEffect(() => {
    if (!firstPage() || firstPage()?.nextCursor || cursor() || term() || home.loading) return;
    const count = apps().filter((app) => app.state === "needs_attention").length;
    syncLiveNeedsAttentionAppsCount(count);
  });
  // Keep uncommitted attempts separate from installed apps. In particular,
  // they are neither launcher targets nor candidates for management actions.
  const trackedInstalls = createMemo<readonly VerifiedInstallActivity[]>((previous) => {
    if (managing()) return [];
    const rows = installActivity.activities().filter((item) => !item.capsuleId || !names().has(item.capsuleId));
    const update = inventoryUpdate();
    if (update && update !== settled()) {
      // Keep the relative order of surviving links. Using an old absolute
      // index after an earlier icon has moved to the launcher would move a
      // focused neighbour through the DOM and drop keyboard focus.
      let slot = 0;
      for (const item of previous) {
        const present = rows.findIndex((row) => row.attemptId === item.attemptId);
        if (present >= 0) {
          slot = present + 1;
        } else if (item.capsuleId && !names().has(item.capsuleId) &&
          (item.stage === "refreshing" || update.capsuleIds.includes(item.capsuleId))) {
          rows.splice(slot++, 0, { ...item, stage: "refreshing" });
        }
      }
    }
    return rows;
  }, []);
  const [resolvedInstallTiles, setResolvedInstallTiles] =
    createSignal<() => readonly HomeInstallation[]>();
  const [installTileRetry, setInstallTileRetry] = createSignal(0);
  let installTileLoadStarted = false;
  let disposeInstallTiles: (() => void) | undefined;
  onCleanup(() => {
    disposeInstallTiles?.();
    disposeInstallTiles = undefined;
  });
  createEffect(() => {
    installTileRetry();
    if (trackedInstalls().length === 0 || installTileLoadStarted) return;
    installTileLoadStarted = true;
    void loadHomeInstallTile()
      .then(({ createInstallTiles }) => {
        if (disposed) return;
        createRoot((dispose) => {
          disposeInstallTiles = dispose;
          const tiles = createInstallTiles(trackedInstalls, installFace);
          setResolvedInstallTiles(() => tiles);
        });
      })
      .catch(() => {
        if (!disposed) installTileLoadStarted = false;
      });
  });
  const installTiles = createMemo<readonly HomeInstallation[]>(() => {
    const rows = trackedInstalls();
    if (rows.length === 0) return [];
    const loaded = resolvedInstallTiles();
    if (loaded) return loaded();
    return rows.map((item) => {
      const face = installFace(item.capsuleId);
      return face && !face.laterPage
        ? { ...item, label: face.label || item.label, iconUrl: face.iconUrl }
        : item;
    });
  });
  createEffect(() => {
    for (const tile of installTiles()) {
      if (tile.capsuleId && tile.label) completedInstallLabels.set(tile.capsuleId, tile.label);
    }
  });
  const completedInstallBanner = createMemo(() => {
    const done = installCompletedToast();
    if (!done) return undefined;
    const base = apps().find((app) => app.id === done.capsuleId);
    const detail = base ? readScreenDetail(base.id) : undefined;
    const resolved = base ? (detail ? { ...base, ...detail } : base) : undefined;
    const name = names().get(done.capsuleId) ?? done.fallbackName;
    if (!name) return undefined;
    const surface = resolved && homeAppOpens(resolved) ? resolved.surfaces[0] : undefined;
    const openRoute = surface ? screenOpenRoute(resolved!.id, surface) : undefined;
    const openAnchor = openRoute ? openRouteAnchor(openRoute) : undefined;
    return {
      name,
      manageHref: appPageHref(done.capsuleId),
      openRoute,
      openAnchor,
    };
  });
  const installations = createMemo(() => {
    const search = term();
    return search ? installTiles().filter((item) => item.label.toLowerCase().includes(search)) : installTiles();
  });
  // Home is already signed in. Keep search and the Store usable while the
  // first list is in flight. A late empty response must not remove an input
  // the person is composing in or a link they just pressed.
  // A slow receipt read must not turn a completed, empty inventory into
  // another grid of placeholders. Keep the toolbar and the Store reachable.
  const checkingInstalls = createMemo(() => {
    if (managing() || installActivity.unavailable() || !firstPage()) return false;
    if (installActivity.loading() && !home.loading) return true;
    // When the first read already says complete there is no earlier tile
    // to retain. Carry this same hint through the inventory handoff.
    const change = inventoryUpdate();
    return !!change && change !== settled() && !installations().length && !term();
  });
  const [slowCheck, setSlowCheck] = createSignal(false);
  createEffect(() => {
    if (!checkingInstalls()) {
      setSlowCheck(false);
      return;
    }
    const timer = setTimeout(() => setSlowCheck(true), 350);
    onCleanup(() => clearTimeout(timer));
  });
  const showInstallCheck = createMemo(() =>
    checkingInstalls() && (slowCheck() || (!matches().length && !installations().length)));
  const hasLibraryContent = () =>
    !!((managing() && draftRecoveries().length) || apps().length || cursor() || term() || installations().length || checkingInstalls());
  const [usingTools, setUsingTools] = createSignal(false);
  const firstPagePending = () => home.loading && !firstPage();
  const holdTools = () => {
    if (!firstPage() || checkingInstalls()) setUsingTools(true);
  };
  const showSearch = createMemo<boolean>((wasShown) => {
    if (managing() || usingTools() || term() || installations().length || firstPagePending() || checkingInstalls()) return true;
    if (home.loading || home.error) return wasShown;
    return Boolean(firstPage() && (apps().length > 0 || draftRecoveries().length || cursor()));
  }, false);
  let searchInput: HTMLInputElement | undefined;
  let composing = false;
  function clearSearch() { setQuery(""); searchInput?.focus(); }

  return (
    <>
      <div data-testid="home-apps" ref={library}>
        <Show when={homeToast()}>
          {(message) => (
            <div class="av-home-toast" data-testid="home-uninstall-toast">
              <Toast tone="success" onDismiss={() => setHomeToast(undefined)}>
                {message()}
              </Toast>
            </div>
          )}
        </Show>
        <Show when={completedInstallBanner()}>
          {(done) => (
            <div class="av-home-toast-floating" data-testid="home-install-completed-toast">
              <Toast tone="success" onDismiss={() => setInstallCompletedToast(undefined)}>
                <span>{t("apps.installCompleted", { name: done().name })}</span>
                <Show
                  when={done().openAnchor}
                  fallback={
                    <Button variant="secondary" size="sm" href={done().manageHref}>
                      {t("apps.manage")}
                    </Button>
                  }
                >
                  {(openAnchor) => (
                    <Button
                      variant="secondary"
                      size="sm"
                      {...openAnchor()}
                      aria-label={openRouteAria(done().openRoute!, done().name)}
                    >
                      {t("app.open.cta")}
                    </Button>
                  )}
                </Show>
              </Toast>
            </div>
          )}
        </Show>
        <Show when={showSearch() || home.error || retryingHome()}>
          <div class="av-section-head">
            <h1 id={titleId} tabindex="-1">{t(managing() ? "apps.chooseToManage" : "apps.sectionYours")}</h1>
            <Show when={showSearch()}>
              <div class="av-home-toolbar">
                <button
                  ref={manageToggle}
                  disabled={!managing() && !apps().length && !draftRecoveries().length}
                  type="button"
                  class="av-home-manage-toggle"
                  data-testid="home-manage-toggle"
                  aria-pressed={managing()}
                  onClick={() => setSearchParams({ manage: managing() ? undefined : "1" }, { replace: true, scroll: false })}
                >
                  {t(managing() ? "apps.doneManaging" : "apps.manageApps")}
                </button>
                <a
                  class="av-home-browse av-home-add"
                  href="/new"
                  aria-label={t("apps.browse")}
                  onPointerDown={holdTools}
                  onFocus={holdTools}
                >
                  <Plus size={22} aria-hidden="true" />
                  <span>{t("apps.browse")}</span>
                </a>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={showSearch()}>
          <div class="av-home-tools">
            <div class="av-home-search" role="search" aria-label={t("apps.search")}>
              <Search size={18} aria-hidden="true" />
              <Input
                ref={searchInput}
                name="homeSearch"
                onPointerDown={holdTools}
                onFocus={holdTools}
                type="search"
                maxLength={200}
                aria-label={t("apps.search")}
                placeholder={t("apps.search")}
                value={query()}
                onCompositionStart={() => { composing = true; }}
                onCompositionEnd={(event) => {
                  composing = false;
                  setQuery(event.currentTarget.value);
                }}
                onInput={(event) => {
                  if (!composing && !event.isComposing) setQuery(event.currentTarget.value);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !composing && !isImeComposing(event) && query()) {
                    event.preventDefault();
                    event.stopPropagation();
                    clearSearch();
                  }
                }}
              />
              <Show when={query()}>
                <button type="button" aria-label={t("apps.clearSearch")} onClick={clearSearch}>
                  <X size={18} aria-hidden="true" />
                </button>
              </Show>
            </div>
            <Show when={pendingTransfer()}>
              <a
                class="av-home-transfer"
                href={`#${transferSectionId}`}
                onClick={(event) => {
                  const section = document.getElementById(transferSectionId);
                  if (!section) return;
                  event.preventDefault();
                  section.focus({ preventScroll: true });
                  section.scrollIntoView({ block: "start" });
                }}
              >
                <Inbox size={18} aria-hidden="true" />
                {t("apps.incomingTransfer")}
              </a>
            </Show>
          </div>
          <div class="av-home-check" aria-live="polite" aria-atomic="true" role={showInstallCheck() ? "status" : undefined}>
            <Show when={showInstallCheck()}>
              <span><Spinner decorative size={13} />{t("apps.checkingInstalls")}</span>
            </Show>
          </div>
        </Show>
        <Switch>
          <Match when={home.error || retryingHome()}>
            <Toast tone="error">
              {t("common.fetchFailedGeneric")}
              <Button variant="secondary" size="sm" type="button" busy={retryingHome() || home.loading} onClick={(event) => void retryHome(event.currentTarget)}>{t("common.retry")}</Button>
              <Show when={term()}>
                <Button variant="secondary" size="sm" type="button" onClick={clearSearch}>{t("apps.clearSearch")}</Button>
              </Show>
            </Toast>
          </Match>
          <Match when={loadingFirstPage() || (searching() && !firstPage())}><HomeLauncherSkeleton /></Match>
          <Match when={firstPage()}>
            <Show when={hasLibraryContent()} fallback={
              <Show when={home.loading} fallback={
                <AppStartPanel hasToolbar={showSearch()} progress={installActivity} />
              }><HomeLauncherSkeleton /></Show>
            }>
              <Show when={installActivity.unavailable()}>
                <div class="install-status-notice">
                  <p role="alert">{t("installStore.activityUnavailable")}</p>
                  <RetryInstallStatus progress={installActivity} />
                </div>
              </Show>
              <Show when={firstPage()?.surfacesFailed || failedScreens() || retryingScreens() || retryingScreenIds().size > 0}>
                <Toast tone="error">
                  {t("apps.listIncomplete")}
                  <Button variant="secondary" size="sm" type="button" busy={retryingScreens() || retryingScreenIds().size > 0 || home.loading} onClick={() => void retryIncompleteScreens()}>{t("common.retry")}</Button>
                </Toast>
              </Show>
              <Show when={moreFailed() || retryingMore()}>
                <Toast tone="error">
                  {t("apps.moreFailed")}
                  <Button variant="secondary" size="sm" type="button" busy={retryingMore() || loadingMore()} onClick={() => void retryMore()}>{t("common.retry")}</Button>
                </Toast>
              </Show>
              <Show when={managing() && draftRecoveries().length > 0}>
                <section class="install-status-notice">
                  <h2>{t("apps.incompleteInstalls")}</h2>
                  <ul>
                    <For each={draftRecoveries()}>{(draft) => (
                      <li>
                        <A href={appPageHref(draft.id, "attention")}>
                          {draft.name} · {t(draft.action === "fix_connection" ? "apps.state.reconnect" : "apps.reviewInstall")}
                        </A>
                      </li>
                    )}</For>
                  </ul>
                </section>
              </Show>
              <Show when={term() && !(managing() && draftRecoveries().length) && !matches().length && !installations().length && searchComplete() &&
                !installActivity.loading() && !installActivity.unavailable()}>
                <div class="av-search-empty-wrap">
                  <p class="av-search-empty" role="status">{t("apps.noMatches")}</p>
                  <Button variant="secondary" size="sm" type="button" onClick={clearSearch}>
                    {t("apps.showAllApps")}
                  </Button>
                </div>
              </Show>
              {/* Keep this live region above the grid. A hidden element after
                  the last tile can anchor scrolling to the bottom on append. */}
              <span class="sr-only" aria-live="polite" aria-atomic="true" role={openingName() ? "status" : undefined}>
                <Show when={openingName()}>{(name) => t("apps.openingManagement", { name: name() })}</Show>
              </span>
              <HomeAppGrid
                apps={matches()} installations={installations()} labelId={titleId}
                restoreId={restoreFocus()?.capsuleId}
                onVisible={handleVisibleApps}
                onNearEnd={() => { if (cursor() && !moreFailed() && !home.loading) void loadNext(); }}
                renderInstallation={(activity, position) => (
                  <ErrorBoundary
                    fallback={(_error, retry) => (
                      <FallbackInstallTile
                        activity={activity()}
                        position={position()}
                        onRetry={() => {
                          setInstallTileRetry((n) => n + 1);
                          retry();
                        }}
                      />
                    )}
                  >
                    <Suspense fallback={<FallbackInstallTile activity={activity()} position={position()} />}>
                      <HomeInstallTile activity={activity()} position={position()} />
                    </Suspense>
                  </ErrorBoundary>
                )}
                render={(app, position) => {
                  const mergedApp = createMemo(() => {
                    const base = app();
                    const detail = readScreenDetail(base.id);
                    return detail ? { ...base, ...detail } : base;
                  });
                  return <HomeAppTile managing={managing} opening={openingTile(app().id)} position={position} name={names().get(app().id) ?? app().name}
                    app={mergedApp()}
                    onNavigate={(event) => rememberHomeFocus(event, app().id)} />;
                }}
              />
              <Show when={loadingMore() || searching()}><p class="av-home-loading" role="status">{t("common.loading")}</p></Show>
            </Show>
          </Match>
        </Switch>
      </div>
      <IncomingOwnershipTransfers
        id={transferSectionId}
        appNames={names()}
        onPending={setPendingTransfer}
        onChanged={refresh}
      />
    </>
  );
}

function FallbackInstallTile(props: {
  readonly activity: HomeInstallation;
  readonly position: JSX.CSSProperties;
  readonly onRetry?: () => void;
}) {
  let link: HTMLAnchorElement | undefined;
  onCleanup(() => {
    if (!link || document.activeElement !== link) return;
    const grid = link.closest("ul");
    const href = link.getAttribute("href") || props.activity?.href;
    if (!grid || !href) return;
    queueMicrotask(() => {
      if (!grid.isConnected || document.activeElement !== document.body) return;
      const replacement = grid.querySelector<HTMLAnchorElement>(`a.av-install-tile[href="${CSS.escape(href)}"]`);
      replacement?.focus({ preventScroll: true });
    });
  });
  onMount(() => {
    if (!props.onRetry) return;
    const retry = () => props.onRetry?.();
    window.addEventListener("online", retry, { once: true });
    onCleanup(() => window.removeEventListener("online", retry));
  });
  return (
    <li style={props.position} data-testid="home-install-activity" data-capsule-id={props.activity.capsuleId}>
      <a
        ref={link}
        class="av-tile av-install-tile"
        href={props.activity.href}
        aria-label={`${props.activity.label} · ${installActivityLabel(props.activity.stage, locale())}`}
      >
        <span class="av-tile-face">
          <AppFace
            name={props.activity.label}
            iconUrl={props.activity.iconUrl}
            class="av-tile-icon"
            imageFrameClass="av-tile-icon-image"
            imageClass="av-tile-image"
            monogramFrameClass="av-tile-k-default"
            monogramClass="av-tile-mono"
          />
          <span class="av-install-indicator" aria-hidden="true" />
        </span>
        <span class="av-tile-label">
          <span class="av-tile-name">{props.activity.label}</span>
        </span>
      </a>
    </li>
  );
}

function kindClass(kind: string | undefined): string {
  return kind === "site" || kind === "storage" || kind === "worker"
    ? `av-tile-k-${kind}`
    : "av-tile-k-default";
}

function HomeTileContextMenuFallback(props: {
  readonly id: string;
  readonly name: string;
  readonly pageHref: string;
  readonly error: unknown;
  readonly retry: () => void;
  readonly getTileWrap: () => HTMLSpanElement | undefined;
  readonly onNavigate: (event: MouseEvent) => void;
  readonly onClose: (restoreFocus?: boolean) => void;
}) {
  const unrequested = props.error instanceof OfflineRouteError;
  const staleAsset =
    !unrequested &&
    (Boolean(failedRouteModule(props.error)) || isLikelyStaleAssetError(props.error));
  const offline = createOfflineState();
  const [position, setPosition] = createSignal<{ readonly left: number; readonly top: number }>();
  let menuRef: HTMLDivElement | undefined;
  let manageLink: HTMLAnchorElement | undefined;
  let disposed = false;
  if (!unrequested) {
    console.error("[dashboard] HomeTileContextMenu load error", props.error);
  }
  const updatePosition = () => {
    if (disposed || typeof window === "undefined" || !menuRef?.isConnected) return;
    const wrapRect = props.getTileWrap()?.getBoundingClientRect();
    const menuRect = menuRef.getBoundingClientRect();
    const margin = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const menuWidth = menuRect.width || Math.min(224, Math.max(0, vw - margin * 2));
    const menuHeight = menuRect.height || 140;
    const maxLeft = Math.max(margin, vw - margin - menuWidth);
    const maxTop = Math.max(margin, vh - margin - menuHeight);
    const preferredLeft = wrapRect ? wrapRect.right - menuWidth : margin;
    const belowTop = wrapRect ? wrapRect.top + 44 : margin;
    const aboveTop = wrapRect ? wrapRect.top - menuHeight - 6 : margin;
    const preferredTop = belowTop <= maxTop || aboveTop < margin ? belowTop : aboveTop;
    setPosition({
      left: Math.min(Math.max(margin, preferredLeft), maxLeft),
      top: Math.min(Math.max(margin, preferredTop), maxTop),
    });
  };
  onMount(() => {
    updatePosition();
    queueMicrotask(() => {
      if (disposed) return;
      updatePosition();
      if (manageLink?.isConnected) manageLink.focus({ preventScroll: true });
    });
    const closeOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (target && (props.getTileWrap()?.contains(target) || menuRef?.contains(target))) return;
      props.onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      props.onClose(true);
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    onCleanup(() => {
      disposed = true;
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    });
  });
  onCleanup(() => {
    disposed = true;
    if (!unrequested) cancelDashboardRecovery(props.error);
  });

  return (
    <div
      ref={menuRef}
      id={props.id}
      class="av-tile-context-fallback"
      data-testid="home-tile-menu-fallback"
      role="group"
      aria-label={t("apps.menuAria", { name: props.name })}
      style={{
        position: "fixed",
        left: `${position()?.left ?? 12}px`,
        top: `${position()?.top ?? 12}px`,
        visibility: position() ? undefined : "hidden",
      }}
    >
      <A
        ref={manageLink}
        class="tg-btn tg-btn-primary tg-btn-sm"
        href={props.pageHref}
        onClick={(event) => {
          props.onNavigate(event);
          props.onClose();
        }}
      >
        {t("apps.menuManage")}
      </A>
      <p class="av-tile-context-fallback-message" role="alert">
        {unrequested
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
          : staleAsset
            ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted")
            : t("errorBoundary.routeBody")}
      </p>
      <div class="av-tile-context-fallback-actions">
        <Show when={!staleAsset}>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline()}
            onClick={() => {
              if (offline()) return;
              props.retry();
            }}
          >
            {t("errorBoundary.tryAgain")}
          </Button>
        </Show>
        <Show when={staleAsset}>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            busy={checkingDashboardAsset(props.error)}
            disabled={offline()}
            onClick={() => {
              if (offline()) return;
              reloadDashboard(props.error);
            }}
          >
            {t("errorBoundary.reload")}
          </Button>
        </Show>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => props.onClose(true)}
        >
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}

function HomeAppTile(props: {
  readonly name: string;
  readonly app: HomeApp;
  readonly managing: () => boolean;
  readonly opening: boolean;
  readonly position: () => JSX.CSSProperties;
  readonly onNavigate: (event: MouseEvent) => void;
}) {
  const name = () => props.name;
  const icon = createMemo(() => {
    const surface = props.app.surfaces[0];
    return surface ? resolveAppIcon(surface.icon, surface.url) : {};
  });
  const mark = () => {
    if (props.app.state === "uninstalling" && props.app.uninstallScheduled) {
      return { label: "apps.state.uninstallScheduled" as MessageKey, kind: "warn" as MarkKind };
    }
    switch (props.app.attention) {
      case "removal": return { label: "apps.state.removalBlocked" as const, kind: "alert" };
      case "connection": return { label: "apps.state.reconnect" as const, kind: "alert" };
      case "link": return { label: "apps.state.checkLink" as const, kind: "alert" };
      case "screen": return { label: "apps.state.checkScreen" as const, kind: "alert" };
      case "update": return route() && !manageMode() ? undefined : STATE_MARK.needs_attention;
    }
    return STATE_MARK[props.app.state];
  };
  const shared = () => props.app.role === "member";
  const owner = () => props.app.ownerDisplayName?.trim();
  const sharedLabel = () => owner() ? t("app.sharing.sharedBy", { name: owner()! }) : t("apps.shared");
  const canUninstallFromMenu = () =>
    props.app.role === "owner" && props.app.state !== "uninstalling";
  const captionId = createUniqueId();
  const describedBy = () => (mark() || shared() ? captionId : undefined);
  const route = createMemo(() => {
    const surface = homeAppOpens(props.app) ? props.app.surfaces[0] : undefined;
    return surface ? screenOpenRoute(props.app.id, surface) : undefined;
  });
  const pageHref = () =>
    props.app.state === "needs_attention"
      ? appPageHref(props.app.id, "attention")
      : appPageHref(props.app.id);
  const uninstallHref = () => `${appPageHref(props.app.id)}?action=uninstall#danger`;
  const anchor = createMemo(() => { const open = route(); return open && openRouteAnchor(open); });
  const manageMode = () => props.managing();
  const [contextMenuOpen, setContextMenuOpen] = createSignal(false);
  const [contextMenuRequest, setContextMenuRequest] = createSignal<{
    readonly trigger: "tile" | "button";
    readonly pointer?: { readonly x: number; readonly y: number };
  }>({ trigger: "tile" });
  const contextMenuId = createUniqueId();
  let tileWrap: HTMLSpanElement | undefined;
  let tileLink: HTMLAnchorElement | undefined;
  let menuButton: HTMLButtonElement | undefined;
  let tileFace: HTMLSpanElement | undefined;
  let longPressTimer: ReturnType<typeof setTimeout> | undefined;
  let closeFocusFrame: number | undefined;
  let pressOrigin: { readonly pointerId: number; readonly x: number; readonly y: number } | undefined;
  let suppressNextClick = false;

  const clearClickSuppression = () => {
    suppressNextClick = false;
  };

  const clearLongPress = () => {
    if (longPressTimer !== undefined) clearTimeout(longPressTimer);
    longPressTimer = undefined;
    pressOrigin = undefined;
  };
  const cancelCloseFocus = () => {
    if (closeFocusFrame !== undefined) {
      cancelAnimationFrame(closeFocusFrame);
      closeFocusFrame = undefined;
    }
  };
  const openContextMenu = (options?: { pointer?: { x: number; y: number }; trigger?: "tile" | "button" }) => {
    if (manageMode()) return;
    cancelCloseFocus();
    setContextMenuRequest({ trigger: options?.trigger ?? "tile", pointer: options?.pointer });
    setContextMenuOpen(true);
  };
  const closeContextMenu = (restoreFocus = false) => {
    setContextMenuOpen(false);
    cancelCloseFocus();
    if (restoreFocus) {
      const preferred = contextMenuRequest().trigger === "button" ? menuButton : tileLink;
      closeFocusFrame = requestAnimationFrame(() => {
        closeFocusFrame = undefined;
        if (preferred?.isConnected) {
          preferred.focus({ preventScroll: true });
          return;
        }
        const active = document.activeElement;
        if (!active || active === document.body || active === document.documentElement) {
          const fallback = tileLink?.isConnected ? tileLink : document.getElementById("main");
          fallback?.focus({ preventScroll: true });
        }
      });
    }
  };
  const beginTouchLongPress = (event: PointerEvent) => {
    // A fresh deliberate press always belongs to this interaction. It must not
    // inherit the brief guard for a previous long-press click.
    clearClickSuppression();
    if (manageMode()) return;
    preloadTileContextMenu();
    if (event.pointerType !== "touch") return;
    clearLongPress();
    pressOrigin = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    longPressTimer = setTimeout(() => {
      longPressTimer = undefined;
      if (!pressOrigin || manageMode()) return;
      suppressNextClick = true;
      openContextMenu({ trigger: "tile" });
    }, 500);
  };

  createEffect(() => {
    if (manageMode()) setContextMenuOpen(false);
  });
  onCleanup(() => {
    clearLongPress();
    cancelCloseFocus();
  });

  return (
    <li
      style={props.position()}
      data-testid="home-app"
      data-app-state={props.app.state}
      data-app-opens={Boolean(route()) ? "true" : "false"}
      data-home-mode={manageMode() ? "manage" : "launch"}
      data-capsule-id={props.app.id}
    >
      <span class="av-tile-wrap" ref={tileWrap} onKeyDown={(event) => {
        if (contextMenuOpen() && event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          closeContextMenu(true);
          return;
        }
        if (event.target === tileLink && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) {
          event.preventDefault();
          openContextMenu({ trigger: "tile" });
        }
      }}>
        <a
          class="av-tile"
          ref={tileLink}
          classList={{ "av-tile-waiting": homeAppWaiting(props.app) && props.app.state !== "needs_attention" }}
          href={manageMode() ? pageHref() : anchor()?.href ?? pageHref()}
          target={manageMode() ? undefined : anchor()?.target}
          rel={manageMode() ? undefined : anchor()?.rel}
          data-open-route={manageMode() ? undefined : route()?.kind}
          aria-label={manageMode() ? t("apps.manageAria", { name: name() }) : route() ? openRouteAria(route()!, name()) : name()}
          aria-busy={props.opening ? "true" : undefined}
          aria-describedby={describedBy()}
          title={name()}
          onFocus={preloadTileContextMenu}
          onPointerDown={beginTouchLongPress}
          onPointerMove={(event) => {
            if (!pressOrigin || event.pointerId !== pressOrigin.pointerId) return;
            if (Math.abs(event.clientX - pressOrigin.x) > 10 || Math.abs(event.clientY - pressOrigin.y) > 10) clearLongPress();
          }}
          onPointerUp={(event) => {
            if (!pressOrigin || event.pointerId !== pressOrigin.pointerId) return;
            if (longPressTimer !== undefined) clearTimeout(longPressTimer);
            longPressTimer = undefined;
            pressOrigin = undefined;
          }}
          onPointerCancel={clearLongPress}
          onContextMenu={(event) => {
            if (manageMode()) return;
            event.preventDefault();
            const pointerType = (event as PointerEvent).pointerType;
            if (pointerType === "touch") {
              suppressNextClick = true;
              openContextMenu({ trigger: "tile" });
              return;
            }
            const hasPointer = pointerType === "mouse" || pointerType === "pen" || event.button === 2 || event.ctrlKey;
            openContextMenu({
              pointer: hasPointer ? { x: event.clientX, y: event.clientY } : undefined,
              trigger: "tile",
            });
          }}
          onClick={(event) => {
            if (suppressNextClick && event.detail !== 0) {
              clearClickSuppression();
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            if (manageMode() || !anchor()) props.onNavigate(event);
          }}
        >
          <span class="av-tile-face" ref={tileFace}>
            <AppFace
              class="av-tile-icon"
              imageFrameClass="av-tile-icon-image"
              monogramFrameClass={kindClass(props.app.category)}
              imageClass="av-tile-image"
              emojiClass="av-tile-emoji"
              monogramClass="av-tile-mono"
              name={name()}
              iconUrl={props.app.iconUrl ?? icon().imageSrc}
              emoji={icon().emoji}
            />
            <Show when={manageMode() || props.opening}>
              <span class="av-tile-manage-badge" aria-hidden="true">
                <Show when={props.opening} fallback={<Settings2 size={12} />}>
                  <Spinner decorative size={14} />
                </Show>
              </span>
            </Show>
          </span>
          <span class="av-tile-label">
            <span class="av-tile-name">{name()}</span>
            <Show when={describedBy()}>
              <span class="av-tile-captions" id={captionId}>
                <Show when={mark()}>
                  {(state) => <span class={`av-tile-state av-tile-state-${state().kind}`}>{t(state().label)}</span>}
                </Show>
                <Show when={shared()}>
                  <span class="av-tile-state av-tile-owner" title={sharedLabel()}>
                    <Users size={13} aria-hidden="true" />
                    <span aria-hidden="true">{owner() || t("apps.shared")}</span>
                    <span class="sr-only">{sharedLabel()}</span>
                  </span>
                </Show>
              </span>
            </Show>
          </span>
        </a>
        <Show when={props.app.attention === "update" && route() && !manageMode()}>
          <a class="av-tile-state av-tile-state-alert" href={pageHref()} onClick={props.onNavigate}>
            {t("apps.state.checkUpdate")}
          </a>
        </Show>
        <Show when={!manageMode()}>
          <button
            ref={menuButton}
            type="button"
            class="av-tile-menu-btn"
            data-testid="home-app-menu-btn"
            aria-haspopup="menu"
            aria-expanded={contextMenuOpen()}
            aria-controls={contextMenuOpen() ? contextMenuId : undefined}
            aria-label={t("apps.menuAria", { name: name() })}
            onPointerEnter={preloadTileContextMenu}
            onFocus={preloadTileContextMenu}
            onTouchStart={preloadTileContextMenu}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const pointerType = (event as PointerEvent).pointerType;
              const hasPointer = pointerType === "mouse" || pointerType === "pen" || event.button === 2 || event.ctrlKey;
              openContextMenu({
                pointer: hasPointer ? { x: event.clientX, y: event.clientY } : undefined,
                trigger: "tile",
              });
            }}
            onClick={(event) => {
              event.stopPropagation();
              if (contextMenuOpen()) closeContextMenu(true);
              else openContextMenu({ trigger: "button" });
            }}
          >
            <span class="av-tile-menu-dot" aria-hidden="true">
              <MoreVertical size={15} />
            </span>
          </button>
        </Show>
        <Show when={contextMenuOpen() && !manageMode()}>
          <ErrorBoundary
            fallback={(error, retry) => (
              <HomeTileContextMenuFallback
                id={contextMenuId}
                name={name()}
                pageHref={pageHref()}
                error={error}
                retry={retry}
                getTileWrap={() => tileWrap}
                onNavigate={props.onNavigate}
                onClose={closeContextMenu}
              />
            )}
          >
            <Suspense>
              <HomeTileContextMenu
                id={contextMenuId}
                name={name()}
                anchor={anchor()}
                pageHref={pageHref()}
                uninstallHref={uninstallHref()}
                canUninstall={canUninstallFromMenu()}
                trigger={contextMenuRequest().trigger}
                pointer={contextMenuRequest().pointer}
                getTileWrap={() => tileWrap}
                getTileFace={() => tileFace}
                getMenuButton={() => menuButton}
                getTileLink={() => tileLink}
                onNavigate={props.onNavigate}
                onClose={closeContextMenu}
              />
            </Suspense>
          </ErrorBoundary>
        </Show>
      </span>
    </li>
  );
}

type ProgressReader = ReturnType<typeof createInstallActivityFeed>;

function RetryInstallStatus(props: { readonly progress: ProgressReader; readonly primary?: boolean }) {
  let button!: HTMLButtonElement;
  let previous: Set<string> | undefined;
  onCleanup(() => {
    if (!previous || document.activeElement !== button) return;
    const home = button.closest("main");
    // Focus a single newly recovered tile, never an unrelated app. If
    // the search or someone else's action moved focus, leave it alone.
    queueMicrotask(() => {
      if (!home?.isConnected || document.hidden || document.activeElement !== document.body) return;
      const links = [...home.querySelectorAll<HTMLAnchorElement>("a.av-install-tile")]
        .filter(link => !previous?.has(link.getAttribute("href") ?? ""));
      const target = links.length === 1 ? links[0] : home.querySelector<HTMLElement>("h1");
      if (target) restoreListFocus(target);
    });
  });
  return (
    <button
      ref={button}
      type="button"
      class={props.primary ? "av-start-action" : "tg-btn tg-btn-secondary tg-btn-sm"}
      aria-label={t("common.retry")}
      aria-busy={props.progress.loading()}
      aria-disabled={props.progress.loading()}
      onFocus={() => { previous = new Set(props.progress.activities().map(row => row.href)); }}
      onClick={() => props.progress.retry()}
    >
      {t(props.progress.loading() ? "common.loading" : "common.retry")}
    </button>
  );
}

function AppStartPanel(props: { readonly hasToolbar: boolean; readonly progress: ProgressReader }) {
  const title = () => t(props.progress.unavailable() ? "apps.sectionYours" : "apps.start.titleEmpty");
  return (
    <section class="av-start" aria-label={props.progress.unavailable() ? title() : t("apps.start.aria")}>
      <div class="av-start-copy">
        <Show when={props.hasToolbar} fallback={<h1 class="av-start-title" tabindex="-1">{title()}</h1>}>
          <Show when={!props.progress.unavailable()}><h2 class="av-start-title">{title()}</h2></Show>
        </Show>
        <Show when={props.progress.unavailable()} fallback={<p class="av-start-sub">{t("apps.start.subtitleEmpty")}</p>}>
          <p class="av-start-sub" role="alert">{t("installStore.activityUnavailable")}</p>
        </Show>
      </div>
      <div class="av-start-actions">
        <Show when={props.progress.unavailable()}><RetryInstallStatus progress={props.progress} primary /></Show>
        <Show when={!props.hasToolbar}>
          <a href="/new" class={props.progress.unavailable() ? "av-start-secondary" : "av-start-action"}>
            <span>{t("apps.start.optionStore")}</span>
          </a>
        </Show>
        <Show when={!props.progress.unavailable()}>
          <a href={PROVIDER_CONNECTIONS_PATH} class="av-start-secondary">{t("apps.start.optionConnect")}</a>
        </Show>
      </div>
    </section>
  );
}
