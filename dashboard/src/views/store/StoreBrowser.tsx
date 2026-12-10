/**
 * Shared, layout-agnostic TCS store browser. Built in the dashboard so the takos
 * product can reuse it via the `@takosumi/dashboard/*` alias. It owns repository
 * discovery (search / sort / multi-server aggregation / detail) but NOT
 * installing; each host injects the single add flow it wants to open.
 */
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onMount,
  Show,
  type Component,
} from "solid-js";
import {
  filterTcsItems,
  initTcsState,
  loadMoreTcs,
  sortTcsItems,
  type AggregatedTcsListing,
  type TcsAggregateState,
  type TcsLocale,
} from "../../lib/tcs-aggregate.ts";
import { tcsListingIdentity } from "../../lib/tcs-client.ts";
import {
  addTcsServer,
  getTcsServers,
  removeTcsServer,
} from "../../lib/tcs-servers.ts";
import type { TcsListing, TcsSort } from "../../lib/tcs-client.ts";
import { Search, SlidersHorizontal, X } from "lucide-solid";
import { openModalDialog } from "../../lib/modal-dialog.ts";
import { isImeComposing } from "../../lib/ime.ts";
import AppFace from "../../components/AppFace.tsx";
import { appMonogramTone } from "../../lib/app-face.ts";
import { openRouteAnchor } from "../../lib/app-launch-link.ts";
import type { OpenRoute } from "../../lib/open-routing.ts";
import { matchingInstalledApps, type InstalledAppSummary } from "takosumi-contract";
import { appPageHref } from "../../lib/app-links.ts";
import { tcsCategoryLabel } from "./store-labels.ts";
import "./StoreBrowser.css";

const STR = {
  tagline: {
    ja: "インストールできるアプリを探す",
    en: "Find apps to install",
  },
  search: { ja: "アプリを検索…", en: "Search apps…" },
  clearSearch: { ja: "検索をクリア", en: "Clear search" },
  clearFilters: { ja: "絞り込みを解除", en: "Clear filters" },
  clearStoreFilterAria: { ja: "ストアの絞り込みを解除: {store}", en: "Remove store filter: {store}" },
  featured: { ja: "注目", en: "Featured" },
  allApps: { ja: "すべてのアプリ", en: "All apps" },
  otherCategory: { ja: "その他", en: "More apps" },
  searchResults: { ja: "検索結果 ({n})", en: "Results ({n})" },
  sortUpdated: { ja: "更新順", en: "Recently updated" },
  sortCreated: { ja: "作成順", en: "Recently added" },
  storeFilter: { ja: "表示ストア", en: "Store" },
  allStores: { ja: "すべてのストア", en: "All stores" },
  loadMore: { ja: "さらに読み込む", en: "Load more" },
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
  sortLabel: { ja: "並び順", en: "Sort" },
  filteredOptions: { ja: "絞り込み中", en: "Filtered" },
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
  installedUnknown: { ja: "インストール状況を確認できません", en: "Install status unavailable" },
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
  open: { ja: "開く", en: "Open" },
  openAria: { ja: "開く: {name}", en: "Open {name}" },
  inDevelopment: { ja: "開発中", en: "In development" },
  manage: { ja: "管理", en: "Manage" },
  manageAria: { ja: "管理: {name}", en: "Manage {name}" },
  checking: { ja: "確認中…", en: "Checking…" },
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
function repoUrl(git: string): string | undefined {
  const stripped = git.replace(/\.git$/i, "").trim();
  try {
    const url = new URL(stripped);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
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

const EMPTY: TcsAggregateState = {
  servers: [],
  sort: "updated",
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
  entry?: {
    readonly key: string;
    readonly expiresAt: number;
    readonly state: TcsAggregateState;
  };
  /** Kept only by the host route while a listing page replaces this browser. */
  browse?: {
    readonly search: string;
    readonly store: string;
    readonly sort: TcsSort;
    readonly focusListing?: string;
    readonly focusOrigin?: "featured" | "row";
  };
}

export interface StoreBrowserProps {
  readonly locale: TcsLocale;
  readonly onConfigure: (listing: TcsListing) => void;
  readonly installedApps?: readonly InstalledAppSummary[];
  readonly installedAppsLoading?: boolean;
  readonly installedAppsComplete?: boolean;
  /** Authorized direct launch routes keyed by installed app capsuleId. */
  readonly openRoutes?: ReadonlyMap<string, OpenRoute>;
  /** Hosts with their own persistent detail view can skip this component's drawer. */
  readonly onSelectListing?: (listing: TcsListing) => void;
  readonly showSourceControls?: boolean;
  readonly showSortControl?: boolean;
  readonly loadRemoteOnMount?: boolean;
  readonly catalogCache?: StoreCatalogCache;
}

export const StoreBrowser: Component<StoreBrowserProps> = (props) => {
  const [sort, setSort] = createSignal<TcsSort>(props.catalogCache?.browse?.sort ?? "updated");
  const [searchInput, setSearchInput] = createSignal(props.catalogCache?.browse?.search ?? "");
  const [activeStore, setActiveStore] = createSignal(props.catalogCache?.browse?.store ?? "");
  const [agg, setAgg] = createSignal<TcsAggregateState>(EMPTY);
  const [catalogStarted, setCatalogStarted] = createSignal(false);
  const [selected, setSelected] = createSignal<AggregatedTcsListing | null>(
    null,
  );
  const [optionsOpen, setOptionsOpen] = createSignal(false);
  const [serverDraft, setServerDraft] = createSignal("");
  const [serverError, setServerError] = createSignal(false);
  // Associates the invalid-server alert text with the URL input for AT.
  const serverErrorId = createUniqueId();
  const displayOptionsId = createUniqueId();
  const featuredHeadingId = createUniqueId();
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

  let reqToken = 0;
  onCleanup(() => { reqToken++; });
  const cacheKey = (state: TcsAggregateState) => JSON.stringify([state.sort, state.servers]);
  const remember = (state: TcsAggregateState) => {
    if (props.catalogCache) {
      props.catalogCache.entry = state.status.every((server) => server.ok)
        ? { key: cacheKey(state), expiresAt: Date.now() + 60_000, state }
        : undefined;
    }
  };

  async function loadPage(base: TcsAggregateState) {
    const token = ++reqToken;
    const next = await loadMoreTcs(base, undefined, (partial) => {
      if (token === reqToken) setAgg(partial);
    });
    if (token !== reqToken) return;
    setAgg(next);
    remember(next);
  }

  async function rebuild(reuse = false) {
    const base = initTcsState(getTcsServers(), {
      sort: sort(),
      locale: props.locale,
    });
    const cached = props.catalogCache?.entry;
    if (reuse && cached && cached.expiresAt > Date.now() && cached.key === cacheKey(base)) {
      setAgg(cached.state);
      return;
    }
    if (props.catalogCache) props.catalogCache.entry = undefined;
    setAgg({ ...base, loading: true });
    await loadPage(base);
  }

  onMount(() => {
    if (props.loadRemoteOnMount ?? true) void rebuild(true);
    setCatalogStarted(true);
  });
  // Re-sort (cheap) on locale change without a refetch.
  createEffect(() => {
    const loc = props.locale;
    setAgg((p) => ({
      ...p,
      locale: loc,
      items: sortTcsItems(p.items, p.sort, loc),
    }));
  });
  createEffect(() => {
    const selected = activeStore();
    if (!selected) return;
    if (agg().status.length === 0) return;
    const stillPresent = agg().status.some((st) => st.base === selected);
    if (!stillPresent) setActiveStore("");
  });

  let searchEl: HTMLInputElement | undefined;
  let optionsTriggerEl: HTMLButtonElement | undefined;
  const clearSearch = () => {
    setSearchInput("");
    searchEl?.focus();
  };
  const clearFilters = () => {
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
  const onSearch = (e: Event) => {
    e.preventDefault();
  };
  const onSort = (v: TcsSort) => {
    setSort(v);
    void rebuild();
  };
  const onLoadMore = async () => {
    const current = agg();
    if (current.loading || current.done) return;
    setAgg({ ...current, loading: true });
    await loadPage(current);
  };
  const onAddServer = (e: Event) => {
    e.preventDefault();
    if (addTcsServer(serverDraft())) {
      setServerDraft("");
      setServerError(false);
      void rebuild();
    } else {
      // Rejected input previously did nothing at all (type="url" misses
      // e.g. ftp://) — say why the server was not added.
      setServerError(true);
    }
  };
  const onRemoveServer = (base: string) => {
    removeTcsServer(base);
    void rebuild();
  };

  // Store nodes are the single source of installable listings; the dashboard
  // no longer hardcodes a built-in template list.
  const allItems = createMemo(() =>
    sortTcsItems(agg().items, sort(), props.locale),
  );

  const storeChoices = createMemo(() => agg().status.map((st) => st.base));

  const loadFailed = createMemo(() =>
    !agg().loading && agg().status.length > 0 && agg().status.every((status) => !status.ok)
  );
  // The visible notice and its persistent live region share this state.
  const partialOutage = createMemo(
    () =>
      !agg().loading &&
      agg().status.some((st) => st.ok) &&
      agg().status.some((st) => !st.ok),
  );

  const listingForActiveStore = (
    listing: AggregatedTcsListing,
  ): AggregatedTcsListing => {
    const base = activeStore();
    if (
      !base ||
      !listing.seenOn.includes(base) ||
      listing.primaryServer === base
    ) {
      return listing;
    }
    const status = agg().status.find((st) => st.base === base);
    return {
      ...listing,
      primaryServer: base,
      primaryDefault: status?.isDefault ?? false,
    };
  };

  const storeScopedItems = createMemo(() =>
    allItems().filter(
      (l) => !activeStore() || l.seenOn.includes(activeStore()),
    ),
  );

  // Search is deliberately local. Store discovery only needs the canonical
  // paginated listings interface; an optional server-side search route must
  // never become an availability dependency for adding an app by Git URL.
  const displayed = createMemo(() =>
    filterTcsItems(storeScopedItems(), searchInput()).map((listing) =>
      listingForActiveStore(listing),
    ),
  );
  const catalogAnnouncement = () => {
    if (!catalogStarted()) return "";
    const state = agg();
    if (state.loading) return s("loadingAnnounce", props.locale);
    if (loadFailed()) return s("loadFailed", props.locale);
    const count = displayed().length;
    if (count > 0) return s("resultsAnnounce", props.locale).replace("{n}", String(count));
    if (state.status.length === 0) return s("noStore", props.locale);
    // The separate outage announcement explains that results are incomplete.
    if (partialOutage()) return "";
    return s(state.done ? "none" : "noneUnfetched", props.locale);
  };

  const listingKey = (listing: AggregatedTcsListing) =>
    JSON.stringify([listing.primaryServer, listing.id, tcsListingIdentity(listing.source)]);
  const listingButtons = new Map<string, HTMLButtonElement>();
  const featuredButtons = new Map<string, HTMLButtonElement>();
  const selectListing = (
    listing: AggregatedTcsListing,
    origin: "featured" | "row" = "row",
  ) => {
    if (props.onSelectListing) {
      if (props.catalogCache) {
        props.catalogCache.browse = {
          search: searchInput(),
          store: activeStore(),
          sort: sort(),
          focusListing: listingKey(listing),
          focusOrigin: origin,
        };
      }
      props.onSelectListing(listing);
    } else {
      setSelected(listing);
    }
  };
  createEffect(() => {
    const target = props.catalogCache?.browse?.focusListing;
    if (!target || !catalogStarted()) return;
    const origin = props.catalogCache?.browse?.focusOrigin;
    const present = displayed().some((listing) => listingKey(listing) === target);
    if (!present && (agg().loading || !agg().done)) return;
    queueMicrotask(() => {
      const cache = props.catalogCache;
      if (cache?.browse?.focusListing !== target) return;
      const featuredButton =
        present && origin === "featured" ? featuredButtons.get(target) : undefined;
      const rowButton = present ? listingButtons.get(target) : undefined;
      const button = featuredButton?.isConnected ? featuredButton : rowButton;
      if (document.activeElement === document.body || document.activeElement === document.documentElement) {
        (button?.isConnected ? button : searchEl)?.focus();
      }
      cache.browse = {
        ...cache.browse,
        focusListing: undefined,
        focusOrigin: undefined,
      };
    });
  });

  // Store-listing byline. Presentation only — publisher identity never grants
  // install authority.
  const publisherLabel = (listing: TcsListing): string => {
    const publisher = listing.publisher;
    if (!publisher) return "";
    return publisher.displayName?.trim() || `@${publisher.handle}`;
  };

  const installedFor = (listing: TcsListing) => matchingInstalledApps(
    props.installedApps ?? [],
    { url: listing.source.url, path: listing.source.path ?? "." },
  );
  const installedLabel = (count: number) => count === 1
    ? s("installed", props.locale)
    : s("installedCount", props.locale).replace("{count}", String(count));

  const isInDevelopment = (listing: TcsListing): boolean =>
    listing.badges?.includes("in_development") === true;

  const openAnchorFor = (app: InstalledAppSummary) => {
    const route = props.openRoutes?.get(app.capsuleId);
    return route ? openRouteAnchor(route) : { href: appPageHref(app.capsuleId) };
  };

  const storeCardAction = (listing: AggregatedTcsListing) => {
    if (isInDevelopment(listing)) {
      return (
        <span class="tcs-status-pill tcs-card-dev" data-testid="tcs-in-development">
          {s("inDevelopment", props.locale)}
        </span>
      );
    }
    if (props.installedAppsLoading) {
      return <span class="tcs-card-state" role="status">{s("checking", props.locale)}</span>;
    }
    const matches = installedFor(listing);
    if (matches.length > 0) {
      const primary = matches.find((app) => props.openRoutes?.has(app.capsuleId)) ?? matches[0]!;
      return (
        <a
          class="tcs-btn tcs-open-btn"
          {...openAnchorFor(primary)}
          aria-label={s("openAria", props.locale).replace("{name}", pick(listing.name, props.locale))}
        >
          {s("open", props.locale)}
        </a>
      );
    }
    return (
      <button
        type="button"
        class="tcs-btn tcs-primary tcs-install"
        aria-label={s("installAria", props.locale).replace("{name}", pick(listing.name, props.locale))}
        onClick={() => props.onConfigure(listing)}
      >
        {s("install", props.locale)}
      </button>
    );
  };

  const installButton = (listing: TcsListing, prominent = false) => {
    const installed = () => installedFor(listing);
    const disabled = () => isInDevelopment(listing);
    return (
      <Show when={props.installedAppsLoading} fallback={
      <Show when={!disabled()} fallback={
        <span class="tcs-status-pill" data-testid="tcs-in-development">
          {s("inDevelopment", props.locale)}
        </span>
      }>
      <Show when={installed().length > 0} fallback={
        <Show when={props.installedAppsComplete === false} fallback={
        <button
          type="button"
          class={prominent ? "tcs-btn tcs-primary" : "tcs-btn tcs-install"}
          aria-label={s("installAria", props.locale).replace(
            "{name}",
            pick(listing.name, props.locale),
          )}
          onClick={() => props.onConfigure(listing)}
        >
          {s("install", props.locale)}
        </button>
        }>
          <div class="tcs-installed-choice" data-testid="store-installed-unknown">
            <span class="tcs-installed-label">{s("installedUnknown", props.locale)}</span>
            <p class="tcs-installed-hint">{s("installedUnknownHint", props.locale)}</p>
            <button
              type="button"
              class={prominent ? "tcs-btn tcs-primary" : "tcs-btn tcs-install"}
              aria-label={s("installAria", props.locale).replace("{name}", pick(listing.name, props.locale))}
              onClick={() => props.onConfigure(listing)}
            >
              {s("install", props.locale)}
            </button>
          </div>
        </Show>
      }>
        <div class="tcs-installed-choice" data-testid="store-installed-choice">
          <span class="tcs-installed-label">{props.installedAppsComplete === false
            ? s("installedPartial", props.locale).replace("{count}", String(installed().length))
            : installedLabel(installed().length)}</span>
          <Show when={props.installedAppsComplete === false}>
            <p class="tcs-installed-hint">{s("installedUnknownHint", props.locale)}</p>
          </Show>
          <For each={installed()}>{(app) => {
            const label = () => pick(app.displayName ?? listing.name, props.locale);
            return (
              <>
                <a class="tcs-btn tcs-primary" {...openAnchorFor(app)} aria-label={s("openAria", props.locale).replace("{name}", label())}>
                  {s("open", props.locale)}<Show when={installed().length > 1}> · {label()}</Show>
                </a>
                <a class="tcs-btn tcs-quiet" href={appPageHref(app.capsuleId)} aria-label={s("manageAria", props.locale).replace("{name}", label())}>
                  {s("manage", props.locale)}
                </a>
              </>
            );
          }}</For>
          <button
            type="button"
            class="tcs-btn"
            aria-label={`${s("installAnother", props.locale)}: ${pick(listing.name, props.locale)}`}
            onClick={() => props.onConfigure(listing)}
          >
            {s("installAnother", props.locale)}
          </button>
          <p class="tcs-installed-hint">{s("installAnotherHint", props.locale)}</p>
        </div>
      </Show>
      </Show>
      }>
        <div class="tcs-installed-choice" data-testid="store-installed-loading" role="status">
          <span class="tcs-installed-label">{s("loadingAnnounce", props.locale)}</span>
        </div>
      </Show>
    );
  };

  const isBrowsingDiscovery = createMemo(
    () => Boolean(props.onSelectListing) && !searchInput().trim() && !activeStore(),
  );

  const featuredListings = createMemo<readonly AggregatedTcsListing[]>(() => {
    if (!isBrowsingDiscovery()) return [];
    const items = displayed();
    if (items.length < 2) return [];
    const ready = items.filter((item) => !isInDevelopment(item));
    if (ready.length === 0) return [];
    const explicit = ready.filter((item) => item.badges?.includes("featured") === true);
    if (items.length < 3) {
      return explicit.slice(0, 1);
    }
    const picked: AggregatedTcsListing[] = [...explicit.slice(0, 2)];
    if (picked.length < 2) {
      const pickedKeys = new Set(picked.map((item) => listingKey(item)));
      const remaining = ready.filter((item) => !pickedKeys.has(listingKey(item)));
      const rich = remaining.filter((item) =>
        Boolean(item.iconUrl?.trim() || pick(item.description, props.locale).trim()),
      );
      const richKeys = new Set(rich.map((item) => listingKey(item)));
      const pool = [
        ...rich,
        ...remaining.filter((item) => !richKeys.has(listingKey(item))),
      ];
      for (const candidate of pool) {
        if (picked.length >= 2) break;
        picked.push(candidate);
      }
    }
    return picked;
  });

  const shelves = createMemo<readonly StoreShelf[]>(() => {
    const items = displayed();
    if (!props.onSelectListing || items.length === 0) return [];
    if (searchInput().trim()) {
      return [{ key: "search", namedCategory: false, items }];
    }
    const groups = new Map<string, AggregatedTcsListing[]>();
    for (const item of items) {
      const key = item.category?.trim().toLowerCase() ?? "";
      const bucket = groups.get(key);
      if (bucket) bucket.push(item);
      else groups.set(key, [item]);
    }
    if (items.length >= 4 && groups.size >= 2) {
      const orderedKeys = [...groups.keys()].sort((a, b) => {
        if (!a && b) return 1;
        if (a && !b) return -1;
        const rankDiff = categorySortRank(a) - categorySortRank(b);
        if (rankDiff !== 0) return rankDiff;
        return tcsCategoryLabel(a, props.locale).localeCompare(
          tcsCategoryLabel(b, props.locale),
          props.locale,
        );
      });
      return orderedKeys.map((key) => ({
        key: key || "other",
        label: key
          ? tcsCategoryLabel(key, props.locale)
          : s("otherCategory", props.locale),
        namedCategory: Boolean(key),
        items: groups.get(key)!,
      }));
    }
    if (items.length >= 2) {
      return [{ key: "all", label: s("allApps", props.locale), namedCategory: false, items }];
    }
    return [{ key: "single", namedCategory: false, items }];
  });

  const renderCardTitle = (listing: AggregatedTcsListing, level: 2 | 3) => {
    const openBtn = (
      <button
        type="button"
        class="tcs-card-open"
        ref={(button) => listingButtons.set(listingKey(listing), button)}
        onClick={() => selectListing(listing)}
      >
        {pick(listing.name, props.locale)}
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
    const publisher = () => publisherLabel(listing);
    return (
      <div class="tcs-card" data-tcs-listing-id={listing.id}>
        <div class="tcs-card-top">
          {listingIcon(listing, props.locale)}
          <div class="tcs-card-main">
            {/* Heading OUTSIDE the button: a button's descendants are
                presentational, so an <h2>/<h3> nested in it vanishes from
                the document outline. The button (named by the title
                only) opens the detail view; description is a sibling. */}
            {renderCardTitle(listing, headingLevel)}
            <Show when={pick(listing.description, props.locale)}>
              {(description) => <p class="tcs-card-desc">{description()}</p>}
            </Show>
            <Show when={showCategory() || publisher()}>
              <div class="tcs-card-sub">
                <Show when={publisher()}>
                  {(name) => <p class="tcs-card-by">{name()}</p>}
                </Show>
                <Show when={showCategory() ? listing.category : undefined}>
                  {(category) => (
                    <span class="tcs-tag tcs-card-cat">
                      {tcsCategoryLabel(category(), props.locale)}
                    </span>
                  )}
                </Show>
              </div>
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
    <div class="tcs-root" classList={{ "tcs-page-list": Boolean(props.onSelectListing) }}>
      <div class="tcs-controls">
        <form class="tcs-search" role="search" onSubmit={onSearch}>
          <Search size={17} aria-hidden="true" />
          <input
            ref={searchEl}
            name="storeSearch"
            type="search"
            value={searchInput()}
            onInput={(e) => setSearchInput(e.currentTarget.value)}
            onKeyDown={(e) => {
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
            aria-expanded={optionsOpen()}
            aria-controls={displayOptionsId}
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
            {s(activeStore() ? "filteredOptions" : "displayOptions", props.locale)}
          </button>
        </Show>
      </div>

      <Show when={activeStore()}>
        <div class="tcs-active-filters">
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
        </div>
      </Show>

      {/* Persistently-mounted polite live region: search / sort / load
          outcomes are otherwise conveyed only by the grid repainting. */}
      <p class="sr-only" role="status" aria-live="polite">
        {catalogAnnouncement()}
      </p>

      <div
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
        <div class="tcs-options-row">
          <Show when={showSortControl()}>
            <label class="tcs-select-label">
              <span>{s("sortLabel", props.locale)}</span>
              <select
                name="storeSort"
                class="tcs-sort"
                value={sort()}
                onChange={(e) => onSort(e.currentTarget.value as TcsSort)}
              >
                <option value="updated">{s("sortUpdated", props.locale)}</option>
                <option value="created">{s("sortCreated", props.locale)}</option>
              </select>
            </label>
          </Show>
          <Show when={storeChoices().length > 1}>
            <label class="tcs-select-label">
              <span>{s("storeFilter", props.locale)}</span>
              <select
                name="storeSource"
                class="tcs-sort"
                value={activeStore()}
                onChange={(e) => setActiveStore(e.currentTarget.value)}
              >
                <option value="">{s("allStores", props.locale)}</option>
                {/* Mask the default store as 既定のストア, exactly like the
                    Store sources list — not its raw base URL. */}
                <For each={agg().status}>
                  {(st) => (
                    <option value={st.base}>
                      {st.isDefault ? s("defaultStore", props.locale) : st.base}
                    </option>
                  )}
                </For>
              </select>
            </label>
          </Show>
        </div>
        <Show when={showSourceControls()}>
          <div class="tcs-servers">
            <strong>{s("servers", props.locale)}</strong>
            <ul>
              <For each={agg().status}>
                {(st) => (
                  <li>
                    <span
                      class="tcs-dot"
                      classList={{ ok: st.ok, bad: !st.ok }}
                      aria-hidden="true"
                    />
                    {/* The green dot is color-only; mirror the ok state as
                        text (the bad state already shows "unreachable"). */}
                    <Show when={st.ok}>
                      <span class="sr-only">{s("reachable", props.locale)}</span>
                    </Show>
                    <span class="tcs-mono">
                      {st.isDefault ? s("defaultStore", props.locale) : st.base}
                    </span>
                    <Show when={!st.ok}>
                      <span class="tcs-muted">
                        {s("unreachable", props.locale)}
                      </span>
                    </Show>
                    <Show when={!st.isDefault}>
                      <button
                        type="button"
                        class="tcs-btn tcs-sm"
                        onClick={() => onRemoveServer(st.base)}
                      >
                        {s("remove", props.locale)}
                      </button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
            <form class="tcs-add" onSubmit={onAddServer}>
              <input
                name="storeServerUrl"
                type="url"
                value={serverDraft()}
                onInput={(e) => {
                  setServerDraft(e.currentTarget.value);
                  setServerError(false);
                }}
                placeholder={s("serverPlaceholder", props.locale)}
                aria-label={s("serverPlaceholder", props.locale)}
                aria-invalid={serverError() ? "true" : undefined}
                aria-describedby={serverError() ? serverErrorId : undefined}
              />
              <button type="submit" class="tcs-btn tcs-sm">
                {s("addServer", props.locale)}
              </button>
            </form>
            <Show when={serverError()}>
              <p class="tcs-err" role="alert" id={serverErrorId}>
                {s("invalidServer", props.locale)}
              </p>
            </Show>
          </div>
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
            class="tcs-btn tcs-sm"
            onClick={() => void rebuild()}
          >
            {s("retry", props.locale)}
          </button>
        </p>
      </Show>

      <Show
        when={displayed().length > 0}
        fallback={
          <Show
            when={loadFailed()}
            fallback={
              <Show
                when={agg().loading}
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
                            onClick={() => setOptionsOpen(true)}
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
                class="tcs-btn"
                onClick={() => void rebuild()}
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
          <Show when={featuredListings().length > 0}>
            <section
              class="tcs-featured"
              data-testid="tcs-featured"
              aria-labelledby={featuredHeadingId}
            >
              <h2 id={featuredHeadingId} class="tcs-shelf-heading">
                {s("featured", props.locale)}
              </h2>
              <div
                class="tcs-featured-grid"
                data-count={String(featuredListings().length)}
              >
                <For each={featuredListings()}>
                  {(listing, index) => {
                    const tone = () =>
                      listing.badges?.includes("featured") && index() === 0
                        ? "accent"
                        : appMonogramTone(listing.category);
                    const categoryText = () =>
                      listing.category
                        ? tcsCategoryLabel(listing.category, props.locale)
                        : "";
                    const eyebrow = () =>
                      categoryText()
                        ? `${s("featured", props.locale)} · ${categoryText()}`
                        : s("featured", props.locale);
                    const subtitle = () =>
                      publisherLabel(listing) || categoryText();
                    return (
                      <article
                        class={`tcs-featured-card tcs-featured-tone-${tone()}`}
                        data-testid="tcs-featured-card"
                        data-tcs-featured-id={listing.id}
                      >
                        <div class="tcs-featured-body">
                          <p class="tcs-featured-eyebrow">{eyebrow()}</p>
                          <h3 class="tcs-featured-title">
                            <button
                              type="button"
                              class="tcs-featured-open"
                              ref={(button) =>
                                featuredButtons.set(listingKey(listing), button)
                              }
                              onClick={() => selectListing(listing, "featured")}
                            >
                              {pick(listing.name, props.locale)}
                            </button>
                          </h3>
                          <Show when={pick(listing.description, props.locale)}>
                            {(description) => (
                              <p class="tcs-featured-desc">{description()}</p>
                            )}
                          </Show>
                        </div>
                        <div class="tcs-featured-footer">
                          {listingIcon(listing, props.locale)}
                          <div class="tcs-featured-meta" aria-hidden="true">
                            <span class="tcs-featured-name">
                              {pick(listing.name, props.locale)}
                            </span>
                            <Show when={subtitle()}>
                              {(text) => (
                                <span class="tcs-featured-sub">{text()}</span>
                              )}
                            </Show>
                          </div>
                          <div class="tcs-featured-actions">
                            {storeCardAction(listing)}
                          </div>
                        </div>
                      </article>
                    );
                  }}
                </For>
              </div>
            </section>
          </Show>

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
            <For each={shelves()}>
              {(shelf) => (
                <section
                  class="tcs-shelf"
                  data-testid="tcs-shelf"
                  data-tcs-shelf-category={shelf.key}
                >
                  <Show when={shelf.label}>
                    {(label) => (
                      <h2 class="tcs-shelf-heading">{label()}</h2>
                    )}
                  </Show>
                  <div class="tcs-grid">
                    <For each={shelf.items}>
                      {(listing) =>
                        renderPageRow(
                          listing,
                          shelf.label ? 3 : 2,
                          shelf.namedCategory,
                        )
                      }
                    </For>
                  </div>
                </section>
              )}
            </For>
          </div>
        </Show>
      </Show>

      <Show when={!agg().done}>
        <div class="tcs-loadmore">
          <button
            type="button"
            class="tcs-btn"
            disabled={agg().loading}
            onClick={onLoadMore}
          >
            {agg().loading ? "…" : s("loadMore", props.locale)}
          </button>
        </div>
      </Show>

      <Show when={selected()}>
        {(listing) => {
          // Dialog semantics come from lib/modal-dialog.ts — the same contract
          // the confirm dialog runs, rather than a second copy of it here.
          let overlayRef: HTMLDivElement | undefined;
          let drawerRef: HTMLElement | undefined;
          onMount(() =>
            onCleanup(
              openModalDialog({
                overlay: () => overlayRef,
                surface: () => drawerRef,
                onDismiss: () => setSelected(null),
              }),
            ),
          );
          return (
            <div
              class="tcs-overlay"
              ref={overlayRef}
              onClick={() => setSelected(null)}
            >
              <aside
                class="tcs-detail"
                role="dialog"
                aria-modal="true"
                aria-label={pick(listing().name, props.locale)}
                tabindex="-1"
                ref={drawerRef}
                onClick={(e) => e.stopPropagation()}
              >
                <header>
                  <div class="tcs-detail-title">
                    {listingIcon(listing(), props.locale)}
                    <div>
                      <h2>{pick(listing().name, props.locale)}</h2>
                      <Show when={isInDevelopment(listing())}>
                        <span class="tcs-status-pill" data-testid="tcs-in-development">
                          {s("inDevelopment", props.locale)}
                        </span>
                      </Show>
                    </div>
                  </div>
                  <button
                    type="button"
                    class="tcs-btn tcs-sm"
                    onClick={() => setSelected(null)}
                  >
                    {s("close", props.locale)}
                  </button>
                </header>
                <p class="tcs-muted">
                  {pick(listing().description, props.locale)}
                </p>
                <div class="tcs-detail-actions">
                  {installButton(listing(), true)}
                </div>
                <details class="tcs-advanced">
                  <summary>{s("technicalDetails", props.locale)}</summary>
                  <section>
                    <h3>{s("source", props.locale)}</h3>
                    <dl class="tcs-detail-list">
                      <div>
                        <dt>{s("sourceLocation", props.locale)}</dt>
                        <dd class="tcs-mono tcs-break">
                          {listing().source.url}
                        </dd>
                      </div>
                    </dl>
                    <Show
                      when={repoUrl(listing().source.url)}
                      fallback={
                        <span class="tcs-mono tcs-break">
                          {listing().source.url}
                        </span>
                      }
                    >
                      {(href) => (
                        <a
                          class="tcs-link"
                          href={href()}
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          {s("openRepo", props.locale)} ↗
                        </a>
                      )}
                    </Show>
                  </section>
                </details>
              </aside>
            </div>
          );
        }}
      </Show>
    </div>
  );
};
