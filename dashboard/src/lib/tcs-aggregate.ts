/**
 * CLIENT-SIDE aggregation across TCS store servers. Fans the read spec out to
 * every known server, merges, and de-duplicates by normalized repository URL
 * identity (annotating `seenOn`). A slow/failed/non-conforming server is dropped
 * from the render (best-effort) and never blocks the others. No server-to-server
 * traffic — the merge happens here, in the dashboard.
 */
import {
  fetchTcsListingsPage,
  tcsListingIdentity,
  type TcsListing,
  type TcsPageQuery,
  type TcsSort,
} from "./tcs-client.ts";
import { TCS_BADGE_LABELS, TCS_CATEGORY_LABELS } from "./tcs-labels.ts";
import { defaultStoreUrl, normalizeBase, type TcsServer } from "./tcs-servers.ts";

export type TcsLocale = "ja" | "en";
const DEFAULT_PAGE_LIMIT = 24;

interface TcsListingAtStore extends TcsListing {
  readonly primaryServer: string;
  readonly primaryDefault: boolean;
  readonly serverRank?: number;
  readonly serverRecommended?: boolean;
}

export interface AggregatedTcsListing extends TcsListingAtStore {
  readonly seenOn: string[];
  readonly alternateListings?: readonly TcsListingAtStore[];
}

/** Resolve a listing's identity and metadata as published by one Store. */
export function tcsListingForStore(
  listing: AggregatedTcsListing,
  base: string,
): AggregatedTcsListing | undefined {
  if (listing.primaryServer === base) return listing;
  if (!listing.seenOn.includes(base)) return undefined;
  const alternate = listing.alternateListings?.find((item) => item.primaryServer === base);
  return alternate ? { ...alternate, seenOn: listing.seenOn } : undefined;
}

export interface TcsServerStatus {
  readonly base: string;
  readonly isDefault: boolean;
  readonly ok: boolean;
  /** True before the server's first fetch has settled. */
  readonly pending?: boolean;
  readonly error?: string;
}

export interface TcsAggregateState {
  readonly servers: readonly TcsServer[];
  readonly sort: TcsSort;
  readonly locale: TcsLocale;
  readonly limitPerServer: number;
  readonly cursors: Record<string, string | null | undefined>;
  /** Cursor of each failed read; only an explicit retry may use it. */
  readonly failedCursors?: Readonly<Record<string, string | undefined>>;
  readonly serverPageCounts?: Readonly<Record<string, number>>;
  readonly serverSortFallbacks?: Readonly<Record<string, "updated">>;
  readonly items: readonly AggregatedTcsListing[];
  readonly status: readonly TcsServerStatus[];
  readonly done: boolean;
  readonly loading: boolean;
}

/** Filter diagnostics together with listings. A failed optional store does
 * not make the selected healthy store incomplete. Retain every source for retry. */
export function tcsCatalogHealth(state: TcsAggregateState, selected = "") {
  const visible = selected ? state.status.filter((item) => item.base === selected) : state.status;
  const failed = visible.filter((item) => !item.ok && !item.pending);
  const failedPage = failed.some((item) => typeof state.failedCursors?.[item.base] === "string");
  const complete = selected ? state.cursors[selected] === null : state.done;
  return {
    failed,
    failedPage,
    complete,
    unavailable: !state.loading && visible.length > 0 && failed.length === visible.length,
    partial: !state.loading && !failedPage && failed.length > 0 && visible.some((item) => item.ok),
    availableDefault: visible.find((item) => item.isDefault && item.ok && !item.pending)?.base,
  };
}

export function initTcsState(
  servers: readonly TcsServer[],
  opts: {
    sort: TcsSort;
    locale: TcsLocale;
    limitPerServer?: number;
  },
): TcsAggregateState {
  return {
    servers,
    sort: opts.sort,
    locale: opts.locale,
    limitPerServer: opts.limitPerServer ?? DEFAULT_PAGE_LIMIT,
    cursors: {},
    failedCursors: {},
    serverPageCounts: {},
    serverSortFallbacks: {},
    items: [],
    status: servers.map((s) => ({
      base: s.base,
      isDefault: s.isDefault,
      ok: false,
      pending: true,
    })),
    done: false,
    loading: false,
  };
}

function withTimeout(ms: number, controller = new AbortController()) {
  const timer = setTimeout(() => controller.abort(), ms);
  return { controller, cancel: () => clearTimeout(timer) };
}

function isBetterPrimary(
  candidate: TcsListingAtStore,
  current: TcsListingAtStore,
): boolean {
  if (candidate.primaryDefault !== current.primaryDefault) {
    return candidate.primaryDefault;
  }
  return candidate.updatedAt > current.updatedAt;
}

export interface TcsListingBatch {
  readonly base: string;
  readonly isDefault: boolean;
  readonly items: readonly TcsListing[];
  readonly rankOffset?: number;
  readonly recommended?: boolean;
}

export function mergeTcsListingBatches(
  existing: readonly AggregatedTcsListing[],
  incoming: readonly TcsListingBatch[],
): AggregatedTcsListing[] {
  const map = new Map<string, AggregatedTcsListing>();
  for (const item of existing) map.set(tcsListingIdentity(item.source), item);
  for (const { base, isDefault, items, rankOffset, recommended } of incoming) {
    const offset = rankOffset ?? 0;
    for (let idx = 0; idx < items.length; idx++) {
      const listing = items[idx]!;
      const key = tcsListingIdentity(listing.source);
      const prev = map.get(key);
      const rankFields = {
        serverRank: offset + idx,
        ...(recommended !== undefined ? { serverRecommended: recommended } : {}),
      };
      const candidate: TcsListingAtStore = {
        ...listing,
        primaryServer: base,
        primaryDefault: isDefault,
        ...rankFields,
      };
      if (!prev) {
        map.set(key, { ...candidate, seenOn: [base] });
        continue;
      }

      const { seenOn, alternateListings = [], ...primary } = prev;
      const variants = [primary, ...alternateListings];
      const sameStore = variants.findIndex((variant) => variant.primaryServer === base);
      if (sameStore === -1) variants.push(candidate);
      else if (isBetterPrimary(candidate, variants[sameStore]!)) variants[sameStore] = candidate;
      else continue;

      const preferred = isBetterPrimary(candidate, primary) ? candidate : primary;
      map.set(key, {
        ...preferred,
        seenOn: sameStore === -1 ? [...seenOn, base] : seenOn,
        alternateListings: variants.filter((variant) => variant.primaryServer !== preferred.primaryServer),
      });
    }
  }
  return [...map.values()];
}

export function sortTcsItems(
  items: readonly AggregatedTcsListing[],
  sort: TcsSort,
  _locale: TcsLocale,
): AggregatedTcsListing[] {
  const copy = [...items];
  if (sort === "recommended") {
    copy.sort((a, b) => {
      const aRec = a.serverRecommended === true ? 1 : 0;
      const bRec = b.serverRecommended === true ? 1 : 0;
      if (aRec !== bRec) return bRec - aRec;
      const aRank = a.serverRank ?? Number.POSITIVE_INFINITY;
      const bRank = b.serverRank ?? Number.POSITIVE_INFINITY;
      if (aRank !== bRank) return aRank - bRank;
      if (a.primaryDefault !== b.primaryDefault) return a.primaryDefault ? -1 : 1;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      return a.id.localeCompare(b.id);
    });
    return copy;
  }
  copy.sort((a, b) => {
    const af = sort === "created" ? a.createdAt : a.updatedAt;
    const bf = sort === "created" ? b.createdAt : b.updatedAt;
    if (af !== bf) return af < bf ? 1 : -1;
    return a.id < b.id ? 1 : -1;
  });
  return copy;
}

const searchHaystackCache = new WeakMap<TcsListing, string>();

function searchHaystack(listing: TcsListing): string {
  const cached = searchHaystackCache.get(listing);
  if (cached !== undefined) return cached;
  const categoryKey = listing.category?.trim().toLowerCase();
  const categoryLabels = categoryKey ? TCS_CATEGORY_LABELS[categoryKey] : undefined;
  const badgeTokens = (listing.badges ?? []).flatMap((badge) => {
    const labels = TCS_BADGE_LABELS[badge.trim().toLowerCase()];
    return labels ? [badge, labels.ja, labels.en] : [badge];
  });
  const text = [
    listing.id,
    listing.name.ja,
    listing.name.en,
    listing.description.ja,
    listing.description.en,
    listing.suggestedName,
    listing.publisher?.handle,
    listing.publisher?.displayName,
    listing.category,
    categoryLabels?.ja,
    categoryLabels?.en,
    ...badgeTokens,
    listing.source.url,
  ]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .normalize("NFKC")
    .toLowerCase();
  searchHaystackCache.set(listing, text);
  return text;
}

/**
 * Search is a dashboard presentation operation over listings already obtained
 * through the canonical paginated discovery route. TCS 2.0 deliberately does
 * not require a server-side search capability, so this function is the only
 * search seam the Store browser needs.
 */
export function filterTcsItems<T extends TcsListing>(
  items: readonly T[],
  query: string,
): T[] {
  const terms = query
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  if (terms.length === 0) return [...items];

  return items.filter((listing) => {
    const text = searchHaystack(listing);
    return terms.every((term) => text.includes(term));
  });
}

interface PageResult {
  readonly server: TcsServer;
  readonly ok: boolean;
  readonly items: readonly TcsListing[];
  readonly nextCursor: string | null;
  readonly appliedSort?: TcsSort;
  readonly error?: string;
}

export const PAGE_TIMEOUT_MS = 8_000;
const EARLY_CATALOG_WINDOW_MS = 10_000;
let earlyCatalog: {
  readonly base: string;
  readonly expires: number;
  readonly controller: AbortController;
  readonly page: Promise<PageResult>;
} | undefined;

/** Only public discovery data, matching the Store's default first-page query. */
export function prefetchDefaultStorePage(): void {
  prefetchDefaultTcsPage(normalizeBase(defaultStoreUrl()));
}

export function prefetchDefaultTcsPage(base: string): void {
  if (!base || (earlyCatalog?.base === base && earlyCatalog.expires > Date.now())) return;
  const server = { base, isDefault: true };
  const state = initTcsState([server], { sort: "recommended", locale: "en" });
  const { controller, cancel } = withTimeout(PAGE_TIMEOUT_MS);
  earlyCatalog = {
    base,
    controller,
    expires: Date.now() + EARLY_CATALOG_WINDOW_MS,
    page: fetchPage(state, server, controller.signal).finally(cancel),
  };
}

async function readPage(state: TcsAggregateState, server: TcsServer, timeoutMs: number): Promise<PageResult> {
  const candidate = earlyCatalog;
  let early: typeof earlyCatalog;
  if (candidate && server.isDefault && candidate.base === server.base && state.sort === "recommended" &&
      state.limitPerServer === DEFAULT_PAGE_LIMIT && state.cursors[server.base] === undefined) {
    earlyCatalog = undefined;
    if (candidate.expires > Date.now() && !candidate.controller.signal.aborted) early = candidate;
  }

  // An early failure can recover with one normal read, but time spent
  // waiting for the prefetch counts toward this request's deadline.
  const { controller, cancel } = withTimeout(timeoutMs, early?.controller);
  try {
    if (early) {
      const page = await early.page;
      if (page.ok || controller.signal.aborted) return page;
    }
    return await fetchPage(state, server, controller.signal);
  } finally {
    cancel();
  }
}

async function fetchPage(state: TcsAggregateState, server: TcsServer, signal: AbortSignal): Promise<PageResult> {
  const cursor = state.cursors[server.base];
  const effectiveSort: TcsSort =
    state.sort === "recommended" && state.serverSortFallbacks?.[server.base] === "updated"
      ? "updated"
      : state.sort;
  const query: TcsPageQuery = {
    sort: effectiveSort,
    limit: state.limitPerServer,
    ...(typeof cursor === "string" ? { cursor } : {}),
  };
  try {
    const page = await fetchTcsListingsPage(server.base, { ...query, signal });
    return {
      server,
      ok: true,
      items: page.items,
      nextCursor: page.nextCursor ?? null,
      ...(page.appliedSort ? { appliedSort: page.appliedSort } : {}),
    };
  } catch (err) {
    return {
      server, ok: false, items: [], nextCursor: null,
      error: String((err as Error)?.message ?? err),
    };
  }
}

function applyPages(
  state: TcsAggregateState,
  settled: readonly PageResult[],
  loading: boolean,
  attemptedCursors = state.cursors,
): TcsAggregateState {
  const cursors = { ...state.cursors };
  const failedCursors = { ...state.failedCursors };
  const serverPageCounts = { ...state.serverPageCounts };
  const serverSortFallbacks = { ...state.serverSortFallbacks };
  const batches: TcsListingBatch[] = [];
  for (const r of settled) {
    cursors[r.server.base] = r.nextCursor;
    if (r.ok) delete failedCursors[r.server.base];
    else failedCursors[r.server.base] = attemptedCursors[r.server.base] ?? undefined;
    if (state.sort === "recommended" && r.ok && r.appliedSort === "updated") {
      serverSortFallbacks[r.server.base] = "updated";
    }
    if (r.items.length > 0) {
      const rankOffset = serverPageCounts[r.server.base] ?? 0;
      serverPageCounts[r.server.base] = rankOffset + r.items.length;
      batches.push({
        base: r.server.base,
        isDefault: r.server.isDefault,
        items: r.items,
        rankOffset,
        ...(state.sort === "recommended"
          ? { recommended: r.appliedSort === "recommended" }
          : {}),
      });
    }
  }

  const merged = mergeTcsListingBatches(state.items, batches);

  const statusByBase = new Map<string, TcsServerStatus>();
  for (const s of state.status) statusByBase.set(s.base, s);
  for (const r of settled) {
    statusByBase.set(r.server.base, {
      base: r.server.base,
      isDefault: r.server.isDefault,
      ok: r.ok,
      ...(r.error ? { error: r.error } : {}),
    });
  }

  const done = state.servers.every((s) => cursors[s.base] === null);
  return {
    ...state,
    cursors,
    failedCursors,
    serverPageCounts,
    serverSortFallbacks,
    items: sortTcsItems(merged, state.sort, state.locale),
    status: [...statusByBase.values()],
    done,
    loading,
  };
}

/** Merge completed pages while leaving other servers free to finish. */
async function readSelectedTcs(
  state: TcsAggregateState,
  readState: TcsAggregateState,
  targets: readonly TcsServer[],
  timeoutMs: number,
  onProgress?: (partial: TcsAggregateState) => void,
): Promise<TcsAggregateState> {
  // Keep the original server order for equal-priority duplicate listings,
  // even if they arrived in a different order.
  const pages: PageResult[] = [];
  let remaining = targets.length;
  await Promise.all(targets.map(async (server, index) => {
    const page = await readPage(readState, server, timeoutMs);
    pages[index] = page;
    remaining--;
    if (page.items.length > 0 && remaining > 0 && onProgress) {
      onProgress(applyPages(state, pages.filter(Boolean), true, readState.cursors));
    }
  }));
  return applyPages(state, pages, false, readState.cursors);
}

export function loadMoreTcs(
  state: TcsAggregateState,
  timeoutMs = PAGE_TIMEOUT_MS,
  onProgress?: (partial: TcsAggregateState) => void,
  selected = "",
): Promise<TcsAggregateState> {
  const targets = state.servers.filter((s) => (!selected || s.base === selected) && state.cursors[s.base] !== null);
  if (targets.length === 0) {
    const done = state.servers.every((server) => state.cursors[server.base] === null);
    return Promise.resolve({ ...state, done, loading: false });
  }
  return readSelectedTcs(state, state, targets, timeoutMs, onProgress);
}

/** Retry only failed servers, at the cursor of their failed page. */
export function retryFailedTcs(
  state: TcsAggregateState,
  timeoutMs = PAGE_TIMEOUT_MS,
  onProgress?: (partial: TcsAggregateState) => void,
  selected = "",
): Promise<TcsAggregateState> {
  const failed = new Set(
    state.status
      .filter((status) => (!selected || status.base === selected) && !status.ok && !status.pending)
      .map((status) => status.base),
  );
  const targets = state.servers.filter((server) => failed.has(server.base) &&
    Object.hasOwn(state.failedCursors ?? {}, server.base));
  if (targets.length === 0) return Promise.resolve(state);
  const readState = { ...state, cursors: { ...state.cursors } };
  for (const server of targets) readState.cursors[server.base] = state.failedCursors?.[server.base];
  return readSelectedTcs(state, readState, targets, timeoutMs, onProgress);
}
