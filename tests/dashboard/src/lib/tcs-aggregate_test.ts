/**
 * Client-side TCS aggregation: merge across servers, de-dup by repository URL
 * with seenOn, isolate failures, filter loaded metadata locally, and paginate
 * per server. fetch is stubbed so these run without network.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  initTcsState,
  filterTcsItems,
  loadMoreTcs,
  retryFailedTcs,
  mergeTcsListingBatches,
  prefetchDefaultTcsPage,
  sortTcsItems,
  tcsListingForStore,
  tcsCatalogHealth,
  type AggregatedTcsListing,
} from "../../../../dashboard/src/lib/tcs-aggregate.ts";
import type { TcsListing } from "../../../../dashboard/src/lib/tcs-client.ts";
import type { TcsServer } from "../../../../dashboard/src/lib/tcs-servers.ts";

const text = (s: string) => ({ ja: s, en: s });
function L(
  id: string,
  source?: Partial<TcsListing["source"]>,
  updatedAt = "2026-01-01T00:00:00.000Z",
): TcsListing {
  return {
    id,
    source: {
      url: `https://github.com/o/${id}.git`,
      path: ".",
      ...source,
    },
    kind: "worker",
    surface: "service",
    provider: "cloudflare",
    category: "x",
    suggestedName: id,
    name: text(id),
    description: text(id),
    badge: text("b"),
    createdAt: updatedAt,
    updatedAt,
  };
}

function W(
  id: string,
  source?: Partial<TcsListing["source"]>,
  updatedAt = "2026-01-01T00:00:00.000Z",
): unknown {
  const local = L(id, source, updatedAt);
  return {
    ...local,
    source: { git: local.source.url, path: local.source.path },
  };
}

const SERVERS: TcsServer[] = [
  { base: "https://a.test", isDefault: true },
  { base: "https://b.test", isDefault: false },
];

type Handler = (url: URL) => Response;
const origFetch = globalThis.fetch;
function stub(handler: Handler): void {
  globalThis.fetch = ((input: RequestInfo | URL) =>
    Promise.resolve(handler(new URL(String(input))))) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = origFetch;
});
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
const SHARED = { url: "https://github.com/o/shared.git" };

describe("tcs aggregate", () => {
  test("reuses the public prefetch once for the matching default catalog page", async () => {
    const requests: { url: string; credentials?: RequestCredentials }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), credentials: init?.credentials });
      return json({ items: [W("welcome")], nextCursor: "second" });
    }) as typeof fetch;
    const [server] = SERVERS;
    prefetchDefaultTcsPage(server!.base);
    expect(requests).toEqual([
      { url: "https://a.test/tcs/v2/listings?sort=recommended&limit=24", credentials: "omit" },
    ]);
    const initial = initTcsState([server!], { sort: "recommended", locale: "ja" });
    const first = await loadMoreTcs(initial);
    expect(first.items.map((item) => item.id)).toEqual(["welcome"]);
    expect(first.items[0]?.serverRank).toBe(0);
    expect(first.items[0]?.serverRecommended).toBe(true);
    expect(requests).toHaveLength(1);
    await loadMoreTcs(first);
    expect(requests.at(-1)?.url).toEndWith("&cursor=second");
    await loadMoreTcs(initial);
    expect(requests).toHaveLength(3);
  });

  test("tries the normal catalog read when speculative prefetch fails", async () => {
    let calls = 0;
    stub(() => ++calls === 1 ? json({}, 503) : json({ items: [W("recovered")] }));
    const [server] = SERVERS;
    prefetchDefaultTcsPage(server!.base);
    const result = await loadMoreTcs(initTcsState([server!], { sort: "recommended", locale: "ja" }));
    expect(result.items.map((item) => item.id)).toEqual(["recovered"]);
    expect(calls).toBe(2);
  });

  test("a stalled catalog prefetch reaches Retry once and a manual retry uses a fresh request", async () => {
    jest.useFakeTimers();
    try {
      let requests = 0;
      globalThis.fetch = ((_: RequestInfo | URL, init?: RequestInit) => {
        if (++requests > 1) return Promise.resolve(json({ items: [W("recovered")] }));
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new Error("unavailable")), { once: true });
        });
      }) as typeof fetch;
      const server = SERVERS[0]!;
      const initial = initTcsState([server], { sort: "recommended", locale: "ja" });
      prefetchDefaultTcsPage(server.base);
      jest.advanceTimersByTime(500);
      const loading = loadMoreTcs(initial);
      jest.advanceTimersByTime(7_500);
      const result = await loading;
      expect(requests).toBe(1);
      expect(result.loading).toBe(false);
      expect(result.status[0]?.ok).toBe(false);
      const retry = await loadMoreTcs(initial);
      expect(requests).toBe(2);
      expect(retry.items.map((item) => item.id)).toEqual(["recovered"]);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a shorter catalog deadline covers both a speculative read and its fallback", async () => {
    jest.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      let failEarly!: () => void;
      let onFallback!: () => void;
      const fallbackStarted = new Promise<void>((resolve) => { onFallback = resolve; });
      globalThis.fetch = ((_: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init!.signal!);
        return new Promise<Response>((resolve, reject) => {
          if (signals.length === 1) failEarly = () => resolve(json({}, 503));
          else onFallback();
          init!.signal!.addEventListener("abort", () => reject(new Error("unavailable")), { once: true });
        });
      }) as typeof fetch;
      const server = SERVERS[0]!;
      prefetchDefaultTcsPage(server.base);
      const loading = loadMoreTcs(initTcsState([server], { sort: "recommended", locale: "ja" }), 80);
      jest.advanceTimersByTime(60);
      failEarly();
      await fallbackStarted;
      jest.advanceTimersByTime(19);
      expect(signals[1]?.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(signals[1]?.aborted).toBe(true);
      expect((await loading).status[0]?.ok).toBe(false);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("preserves server recommended rank across pages and remembers 400 fallback per server", async () => {
    const seenUrls: string[] = [];
    stub((url) => {
      seenUrls.push(`${url.host}${url.pathname}${url.search}`);
      const cursor = url.searchParams.get("cursor");
      if (url.host === "a.test") {
        // Modern server supporting sort=recommended: returns older item first!
        return cursor
          ? json({ items: [W("rec-3", undefined, "2026-03-01T00:00:00.000Z")] })
          : json({
            items: [
              W("rec-1", undefined, "2026-01-01T00:00:00.000Z"),
              W("rec-2", undefined, "2026-02-01T00:00:00.000Z"),
            ],
            nextCursor: "p2",
          });
      }
      // Older server rejecting sort=recommended with 400 -> falls back to updated and remembers on page 2.
      if (url.searchParams.get("sort") === "recommended") {
        return json({ error: "invalid_argument" }, 400);
      }
      return cursor
        ? json({ items: [W("legacy-2", undefined, "2026-01-05T00:00:00.000Z")] })
        : json({ items: [W("legacy-1", undefined, "2026-04-01T00:00:00.000Z")], nextCursor: "lp2" });
    });

    let state = await loadMoreTcs(initTcsState(SERVERS, { sort: "recommended", locale: "ja" }));
    expect(state.serverSortFallbacks?.["https://b.test"]).toBe("updated");
    expect(state.items.map((i) => [i.id, i.serverRank, i.serverRecommended])).toEqual([
      ["rec-1", 0, true],
      ["rec-2", 1, true],
      ["legacy-1", 0, false],
    ]);

    state = await loadMoreTcs(state);
    expect(state.done).toBe(true);
    expect(state.items.map((i) => [i.id, i.serverRank, i.serverRecommended])).toEqual([
      ["rec-1", 0, true],
      ["rec-2", 1, true],
      ["rec-3", 2, true],
      ["legacy-1", 0, false],
      ["legacy-2", 1, false],
    ]);
    // Page 2 for b.test went straight to sort=updated without retrying sort=recommended.
    expect(seenUrls.filter((u) => u.startsWith("b.test/"))).toEqual([
      "b.test/tcs/v2/listings?sort=recommended&limit=24",
      "b.test/tcs/v2/listings?sort=updated&limit=24",
      "b.test/tcs/v2/listings?sort=updated&limit=24&cursor=lp2",
    ]);
  });

  test("merges + de-dups shared Capsules with seenOn", async () => {
    stub((url) =>
      url.host === "a.test"
        ? json({ items: [W("x"), W("shared", SHARED)] })
        : json({ items: [W("y"), W("shared", SHARED)] }),
    );
    const s = await loadMoreTcs(
      initTcsState(SERVERS, { sort: "updated", locale: "en" }),
    );
    expect(s.items.map((i) => i.id).sort()).toEqual(["shared", "x", "y"]);
    expect(s.items.find((i) => i.id === "shared")!.seenOn.sort()).toEqual([
      "https://a.test",
      "https://b.test",
    ]);
    expect(s.done).toBe(true);
  });

  test("drops deprecated setup fields before exposing merged listings", () => {
    const merged = mergeTcsListingBatches(
      [],
      [
        {
          base: "https://store.takosumi.com",
          isDefault: true,
          items: [
            L("x", {
              url: "https://github.com/o/x.git",
              path: ".",
            }),
          ],
        },
      ],
    );

    expect(merged[0]?.inputs).toBeUndefined();
    expect(merged[0]?.installExperience).toBeUndefined();
    expect(merged[0]?.outputAllowlist).toBeUndefined();
  });

  test("prefers the default store when the same Git source appears on multiple stores", () => {
    const sharedSource = {
      url: "https://github.com/o/shared.git",
      path: "deploy/opentofu",
    };
    const merged = mergeTcsListingBatches(
      [],
      [
        {
          base: "https://app.takosumi.test",
          isDefault: false,
          items: [L("local", sharedSource, "2026-01-01T00:00:00.000Z")],
        },
        {
          base: "https://store.takosumi.com",
          isDefault: true,
          items: [L("external", sharedSource, "2026-02-01T00:00:00.000Z")],
        },
      ],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("external");
    expect(merged[0]?.primaryServer).toBe("https://store.takosumi.com");
    expect(merged[0]?.seenOn.sort()).toEqual([
      "https://app.takosumi.test",
      "https://store.takosumi.com",
    ]);
  });

  test("dedupes the same Store repository URL regardless of legacy listing path", () => {
    const merged = mergeTcsListingBatches(
      [],
      [
        {
          base: "https://a.test",
          isDefault: true,
          items: [
            L("root-empty", {
              url: "https://github.com/o/root.git",
              path: "modules/one",
            }),
          ],
        },
        {
          base: "https://b.test",
          isDefault: false,
          items: [
            L("root-dot", {
              url: "https://github.com/o/root.git",
              path: "modules/two",
            }),
          ],
        },
      ],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("root-empty");
    expect(merged[0]?.seenOn.sort()).toEqual([
      "https://a.test",
      "https://b.test",
    ]);
  });

  test("selects the source Store's own listing ID, module, and metadata through pagination", () => {
    const url = "https://github.com/o/shared.git";
    const first = "https://a.test";
    const second = "https://b.test";
    const combined = mergeTcsListingBatches([], [
      { base: first, isDefault: true, items: [L("a/app", { url, path: "deploy/a" })] },
      { base: second, isDefault: false, items: [L("b/app", { url, path: "deploy/b" })], rankOffset: 4 },
    ]);
    const [listing] = mergeTcsListingBatches(combined, [
      {
        base: second, isDefault: false, rankOffset: 9,
        items: [L("b/latest", { url, path: "deploy/b-next" }, "2026-02-01T00:00:00Z")],
      },
      {
        base: second, isDefault: false,
        items: [L("b/older", { url, path: "deploy/b-old" }, "2025-12-01T00:00:00Z")],
      },
    ]);

    expect(listing?.id).toBe("a/app");
    expect(tcsListingForStore(listing!, first)?.source.path).toBe("deploy/a");
    expect(tcsListingForStore(listing!, second)).toMatchObject({
      id: "b/latest", name: text("b/latest"), primaryServer: second,
      source: { url, path: "deploy/b-next" }, serverRank: 9,
    });
    expect(tcsListingForStore(listing!, "https://other.test")).toBeUndefined();
  });

  test("does not prefer a store listing just because it carries a ref hint", () => {
    const sharedSource = {
      url: "https://github.com/o/shared.git",
      path: "deploy/opentofu",
    };
    const merged = mergeTcsListingBatches(
      [],
      [
        {
          base: "https://store-default.test",
          isDefault: true,
          items: [
            L(
              "default",
              { ...sharedSource, ref: undefined },
              "2026-01-01T00:00:00.000Z",
            ),
          ],
        },
        {
          base: "https://store-pinned.test",
          isDefault: false,
          items: [
            L(
              "pinned",
              {
                ...sharedSource,
                ref: "v1.2.3",
              } as unknown as Partial<TcsListing["source"]>,
              "2026-02-01T00:00:00.000Z",
            ),
          ],
        },
      ],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("default");
    expect(merged[0]?.primaryServer).toBe("https://store-default.test");
    expect(merged[0]?.seenOn.sort()).toEqual([
      "https://store-default.test",
      "https://store-pinned.test",
    ]);
  });

  test("a failing server is isolated; others render", async () => {
    stub((url) => {
      if (url.host === "a.test") return json({ items: [W("x")] });
      throw new Error("down");
    });
    const s = await loadMoreTcs(
      initTcsState(SERVERS, { sort: "updated", locale: "en" }),
    );
    expect(s.items.map((i) => i.id)).toEqual(["x"]);
    expect(s.status.find((st) => st.base === "https://b.test")!.ok).toBe(false);
  });

  test("retries only a failed first page, including a second failure, then continues its cursor", async () => {
    const servers: TcsServer[] = [
      { base: "https://retry-a.test", isDefault: true },
      { base: "https://retry-b.test", isDefault: false },
    ];
    const requests: string[] = [];
    let firstA = 0;
    stub((url) => {
      const cursor = url.searchParams.get("cursor");
      requests.push(`${url.host}:${cursor ?? "first"}`);
      if (url.host === "retry-a.test") {
        if (cursor) return json({ items: [W("a2")] });
        return ++firstA < 3
          ? json({}, 503)
          : json({ items: [W("shared-a", SHARED), W("a1")], nextCursor: "A2" });
      }
      return cursor
        ? json({ items: [W("b2")] })
        : json({ items: [W("b1"), W("shared-b", SHARED)], nextCursor: "B2" });
    });

    let state = await loadMoreTcs(initTcsState(servers, { sort: "updated", locale: "en" }));
    expect(state.cursors[servers[0]!.base]).toBeNull();
    expect(Object.hasOwn(state.failedCursors ?? {}, servers[0]!.base)).toBe(true);
    expect(state.failedCursors?.[servers[0]!.base]).toBeUndefined();
    expect(state.cursors[servers[1]!.base]).toBe("B2");
    state = await loadMoreTcs(state);
    expect(requests).toEqual(["retry-a.test:first", "retry-b.test:first", "retry-b.test:B2"]);
    expect(state.done).toBe(true);

    state = await retryFailedTcs(state);
    expect(state.status[0]?.ok).toBe(false);
    expect(state.items.map((item) => item.id).sort()).toEqual(["b1", "b2", "shared-b"]);
    state = await retryFailedTcs(state);
    expect(state.status.every((status) => status.ok)).toBe(true);
    expect(state.cursors[servers[0]!.base]).toBe("A2");
    expect(state.done).toBe(false);
    const shared = state.items.find((item) => item.id === "shared-a");
    expect(shared?.primaryServer).toBe(servers[0]!.base);
    expect(shared?.seenOn.toSorted()).toEqual(servers.map((server) => server.base).toSorted());
    expect(shared?.serverRank).toBe(0);
    state = await loadMoreTcs(state);
    expect(state.done).toBe(true);
    expect(state.items.map((item) => item.id).sort()).toEqual(["a1", "a2", "b1", "b2", "shared-a"]);
    expect(requests).toEqual([
      "retry-a.test:first", "retry-b.test:first", "retry-b.test:B2",
      "retry-a.test:first", "retry-a.test:first", "retry-a.test:A2",
    ]);
    const settled = await retryFailedTcs(state);
    expect(settled).toBe(state);
    expect(requests).toHaveLength(6);
  });

  test("retries a failed later page at its cursor and keeps the legacy sort fallback", async () => {
    const servers: TcsServer[] = [
      { base: "https://later-a.test", isDefault: true },
      { base: "https://later-b.test", isDefault: false },
    ];
    const requests: string[] = [];
    let secondB = 0;
    stub((url) => {
      const sort = url.searchParams.get("sort");
      const cursor = url.searchParams.get("cursor");
      requests.push(`${url.host}:${sort}:${cursor ?? "first"}`);
      if (url.host === "later-a.test") {
        return cursor
          ? json({ items: [W("a2")] })
          : json({ items: [W("shared-a", SHARED)], nextCursor: "A2" });
      }
      if (sort === "recommended") return json({ error: "invalid_argument" }, 400);
      if (!cursor) return json({ items: [W("b1")], nextCursor: "B2" });
      return ++secondB === 1 ? json({}, 503) : json({ items: [W("shared-b", SHARED), W("b2")] });
    });

    let state = await loadMoreTcs(initTcsState(servers, { sort: "recommended", locale: "en" }));
    expect(state.serverSortFallbacks?.[servers[1]!.base]).toBe("updated");
    state = await loadMoreTcs(state);
    expect(state.cursors[servers[1]!.base]).toBeNull();
    expect(state.failedCursors?.[servers[1]!.base]).toBe("B2");
    expect(state.items.map((item) => item.id)).toEqual(["shared-a", "a2", "b1"]);
    state = await retryFailedTcs(state);
    expect(state.done).toBe(true);
    expect(state.status.every((status) => status.ok)).toBe(true);
    expect(state.serverSortFallbacks?.[servers[1]!.base]).toBe("updated");
    expect(state.items.find((item) => item.id === "b2")?.serverRank).toBe(2);
    expect(state.items.find((item) => item.id === "shared-a")?.seenOn).toEqual([servers[0]!.base, servers[1]!.base]);
    expect(requests).toEqual([
      "later-a.test:recommended:first", "later-b.test:recommended:first", "later-b.test:updated:first",
      "later-a.test:recommended:A2", "later-b.test:updated:B2", "later-b.test:updated:B2",
    ]);
  });

  test("searches loaded metadata locally without calling the reserved search route", async () => {
    const requests: string[] = [];
    stub((url) => {
      requests.push(`${url.pathname}${url.search}`);
      return json({ items: [W("takos"), W("yurucommu")] });
    });

    const s = await loadMoreTcs(
      initTcsState(SERVERS.slice(0, 1), {
        sort: "updated",
        locale: "en",
      }),
    );

    expect(requests).toEqual(["/tcs/v2/listings?sort=updated&limit=24"]);
    expect(filterTcsItems(s.items, "YURU").map((i) => i.id)).toEqual([
      "yurucommu",
    ]);
    expect(s.status[0]?.ok).toBe(true);
  });

  test("paginates per-server until cursors exhaust", async () => {
    stub((url) => {
      const cursor = url.searchParams.get("cursor");
      if (url.host === "a.test") {
        return cursor
          ? json({ items: [W("a2")] })
          : json({ items: [W("a1")], nextCursor: "A2" });
      }
      return json({ items: [W("b1")] });
    });
    let s = await loadMoreTcs(
      initTcsState(SERVERS, { sort: "updated", locale: "en" }),
    );
    expect(s.done).toBe(false);
    s = await loadMoreTcs(s);
    expect(s.done).toBe(true);
    expect(s.items.map((i) => i.id).sort()).toEqual(["a1", "a2", "b1"]);
  });

  test("searches localized JA/EN category and badge labels with NFKC memoization", () => {
    const items: TcsListing[] = [
      {
        ...L("chat"),
        category: "communication",
        badges: ["official"],
        name: { ja: "チャット", en: "Chat" },
        description: { ja: "チーム向け", en: "For teams" },
      },
      {
        ...L("notes"),
        category: "productivity",
        badges: [],
        name: { ja: "メモ", en: "Notes" },
        description: { ja: "軽量メモ", en: "Light notes" },
      },
      {
        ...L("foundation"),
        category: "building_block",
        badges: [],
        name: { ja: "土台", en: "Base" },
        description: { ja: "共通", en: "Shared" },
      },
    ];

    expect(filterTcsItems(items, "コミュニケーション").map((i) => i.id)).toEqual(["chat"]);
    expect(filterTcsItems(items, "Communication").map((i) => i.id)).toEqual(["chat"]);
    expect(filterTcsItems(items, "公式").map((i) => i.id)).toEqual(["chat"]);
    expect(filterTcsItems(items, "Official").map((i) => i.id)).toEqual(["chat"]);
    expect(filterTcsItems(items, "仕事・文書").map((i) => i.id)).toEqual(["notes"]);
    expect(filterTcsItems(items, "基盤").map((i) => i.id)).toEqual(["foundation"]);
    expect(filterTcsItems(items, "Building blocks").map((i) => i.id)).toEqual(["foundation"]);
    // Fullwidth NFKC query still matches cached haystack.
    expect(filterTcsItems(items, "ＣＨＡＴ 公式").map((i) => i.id)).toEqual(["chat"]);
  });

  test("sortTcsItems orders updated and created desc", () => {
    const items: AggregatedTcsListing[] = [
      {
        ...L("old", undefined, "2026-01-01T00:00:00.000Z"),
        seenOn: [],
        primaryServer: "",
        primaryDefault: false,
      },
      {
        ...L("new", undefined, "2026-02-01T00:00:00.000Z"),
        seenOn: [],
        primaryServer: "",
        primaryDefault: false,
      },
    ];
    expect(sortTcsItems(items, "updated", "en").map((i) => i.id)).toEqual([
      "new",
      "old",
    ]);
    const created = items.map((item, index) => ({
      ...item,
      createdAt:
        index === 0
          ? "2026-03-01T00:00:00.000Z"
          : "2026-02-01T00:00:00.000Z",
    }));
    expect(sortTcsItems(created, "created", "en").map((i) => i.id)).toEqual([
      "old",
      "new",
    ]);
  });
});

test("an offline extra store leaves the selected default complete and retries only the selected source", async () => {
  const third = { base: "https://c.test", isDefault: false };
  const seen: string[] = [];
  stub(url => {
    seen.push(url.origin);
    return url.origin === "https://a.test" ? json({ items: [W("available")] }) : json({}, 503);
  });
  const first = await loadMoreTcs(initTcsState([...SERVERS, third], { sort: "created", locale: "ja" }));
  expect(tcsCatalogHealth(first)).toMatchObject({ partial: true, availableDefault: "https://a.test" });
  expect(tcsCatalogHealth(first, "https://a.test")).toMatchObject({
    failed: [], partial: false, unavailable: false, complete: true,
  });
  expect(tcsCatalogHealth(first, third.base)).toMatchObject({ partial: false, unavailable: true });
  seen.length = 0;
  const next = await retryFailedTcs(first, 1000, undefined, third.base);
  expect(seen).toEqual([third.base]);
  expect(next.items.map(item => item.id)).toEqual(["available"]);
  expect(tcsCatalogHealth(next).failed.map(item => item.base)).toEqual(["https://b.test", third.base]);
});

test("an additional store's failed continuation remains retryable outside a healthy filter", async () => {
  stub(url => url.searchParams.has("cursor")
    ? json({}, 503)
    : json({ items: [W("page")], ...(url.origin === "https://b.test" ? { nextCursor: "page2" } : {}) }));
  const page = await loadMoreTcs(initTcsState(SERVERS, { sort: "updated", locale: "en" }));
  expect(tcsCatalogHealth(page, "https://a.test").complete).toBe(true);
  expect(tcsCatalogHealth(page, "https://b.test").complete).toBe(false);
  const more = await loadMoreTcs(page);
  expect(tcsCatalogHealth(more).failedPage).toBe(true);
  expect(tcsCatalogHealth(more, "https://a.test").failedPage).toBe(false);
  expect(tcsCatalogHealth(more, "https://b.test").failedPage).toBe(true);
});
