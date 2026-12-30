/**
 * Shared, layout-agnostic TCS store browser. Built in the dashboard so the takos
 * product can reuse it via the `@takosumi/dashboard/*` alias. It owns repository
 * discovery (search / sort / multi-server aggregation / detail) but NOT
 * installing; each host injects the single add flow it wants to open.
 */
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  ErrorBoundary,
  For,
  lazy,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  type Component,
} from "solid-js";
import {
  filterTcsItems,
  initTcsState,
  loadMoreTcs,
  retryFailedTcs,
  PAGE_TIMEOUT_MS,
  sortTcsItems,
  tcsListingForStore,
  tcsCatalogHealth,
  type AggregatedTcsListing,
  type TcsAggregateState,
  type TcsLocale,
} from "../../lib/tcs-aggregate.ts";
import {
  splitTcsListingId,
  tcsListingIdentity,
  type TcsListing,
  type TcsListingEvent,
  type TcsSort,
} from "../../lib/tcs-client.ts";
import { getTcsServers } from "../../lib/tcs-servers.ts";
import { ChevronRight, Search, SlidersHorizontal, X } from "lucide-solid";
import { listViewport, onListInteraction, restoreListFocus } from "../../lib/list-return.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "../../lib/chunk-reload.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";
import AppFace from "../../components/AppFace.tsx";
import Skeleton from "../../components/ui/Skeleton.tsx";
import { appMonogramTone } from "../../lib/app-face.ts";
import { openRouteAnchor } from "../../lib/app-launch-link.ts";
import type { OpenRoute } from "../../lib/open-routing.ts";
import {
  normalizeInstallConfigSourcePath,
  normalizeInstallConfigSourceUrl,
  type InstalledAppSummary,
} from "takosumi-contract";
import { appPageHref } from "../../lib/app-url.ts";
import { tcsCategoryLabel } from "./store-labels.ts";
import { hasExactStoreMatch, rankStoreListings, rankStoreMatches, retainSpotlightSelection, selectAlgorithmicSpotlight } from "./store-ranking.ts";
import { pendingInstallChoices } from "../../lib/install-activity-link.ts";
import { installActivityLabel, installActivityMatchesSource, type VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import "./StoreBrowser.css";

const StoreDisplayOptionsPanel = lazy(
  routeModule(() => import("./StoreDisplayOptionsPanel.tsx")),
);
const StoreBrowserStandalone = lazy(
  routeModule(() => import("./StoreBrowserStandalone.tsx")),
);

const STR = {
  search: { ja: "アプリを検索…", en: "Search apps…" },
  clearSearch: { ja: "検索をクリア", en: "Clear search" },
  clearFilters: { ja: "絞り込みを解除", en: "Clear filters" },
  clearStoreFilterAria: { ja: "ストアの絞り込みを解除: {store}", en: "Remove store filter: {store}" },
  clearSortFilterAria: { ja: "{sort}を解除", en: "Reset {sort}" },
  spotlight: { ja: "注目", en: "Recommended" },
  allApps: { ja: "すべてのアプリ", en: "All apps" },
  otherCategory: { ja: "その他", en: "More apps" },
  searchResults: { ja: "検索結果 ({n})", en: "Results ({n})" },
  sortRecommended: { ja: "おすすめ順", en: "Recommended" },
  sortUpdated: { ja: "更新順", en: "Recently updated" },
  sortCreated: { ja: "作成順", en: "Recently added" },
  storeFilter: { ja: "表示ストア", en: "Store" },
  loadMore: { ja: "さらに読み込む", en: "Load more" },
  pageFailed: {
    ja: "一覧の続きを読み込めませんでした。",
    en: "Couldn’t load the next page.",
  },
  none: { ja: "該当するアプリがありません", en: "No matching apps" },
  nonePartial: {
    ja: "取得できたストアには該当するアプリがありません。取得できなかったストアは未確認です。",
    en: "No matches in the available stores. Apps from the unavailable store have not been checked.",
  },
  noneUnfetched: {
    ja: "読み込み済みの範囲には該当がありません。続きを読み込むと検索対象が増えます。",
    en: "No matches in what's loaded yet. Load more to search more listings.",
  },
  loadFailed: {
    ja: "ストアに接続できませんでした。",
    en: "The store could not be reached.",
  },
  partialOutage: {
    ja: "一部の結果です。「{stores}」のアプリは取得できませんでした。",
    en: "Partial results: apps from {stores} could not be loaded.",
  },
  additionalOutage: {
    ja: "このブラウザに追加した「{stores}」に接続できません。",
    en: "Additional store unavailable ({stores}).",
  },
  additionalStore: { ja: "追加したストア", en: "Additional store" },
  manageSavedStores: { ja: "ストア設定", en: "Review saved stores" },
  retry: { ja: "再試行", en: "Retry" },
  reload: { ja: "再読み込み", en: "Reload" },
  offline: {
    ja: "オフラインです。接続が戻ったら再試行してください。",
    en: "You’re offline. Try again when you’re connected.",
  },
  displayOptionsLoadFailed: {
    ja: "表示設定を読み込めませんでした。",
    en: "Couldn’t load display options.",
  },
  sortLabel: { ja: "並び順", en: "Sort" },
  displayOptions: { ja: "表示設定", en: "Display options" },
  defaultStore: { ja: "既定のストア", en: "Default store" },
  noStore: {
    ja: "ストアの取得元が設定されていません。",
    en: "No store source is configured.",
  },
  noStoreCta: { ja: "取得元を設定", en: "Configure a source" },
  detailsAction: { ja: "詳細を開く", en: "Open app details" },
  checkingInventory: { ja: "インストール状況を確認中…", en: "Checking installed apps…" },
  installedUnknown: { ja: "インストール状況を確認できません", en: "Install status unavailable" },
  installedIncomplete: { ja: "一部のアプリのインストール状況を確認できません", en: "Some install statuses are unavailable" },
  loadingAnnounce: { ja: "読み込み中…", en: "Loading…" },
  resultsAnnounce: {
    ja: "{n} 件のアプリが見つかりました",
    // Count-neutral: the STR table has no plural support.
    en: "Apps found: {n}",
  },
  close: { ja: "閉じる", en: "Close" },
  choose: { ja: "選ぶ", en: "Choose" },
  progressCount: { ja: "インストール状況（{count}件）", en: "{count} installations" },
  attentionCount: { ja: "{count}件中{attention}件が要確認", en: "{attention} of {count} need attention" },
  checkDetail: { ja: "状況を確認", en: "Check status" },
  chooseAria: { ja: "選ぶ: {name}", en: "Choose {name}" },
  open: { ja: "開く", en: "Open" },
  openAria: { ja: "開く: {name}", en: "Open {name}" },
  inDevelopment: { ja: "開発中", en: "In development" },
  manage: { ja: "管理", en: "Manage" },
  manageAria: { ja: "管理: {name}", en: "Manage {name}" },
  checking: { ja: "確認中…", en: "Checking…" },
  activityChecking: { ja: "受付確認中", en: "Checking" },
  activityPreparing: { ja: "準備中", en: "Preparing" },
  activityReview: { ja: "確認が必要", en: "Needs review" },
  activityInstalling: { ja: "インストール中", en: "Installing" },
  activityRefreshing: { ja: "更新中", en: "Refreshing" },
  activityFailed: { ja: "要確認", en: "Check status" },
} as const;

function s(key: keyof typeof STR, locale: TcsLocale): string {
  return STR[key][locale];
}
function pick(t: { ja: string; en: string }, locale: TcsLocale): string {
  return (locale === "ja" ? t.ja : t.en) || t.en || t.ja;
}
function installedSourceUrlKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\\\r\n\0]/u.test(trimmed)) return "";
  let matched = "";
  if (!trimmed.includes("://")) {
    const scp = /^(?:[^@/:]+@)?([^@/:?#\s]+):([^?#]+)(\?[^#]*)?(?:#.*)?$/u.exec(trimmed);
    if (!scp) return "";
    matched = `https://${scp[1]!.toLowerCase()}/${(scp[2]! + (scp[3] ?? "")).toLowerCase()}`;
  } else {
    try {
      const url = new URL(trimmed);
      if (!["https:", "http:", "ssh:"].includes(url.protocol) || !url.hostname) return "";
      url.username = "";
      url.password = "";
      url.hash = "";
      const transport = url.protocol === "http:" ? "http" : "https";
      matched = `${transport}://${url.host}${url.pathname.toLowerCase()}${url.search}`;
    } catch {
      return "";
    }
  }
  return normalizeInstallConfigSourceUrl(matched);
}

/** Canonical coordinate key matching `matchingInstalledApps` for O(1) lookup. */
export function installedSourceCoordinateKey(url: string, path: string): string | undefined {
  const trimmedPath = path.trim();
  if (
    !trimmedPath ||
    trimmedPath.startsWith("/") ||
    trimmedPath.includes("\0") ||
    trimmedPath.split(/[\\/]+/u).some((part) => part === "..")
  ) {
    return undefined;
  }
  const normalizedUrl = installedSourceUrlKey(url);
  if (!normalizedUrl) return undefined;
  return `${normalizedUrl}\0${normalizeInstallConfigSourcePath(trimmedPath)}`;
}

export function indexInstalledAppsBySource(
  apps: readonly InstalledAppSummary[],
): ReadonlyMap<string, readonly InstalledAppSummary[]> {
  const map = new Map<string, InstalledAppSummary[]>();
  for (const app of apps) {
    if (
      app.state === "uninstalled" ||
      app.state === "installing" ||
      app.installedFrom.matchable === false
    ) {
      continue;
    }
    const key = installedSourceCoordinateKey(app.installedFrom.url, app.installedFrom.path);
    if (!key) continue;
    const bucket = map.get(key);
    if (bucket) bucket.push(app);
    else map.set(key, [app]);
  }
  return map;
}

/** The store's frame around the shared face (icon → monogram). The monogram
 * rule and the broken-icon fallback live in components/AppFace.tsx so the same
 * app wears the same face here, on the launcher, and in the add flow. */
function listingIcon(listing: TcsListing, locale: TcsLocale) {
  return (
    <AppFace
      class="tcs-app-icon"
      monogramFrameClass={`tcs-app-tone-${appMonogramTone(listing.category)}`}
      monogramClass="tcs-app-mono"
      name={pick(listing.name, locale)}
      iconUrl={listing.iconUrl}
    />
  );
}

const listingCoordinateKeys = new WeakMap<TcsListing["source"], string | null>();
function listingCoordinateKey(listing: TcsListing): string | undefined {
  const source = listing.source;
  const cached = listingCoordinateKeys.get(source);
  if (cached !== undefined) return cached ?? undefined;
  const computed = installedSourceCoordinateKey(source.url, source.path ?? ".");
  listingCoordinateKeys.set(source, computed ?? null);
  return computed;
}

const SHELF_CATEGORY_ORDER = [
  "workspace",
  "social",
  "productivity",
  "developer",
  "tools",
  "storage",
  "starter",
] as const;

function categorySortRank(category: string): number {
  const index = SHELF_CATEGORY_ORDER.indexOf(
    category as (typeof SHELF_CATEGORY_ORDER)[number],
  );
  return index === -1 ? SHELF_CATEGORY_ORDER.length : index;
}

interface StoreShelf {
  readonly key: string;
  readonly label?: string;
  readonly namedCategory: boolean;
  readonly items: readonly AggregatedTcsListing[];
}

// Back can follow fresh cursors to a result the user already paged to, but
// must never walk an unbounded catalogue or trust a stale listing.
const MAX_RETURN_PAGES = 3;
const SEARCH_PAUSE_MS = 200;
// Briefly coalesce multi-server and cold-inventory responses on initial /new
// load so Spotlight, shelves, and the footer settle in one layout pass (<0.05 CLS)
// without stalling behind a slow or unreachable secondary store.
const INITIAL_BATCH_COALESCE_MS = 250;
const INITIAL_INVENTORY_COALESCE_MS = 250;

const EMPTY: TcsAggregateState = {
  servers: [],
  sort: "recommended",
  locale: "ja",
  limitPerServer: 24,
  cursors: {},
  items: [],
  status: [],
  done: true,
  loading: false,
};

/** Optional in-memory public catalogue snapshot owned by a host route. */
export interface StoreCatalogCache {
  /** Opaque identity for the Store browser history entry that owns this cache. */
  historyEntryKey?: string;
  entry?: {
    readonly key: string;
    readonly expiresAt: number;
    readonly state: TcsAggregateState;
    readonly pages?: number;
  };
  /** Kept only by the host route while a listing page replaces this browser. */
  browse?: {
    readonly search: string;
    readonly store: string;
    readonly sort: TcsSort;
    readonly focusListing?: string;
    readonly focusTop?: number;
  };
  /** Display-only installed source coordinates for Spotlight ordering while fresh
   * inventory loads. Never used to enable or gate Install/Open/Manage actions. */
  spotlightInstalledHint?: {
    readonly coordinates: readonly { readonly url: string; readonly path: string }[];
    readonly isCurrent: () => boolean;
  };
}

// Tie a return to its exact history entry, never to a URL that could also
// be opened directly. Filters, listing identity and scroll stay in memory.
export function markStoreEntry(cache: StoreCatalogCache) {
  cache.historyEntryKey = undefined;
  try {
    const previous: unknown = window.history.state;
    if (previous != null && (typeof previous !== "object" || Array.isArray(previous))) return;
    const key = randomUuid();
    window.history.replaceState({ ...previous, takosumiStoreEntry: key }, "");
    cache.historyEntryKey = key;
  } catch {
    // Optional navigation memory must never block a link.
  }
}

interface StoreBrowserCommonProps {
  readonly locale: TcsLocale;
  /** Actor and Workspace identity; a visible placement never crosses it. */
  readonly placementScope?: string;
  readonly installedApps?: readonly InstalledAppSummary[];
  readonly installActivities?: readonly VerifiedInstallActivity[];
  readonly checkingInstalls?: (listing: TcsListing) => boolean;
  readonly installedAppsLoading?: boolean;
  readonly installedAppsError?: boolean;
  readonly installedAppsComplete?: boolean;
  readonly onRetryInstalledApps?: () => void;
  readonly checkingRoutes?: boolean;
  readonly checkingRoute?: (capsuleId: string) => boolean;
  /** Authorized direct launch routes keyed by installed app capsuleId. */
  readonly openRoutes?: ReadonlyMap<string, OpenRoute>;
  readonly onOpenActivity?: (activity: VerifiedInstallActivity, name: string, iconUrl?: string) => void;
  readonly onPreloadListing?: () => void;
  readonly showSourceControls?: boolean;
  readonly showSortControl?: boolean;
  readonly loadRemoteOnMount?: boolean;
  readonly catalogCache?: StoreCatalogCache;
}

/** Page navigation only opens a listing. The standalone drawer owns its own action. */
export type StoreBrowserProps = StoreBrowserCommonProps & (
  | { readonly onSelectListing: (listing: TcsListing) => void; readonly onConfigure?: never }
  | { readonly onSelectListing?: never; readonly onConfigure: (listing: TcsListing) => void }
);

export const StoreBrowser: Component<StoreBrowserProps> = (props) => {
  const [sort, setSort] = createSignal<TcsSort>(
    props.catalogCache?.browse?.sort ?? "recommended",
  );
  const [rankingNow, setRankingNow] = createSignal(Date.now());
  const [searchInput, setSearchInput] = createSignal(props.catalogCache?.browse?.search ?? "");
  // Restoring a saved search must not start a second walk of the catalogue.
  const [searchEdited, setSearchEdited] = createSignal(false);
  const offline = createOfflineState();
  const [activeStore, setActiveStore] = createSignal(props.catalogCache?.browse?.store ?? "");
  const [agg, setAgg] = createSignal<TcsAggregateState>(EMPTY);
  const [catalogStarted, setCatalogStarted] = createSignal(false);
  const [optionsOpen, setOptionsOpen] = createSignal(false);
  const displayOptionsId = createUniqueId();
  const showSourceControls = () => props.showSourceControls ?? true;
  const showSortControl = () => props.showSortControl ?? true;

  // This cache belongs to one host route, not localStorage or a shared Store
  // singleton. Keep the person's current results when the listing replaces it.
  createEffect(() => {
    if (!props.catalogCache) return;
    props.catalogCache.browse = {
      ...props.catalogCache.browse,
      search: searchInput(),
      store: activeStore(),
      sort: sort(),
    };
  });

  let disposed = false;
  let reqToken = 0;
  let loadedPages = 0;
  let cancelInitialCoalesce: (() => void) | undefined;
  const returnTarget = props.catalogCache?.browse?.focusListing;
  let stopListening: (() => void) | undefined;
  function finishReturn() {
    stopListening?.();
    const cache = props.catalogCache;
    if (cache?.browse && cache.browse.focusListing === returnTarget) {
      const { search, store, sort } = cache.browse;
      cache.browse = { search, store, sort };
    }
  }
  onCleanup(() => {
    disposed = true;
    reqToken++;
    cancelInitialCoalesce?.();
    cancelInitialCoalesce = undefined;
    stopListening?.();
  });
  const cacheKey = (state: TcsAggregateState) => JSON.stringify([state.sort, state.servers]);
  const remember = (state: TcsAggregateState) => {
    if (props.catalogCache) {
      // Keep a usable page on Back even if another Store failed. Retain the
      // warning and its failed cursors, so Retry contacts only those sources.
      const usable = state.status.every((server) => server.ok) ||
        (state.items.length > 0 && state.status.some((server) => server.ok));
      props.catalogCache.entry = usable && !state.loading
        ? { key: cacheKey(state), expiresAt: Date.now() + 60_000, state, pages: loadedPages }
        : undefined;
    }
  };

  async function loadPage(base: TcsAggregateState, returnPages = 1, retry = false, selected = "") {
    const token = ++reqToken;
    cancelInitialCoalesce?.();
    cancelInitialCoalesce = undefined;
    const deadline = performance.now() + PAGE_TIMEOUT_MS;
    const read = retry ? retryFailedTcs : loadMoreTcs;
    const coalesceInitial = base.items.length === 0 && !retry;
    let pendingPartial: TcsAggregateState | undefined;
    let coalesceTimer: number | undefined;
    const clearCoalesce = () => {
      if (coalesceTimer !== undefined) {
        window.clearTimeout(coalesceTimer);
        coalesceTimer = undefined;
      }
      pendingPartial = undefined;
      if (cancelInitialCoalesce === clearCoalesce) cancelInitialCoalesce = undefined;
    };
    if (coalesceInitial) cancelInitialCoalesce = clearCoalesce;
    let next: TcsAggregateState;
    try {
      next = await read(base, undefined, (partial) => {
        if (token !== reqToken) return;
        if (!coalesceInitial) {
          publishPage(partial);
          return;
        }
        pendingPartial = partial;
        if (coalesceTimer === undefined) {
          coalesceTimer = window.setTimeout(() => {
            coalesceTimer = undefined;
            if (token === reqToken && pendingPartial) {
              const ready = pendingPartial;
              pendingPartial = undefined;
              publishPage(ready);
            }
          }, INITIAL_BATCH_COALESCE_MS);
        }
      }, retry ? activeStore() : selected);
    } finally {
      clearCoalesce();
    }
    if (token !== reqToken) return;
    if (!retry) loadedPages++;
    // Share the first page's deadline. Keep the last successful page and its
    // cursor if an extra read fails, or the user starts browsing again.
    while (returnTarget && loadedPages < returnPages && !next.done &&
      props.catalogCache?.browse?.focusListing === returnTarget) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      setAgg({ ...next, loading: true });
      if (displayed().some((listing) => listingKey(listing) === returnTarget)) break;
      const more = await loadMoreTcs(next, remaining);
      if (token !== reqToken) return;
      // loadMoreTcs skips exhausted or failed sources. An earlier failure
      // elsewhere must not strand a healthy Store on page one.
      if (props.catalogCache?.browse?.focusListing !== returnTarget) {
        // Don't repeat the very page the user interrupted on Back when
        // their new input is already showing results. A miss still searches.
        if (displayed().length > 0) setSearchEdited(false);
        break;
      }
      if (more.status.some((server) => !server.ok && next.cursors[server.base] !== null)) break;
      loadedPages++;
      next = more;
    }
    publishPage(next);
    remember(next);
    return true;
  }

  async function rebuild(reuse = false) {
    setRankingNow(Date.now());
    const base = initTcsState(getTcsServers(), {
      sort: sort(),
      locale: props.locale,
    });
    const cached = reuse ? props.catalogCache?.entry : undefined;
    const sameCatalog = cached?.key === cacheKey(base);
    if (sameCatalog && cached.expiresAt > Date.now()) {
      loadedPages = cached.pages ?? 1;
      setAgg(cached.state);
      return;
    }
    loadedPages = 0;
    if (props.catalogCache) props.catalogCache.entry = undefined;
    setAgg({ ...base, loading: true });
    await loadPage(base, sameCatalog ? Math.min(cached.pages ?? 1, MAX_RETURN_PAGES) : 1);
  }

  onMount(() => {
    if (!props.onSelectListing && (typeof navigator === "undefined" || navigator.onLine !== false)) {
      void StoreBrowserStandalone.preload().catch(() => {});
    }
    if (returnTarget) stopListening = onListInteraction(finishReturn);
    if (props.loadRemoteOnMount ?? true) void rebuild(true);
    setCatalogStarted(true);
  });
  // Re-sort (cheap) only when locale actually changes after mount.
  createEffect(
    on(
      () => props.locale,
      (loc) => {
        setAgg((p) => (p.locale === loc
          ? p
          : {
            ...p,
            locale: loc,
            items: sortTcsItems(p.items, p.sort, loc),
          }));
      },
      { defer: true },
    ),
  );
  createEffect(() => {
    const selected = activeStore();
    if (!selected) return;
    if (agg().status.length === 0) return;
    const stillPresent = agg().status.some((st) => st.base === selected);
    if (!stillPresent) setActiveStore("");
  });

  let searchEl: HTMLInputElement | undefined;
  let searchComposing = false;
  let pageRetry: HTMLButtonElement | undefined;
  let catalogRetry: HTMLButtonElement | undefined;
  let moreButton: HTMLButtonElement | undefined;
  const pageFailureId = createUniqueId();
  let optionsTriggerEl: HTMLButtonElement | undefined;
  let optionsPanelEl: HTMLDivElement | undefined;
  let sourceNoticeTrigger: HTMLButtonElement | undefined;
  const [pendingSourceFocus, setPendingSourceFocus] = createSignal<"new" | "failed">();
  const closeOptions = () => {
    setOptionsOpen(false);
    const trigger = sourceNoticeTrigger?.isConnected ? sourceNoticeTrigger : optionsTriggerEl;
    sourceNoticeTrigger = undefined;
    trigger?.focus();
  };
  createEffect(() => {
    if (!optionsOpen()) {
      setPendingSourceFocus(undefined);
      return;
    }
    if (!pendingSourceFocus() || !optionsPanelEl) return;
    const panel = optionsPanelEl;
    const tryFocus = (): boolean => {
      const target = pendingSourceFocus() === "failed"
        ? panel.querySelector<HTMLElement>("[data-failed-store]") ?? panel.querySelector<HTMLElement>("[data-store-heading]")
        : panel.querySelector<HTMLInputElement>('input[name="storeServerUrl"]');
      if (!target?.isConnected || panel.hidden) return false;
      target.focus();
      setPendingSourceFocus(undefined);
      return true;
    };
    let observer: MutationObserver | undefined;
    let stopInteraction: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      if (disposed || !pendingSourceFocus() || !optionsOpen()) return;
      if (tryFocus()) return;
      stopInteraction = onListInteraction(() => setPendingSourceFocus(undefined));
      if (typeof MutationObserver !== "undefined") {
        observer = new MutationObserver(() => {
          if (tryFocus()) {
            observer?.disconnect();
            stopInteraction?.();
          }
        });
        observer.observe(panel, { childList: true, subtree: true });
      }
    });
    onCleanup(() => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      stopInteraction?.();
    });
  });
  const clearSearch = () => {
    searchComposing = false;
    setSearchInput("");
    searchEl?.focus();
  };
  const clearFilters = () => {
    searchComposing = false;
    setSearchInput("");
    setActiveStore("");
    searchEl?.focus();
  };
  const activeStoreLabel = () => {
    const base = activeStore();
    if (!base) return "";
    const status = agg().status.find((st) => st.base === base);
    return status?.isDefault ? s("defaultStore", props.locale) : base;
  };
  const activeSortLabel = () =>
    sort() === "updated"
      ? s("sortUpdated", props.locale)
      : sort() === "created"
        ? s("sortCreated", props.locale)
        : s("sortRecommended", props.locale);
  const hasDisplayFilter = () => Boolean(activeStore()) || sort() !== "recommended";
  const optionsLoaded = createMemo<boolean>(
    (loaded) => loaded || optionsOpen() || hasDisplayFilter(),
    false,
  );
  const preloadListing = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    props.onPreloadListing?.();
  };
  const preloadDisplayOptions = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void StoreDisplayOptionsPanel.preload().catch(() => {});
  };
  const onSearch = (e: Event) => {
    e.preventDefault();
  };
  const onSort = (v: TcsSort) => {
    setSort(v);
    void rebuild();
  };
  let rootEl: HTMLDivElement | undefined;
  const readFromButton = async (event: MouseEvent & { currentTarget: HTMLButtonElement }, retry = false) => {
    const current = agg();
    if (current.loading || (!retry && current.done)) return;
    const button = event.currentTarget;
    const root = rootEl ?? button.closest<HTMLElement>(".tcs-root");
    const keyboard = event.detail === 0 && document.activeElement === button;
    const previous = new Set(displayed().map(listingKey));
    let interrupted = false;
    const stop = onListInteraction(() => { interrupted = true; });
    try {
      setAgg({ ...current, loading: true });
      if (!await loadPage(current, 1, retry)) return;
    } finally {
      stop();
    }
    if (interrupted || document.hidden) return;
    if (
      keyboard &&
      document.activeElement !== button &&
      document.activeElement !== document.body &&
      document.activeElement !== document.documentElement
    ) return;
    const first = displayed().find(listing => !previous.has(listingKey(listing)));
    const title = first && listingButtons.get(listingKey(first));
    const target = [title, pageRetry, catalogRetry, moreButton].find(element => element?.isConnected);
    if (target?.isConnected) {
      const card = target.closest<HTMLElement>("[data-tcs-listing-id]") ?? target;
      if (keyboard) restoreListFocus(target, undefined, card);
      else {
        const rect = card.getBoundingClientRect();
        const viewport = listViewport(card);
        // Inserting new categories above the reader must not pull them up the page.
        const delta = Math.min(rect.bottom - viewport.bottom + 8, rect.top - viewport.top - 8);
        if (delta > 0 && rect.top < window.innerHeight) window.scrollBy({ top: delta, behavior: "instant" });
      }
    } else if (keyboard) {
      const cards = displayed().length > 0 ? root?.querySelectorAll<HTMLElement>(".tcs-card-open") : undefined;
      const lastCard = cards?.length ? cards[cards.length - 1] : undefined;
      if (lastCard?.isConnected) {
        const card = lastCard.closest<HTMLElement>("[data-tcs-listing-id]") ?? lastCard;
        restoreListFocus(lastCard, undefined, card);
      } else if (searchEl?.isConnected) {
        restoreListFocus(searchEl);
      }
    }
  };
  // Store nodes are the single source of installable listings; the dashboard
  // no longer hardcodes a built-in template list.
  // Loading and error flags do not change the records being ranked.
  const catalogItems = createMemo(() => agg().items);
  const storeScopedItems = createMemo(() => {
    const base = activeStore();
    const items = base
      ? catalogItems()
        .map((listing) => tcsListingForStore(listing, base))
        .filter((listing) => listing !== undefined)
      : catalogItems();
    if (sort() === "recommended") {
      return rankStoreListings(items, {
        locale: props.locale,
        nowMs: rankingNow(),
        useServerOrder: true,
      });
    }
    return sortTcsItems(items, sort(), props.locale);
  });

  const storeChoices = createMemo(() => agg().status.map((st) => st.base));

  const health = createMemo(() => tcsCatalogHealth(agg(), activeStore()));
  const failedPage = () => health().failedPage;
  const loadFailed = () => health().unavailable;
  const partialOutage = () => health().partial;
  const outageMessage = () => {
    const labels = health().failed.map((item) => {
      if (item.isDefault) return s("defaultStore", props.locale);
      // Keep paths, query parameters, credentials and raw server errors out of the notice.
      try {
        const parsed = new URL(item.base);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.host;
      } catch { /* An old saved entry may no longer parse. */ }
      return s("additionalStore", props.locale);
    });
    const kind = health().failed.some(item => item.isDefault) ? "partialOutage" : "additionalOutage";
    return s(kind, props.locale).replace("{stores}", () => Array.from(new Set(labels)).join(props.locale === "ja" ? "、" : ", "));
  };

  // Search is deliberately local. Store discovery only needs the canonical
  // paginated listings interface; an optional server-side search route must
  // never become an availability dependency for adding an app by Git URL.
  const displayed = createMemo(() => {
    const matches = filterTcsItems(storeScopedItems(), searchInput());
    return sort() === "recommended" ? rankStoreMatches(matches, searchInput()) : matches;
  });
  // Only cursors are sent to the Store. A short pause keeps IME and fast
  // typing local. Bound automatic reads to the pages Back can restore.
  const nextSearchPage = createMemo(() => {
    const query = searchInput().trim();
    const state = agg();
    if (!query || !searchEdited() || offline() || state.loading || !state.status.length ||
      health().complete || failedPage() || loadFailed() || loadedPages >= MAX_RETURN_PAGES) return;
    const matches = displayed();
    if (matches.length >= state.limitPerServer || hasExactStoreMatch(matches, query)) return;
    return { state, store: activeStore() };
  });
  createEffect(() => {
    const next = nextSearchPage();
    if (!next) return;
    const timer = window.setTimeout(() => {
      if (disposed || searchComposing || next !== nextSearchPage()) return;
      setAgg({ ...next.state, loading: true });
      void loadPage(next.state, 1, false, next.store);
    }, SEARCH_PAUSE_MS);
    onCleanup(() => window.clearTimeout(timer));
  });

  const [inventoryGraceDone, setInventoryGraceDone] = createSignal(false);
  createEffect(() => {
    if (inventoryGraceDone()) return;
    if (
      !props.onSelectListing ||
      !props.installedAppsLoading ||
      props.catalogCache?.spotlightInstalledHint?.isCurrent()
    ) {
      setInventoryGraceDone(true);
      return;
    }
    const timer = window.setTimeout(
      () => setInventoryGraceDone(true),
      INITIAL_INVENTORY_COALESCE_MS,
    );
    onCleanup(() => window.clearTimeout(timer));
  });
  const waitingInitialInventory = () => displayed().length > 0 && !inventoryGraceDone();
  const initialCatalogPending = () =>
    (!catalogStarted() && (props.loadRemoteOnMount ?? true)) ||
    (agg().loading && agg().items.length === 0) ||
    waitingInitialInventory();
  const catalogAnnouncement = () => {
    if (!catalogStarted()) return "";
    const state = agg();
    if (state.loading || nextSearchPage()) return s("loadingAnnounce", props.locale);
    if (waitingInitialInventory()) return s("loadingAnnounce", props.locale);
    if (failedPage()) return s("pageFailed", props.locale);
    if (loadFailed()) return s("loadFailed", props.locale);
    const count = displayed().length;
    if (count > 0) return s("resultsAnnounce", props.locale).replace("{n}", String(count));
    if (state.status.length === 0) return s("noStore", props.locale);
    // The separate outage announcement explains that results are incomplete.
    if (partialOutage()) return "";
    return s(health().complete ? "none" : "noneUnfetched", props.locale);
  };

  const sendListingEvent = (listing: TcsListing, event: TcsListingEvent) => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const parsed = splitTcsListingId(listing.id);
    if (!parsed) return;
    void import("../../lib/tcs-detail.ts")
      .then(({ recordTcsListingEvent }) =>
        recordTcsListingEvent(listing.primaryServer, parsed.scope, parsed.slug, event)
      )
      .catch(() => {});
  };
  const configureListing = (listing: TcsListing) => {
    if (!props.onConfigure) return;
    sendListingEvent(listing, "install_start");
    props.onConfigure(listing);
  };
  const listingKey = (listing: TcsListing) =>
    JSON.stringify([listing.primaryServer, listing.id, tcsListingIdentity(listing.source)]);
  const listingButtons = new Map<string, HTMLButtonElement>();
  // A second Store may supply the preferred copy of a repository while
  // someone is reading its title. The new card must use the new metadata;
  // transfer only the reading position, never focus a management action.
  const publishPage = (page: TcsAggregateState) => {
    const active = document.activeElement;
    const selected = active instanceof HTMLButtonElement && active.classList.contains("tcs-card-open")
      ? displayed().find(item => listingButtons.get(listingKey(item)) === active)
      : undefined;
    const card = selected && active?.closest<HTMLElement>("[data-tcs-listing-id]");
    const top = card?.getBoundingClientRect().top;
    setAgg(page);
    if (!selected || active?.isConnected || document.activeElement !== document.body) return;
    const source = tcsListingIdentity(selected.source);
    const next = displayed().find(item => tcsListingIdentity(item.source) === source);
    const title = next && listingButtons.get(listingKey(next));
    if (!title?.isConnected) return;
    const viewport = listViewport(title);
    if (top !== undefined && top >= viewport.top && top < viewport.bottom) {
      restoreListFocus(title, top, title.closest<HTMLElement>("[data-tcs-listing-id]") ?? title);
    } else title.focus({ preventScroll: true });
  };
  const rememberListing = (listing: TcsListing) => {
    if (!props.catalogCache) return;
    markStoreEntry(props.catalogCache);
    const key = listingKey(listing);
    props.catalogCache.browse = {
      search: searchInput(), store: activeStore(), sort: sort(), focusListing: key,
      focusTop: listingButtons.get(key)?.closest("[data-tcs-listing-id]")?.getBoundingClientRect().top,
    };
  };
  const rememberListingForNavigation = (event: MouseEvent, listing: TcsListing) => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey ||
      event.metaKey || event.shiftKey) return;
    rememberListing(listing);
  };
  const selectListing = (listing: AggregatedTcsListing) => {
    if (props.onSelectListing) {
      rememberListing(listing);
      props.onSelectListing(listing);
    } else {
      sendListingEvent(listing, "view");
    }
  };
  createEffect(() => {
    if (!returnTarget || props.catalogCache?.browse?.focusListing !== returnTarget || !catalogStarted()) return;
    // Wait for fresh pages to settle before choosing the card or search field.
    if (agg().loading || waitingInitialInventory()) return;
    const frame = requestAnimationFrame(() => {
      const browse = props.catalogCache?.browse;
      if (browse?.focusListing !== returnTarget) return;
      const button = listingButtons.get(returnTarget);
      const active = document.activeElement;
      if (active === document.body || active === document.documentElement || active === searchEl?.closest("main")) {
        if (button?.isConnected) {
          const card = button.closest<HTMLElement>("[data-tcs-listing-id]");
          restoreListFocus(button, browse.focusTop, card ?? button);
        } else if (searchEl?.isConnected) {
          restoreListFocus(searchEl);
        }
      }
      finishReturn();
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });

  // Store-listing byline. Presentation only — publisher identity never grants
  // install authority.
  const publisherLabel = (listing: TcsListing): string => {
    const publisher = listing.publisher;
    if (!publisher) return "";
    const displayName = publisher.displayName?.trim();
    if (displayName) return displayName;
    const handle = publisher.handle?.trim();
    return handle ? (handle.startsWith("@") ? handle : `@${handle}`) : "";
  };

  const installedBySource = createMemo(() => indexInstalledAppsBySource(props.installedApps ?? []));
  const installedFor = (listing: TcsListing) => {
    const key = listingCoordinateKey(listing);
    return key ? (installedBySource().get(key) ?? []) : [];
  };
  const activitiesFor = (listing: TcsListing) => {
    const activities = props.installActivities?.filter((activity) =>
      installActivityMatchesSource(activity, { url: listing.source.url, path: listing.source.path ?? "." })
    ) ?? [];
    return activities.length ? pendingInstallChoices(activities, installedFor(listing)) : activities;
  };
  const progressSummary = (listing: TcsListing) => {
    const activities = activitiesFor(listing);
    if (!activities.length) return;
    if (activities.length === 1) {
      return installedFor(listing).length ? installActivityLabel(activities[0]!.stage, props.locale) : undefined;
    }
    const attention = activities.filter(row => row.stage === "review" || row.stage === "failed").length;
    return s(attention ? "attentionCount" : "progressCount", props.locale)
      .replace("{count}", String(activities.length)).replace("{attention}", String(attention));
  };
  // Ordinary background reads leave the list still. A failed check keeps
  // its one recovery control through a retry, until the inventory is complete.
  const showInventoryNotice = createMemo<boolean>((shown) => props.installedAppsLoading
    ? shown : props.installedAppsComplete !== true, false);
  const [slowInventory, setSlowInventory] = createSignal(false);
  createEffect(() => {
    setSlowInventory(false);
    if (!props.installedAppsLoading || showInventoryNotice()) return;
    const timer = window.setTimeout(() => setSlowInventory(true), 350);
    onCleanup(() => window.clearTimeout(timer));
  });
  function inventoryNotice(element: HTMLElement) {
    onCleanup(() => {
      if (!element.contains(document.activeElement)) return;
      const list = element.closest(".tcs-page-list");
      const previousY = window.scrollY;
      queueMicrotask(() => {
        if (!list?.isConnected || document.activeElement !== document.body || previousY !== window.scrollY) return;
        // The retry control is gone. Resume on a result, never a secondary
        // action or a text box that would reopen the phone keyboard.
        list.querySelector<HTMLElement>(".tcs-card-open")?.focus({ preventScroll: true });
      });
    });
  }
  const retryInstalledApps = () => (
    <Show when={Boolean(props.onRetryInstalledApps)}>
      <button
        type="button"
        class="tcs-btn tcs-sm"
        aria-disabled={props.installedAppsLoading || undefined}
        onClick={() => {
          if (!props.installedAppsLoading) props.onRetryInstalledApps?.();
        }}
      >
        {s("retry", props.locale)}
      </button>
    </Show>
  );
  const isInDevelopment = (listing: TcsListing): boolean =>
    listing.badges?.includes("in_development") === true;

  const openAnchorFor = (app: InstalledAppSummary) => {
    const route = props.openRoutes?.get(app.capsuleId);
    return route && openRouteAnchor(route);
  };

  const isActivityWorking = (stage: VerifiedInstallActivity["stage"]) =>
    stage === "checking" || stage === "preparing" || stage === "installing" || stage === "refreshing";

  const cardActivityLabel = (stage: VerifiedInstallActivity["stage"]) => {
    switch (stage) {
      case "checking":
        return s("activityChecking", props.locale);
      case "preparing":
        return s("activityPreparing", props.locale);
      case "setup":
        return installActivityLabel("setup", props.locale);
      case "review":
        return s("activityReview", props.locale);
      case "installing":
        return s("activityInstalling", props.locale);
      case "refreshing":
        return s("activityRefreshing", props.locale);
      case "failed":
        return s("activityFailed", props.locale);
    }
  };

  const activityLink = (listing: TcsListing, activity: VerifiedInstallActivity, prominent: boolean) => (
    <a
      class={prominent ? "tcs-btn tcs-open-btn tcs-install-activity" : "tcs-btn tcs-install tcs-install-activity"}
      data-stage={activity.stage}
      href={activity.href}
      aria-label={`${installActivityLabel(activity.stage, props.locale)}: ${pick(listing.name, props.locale)}`}
      onClick={(event) => {
        if (!props.onOpenActivity || event.defaultPrevented || event.button !== 0 ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        rememberListing(listing);
        props.onOpenActivity(activity, pick(listing.name, props.locale), listing.iconUrl);
      }}
    >
      <Show when={isActivityWorking(activity.stage)}>
        <span class="tcs-activity-spinner" aria-hidden="true" />
      </Show>
      <span>{cardActivityLabel(activity.stage)}</span>
    </a>
  );

  const storeCardAction = (listing: AggregatedTcsListing) => {
    const activities = activitiesFor(listing);
    if (isInDevelopment(listing) && !activities.length) {
      return (
        <span class="tcs-status-pill tcs-card-dev" data-testid="tcs-in-development">
          {s("inDevelopment", props.locale)}
        </span>
      );
    }
    const matches = installedFor(listing);
    // A single link must not hide a second install or a usable instance.
    if (matches.length + activities.length > 1) {
      return (
        <button
          type="button"
          class="tcs-btn tcs-open-btn"
          aria-label={s("chooseAria", props.locale).replace("{name}", pick(listing.name, props.locale))}
          onPointerEnter={preloadListing}
          onFocus={preloadListing}
          onTouchStart={preloadListing}
          onClick={() => selectListing(listing)}
        >
          {s("choose", props.locale)}
        </button>
      );
    }
    if (activities.length) return activityLink(listing, activities[0]!, true);
    const app = matches[0];
    if (app) {
      const target = openAnchorFor(app);
      // Never put a management link under a pointer waiting to open an app.
      // Already-resolved launch targets stay Open during background additions;
      // only newly arrived or unresolved apps wait on Checking….
      const checkingThisRoute = props.checkingRoute
        ? props.checkingRoute(app.capsuleId)
        : Boolean(props.checkingRoutes && !target);
      if (checkingThisRoute) return <span class="tcs-status-pill">{s("checking", props.locale)}</span>;
      return (
        <a
          class="tcs-btn tcs-open-btn"
          {...(target ?? { href: appPageHref(app.capsuleId) })}
          aria-label={s(target ? "openAria" : "manageAria", props.locale).replace("{name}", pick(listing.name, props.locale))}
          onClick={(event) => {
            if (!target) rememberListingForNavigation(event, listing);
          }}
        >
          {s(target ? "open" : "manage", props.locale)}
        </a>
      );
    }
    if (props.installedAppsLoading || props.installedAppsComplete !== true) return undefined;
    if (props.checkingInstalls?.(listing)) {
      // A progress lookup can outlive the catalogue read. Until it resolves
      // a tap may view the listing, but must never submit a second request.
      return (
        <button
          type="button"
          class="tcs-btn tcs-install"
          data-testid="store-check-install-status"
          aria-label={s("checkDetail", props.locale) + ": " + pick(listing.name, props.locale)}
          onPointerEnter={preloadListing}
          onFocus={preloadListing}
          onTouchStart={preloadListing}
          onClick={() => selectListing(listing)}
        >
          {s("checkDetail", props.locale)}
        </button>
      );
    }
    // The title already covers the card. Only the detail page knows the
    // destination and price, so there is no second action for a new app.
    return undefined;
  };

  const isBrowsingRecommendedDiscovery = () =>
    Boolean(props.onSelectListing) &&
    !searchInput().trim() &&
    !activeStore() &&
    sort() === "recommended";

  // Display-only Spotlight hint while fresh inventory loads so Back does not
  // reshuffle Spotlight cards. Action gating stays strictly on fresh installedApps.
  const spotlightInstalled = createMemo<readonly InstalledAppSummary[]>(() => {
    if (!props.installedAppsLoading) return props.installedApps ?? [];
    const hint = props.catalogCache?.spotlightInstalledHint;
    if (!hint?.isCurrent()) return props.installedApps ?? [];
    return hint.coordinates.map((installedFrom) => ({
      capsuleId: "",
      name: "",
      state: "installed" as const,
      installedFrom,
    }));
  });

  const spotlightInstalledBySource = createMemo(() => indexInstalledAppsBySource(spotlightInstalled()));

  const spotlightPlacement = createMemo<{
    readonly scope: string;
    readonly keys?: readonly string[];
    readonly items: readonly AggregatedTcsListing[];
  }>((previous) => {
    const scope = JSON.stringify([props.placementScope, searchInput().trim(), activeStore(), sort()]);
    if (!isBrowsingRecommendedDiscovery()) return { scope, items: [] };
    const visible = displayed();
    const keys = previous?.scope === scope ? previous.keys : undefined;
    // Take the first *visible* selection, including an empty one. A delayed
    // installed inventory may update card status, never the clicked position.
    if (initialCatalogPending() || visible.length === 0) return { scope, keys, items: [] };
    const selected = retainSpotlightSelection(visible, keys, listingKey, () => {
      const bySource = spotlightInstalledBySource();
      return selectAlgorithmicSpotlight(visible, {
        locale: props.locale,
        nowMs: rankingNow(),
        useServerOrder: true,
        isInstalled: (listing) => {
          const key = listingCoordinateKey(listing);
          return Boolean(key && bySource.has(key));
        },
        minReadyCount: 6,
        limit: 2,
      });
    }, (listing) => listing.badges?.includes("in_development") !== true);
    return { scope, ...selected };
  });
  const spotlight = () => spotlightPlacement().items;

  const shelves = createMemo<readonly StoreShelf[]>(() => {
    const visible = displayed();
    if (!props.onSelectListing || visible.length === 0) return [];
    if (searchInput().trim()) {
      return [{ key: "search", namedCategory: false, items: visible }];
    }
    const spotlightItems = spotlight();
    const spotlightKeys = new Set(spotlightItems.map(listingKey));
    const items = spotlightKeys.size > 0
      ? visible.filter((item) => !spotlightKeys.has(listingKey(item)))
      : visible;
    if (items.length === 0) return [];
    const groups = new Map<string, AggregatedTcsListing[]>();
    for (const item of items) {
      const key = item.category?.trim().toLowerCase() ?? "";
      const bucket = groups.get(key);
      if (bucket) bucket.push(item);
      else groups.set(key, [item]);
    }
    const compareCategoryKeys = (a: string, b: string) => {
      const rankDiff = categorySortRank(a) - categorySortRank(b);
      if (rankDiff !== 0) return rankDiff;
      return tcsCategoryLabel(a, props.locale).localeCompare(
        tcsCategoryLabel(b, props.locale),
        props.locale,
      );
    };
    if (items.length >= 4) {
      const namedKeys: string[] = [];
      const singletonKeys: string[] = [];
      for (const [key, bucket] of groups) {
        if (!key) continue;
        if (bucket.length >= 2) namedKeys.push(key);
        else singletonKeys.push(key);
      }
      if (namedKeys.length >= 1) {
        namedKeys.sort(compareCategoryKeys);
        singletonKeys.sort(compareCategoryKeys);
        const result: StoreShelf[] = namedKeys.map((key) => ({
          key,
          label: tcsCategoryLabel(key, props.locale),
          namedCategory: true,
          items: groups.get(key)!,
        }));
        const overflowItems: AggregatedTcsListing[] = [
          ...singletonKeys.flatMap((key) => groups.get(key)!),
          ...(groups.get("") ?? []),
        ];
        if (overflowItems.length > 0) {
          result.push({
            key: "other",
            label: s("otherCategory", props.locale),
            namedCategory: false,
            items: overflowItems,
          });
        }
        return result;
      }
    }
    if (spotlightItems.length > 0) {
      return [{ key: "other", label: s("otherCategory", props.locale), namedCategory: false, items }];
    }
    if (items.length >= 2) {
      return [{ key: "all", label: s("allApps", props.locale), namedCategory: false, items }];
    }
    return [{ key: "single", namedCategory: false, items }];
  });

  // Render shelves by their stable identity. A search keystroke or a
  // second page should not remount the cards that stayed on the shelf.
  const shelfIndex = createMemo(() => new Map(shelves().map(shelf => [
    (shelf.namedCategory ? "category:" : "group:") + shelf.key, shelf,
  ] as const)));

  let focusedOpenCard: { readonly key: string; readonly button: HTMLButtonElement } | undefined;

  const renderCardTitle = (
    listing: AggregatedTcsListing,
    level: 2 | 3,
    onSelect: (listing: AggregatedTcsListing) => void = selectListing,
  ) => {
    const key = listingKey(listing);
    let title: HTMLButtonElement;
    onCleanup(() => {
      const wasFocused = document.activeElement === title || focusedOpenCard?.button === title;
      if (focusedOpenCard?.button === title) focusedOpenCard = undefined;
      if (listingButtons.get(key) === title) listingButtons.delete(key);
      if (!wasFocused || disposed) return;
      const moving = title;
      const top = moving?.closest<HTMLElement>("[data-tcs-listing-id]")?.getBoundingClientRect().top;
      queueMicrotask(() => {
        if (disposed || document.hidden || moving?.isConnected) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const replacement = listingButtons.get(key);
        if (!replacement || replacement === moving || !replacement.isConnected) return;
        const viewport = listViewport(replacement);
        if (top !== undefined && top >= viewport.top && top < viewport.bottom) {
          restoreListFocus(replacement, top, replacement.closest<HTMLElement>("[data-tcs-listing-id]") ?? replacement);
        } else {
          replacement.focus({ preventScroll: true });
        }
      });
    });
    const openBtn = (
      <button
        type="button"
        class="tcs-card-open"
        aria-description={s("detailsAction", props.locale)}
        ref={(button) => {
          title = button;
          listingButtons.set(key, button);
        }}
        onPointerEnter={preloadListing}
        onTouchStart={preloadListing}
        onFocus={() => {
          focusedOpenCard = { key, button: title };
          preloadListing();
        }}
        onBlur={() => {
          if (focusedOpenCard?.button === title) focusedOpenCard = undefined;
        }}
        onClick={() => onSelect(listing)}
      >
        <span class="tcs-card-open-name">{pick(listing.name, props.locale)}</span>
        <ChevronRight class="tcs-card-detail-cue" size={16} aria-hidden="true" />
      </button>
    );
    return level === 3
      ? <h3 class="tcs-card-title">{openBtn}</h3>
      : <h2 class="tcs-card-title">{openBtn}</h2>;
  };

  const renderPageRow = (
    listing: AggregatedTcsListing,
    headingLevel: 2 | 3,
    namedCategoryShelf: boolean,
  ) => {
    const showCategory = () => !namedCategoryShelf && Boolean(listing.category);
    const progress = createMemo(() => progressSummary(listing));
    const showMultiStoreMeta = () =>
      (storeChoices().length > 1 || listing.seenOn.length > 1) && Boolean(publisherLabel(listing));
    return (
      <div
        class="tcs-card"
        data-tcs-listing-id={listing.id}
        onPointerEnter={preloadListing}
        onFocusIn={preloadListing}
      >
        <div class="tcs-card-top">
          {listingIcon(listing, props.locale)}
          <div class="tcs-card-main">
            {/* Heading OUTSIDE the button: a button's descendants are
                presentational, so an <h2>/<h3> nested in it vanishes from
                the document outline. The button (named by the title
                only) opens the detail view; description is a sibling. */}
            <div class="tcs-card-head">
              {renderCardTitle(listing, headingLevel)}
              <Show when={showCategory() ? listing.category : undefined}>
                {(category) => (
                  <span class="tcs-card-cat">
                    {tcsCategoryLabel(category(), props.locale)}
                  </span>
                )}
              </Show>
            </div>
            <Show when={progress() || pick(listing.description, props.locale)}>
              {(description) => <p class="tcs-card-desc">{description()}</p>}
            </Show>
            <Show when={showMultiStoreMeta()}>
              <p class="tcs-card-by">{publisherLabel(listing)}</p>
            </Show>
          </div>
          <div class="tcs-card-actions">
            {storeCardAction(listing)}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      ref={rootEl}
      class="tcs-root"
      classList={{ "tcs-page-list": Boolean(props.onSelectListing) }}
      data-tcs-initial-load={initialCatalogPending() ? "" : undefined}
    >
      <div class="tcs-controls">
        <form class="tcs-search" role="search" aria-label={s("search", props.locale)} onSubmit={onSearch}>
          <Search size={17} aria-hidden="true" />
          <input
            ref={searchEl}
            name="storeSearch"
            type="search"
            value={searchInput()}
            onCompositionStart={() => {
              searchComposing = true;
              setSearchEdited(false);
            }}
            onCompositionEnd={(e) => {
              searchComposing = false;
              setSearchInput(e.currentTarget.value);
              setSearchEdited(true);
            }}
            onInput={(e) => {
              if (searchComposing || e.isComposing) return;
              setSearchInput(e.currentTarget.value);
              setSearchEdited(true);
            }}
            onKeyDown={(e) => {
              if (searchComposing) return;
              if (e.key === "Escape" && !isImeComposing(e) && searchInput()) {
                e.preventDefault();
                e.stopPropagation();
                clearSearch();
              }
            }}
            placeholder={s("search", props.locale)}
            aria-label={s("search", props.locale)}
          />
          <Show when={searchInput()}>
            <button
              type="button"
              class="tcs-search-clear"
              aria-label={s("clearSearch", props.locale)}
              onClick={clearSearch}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </Show>
        </form>
        <Show when={showSortControl() || showSourceControls() || storeChoices().length > 1}>
          <button
            ref={optionsTriggerEl}
            type="button"
            class="tcs-btn tcs-display-options"
            aria-label={s("displayOptions", props.locale)}
            aria-expanded={optionsOpen()}
            aria-controls={displayOptionsId}
            data-active={hasDisplayFilter() ? "true" : undefined}
            onPointerEnter={preloadDisplayOptions}
            onFocus={preloadDisplayOptions}
            onTouchStart={preloadDisplayOptions}
            onClick={() => {
              sourceNoticeTrigger = undefined;
              setOptionsOpen((open) => !open);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !isImeComposing(e) && optionsOpen()) {
                e.preventDefault();
                e.stopPropagation();
                setOptionsOpen(false);
              }
            }}
          >
            <SlidersHorizontal size={16} aria-hidden="true" />
            <span>{s("displayOptions", props.locale)}</span>
            <Show when={hasDisplayFilter()}>
              <span class="tcs-options-dot" aria-hidden="true" />
            </Show>
          </button>
        </Show>
      </div>

      <Show when={props.onSelectListing !== undefined}>
        <div class="tcs-inventory-progress" role="status" data-testid="store-inventory-check">
          <Show when={slowInventory()}>{s("checkingInventory", props.locale)}</Show>
        </div>
      </Show>

      <Show when={hasDisplayFilter()}>
        <div class="tcs-active-filters">
          <Show when={activeStore()}>
            <button
              type="button"
              class="tcs-active-chip"
              aria-label={s("clearStoreFilterAria", props.locale).replace("{store}", activeStoreLabel())}
              onClick={() => {
                setActiveStore("");
                optionsTriggerEl?.focus();
              }}
            >
              <span class="tcs-active-chip-label">{s("storeFilter", props.locale)}: {activeStoreLabel()}</span>
              <X size={14} aria-hidden="true" />
            </button>
          </Show>
          <Show when={sort() !== "recommended"}>
            <button
              type="button"
              class="tcs-active-chip"
              data-testid="tcs-active-sort-chip"
              aria-label={s("clearSortFilterAria", props.locale).replace("{sort}", activeSortLabel())}
              onClick={() => {
                onSort("recommended");
                optionsTriggerEl?.focus();
              }}
            >
              <span class="tcs-active-chip-label">{s("sortLabel", props.locale)}: {activeSortLabel()}</span>
              <X size={14} aria-hidden="true" />
            </button>
          </Show>
        </div>
      </Show>

      <Show when={showInventoryNotice()}>
        <div ref={inventoryNotice} class="tcs-partial tcs-inventory" data-testid="store-installed-inventory-status">
          <span role={props.installedAppsError && !props.installedAppsLoading ? "alert" : "status"}>
            {s(props.installedAppsLoading ? "checking" : props.installedAppsError
              ? "installedUnknown" : "installedIncomplete", props.locale)}
          </span>
          {retryInstalledApps()}
        </div>
      </Show>

      {/* Persistently-mounted polite live region: search / sort / load
          outcomes are otherwise conveyed only by the grid repainting. */}
      <p class="sr-only" role="status" aria-live="polite">
        {catalogAnnouncement()}
      </p>

      <div
        ref={optionsPanelEl}
        id={displayOptionsId}
        class="tcs-options-panel"
        hidden={!optionsOpen()}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !isImeComposing(e) && optionsOpen()) {
            e.preventDefault();
            e.stopPropagation();
            closeOptions();
          }
        }}
      >
        <Show when={optionsLoaded()}>
          <ErrorBoundary
            fallback={(error, retry) => {
              const unrequested = error instanceof OfflineRouteError;
              const staleAsset =
                !unrequested &&
                (Boolean(failedRouteModule(error)) || isLikelyStaleAssetError(error));
              const offline = createOfflineState();
              if (staleAsset) {
                if (!offline()) reloadForStaleAsset(error);
                onCleanup(() => cancelDashboardRecovery(error));
              }
              createEffect(
                on(
                  optionsOpen,
                  (open) => {
                    if (open && !staleAsset && !offline()) retry();
                  },
                  { defer: true },
                ),
              );
              const handleRetry = (
                event: MouseEvent & { currentTarget: HTMLButtonElement },
              ) => {
                if (offline()) return;
                const hadFocus = document.activeElement === event.currentTarget;
                retry();
                if (!hadFocus) return;
                queueMicrotask(() => {
                  if (disposed) return;
                  const active = document.activeElement;
                  if (active && active !== document.body && active !== document.documentElement) return;
                  const next =
                    optionsPanelEl?.querySelector<HTMLElement>(
                      "select:not([disabled]), input:not([disabled]), button:not([disabled])",
                    ) ?? optionsTriggerEl;
                  if (next?.isConnected) next.focus({ preventScroll: true });
                });
              };
              return (
                <Show when={optionsOpen()}>
                  <div class="tcs-options-row" data-testid="store-options-error">
                    <p class="tcs-err tcs-compact" role="alert">
                      {s(offline() || unrequested ? "offline" : "displayOptionsLoadFailed", props.locale)}
                    </p>
                    <Show
                      when={staleAsset}
                      fallback={
                        <button
                          type="button"
                          class="tcs-btn tcs-sm"
                          disabled={offline()}
                          onClick={handleRetry}
                        >
                          {s("retry", props.locale)}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="tcs-btn tcs-sm"
                        disabled={offline()}
                        aria-disabled={offline() || checkingDashboardAsset(error) ? "true" : undefined}
                        aria-busy={checkingDashboardAsset(error) ? "true" : undefined}
                        onClick={() => {
                          if (!offline() && !checkingDashboardAsset(error)) {
                            reloadDashboard(error);
                          }
                        }}
                      >
                        {s("reload", props.locale)}
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="tcs-btn tcs-sm tcs-quiet"
                      onClick={() => {
                        closeOptions();
                      }}
                    >
                      {s("close", props.locale)}
                    </button>
                  </div>
                </Show>
              );
            }}
          >
            <Suspense
              fallback={
                <div class="tcs-options-row" aria-busy="true">
                  <span class="sr-only" role="status">{s("loadingAnnounce", props.locale)}</span>
                  <Skeleton variant="row" count={2} style={{ flex: "1 1 10rem" }} />
                </div>
              }
            >
              <StoreDisplayOptionsPanel
                locale={props.locale}
                showSortControl={showSortControl()}
                showSourceControls={showSourceControls()}
                storeChoicesCount={storeChoices().length}
                sort={sort()}
                activeStore={activeStore()}
                statuses={agg().status}
                onSort={onSort}
                onActiveStoreChange={setActiveStore}
                onServersChanged={() => void rebuild()}
              />
            </Suspense>
          </ErrorBoundary>
        </Show>
      </div>

      {/* Persistent polite region: the visible partial-outage notice below is
          conditionally mounted, and a role=status inserted together with its
          text can go unannounced — mount this empty and fill it instead. */}
      <p class="sr-only" role="status" aria-live="polite">
        <Show when={partialOutage()}>{outageMessage()}</Show>
      </p>

      {/* Keep partial results and the affected store visible without turning
          a working catalog into a full-size error panel. The persistent
          region above handles the announcement, so this carries no role. */}
      <Show when={partialOutage()}>
        <p class="tcs-partial tcs-source-outage" data-testid="store-partial-results">
          <span>{outageMessage()}</span>
          <Show when={showSourceControls() && health().failed.some(item => !item.isDefault)}>
            <button
              type="button"
              class="tcs-btn tcs-sm tcs-outage-settings"
              aria-controls={displayOptionsId}
              aria-expanded={optionsOpen()}
              onPointerEnter={preloadDisplayOptions}
              onFocus={preloadDisplayOptions}
              onClick={event => {
                sourceNoticeTrigger = event.currentTarget;
                setOptionsOpen(true);
                setPendingSourceFocus("failed");
              }}
            >
              {s("manageSavedStores", props.locale)}
            </button>
          </Show>
          <button
            type="button"
            ref={catalogRetry}
            class="tcs-btn tcs-sm"
            onClick={event => void readFromButton(event, true)}
          >
            {s("retry", props.locale)}
          </button>
        </p>
      </Show>

      <Show
        when={(displayed().length > 0 && inventoryGraceDone()) || failedPage()}
        fallback={
          <Show
            when={loadFailed()}
            fallback={
              <Show
                when={agg().loading || nextSearchPage() || waitingInitialInventory()}
                fallback={
                  <Show
                    when={agg().status.length > 0}
                    fallback={
                      // No store source is configured at all (self-host with
                      // no VITE_TAKOSUMI_TCS_STORE_URL). "No matching services"
                      // reads as an empty search result and offers nothing.
                      <p class="tcs-empty">
                        <span>{s("noStore", props.locale)}</span>
                        <Show when={showSourceControls()}>
                          <button
                            type="button"
                            class="tcs-btn"
                            onClick={() => {
                              batch(() => {
                                setOptionsOpen(true);
                                setPendingSourceFocus("new");
                              });
                            }}
                          >
                            {s("noStoreCta", props.locale)}
                          </button>
                        </Show>
                      </p>
                    }
                  >
                    <div class="tcs-empty">
                      {/* With unfetched pages left, a flat "no matches" is a
                          lie — the match may simply not be loaded yet. */}
                      <p>
                        {health().complete
                          ? s(partialOutage() ? "nonePartial" : "none", props.locale)
                          : s("noneUnfetched", props.locale)}
                      </p>
                      <Show when={searchInput().trim() || activeStore()}>
                        <button
                          type="button"
                          class="tcs-btn"
                          onClick={clearFilters}
                        >
                          {s(activeStore() ? "clearFilters" : "clearSearch", props.locale)}
                        </button>
                      </Show>
                    </div>
                  </Show>
                }
              >
                <div class="tcs-grid" aria-hidden="true">
                  <For each={[0, 1, 2, 3, 4, 5]}>
                    {() => <div class="tcs-card tcs-card-skeleton" />}
                  </For>
                </div>
              </Show>
            }
          >
            <div class="tcs-empty">
              <p class="tcs-err">{s("loadFailed", props.locale)}</p>
              <button
                type="button"
                ref={catalogRetry}
                class="tcs-btn"
                onClick={event => void readFromButton(event, true)}
              >
                {s("retry", props.locale)}
              </button>
            </div>
          </Show>
        }
      >
        <Show
          when={Boolean(props.onSelectListing)}
          fallback={
            <ErrorBoundary
              fallback={(error, retry) => {
                const unrequested = error instanceof OfflineRouteError;
                const staleAsset =
                  !unrequested &&
                  (Boolean(failedRouteModule(error)) || isLikelyStaleAssetError(error));
                const offline = createOfflineState();
                if (staleAsset) {
                  if (!offline()) reloadForStaleAsset(error);
                  onCleanup(() => cancelDashboardRecovery(error));
                }
                const handleRetry = (
                  event: MouseEvent & { currentTarget: HTMLButtonElement },
                ) => {
                  if (offline()) return;
                  const root = event.currentTarget.closest<HTMLElement>(".tcs-root");
                  const hadFocus = document.activeElement === event.currentTarget;
                  retry();
                  if (!hadFocus) return;
                  queueMicrotask(() => {
                    if (disposed) return;
                    const active = document.activeElement;
                    if (active && active !== document.body && active !== document.documentElement) return;
                    const next =
                      root?.querySelector<HTMLElement>(
                        '[data-testid="store-standalone-error"] button:not([disabled]), .tcs-card-open',
                      ) ?? searchEl;
                    if (next?.isConnected) next.focus({ preventScroll: true });
                  });
                };
                return (
                  <div class="tcs-empty" data-testid="store-standalone-error">
                    <p class="tcs-err" role="alert">
                      {s(offline() || unrequested ? "offline" : "loadFailed", props.locale)}
                    </p>
                    <Show
                      when={staleAsset}
                      fallback={
                        <button
                          type="button"
                          class="tcs-btn"
                          disabled={offline()}
                          onClick={handleRetry}
                        >
                          {s("retry", props.locale)}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="tcs-btn"
                        disabled={offline()}
                        aria-disabled={offline() || checkingDashboardAsset(error) ? "true" : undefined}
                        aria-busy={checkingDashboardAsset(error) ? "true" : undefined}
                        onClick={() => {
                          if (!offline() && !checkingDashboardAsset(error)) {
                            reloadDashboard(error);
                          }
                        }}
                      >
                        {s("reload", props.locale)}
                      </button>
                    </Show>
                  </div>
                );
              }}
            >
              <Suspense
                fallback={
                  <div class="tcs-grid" aria-hidden="true">
                    <For each={[0, 1, 2, 3, 4, 5]}>
                      {() => <div class="tcs-card tcs-card-skeleton" />}
                    </For>
                  </div>
                }
              >
                <StoreBrowserStandalone
                  locale={props.locale}
                  displayed={displayed()}
                  installedAppsLoading={props.installedAppsLoading}
                  installedAppsError={props.installedAppsError}
                  installedAppsComplete={props.installedAppsComplete}
                  installedFor={installedFor}
                  activitiesFor={activitiesFor}
                  openAnchorFor={openAnchorFor}
                  isInDevelopment={isInDevelopment}
                  publisherLabel={publisherLabel}
                  renderIcon={(listing) => listingIcon(listing, props.locale)}
                  renderCardTitle={(listing, onSelect) => renderCardTitle(listing, 2, onSelect)}
                  renderActivityLink={activityLink}
                  renderRetryInstalledApps={retryInstalledApps}
                  onPreloadListing={preloadListing}
                  onSelectListing={selectListing}
                  onConfigureListing={configureListing}
                />
              </Suspense>
            </ErrorBoundary>
          }
        >
          <Show when={searchInput().trim()}>
            <div class="tcs-search-summary" data-testid="tcs-search-results-bar">
              <span>
                {s("searchResults", props.locale).replace(
                  "{n}",
                  String(displayed().length),
                )}
              </span>
              <button
                type="button"
                class="tcs-search-reset"
                onClick={clearSearch}
              >
                {s("clearSearch", props.locale)}
              </button>
            </div>
          </Show>

          <div class="tcs-shelves">
            <Show when={spotlight().length > 0}>
              <section
                class="tcs-shelf tcs-spotlight"
                data-testid="tcs-spotlight"
              >
                <h2 class="tcs-shelf-heading">{s("spotlight", props.locale)}</h2>
                <div class="tcs-grid">
                  <For each={spotlight()}>
                    {(listing) => renderPageRow(listing, 3, false)}
                  </For>
                </div>
              </section>
            </Show>
            <For each={[...shelfIndex().keys()]}>
              {(id) => {
                const shelf = () => shelfIndex().get(id);
                const { key, namedCategory } = shelf()!;
                return (
                  <section class="tcs-shelf" data-testid="tcs-shelf" data-tcs-shelf-category={key}>
                    <Show when={shelf()?.label}>
                      {(label) => <h2 class="tcs-shelf-heading">{label()}</h2>}
                    </Show>
                    <div class="tcs-grid">
                      <For each={shelf()?.items}>
                        {(listing) => renderPageRow(listing, shelf()?.label ? 3 : 2, namedCategory)}
                      </For>
                    </div>
                  </section>
                );
              }}
            </For>
          </div>
        </Show>
      </Show>

      <Show when={failedPage()}>
        <div class="tcs-page-retry">
          <span id={pageFailureId}>{s("pageFailed", props.locale)}</span>
          <button
            type="button"
            ref={pageRetry}
            class="tcs-btn"
            aria-describedby={pageFailureId}
            aria-disabled={agg().loading ? "true" : undefined}
            aria-busy={agg().loading ? "true" : undefined}
            onClick={event => void readFromButton(event, true)}
          >
            {s("retry", props.locale)}
          </button>
        </div>
      </Show>
      <Show when={!health().complete && !initialCatalogPending() && !nextSearchPage()}>
        <div class="tcs-loadmore">
          <button
            type="button"
            class="tcs-btn"
            ref={moreButton}
            aria-busy={agg().loading ? "true" : undefined}
            aria-disabled={agg().loading ? "true" : undefined}
            onClick={event => void readFromButton(event)}
          >
            {agg().loading ? s("loadingAnnounce", props.locale) : s("loadMore", props.locale)}
          </button>
        </div>
      </Show>
    </div>
  );
};
