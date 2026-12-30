import { describe, expect, test } from "bun:test";
import {
  rankStoreListings,
  rankStoreMatches,
  retainSpotlightSelection,
  scoreStoreListing,
  selectAlgorithmicSpotlight,
  type RankableStoreListing,
} from "../../../../../dashboard/src/views/store/store-ranking.ts";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");

function makeListing(
  id: string,
  overrides: Partial<RankableStoreListing> = {},
): RankableStoreListing {
  return {
    id,
    source: { url: `https://github.com/example/${id.replace("/", "-")}` },
    category: "productivity",
    suggestedName: id.split("/")[1] ?? id,
    name: { ja: id, en: id },
    description: {
      ja: "テスト用の実用的なアプリ説明テキストです。",
      en: "Practical description text for a test application.",
    },
    badge: { ja: "アプリ", en: "App" },
    iconUrl: `https://assets.example.test/${id}.png`,
    publisher: { handle: "takos", displayName: "Takos" },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("store algorithmic ranking and spotlight", () => {
  test("the first visible spotlight keeps card positions when installed status arrives", () => {
    const catalog = Array.from({ length: 6 }, (_, index) => makeListing(`app/${index}`, {
      category: `category-${index}`,
      serverRank: index,
      serverRecommended: true,
    }));
    let installed = new Set<string>();
    const choose = () => selectAlgorithmicSpotlight(catalog, {
      locale: "ja", nowMs: NOW, useServerOrder: true,
      isInstalled: (listing) => installed.has(listing.id),
    });
    const identity = (listing: RankableStoreListing) => `${listing.id}:${listing.source.url}`;
    const first = retainSpotlightSelection(catalog, undefined, identity, choose);
    expect(first.items.map((item) => item.id)).toEqual(["app/0", "app/1"]);
    installed = new Set(["app/0"]);
    expect(choose().map((item) => item.id)).toEqual(["app/1", "app/2"]);
    const settled = retainSpotlightSelection(catalog, first.keys, identity, choose);
    expect(settled.items.map((item) => item.id)).toEqual(["app/0", "app/1"]);
    // The card uses current metadata and installed status may change separately.
    const updated = catalog.map((item) => item.id === "app/0"
      ? { ...item, name: { ja: "更新された名前", en: "Updated name" } } : item);
    expect(retainSpotlightSelection(updated, first.keys, identity, choose).items[0]?.name.ja).toBe("更新された名前");
    // An expired/mismatched source or a now-in-development listing is never kept.
    const changed = catalog.map((item) => item.id === "app/0"
      ? { ...item, source: { url: "https://github.com/example/replaced" } }
      : item.id === "app/1" ? { ...item, badges: ["in_development"] } : item);
    expect(retainSpotlightSelection(changed, first.keys, identity, choose,
      (item) => item.badges?.includes("in_development") !== true).items).toEqual([]);
    // Search/filter/sort starts a new placement using the latest inventory.
    expect(retainSpotlightSelection(catalog, undefined, identity, choose).items.map((item) => item.id))
      .toEqual(["app/1", "app/2"]);
    // Even no Spotlight at first paint is a stable placement until the user changes the view.
    expect(retainSpotlightSelection(catalog, [], identity, choose).items).toEqual([]);
  });

  test("blends server recommended rank with real badges, recency, and completeness", () => {
    const serverTop = makeListing("app/server-top", {
      serverRank: 0,
      serverRecommended: true,
      updatedAt: "2026-12-08T00:00:00.000Z",
    });
    const serverLowerFeatured = makeListing("app/featured-mid", {
      serverRank: 4,
      serverRecommended: true,
      badges: ["featured"],
      updatedAt: "2026-12-08T00:00:00.000Z",
    });
    const staleMinimal = makeListing("app/stale-minimal", {
      serverRank: 10,
      serverRecommended: true,
      iconUrl: undefined,
      description: { ja: "", en: "" },
      publisher: undefined,
      category: undefined,
      updatedAt: "2025-01-01T00:00:00.000Z",
    });
    const inDev = makeListing("app/preview", {
      serverRank: 0,
      serverRecommended: true,
      badges: ["featured", "in_development"],
      updatedAt: "2026-12-10T00:00:00.000Z",
    });

    const ranked = rankStoreListings(
      [staleMinimal, inDev, serverTop, serverLowerFeatured],
      { locale: "ja", nowMs: NOW, useServerOrder: true },
    );
    expect(ranked.map((item) => item.id)).toEqual([
      "app/featured-mid",
      "app/server-top",
      "app/stale-minimal",
      "app/preview",
    ]);
    // Organically #1 server-recommended app beats a far-down featured listing.
    const distantFeatured = makeListing("app/distant-featured", {
      serverRank: 12,
      serverRecommended: true,
      badges: ["featured"],
      updatedAt: "2026-12-08T00:00:00.000Z",
    });
    expect(
      scoreStoreListing(serverTop, { locale: "ja", nowMs: NOW, useServerOrder: true }),
    ).toBeGreaterThan(
      scoreStoreListing(distantFeatured, { locale: "ja", nowMs: NOW, useServerOrder: true }),
    );
  });

  test("ignores server index when serverRecommended is false (fallback to updated)", () => {
    const olderFallbackFirst = makeListing("app/fallback-first", {
      serverRank: 0,
      serverRecommended: false,
      iconUrl: undefined,
      description: { ja: "短い", en: "Short" },
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    const richerFallbackLater = makeListing("app/rich-later", {
      serverRank: 9,
      serverRecommended: false,
      badges: ["verified"],
      gallery: [{ kind: "image", url: "https://store.example.test/s.png", width: 800, height: 600 }],
      updatedAt: "2026-12-09T00:00:00.000Z",
    });

    const ranked = rankStoreListings(
      [olderFallbackFirst, richerFallbackLater],
      { locale: "ja", nowMs: NOW, useServerOrder: true },
    );
    expect(ranked.map((item) => item.id)).toEqual([
      "app/rich-later",
      "app/fallback-first",
    ]);
  });

  test("rewards real non-zero ratings via Bayesian dampening and never invents score for zero ratings", () => {
    const unrated = makeListing("app/unrated");
    const zeroRated = makeListing("app/zero-rated", { rating: { average: 0, count: 0 } });
    const wellRated = makeListing("app/well-rated", { rating: { average: 4.8, count: 12 } });

    const baseOpts = { locale: "ja" as const, nowMs: NOW, useServerOrder: false };
    expect(scoreStoreListing(zeroRated, baseOpts)).toBe(scoreStoreListing(unrated, baseOpts));
    expect(scoreStoreListing(wellRated, baseOpts)).toBeGreaterThan(scoreStoreListing(unrated, baseOpts));
  });

  test("ranks identically regardless of input order when server order is not used", () => {
    const a = makeListing("app/alpha", { updatedAt: "2026-12-09T00:00:00.000Z" });
    const b = makeListing("app/beta", { updatedAt: "2026-11-01T00:00:00.000Z", badges: ["official"] });
    const c = makeListing("app/gamma", { updatedAt: "2026-12-09T00:00:00.000Z" });

    const first = rankStoreListings([c, b, a], { locale: "en", nowMs: NOW, useServerOrder: false });
    const second = rankStoreListings([a, c, b], { locale: "en", nowMs: NOW, useServerOrder: false });
    expect(first.map((item) => item.id)).toEqual(second.map((item) => item.id));
  });

  test("recommended search puts exact localized app names and canonical slugs before publisher matches", () => {
    const publisherMatch = makeListing("publisher/other", {
      publisher: { handle: "takos", displayName: "Takos" },
      updatedAt: "2026-12-10T11:59:00.000Z",
    });
    const prefixMatch = makeListing("publisher/takos-tools", {
      suggestedName: "takos-tools",
      name: { ja: "Takos Tools", en: "Takos Tools" },
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    const exactName = makeListing("publisher/exact-app", {
      suggestedName: "exact-app",
      name: { ja: "Ｔａｋｏｓ", en: "Takos" },
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
    const exactSlug = makeListing("publisher/takos", {
      suggestedName: "another-label",
      name: { ja: "別の表示名", en: "Another display name" },
    });
    const exactJapaneseName = makeListing("publisher/jp-app", {
      suggestedName: "jp-app",
      name: { ja: "たこす", en: "Unrelated English name" },
    });
    const shortName = makeListing("publisher/t", {
      name: { ja: "た", en: "T" }, source: { url: "https://example.test", path: "deploy/takos" },
    });
    const catalog = [publisherMatch, shortName, prefixMatch, exactName, exactSlug, exactJapaneseName];
    const rank = (query: string) => rankStoreMatches(catalog, query).map((item) => item.id);
    expect(rankStoreMatches(catalog, "  ")).toBe(catalog);
    expect(rank("Takos")).toEqual([
      exactName.id, exactSlug.id, prefixMatch.id, publisherMatch.id, shortName.id, exactJapaneseName.id,
    ]);
    expect(rank("PUBLISHER/TAKOS")[0]).toBe(exactSlug.id);
    expect(rank(" Takos   tools ")[0]).toBe(prefixMatch.id);

    expect(rank("Takos").slice(0, 2).sort()).toEqual(["publisher/exact-app", "publisher/takos"]);
    expect(rank("ＴＡＫＯＳ").slice(0, 2).sort()).toEqual(["publisher/exact-app", "publisher/takos"]);
    expect(rank("Takos tools")[0]).toBe("publisher/takos-tools");
    expect(rank("tools")[0]).toBe("publisher/takos-tools");
    expect(rank("たこす")[0]).toBe("publisher/jp-app");
  });

  test("activates Spotlight only when at least 6 ready listings exist", () => {
    const fiveReady = Array.from({ length: 5 }, (_, i) =>
      makeListing(`app/ready-${i}`, { category: i % 2 === 0 ? "productivity" : "developer" }),
    );
    const onePreview = makeListing("app/in-dev", { badges: ["in_development", "featured"] });

    // 5 ready + 1 in_development = only 5 ready -> Spotlight stays inactive.
    expect(
      selectAlgorithmicSpotlight([...fiveReady, onePreview], {
        locale: "ja",
        nowMs: NOW,
        useServerOrder: true,
        isInstalled: () => false,
      }),
    ).toEqual([]);

    // 6 ready -> Spotlight activates and picks 2 distinct categories.
    const sixth = makeListing("app/ready-5", { category: "social", badges: ["featured"] });
    const spotlight = selectAlgorithmicSpotlight([...fiveReady, sixth], {
      locale: "ja",
      nowMs: NOW,
      useServerOrder: true,
      isInstalled: () => false,
    });
    expect(spotlight).toHaveLength(2);
    expect(new Set(spotlight.map((item) => item.category)).size).toBe(2);
  });

  test("demotes installed apps out of Spotlight and enforces category diversity", () => {
    const catalog = [
      makeListing("app/installed-top", {
        category: "productivity",
        badges: ["featured", "official"],
        serverRank: 0,
        serverRecommended: true,
      }),
      makeListing("app/prod-1", {
        category: "productivity",
        badges: ["featured"],
        serverRank: 1,
        serverRecommended: true,
      }),
      makeListing("app/prod-2", {
        category: "productivity",
        badges: ["featured"],
        serverRank: 2,
        serverRecommended: true,
      }),
      makeListing("app/dev-1", {
        category: "developer",
        serverRank: 3,
        serverRecommended: true,
      }),
      makeListing("app/tools-1", {
        category: "tools",
        serverRank: 4,
        serverRecommended: true,
      }),
      makeListing("app/social-1", {
        category: "social",
        serverRank: 5,
        serverRecommended: true,
      }),
    ];

    const spotlight = selectAlgorithmicSpotlight(catalog, {
      locale: "ja",
      nowMs: NOW,
      useServerOrder: true,
      isInstalled: (listing) => listing.id === "app/installed-top",
    });

    // Installed #1 is demoted; #2 (`prod-1`) is picked first; #3 (`prod-2`) shares
    // `productivity`, so diversity selects `dev-1` (`developer`) for slot 2!
    expect(spotlight.map((item) => item.id)).toEqual(["app/prod-1", "app/dev-1"]);
    expect(spotlight.some((item) => item.id === "app/installed-top")).toBe(false);

    // Excluding spotlight items leaves strict deduplication across the catalog.
    const spotlightIds = new Set(spotlight.map((item) => item.id));
    const remaining = catalog.filter((item) => !spotlightIds.has(item.id));
    expect(remaining.length + spotlight.length).toBe(catalog.length);
    expect(remaining.some((item) => spotlightIds.has(item.id))).toBe(false);
  });

  test("returns empty Spotlight when all ready listings are already installed", () => {
    const catalog = Array.from({ length: 6 }, (_, i) =>
      makeListing(`app/installed-${i}`, { category: i % 2 === 0 ? "tools" : "developer" }),
    );
    expect(
      selectAlgorithmicSpotlight(catalog, {
        locale: "ja",
        nowMs: NOW,
        useServerOrder: true,
        isInstalled: () => true,
      }),
    ).toEqual([]);
  });

  test("falls back to same category in Spotlight only when all uninstalled ready apps share one category", () => {
    const catalog = Array.from({ length: 6 }, (_, i) =>
      makeListing(`app/same-${i}`, {
        category: "developer",
        serverRank: i,
        serverRecommended: true,
      }),
    );
    const spotlight = selectAlgorithmicSpotlight(catalog, {
      locale: "ja",
      nowMs: NOW,
      useServerOrder: true,
      isInstalled: () => false,
    });
    expect(spotlight.map((item) => item.id)).toEqual(["app/same-0", "app/same-1"]);
  });
});
