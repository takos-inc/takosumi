/**
 * Deterministic client-side ranking and Spotlight selection for the Store.
 * Combines real server recommendation rank (when served by a store supporting
 * `sort=recommended`) with real listing signals: recency decay, completeness,
 * real badges/ratings, installed-app personalization, and category diversity.
 * Never fabricates engagement counts or scores from missing metadata.
 */
import type { TcsLocale } from "../../lib/tcs-aggregate.ts";
import type { TcsListing } from "../../lib/tcs-client.ts";

const DAY_MS = 86_400_000;
const RECENCY_HALF_LIFE_DAYS = 30;
const FRESHNESS_HALF_LIFE_DAYS = 7;
const FRESHNESS_WINDOW_DAYS = 30;
const RATING_PRIOR = 3.5;
const RATING_PRIOR_WEIGHT = 5;

export interface RankableStoreListing extends TcsListing {
  readonly seenOn?: readonly string[];
  readonly serverRank?: number;
  readonly serverRecommended?: boolean;
}

export interface StoreRankingOptions {
  readonly locale: TcsLocale;
  /** Reference timestamp in ms for deterministic recency decay (defaults to Date.now()). */
  readonly nowMs?: number;
  /** Incorporate server-provided recommendation rank when available. */
  readonly useServerOrder?: boolean;
}

export interface StoreSpotlightOptions extends StoreRankingOptions {
  /** Predicate returning true when the user already has this listing installed. */
  readonly isInstalled: (listing: TcsListing) => boolean;
  /** Minimum visible ready (non-in-development) listings before Spotlight activates. */
  readonly minReadyCount?: number;
  /** Maximum number of Spotlight listings to select. */
  readonly limit?: number;
}

function isInDevelopmentListing(listing: TcsListing): boolean {
  return listing.badges?.includes("in_development") === true;
}

function localizedDescription(listing: TcsListing, locale: TcsLocale): string {
  const preferred = locale === "ja" ? listing.description.ja : listing.description.en;
  return (preferred || listing.description.en || listing.description.ja || "").trim();
}

function parseTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function effectiveServerRank(
  listing: RankableStoreListing,
  useServerOrder: boolean,
  fallbackIndex?: number,
): number | undefined {
  if (!useServerOrder || listing.serverRecommended === false) return undefined;
  if (typeof listing.serverRank === "number" && Number.isFinite(listing.serverRank) && listing.serverRank >= 0) {
    return listing.serverRank;
  }
  if (typeof fallbackIndex === "number" && Number.isFinite(fallbackIndex) && fallbackIndex >= 0) {
    return fallbackIndex;
  }
  return undefined;
}

function normalizedSearchText(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

function searchableNames(app: TcsListing): string[] {
  const slug = app.id.slice(app.id.lastIndexOf("/") + 1);
  return [app.name.ja, app.name.en, app.suggestedName, slug].map(normalizedSearchText);
}

export function hasExactStoreMatch(matches: readonly TcsListing[], query: string): boolean {
  const term = normalizedSearchText(query);
  return Boolean(term) && matches.some(app =>
    searchableNames(app).includes(term) || normalizedSearchText(app.id) === term
  );
}

/** Only partition the matching results. Preserve recommendation order within
 * each group without rescoring the whole catalogue on every keystroke. */
export function rankStoreMatches<T extends TcsListing>(matches: T[], query: string): T[] {
  const term = normalizedSearchText(query);
  if (!term || matches.length < 2) return matches;
  const exact: T[] = [];
  const prefix: T[] = [];
  const contains: T[] = [];
  const other: T[] = [];
  for (const app of matches) {
    const names = searchableNames(app);
    if (names.includes(term) || normalizedSearchText(app.id) === term) exact.push(app);
    else if (names.some(name => name.startsWith(term))) prefix.push(app);
    else if (names.some(name => name.includes(term))) contains.push(app);
    else other.push(app);
  }
  return exact.concat(prefix, contains, other);
}

/**
 * Pure deterministic score computed strictly from real listing metadata and
 * server-supplied recommendation order.
 */
export function scoreStoreListing(
  listing: RankableStoreListing,
  options: StoreRankingOptions,
  fallbackIndex?: number,
): number {
  if (isInDevelopmentListing(listing)) return -1000;

  const nowMs = options.nowMs ?? Date.now();
  const useServerOrder = options.useServerOrder ?? false;
  let score = 0;

  // 1. Server-side recommendation order (real views/installs/ranking from store).
  const rank = effectiveServerRank(listing, useServerOrder, fallbackIndex);
  if (rank !== undefined) {
    score += 40 / (1 + rank / 5);
  }

  // 2. Real catalog editorial/trust badges.
  const badges = listing.badges ?? [];
  if (badges.includes("featured")) score += 24;
  if (badges.includes("official")) score += 10;
  if (badges.includes("verified")) score += 8;

  // 3. Time-decayed recency from real timestamps.
  const updatedMs = parseTimestamp(listing.updatedAt);
  if (updatedMs !== undefined) {
    const ageDays = Math.max(0, (nowMs - updatedMs) / DAY_MS);
    score += 18 * Math.exp(-Math.LN2 * (ageDays / RECENCY_HALF_LIFE_DAYS));
  }
  const createdMs = parseTimestamp(listing.createdAt);
  if (createdMs !== undefined) {
    const createdAgeDays = Math.max(0, (nowMs - createdMs) / DAY_MS);
    if (createdAgeDays <= FRESHNESS_WINDOW_DAYS) {
      score += 6 * Math.exp(-Math.LN2 * (createdAgeDays / FRESHNESS_HALF_LIFE_DAYS));
    }
  }

  // 4. Real presentation completeness and verified review signals.
  if (listing.iconUrl?.trim()) score += 8;
  const description = localizedDescription(listing, options.locale);
  if (description.length >= 20) score += 6;
  else if (description.length > 0) score += 2;
  if ((listing.gallery?.length ?? 0) > 0) score += 5;
  if (listing.publisher?.displayName?.trim() || listing.publisher?.handle?.trim()) {
    score += 2;
  }
  if (listing.category?.trim()) score += 2;
  if ((listing.seenOn?.length ?? 0) > 1) score += 3;
  if (listing.rating && listing.rating.count > 0) {
    const bayesian =
      (listing.rating.count * listing.rating.average +
        RATING_PRIOR_WEIGHT * RATING_PRIOR) /
      (listing.rating.count + RATING_PRIOR_WEIGHT);
    score += Math.max(0, (bayesian - RATING_PRIOR) * 8);
  }

  return score;
}

/**
 * Deterministically ranks Store listings using server recommendation order
 * combined with real recency, completeness, and badge signals.
 */
export function rankStoreListings<T extends RankableStoreListing>(
  listings: readonly T[],
  options: StoreRankingOptions,
): T[] {
  const useServerOrder = options.useServerOrder ?? false;
  const scored = listings.map((listing, index) => ({
    listing,
    score: scoreStoreListing(listing, options, index),
    rank: effectiveServerRank(listing, useServerOrder, index) ?? Number.POSITIVE_INFINITY,
  }));

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (useServerOrder && a.rank !== b.rank) return a.rank - b.rank;
    if (a.listing.updatedAt !== b.listing.updatedAt) {
      return a.listing.updatedAt < b.listing.updatedAt ? 1 : -1;
    }
    return a.listing.id.localeCompare(b.listing.id);
  });

  return scored.map((entry) => entry.listing);
}

/**
 * Selects up to `limit` (default 2) algorithmic Spotlight apps when at least
 * `minReadyCount` (default 6) ready apps are visible:
 * - Never selects `in_development` apps.
 * - Demotes already-installed apps out of Spotlight so users discover new apps.
 * - Enforces distinct categories across selected Spotlight apps when available.
 */
export function selectAlgorithmicSpotlight<T extends RankableStoreListing>(
  listings: readonly T[],
  options: StoreSpotlightOptions,
): T[] {
  const minReadyCount = options.minReadyCount ?? 6;
  const limit = options.limit ?? 2;
  if (limit <= 0) return [];

  const ready = listings.filter((listing) => !isInDevelopmentListing(listing));
  if (ready.length < minReadyCount) return [];

  const ranked = rankStoreListings(ready, options);
  const uninstalled = ranked.filter((listing) => !options.isInstalled(listing));
  if (uninstalled.length === 0) return [];

  const picked: T[] = [];
  const pickedSet = new Set<T>();
  const usedCategories = new Set<string>();

  // Pass 1: pick top uninstalled apps from distinct categories.
  for (const listing of uninstalled) {
    const categoryKey = listing.category?.trim().toLowerCase() || "__uncategorized__";
    if (usedCategories.has(categoryKey)) continue;
    picked.push(listing);
    pickedSet.add(listing);
    usedCategories.add(categoryKey);
    if (picked.length >= limit) return picked;
  }

  // Pass 2: if all uninstalled ready apps share one category, fill remaining slots.
  for (const listing of uninstalled) {
    if (pickedSet.has(listing)) continue;
    picked.push(listing);
    pickedSet.add(listing);
    if (picked.length >= limit) break;
  }

  return picked;
}

/**
 * Keep the first visible Spotlight positions during asynchronous inventory
 * reads. Resolve saved identities against the current catalog every time, so
 * an expired, removed, or source-changed listing is never kept as a card.
 * Passing no saved identities starts a new browse/filter selection.
 */
export function retainSpotlightSelection<T>(
  listings: readonly T[],
  savedKeys: readonly string[] | undefined,
  identity: (listing: T) => string,
  select: () => readonly T[],
  eligible: (listing: T) => boolean = () => true,
): { readonly keys: readonly string[]; readonly items: readonly T[] } {
  if (savedKeys !== undefined) {
    const current = new Map(listings.map((listing) => [identity(listing), listing] as const));
    return { keys: savedKeys, items: savedKeys.flatMap((key) => {
      const listing = current.get(key);
      return listing && eligible(listing) ? [listing] : [];
    }) };
  }
  const items = select();
  return { keys: items.map(identity), items };
}
