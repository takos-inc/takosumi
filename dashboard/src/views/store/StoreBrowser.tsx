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
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
  type Component,
  type JSX,
} from "solid-js";
import {
  filterTcsItems,
  initTcsState,
  loadMoreTcs,
  retryFailedTcs,
  PAGE_TIMEOUT_MS,
  sortTcsItems,
  tcsListingForStore,
  type AggregatedTcsListing,
  type TcsAggregateState,
  type TcsLocale,
} from "../../lib/tcs-aggregate.ts";
import {
  recordTcsListingEvent,
  splitTcsListingId,
  tcsListingIdentity,
  type TcsListing,
  type TcsListingEvent,
  type TcsSort,
} from "../../lib/tcs-client.ts";
import { getTcsServers } from "../../lib/tcs-servers.ts";
import { ChevronRight, Search, SlidersHorizontal, X } from "lucide-solid";
import { listViewport, onListInteraction, restoreListFocus } from "../../lib/list-return.ts";
import { openModalDialog } from "../../lib/modal-dialog.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { routeModule } from "../../lib/route-module.ts";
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
import { rankStoreListings, selectAlgorithmicSpotlight } from "./store-ranking.ts";
import { pendingInstallChoices } from "../../lib/install-activity-link.ts";
import { installActivityLabel, installActivityMatchesSource, type VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import "./StoreBrowser.css";

const StoreDisplayOptionsPanel = lazy(
  routeModule(() => import("./StoreDisplayOptionsPanel.tsx")),
);
const StoreFallbackDrawer = lazy(
  routeModule(() => import("./StoreFallbackDrawer.tsx")),
);

const STR = {
  tagline: {
    ja: "インストールできるアプリを探す",
    en: "Find apps to install",
  },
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
  allStores: { ja: "すべてのストア", en: "All stores" },
  loadMore: { ja: "さらに読み込む", en: "Load more" },
  pageFailed: {
    ja: "一覧の続きを読み込めませんでした。",
    en: "Couldn’t load the next page.",
  },
  none: { ja: "該当するアプリがありません", en: "No matching apps" },
  noneUnfetched: {
    ja: "読み込み済みの範囲には該当がありません。続きを読み込むと検索対象が増えます。",
    en: "No matches in what's loaded yet. Load more to search more listings.",
  },
  loadFailed: {
    ja: "ストアに接続できませんでした。",
    en: "The store could not be reached.",
  },
  partialOutage: {
    ja: "一部のストアに接続できませんでした。表示が不完全な可能性があります。",
    en: "Some stores could not be reached; results may be incomplete.",
  },
  invalidServer: {
    ja: "http(s):// で始まる URL を入力してください。",
    en: "Enter a URL that starts with http(s)://.",
  },
  retry: { ja: "再試行", en: "Retry" },
  displayOptionsLoadFailed: {
    ja: "表示設定を読み込めませんでした。",
    en: "Couldn’t load display options.",
  },
  detailsLoadFailed: {
    ja: "詳細を読み込めませんでした。",
    en: "Couldn’t load details.",
  },
  sortLabel: { ja: "並び順", en: "Sort" },
  displayOptions: { ja: "表示設定", en: "Display options" },
  servers: { ja: "ストア取得元", en: "Store sources" },
  serversAdvanced: { ja: "詳細", en: "Advanced" },
  addServer: { ja: "追加", en: "Add" },
  serverPlaceholder: {
    ja: "https://store.example.com",
    en: "https://store.example.com",
  },
  defaultStore: { ja: "既定のストア", en: "Default store" },
  remove: { ja: "削除", en: "Remove" },
  unreachable: { ja: "接続不可", en: "Unreachable" },
  reachable: { ja: "接続済み", en: "Connected" },
  alsoOn: { ja: "他にもあり", en: "also elsewhere" },
  noStore: {
    ja: "ストアの取得元が設定されていません。",
    en: "No store source is configured.",
  },
  noStoreCta: { ja: "取得元を設定", en: "Configure a source" },
  install: { ja: "インストール", en: "Install" },
  installAria: { ja: "インストール: {name}", en: "Install {name}" },
  detailsAction: { ja: "詳細を開く", en: "Open app details" },
  checkingInventory: { ja: "インストール状況を確認中…", en: "Checking installed apps…" },
  installedUnknown: { ja: "インストール状況を確認できません", en: "Install status unavailable" },
  installedIncomplete: { ja: "一部のアプリのインストール状況を確認できません", en: "Some install statuses are unavailable" },
  installedPartial: { ja: "確認できた範囲では{count}件インストール済み", en: "At least {count} installed" },
  installedUnknownHint: {
    ja: "既存アプリとの一致を確認できませんでした。続ける前にアプリ一覧を確認してください。",
    en: "Existing apps could not be checked. Review your apps before continuing.",
  },
  loadingAnnounce: { ja: "読み込み中…", en: "Loading…" },
  resultsAnnounce: {
    ja: "{n} 件のアプリが見つかりました",
    // Count-neutral: the STR table has no plural support.
    en: "Apps found: {n}",
  },
  close: { ja: "閉じる", en: "Close" },
  source: { ja: "取得元の詳細", en: "Source details" },
  technicalDetails: {
    ja: "取得元",
    en: "Source",
  },
  sourceLocation: { ja: "取得元", en: "Source" },
  openRepo: { ja: "取得元を開く", en: "Open source" },
  installed: { ja: "インストール済み", en: "Installed" },
  installedCount: { ja: "{count}件インストール済み", en: "{count} installed" },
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
  installAnother: { ja: "もう1つ入れる", en: "Install another" },
  installAnotherHint: {
    ja: "別のアプリとして新しくインストールします。データや設定は共有されません。",
    en: "This installs a separate app. Its data and settings are not shared.",
  },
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

function FallbackDrawerShell(props: {
  readonly title: string;
  readonly closeLabel: string;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly children: JSX.Element;
}) {
  let overlayRef: HTMLDivElement | undefined;
  let surfaceRef: HTMLElement | undefined;
  onMount(() =>
    onCleanup(
      openModalDialog({
        overlay: () => overlayRef,
        surface: () => surfaceRef,
        onDismiss: props.onClose,
      }),
    ),
  );
  return (
    <div class="tcs-overlay" ref={overlayRef} onClick={props.onClose}>
      <aside
        class="tcs-detail"
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        aria-busy={props.busy ? "true" : undefined}
        tabindex="-1"
        ref={surfaceRef}
        onClick={(event) => event.stopPropagation()}
      >
        <header>
          <h2>{props.title}</h2>
          <button type="button" class="tcs-btn tcs-sm" onClick={props.onClose}>
            {props.closeLabel}
          </button>
        </header>
        {props.children}
      </aside>
    </div>
  );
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

export interface StoreBrowserProps {
  readonly locale: TcsLocale;
  readonly onConfigure: (listing: TcsListing) => void;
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
  /** Hosts with their own persistent detail view can skip this component's drawer. */
  readonly onOpenActivity?: (activity: VerifiedInstallActivity, name: string, iconUrl?: string) => void;
  readonly onPreloadListing?: () => void;
  readonly onSelectListing?: (listing: TcsListing) => void;
  readonly showSourceControls?: boolean;
  readonly showSortControl?: boolean;
  readonly loadRemoteOnMount?: boolean;
  readonly catalogCache?: StoreCatalogCache;
}

export const StoreBrowser: Component<StoreBrowserProps> = (props) => {
  const [sort, setSort] = createSignal<TcsSort>(
    props.catalogCache?.browse?.sort ?? "recommended",
  );
  const [rankingNow, setRankingNow] = createSignal(Date.now());
  const [searchInput, setSearchInput] = createSignal(props.catalogCache?.browse?.search ?? "");
  const [activeStore, setActiveStore] = createSignal(props.catalogCache?.browse?.store ?? "");
  const [agg, setAgg] = createSignal<TcsAggregateState>(EMPTY);
  const [catalogStarted, setCatalogStarted] = createSignal(false);
  const [selected, setSelected] = createSignal<AggregatedTcsListing | null>(
    null,
  );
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
      props.catalogCache.entry = state.status.every((server) => server.ok)
        ? { key: cacheKey(state), expiresAt: Date.now() + 60_000, state, pages: loadedPages }
        : undefined;
    }
  };

  async function loadPage(base: TcsAggregateState, returnPages = 1, retry = false) {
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
      });
    } finally {
      clearCoalesce();
    }
    if (token !== reqToken) return;
    if (!retry) loadedPages++;
    // Share the first page's deadline. Keep the last successful page and its
    // cursor if an extra read fails, or the user starts browsing again.
    while (returnTarget && loadedPages < returnPages && !next.done &&
      props.catalogCache?.browse?.focusListing === returnTarget &&
      next.status.every((server) => server.ok)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      setAgg({ ...next, loading: true });
      if (displayed().some((listing) => listingKey(listing) === returnTarget)) break;
      const more = await loadMoreTcs(next, remaining);
      if (token !== reqToken) return;
      if (props.catalogCache?.browse?.focusListing !== returnTarget ||
        !more.status.every((server) => server.ok)) break;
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
  const [focusServerInputPending, setFocusServerInputPending] = createSignal(false);
  createEffect(() => {
    if (!optionsOpen()) {
      setFocusServerInputPending(false);
      return;
    }
    if (!focusServerInputPending() || !optionsPanelEl) return;
    const panel = optionsPanelEl;
    const tryFocus = (): boolean => {
      const input = panel.querySelector<HTMLInputElement>('input[name="storeServerUrl"]');
      if (!input || !input.isConnected || panel.hidden) return false;
      input.focus();
      setFocusServerInputPending(false);
      return true;
    };
    let observer: MutationObserver | undefined;
    let stopInteraction: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      if (disposed || !focusServerInputPending() || !optionsOpen()) return;
      if (tryFocus()) return;
      stopInteraction = onListInteraction(() => setFocusServerInputPending(false));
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
  const readFromButton = async (event: MouseEvent & { currentTarget: HTMLButtonElement }, retry = false) => {
    const current = agg();
    if (current.loading || (!retry && current.done)) return;
    const button = event.currentTarget;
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
    if (keyboard && document.activeElement !== button && document.activeElement !== document.body) return;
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
    } else if (keyboard && !displayed().length && searchEl?.isConnected) {
      restoreListFocus(searchEl);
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

  const failedPage = createMemo(() =>
    Object.values(agg().failedCursors ?? {}).some(cursor => typeof cursor === "string")
  );
  const loadFailed = createMemo(() =>
    !agg().loading && agg().status.length > 0 && agg().status.every((status) => !status.ok)
  );
  // The visible notice and its persistent live region share this state.
  const partialOutage = createMemo(
    () =>
      !agg().loading && !failedPage() &&
      agg().status.some((st) => st.ok) &&
      agg().status.some((st) => !st.ok),
  );

  // Search is deliberately local. Store discovery only needs the canonical
  // paginated listings interface; an optional server-side search route must
  // never become an availability dependency for adding an app by Git URL.
  const displayed = createMemo(() =>
    filterTcsItems(storeScopedItems(), searchInput()),
  );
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
    if (state.loading) return s("loadingAnnounce", props.locale);
    if (waitingInitialInventory()) return s("loadingAnnounce", props.locale);
    if (failedPage()) return s("pageFailed", props.locale);
    if (loadFailed()) return s("loadFailed", props.locale);
    const count = displayed().length;
    if (count > 0) return s("resultsAnnounce", props.locale).replace("{n}", String(count));
    if (state.status.length === 0) return s("noStore", props.locale);
    // The separate outage announcement explains that results are incomplete.
    if (partialOutage()) return "";
    return s(state.done ? "none" : "noneUnfetched", props.locale);
  };

  const sendListingEvent = (listing: TcsListing, event: TcsListingEvent) => {
    const parsed = splitTcsListingId(listing.id);
    if (!parsed) return;
    recordTcsListingEvent(listing.primaryServer, parsed.scope, parsed.slug, event);
  };
  const configureListing = (listing: TcsListing) => {
    if (props.onSelectListing) rememberListing(listing);
    else setSelected(null);
    sendListingEvent(listing, "install_start");
    props.onConfigure(listing);
  };
  const listingKey = (listing: TcsListing) =>
    JSON.stringify([listing.primaryServer, listing.id, tcsListingIdentity(listing.source)]);
  const listingButtons = new Map<string, HTMLButtonElement>();
  // A second Store may supply the preferred copy of a repository while
  // someone is reading its title. The new card must use the new metadata;
  // transfer only the reading position, never focus an install action.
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
      setSelected(listing);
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
  const installedLabel = (count: number) => count === 1
    ? s("installed", props.locale)
    : s("installedCount", props.locale).replace("{count}", String(count));
  const installedPartialLabel = (count: number) =>
    s("installedPartial", props.locale).replace("{count}", String(count));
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
        // The retry control is gone. Resume on a result, never the Install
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
  const unknownInstalledStatus = () => (
    <div class="tcs-installed-choice" data-testid="store-installed-unknown">
      <p class="tcs-installed-label" role={props.installedAppsError ? "alert" : "status"}>
        {s("installedUnknown", props.locale)}
      </p>
      <p class="tcs-installed-hint">{s("installedUnknownHint", props.locale)}</p>
      {retryInstalledApps()}
    </div>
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
    return (
      <button
        type="button"
        class="tcs-btn tcs-primary tcs-install"
        aria-label={s("installAria", props.locale).replace("{name}", pick(listing.name, props.locale))}
        onPointerEnter={preloadListing}
        onFocus={preloadListing}
        onTouchStart={preloadListing}
        onClick={() => configureListing(listing)}
      >
        {s("install", props.locale)}
      </button>
    );
  };

  const installButton = (listing: TcsListing, prominent = false) => {
    const activities = activitiesFor(listing);
    if (activities.length) {
      return <For each={activities}>{activity => activityLink(listing, activity, prominent)}</For>;
    }
    return installButtonWithoutActivity(listing, prominent);
  };

  const installButtonWithoutActivity = (listing: TcsListing, prominent = false) => {
    const installed = () => installedFor(listing);
    const disabled = () => isInDevelopment(listing);
    const verifiedComplete = () => props.installedAppsComplete === true &&
      !props.installedAppsLoading && !props.installedAppsError;
    return (
      <Switch fallback={unknownInstalledStatus()}>
        <Match when={props.installedAppsLoading}>
          <div class="tcs-installed-choice" data-testid="store-installed-loading" role="status">
            <span class="tcs-installed-label">{s("loadingAnnounce", props.locale)}</span>
          </div>
        </Match>
        <Match when={disabled()}>
          <span class="tcs-status-pill" data-testid="tcs-in-development">
            {s("inDevelopment", props.locale)}
          </span>
        </Match>
        <Match when={installed().length > 0}>
          <div class="tcs-installed-choice" data-testid="store-installed-choice">
            <span class="tcs-installed-label">{verifiedComplete()
              ? installedLabel(installed().length)
              : installedPartialLabel(installed().length)}</span>
            <Show when={!verifiedComplete()}>
              <p class="tcs-installed-hint">{s("installedUnknownHint", props.locale)}</p>
            </Show>
            <For each={installed()}>{(app) => {
              const multiple = () => installed().length > 1;
              const label = () => multiple() ? app.name : pick(app.displayName ?? listing.name, props.locale);
              const target = () => openAnchorFor(app);
              return (
                <>
                  <Show when={target()}>{(anchor) => (
                    <a class="tcs-btn tcs-primary" {...anchor()} aria-label={s("openAria", props.locale).replace("{name}", label())}>
                      {s("open", props.locale)}<Show when={multiple()}> · {label()}</Show>
                    </a>
                  )}</Show>
                  <a
                    class={target() ? "tcs-btn tcs-quiet" : "tcs-btn tcs-primary"}
                    href={appPageHref(app.capsuleId)}
                    aria-label={s("manageAria", props.locale).replace("{name}", label())}
                  >
                    {s("manage", props.locale)}<Show when={multiple()}> · {label()}</Show>
                  </a>
                </>
              );
            }}</For>
            <Show when={verifiedComplete()}>
              <button
                type="button"
                class="tcs-btn"
                aria-label={`${s("installAnother", props.locale)}: ${pick(listing.name, props.locale)}`}
                onClick={() => configureListing(listing)}
              >
                {s("installAnother", props.locale)}
              </button>
              <p class="tcs-installed-hint">{s("installAnotherHint", props.locale)}</p>
            </Show>
            <Show when={!verifiedComplete()}>
              {retryInstalledApps()}
            </Show>
          </div>
        </Match>
        <Match when={verifiedComplete()}>
          <button
            type="button"
            class={prominent ? "tcs-btn tcs-primary" : "tcs-btn tcs-install"}
            aria-label={s("installAria", props.locale).replace(
              "{name}",
              pick(listing.name, props.locale),
            )}
            onPointerEnter={preloadListing}
            onFocus={preloadListing}
            onTouchStart={preloadListing}
            onClick={() => configureListing(listing)}
          >
            {s("install", props.locale)}
          </button>
        </Match>
      </Switch>
    );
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

  const spotlight = createMemo<readonly AggregatedTcsListing[]>(() => {
    if (!isBrowsingRecommendedDiscovery()) return [];
    const bySource = spotlightInstalledBySource();
    return selectAlgorithmicSpotlight(displayed(), {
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
  });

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

  const renderCardTitle = (listing: AggregatedTcsListing, level: 2 | 3) => {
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
        onClick={() => selectListing(listing)}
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
          <div class="tcs-card-actions" data-action-label={s("install", props.locale)}>
            {storeCardAction(listing)}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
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
            onCompositionStart={() => { searchComposing = true; }}
            onCompositionEnd={(e) => {
              searchComposing = false;
              setSearchInput(e.currentTarget.value);
            }}
            onInput={(e) => {
              if (!searchComposing && !e.isComposing) setSearchInput(e.currentTarget.value);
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
            onClick={() => setOptionsOpen((open) => !open)}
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
            setOptionsOpen(false);
            optionsTriggerEl?.focus();
          }
        }}
      >
        <Show when={optionsLoaded()}>
          <ErrorBoundary
            fallback={(_error, retry) => {
              createEffect(
                on(
                  optionsOpen,
                  (open) => {
                    if (open) retry();
                  },
                  { defer: true },
                ),
              );
              return (
                <Show when={optionsOpen()}>
                  <div class="tcs-options-row" data-testid="store-options-error">
                    <p class="tcs-err tcs-compact" role="alert">
                      {s("displayOptionsLoadFailed", props.locale)}
                    </p>
                    <button type="button" class="tcs-btn tcs-sm" onClick={retry}>
                      {s("retry", props.locale)}
                    </button>
                    <button
                      type="button"
                      class="tcs-btn tcs-sm tcs-quiet"
                      onClick={() => {
                        setOptionsOpen(false);
                        optionsTriggerEl?.focus();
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
                showSortControl={showSortControl()}
                showSourceControls={showSourceControls()}
                storeChoicesCount={storeChoices().length}
                sort={sort()}
                activeStore={activeStore()}
                statuses={agg().status}
                onSort={onSort}
                onActiveStoreChange={setActiveStore}
                onServersChanged={() => void rebuild()}
                labels={{
                  sortLabel: s("sortLabel", props.locale),
                  sortRecommended: s("sortRecommended", props.locale),
                  sortUpdated: s("sortUpdated", props.locale),
                  sortCreated: s("sortCreated", props.locale),
                  storeFilter: s("storeFilter", props.locale),
                  allStores: s("allStores", props.locale),
                  defaultStore: s("defaultStore", props.locale),
                  servers: s("servers", props.locale),
                  reachable: s("reachable", props.locale),
                  unreachable: s("unreachable", props.locale),
                  remove: s("remove", props.locale),
                  serverPlaceholder: s("serverPlaceholder", props.locale),
                  addServer: s("addServer", props.locale),
                  invalidServer: s("invalidServer", props.locale),
                }}
              />
            </Suspense>
          </ErrorBoundary>
        </Show>
      </div>

      {/* Persistent polite region: the visible partial-outage notice below is
          conditionally mounted, and a role=status inserted together with its
          text can go unannounced — mount this empty and fill it instead. */}
      <p class="sr-only" role="status" aria-live="polite">
        <Show when={partialOutage()}>{s("partialOutage", props.locale)}</Show>
      </p>

      {/* One unreachable store among several silently dropped its listings
          (the only hint was a dot inside the collapsed Advanced panel). The
          announcement is handled by the persistent region above, so this
          visible notice carries no role. */}
      <Show when={partialOutage()}>
        <p class="tcs-partial">
          {s("partialOutage", props.locale)}{" "}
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
                when={agg().loading || waitingInitialInventory()}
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
                                setFocusServerInputPending(true);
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
                        {agg().done
                          ? s("none", props.locale)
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
            <div class="tcs-grid">
              <For each={displayed()}>
                {(listing) => (
                  <div class="tcs-card" data-tcs-listing-id={listing.id}>
                    <div class="tcs-card-top">
                      {listingIcon(listing, props.locale)}
                      <div class="tcs-card-main">
                        {renderCardTitle(listing, 2)}
                        <Show when={listing.category || publisherLabel(listing)}>
                          <div class="tcs-card-sub">
                            <Show when={listing.category}>
                              {(category) => (
                                <span class="tcs-tag tcs-card-cat">
                                  {tcsCategoryLabel(category(), props.locale)}
                                </span>
                              )}
                            </Show>
                            <Show when={publisherLabel(listing)}>
                              {(publisher) => <p class="tcs-card-by">{publisher()}</p>}
                            </Show>
                          </div>
                        </Show>
                        <Show when={isInDevelopment(listing)}>
                          <span class="tcs-status-pill" data-testid="tcs-in-development">
                            {s("inDevelopment", props.locale)}
                          </span>
                        </Show>
                      </div>
                    </div>
                    <Show when={pick(listing.description, props.locale)}>
                      {(description) => <p class="tcs-card-desc">{description()}</p>}
                    </Show>
                    <Show when={listing.seenOn.length > 1}>
                      <div class="tcs-card-meta">
                        <span class="tcs-tag tcs-muted">
                          +{listing.seenOn.length - 1} {s("alsoOn", props.locale)}
                        </span>
                      </div>
                    </Show>
                    <div class="tcs-card-actions">{installButton(listing)}</div>
                  </div>
                )}
              </For>
            </div>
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
            aria-disabled={agg().loading}
            aria-busy={agg().loading}
            onClick={event => void readFromButton(event, true)}
          >
            {s("retry", props.locale)}
          </button>
        </div>
      </Show>
      <Show when={!agg().done && !initialCatalogPending()}>
        <div class="tcs-loadmore">
          <button
            type="button"
            class="tcs-btn"
            ref={moreButton}
            aria-busy={agg().loading}
            aria-disabled={agg().loading}
            onClick={event => void readFromButton(event)}
          >
            {agg().loading ? "…" : s("loadMore", props.locale)}
          </button>
        </div>
      </Show>

      <Show when={selected()}>
        {(listing) => (
          <ErrorBoundary
            fallback={(_error, retry) => (
              <FallbackDrawerShell
                title={pick(listing().name, props.locale)}
                closeLabel={s("close", props.locale)}
                onClose={() => setSelected(null)}
              >
                <p class="tcs-err" role="alert">
                  {s("detailsLoadFailed", props.locale)}
                </p>
                <div class="tcs-detail-actions">
                  <button type="button" class="tcs-btn tcs-sm" onClick={retry}>
                    {s("retry", props.locale)}
                  </button>
                </div>
              </FallbackDrawerShell>
            )}
          >
            <Suspense
              fallback={
                <FallbackDrawerShell
                  title={pick(listing().name, props.locale)}
                  closeLabel={s("close", props.locale)}
                  busy
                  onClose={() => setSelected(null)}
                >
                  <span class="sr-only" role="status">{s("loadingAnnounce", props.locale)}</span>
                  <section>
                    <div class="tcs-detail-list">
                      <Skeleton variant="row" count={3} />
                    </div>
                  </section>
                </FallbackDrawerShell>
              }
            >
              <StoreFallbackDrawer
                name={pick(listing().name, props.locale)}
                description={pick(listing().description, props.locale)}
                sourceUrl={listing().source.url}
                inDevelopment={isInDevelopment(listing())}
                icon={listingIcon(listing(), props.locale)}
                actions={installButton(listing(), true)}
                labels={{
                  inDevelopment: s("inDevelopment", props.locale),
                  close: s("close", props.locale),
                  technicalDetails: s("technicalDetails", props.locale),
                  source: s("source", props.locale),
                  sourceLocation: s("sourceLocation", props.locale),
                  openRepo: s("openRepo", props.locale),
                }}
                onClose={() => setSelected(null)}
              />
            </Suspense>
          </ErrorBoundary>
        )}
      </Show>
    </div>
  );
};
