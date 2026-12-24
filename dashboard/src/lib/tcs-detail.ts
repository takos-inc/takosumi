/**
 * Detail-only Takosumi Capsule Store (TCS) read helpers: single-listing fetch,
 * paginated reviews, and public store page links. Split from `tcs-client.ts` so
 * the cold Store browse surface only bundles paginated listing discovery.
 */

import type {
  TcsGalleryItem,
  TcsListing,
  TcsListingEvent,
  TcsListingSource,
  TcsLocalizedText,
  TcsPageQuery,
  TcsRating,
  TcsReview,
  TcsReviewsPage,
} from "./tcs-client.ts";
import { tcsListingPath } from "./tcs-listing-identity.ts";
import { parseTcsListingSource } from "./tcs-listing-source";

function joinBase(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

function readOptions(signal?: AbortSignal): RequestInit {
  return {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    headers: { accept: "application/json" },
    signal,
  };
}

async function fetchTcsRead(
  base: string,
  v2Path: string,
  options: RequestInit,
  v1Path = v2Path.replace("/tcs/v2/", "/tcs/v1/"),
): Promise<Response> {
  const primary = await fetch(joinBase(base, v2Path), options);
  if (primary.status !== 404) return primary;
  return fetch(joinBase(base, v1Path), options);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function localized(value: unknown): TcsLocalizedText | undefined {
  if (!isRecord(value)) return undefined;
  const ja = text(value.ja) ?? "";
  const en = text(value.en) ?? "";
  return ja || en ? { ja, en } : undefined;
}

function safePresentationHttpsUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" &&
      url.hostname &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function safeStoreUrl(raw: string, base?: string): URL | undefined {
  try {
    const url = new URL(raw, base);
    const isLocal = url.protocol === "http:" &&
      /^(localhost|127\.0\.0\.1|\[::1\])$/u.test(url.hostname);
    if ((!isLocal && url.protocol !== "https:") || !url.hostname ||
      url.username || url.password || url.search || url.hash
    ) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function sanitizeRating(value: unknown): TcsRating | undefined {
  if (!isRecord(value)) return undefined;
  const { average, count } = value;
  return typeof average === "number" && Number.isFinite(average) &&
      typeof count === "number" && Number.isSafeInteger(count) &&
      ((count === 0 && average === 0) || (count > 0 && average >= 1 && average <= 5))
    ? { average, count }
    : undefined;
}

function sanitizeGallery(value: unknown, base: string): TcsGalleryItem[] {
  const store = safeStoreUrl(base);
  if (!Array.isArray(value) || !store) return [];
  return value.slice(0, 9).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const { kind, width, height } = entry;
    const raw = text(entry.url);
    const url = raw ? safeStoreUrl(raw, `${store.href.replace(/\/+$/u, "")}/`) : undefined;
    if (!url || url.origin !== store.origin || kind !== "image" ||
      typeof width !== "number" || !Number.isSafeInteger(width) || width <= 0 || width > 12000 ||
      typeof height !== "number" || !Number.isSafeInteger(height) || height <= 0 || height > 12000
    ) return [];
    const alt = localized(entry.alt);
    return [{ kind, url: url.href, width, height, ...(alt ? { alt } : {}) }];
  });
}

function sanitizeSource(value: unknown): TcsListingSource {
  const source = parseTcsListingSource(value);
  if (!source) {
    throw new Error(
      "listing source must be the canonical TCS v2 { git, path? } source",
    );
  }
  return {
    url: source.git,
    ...(source.path ? { path: source.path } : {}),
  };
}

function sanitizeTcsListing(listing: unknown, base: string): TcsListing {
  const unsafe = listing as Record<string, unknown>;
  const {
    inputs: _inputs,
    installExperience: _installExperience,
    outputAllowlist: _outputAllowlist,
    primaryServer: _primaryServer,
    primaryDefault: _primaryDefault,
    seenOn: _seenOn,
    alternateListings: _alternateListings,
    serverRank: _serverRank,
    serverRecommended: _serverRecommended,
    iconUrl: unsafeIconUrl,
    gallery: unsafeGallery,
    rating: unsafeRating,
    releaseNotes: unsafeReleaseNotes,
    ...rest
  } = unsafe;
  const iconUrl = safePresentationHttpsUrl(unsafeIconUrl);
  const rating = sanitizeRating(unsafeRating);
  const gallery = base ? sanitizeGallery(unsafeGallery, base) : [];
  const releaseNotes = localized(unsafeReleaseNotes);
  return {
    ...rest,
    name: localized(unsafe.name) ?? { ja: text(unsafe.id) ?? "", en: text(unsafe.id) ?? "" },
    description: localized(unsafe.description) ?? { ja: "", en: "" },
    source: sanitizeSource(unsafe.source),
    ...(iconUrl ? { iconUrl } : {}),
    ...(rating ? { rating } : {}),
    ...(gallery.length > 0 ? { gallery } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
  } as TcsListing;
}

function cursorField(body: Record<string, unknown>): { nextCursor?: string } {
  return typeof body.nextCursor === "string" && body.nextCursor.length > 0
    ? { nextCursor: body.nextCursor }
    : {};
}

function sanitizeTcsReview(value: unknown): TcsReview | undefined {
  if (!isRecord(value)) return undefined;
  const { stars } = value;
  const id = text(value.id);
  const author = text(value.author);
  const createdAt = text(value.createdAt);
  const updatedAt = text(value.updatedAt);
  const message = text(value.text);
  if (!id || !author || !createdAt || !updatedAt ||
    typeof stars !== "number" || !Number.isInteger(stars) || stars < 1 || stars > 5
  ) return undefined;
  return { id, author, createdAt, updatedAt, stars, ...(message ? { text: message } : {}) };
}

export async function fetchTcsListing(
  base: string,
  id: string,
  signal?: AbortSignal,
): Promise<TcsListing | null> {
  const segments = id.split("/");
  const scope = segments[0]?.trim();
  const slug = segments[1]?.trim();
  if (segments.length !== 2 || !scope || !slug) {
    throw new Error("listing id must be a non-empty scope/slug pair");
  }
  const res = await fetchTcsRead(
    base,
    `/tcs/v2/listings/${encodeURIComponent(scope)}/${encodeURIComponent(slug)}`,
    readOptions(signal),
    `/tcs/v1/listings/${encodeURIComponent(id)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`listing ${res.status}`);
  const body: unknown = await res.json();
  return sanitizeTcsListing(body, base);
}

export async function fetchTcsReviewsPage(
  base: string,
  id: string,
  query: Pick<TcsPageQuery, "cursor" | "signal"> = {},
): Promise<TcsReviewsPage | null> {
  const path = tcsListingPath(id);
  if (!path) throw new Error("listing id must be a non-empty scope/slug pair");
  const params = query.cursor ? `?${new URLSearchParams({ cursor: query.cursor })}` : "";
  const res = await fetch(
    joinBase(base, `/tcs/v2/listings${path}/reviews${params}`),
    readOptions(query.signal),
  );
  if (res.status === 404 || res.status === 501) return null;
  if (!res.ok) throw new Error(`reviews ${res.status}`);
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body.items)) throw new Error("invalid reviews page");
  return {
    items: body.items.flatMap((item) => {
      const review = sanitizeTcsReview(item);
      return review ? [review] : [];
    }),
    ...cursorField(body),
  };
}

/** A public listing page link never carries dashboard state or authentication. */
export function tcsListingPageHref(
  base: string,
  id: string,
  section?: "reviews" | "save",
): string | undefined {
  const path = tcsListingPath(id);
  if (!path) return undefined;
  const url = safeStoreUrl(base);
  if (!url) return undefined;
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}${path}`;
  if (section) url.hash = section;
  return url.href;
}

/**
 * Best-effort, privacy-preserving Store engagement telemetry. Never carries
 * credentials or referrer, never rejects, and never blocks browsing or install.
 */
export function recordTcsListingEvent(
  base: string | undefined,
  scope: string,
  slug: string,
  event: TcsListingEvent,
): void {
  if (!base) return;
  const store = safeStoreUrl(base);
  const path = tcsListingPath(`${scope}/${slug}`);
  if (!store || !path) return;
  if (event !== "view" && event !== "install_start") return;
  try {
    void fetch(joinBase(store.href, `/tcs/v2/listings${path}/events`), {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event }),
    }).catch(() => {});
  } catch {
    // Ignore synchronous runtime/network errors in restricted environments.
  }
}
