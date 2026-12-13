import { expect, test, type Page } from "@playwright/test";

const PAGE_SIZE = 24;
const listPath = (server: "alpha" | "beta") => `/tcs-fixture/${server}/tcs/v2/listings`;

function listings(server: "alpha" | "beta", count: number) {
  return Array.from({ length: count }, (_, index) => {
    const serial = String(index + 1).padStart(2, "0");
    return {
      id: `fixture/app-${serial}`,
      source: { git: `https://github.com/store-return-${server}/app-${serial}.git`, path: "." },
      kind: "worker",
      surface: "service",
      provider: "cloudflare",
      category: "tools",
      suggestedName: `Needle ${server} app ${serial}`,
      name: { ja: `Needle ${server} app ${serial}`, en: `Needle ${server} app ${serial}` },
      description: { ja: "fixture listing", en: "fixture listing" },
      badge: { ja: "Installable", en: "Installable" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
  });
}

async function storeFixture(page: Page, origin: string) {
  const rows = {
    alpha: listings("alpha", PAGE_SIZE * 2),
    beta: listings("beta", PAGE_SIZE * 2),
  };
  const listReads = new Map<string, number>();
  let detailReads = 0;
  let betaHasMore = true;
  await page.route("**/tcs-fixture/**", async (route) => {
    const url = new URL(route.request().url());
    const server: "alpha" | "beta" = url.pathname.includes("/alpha/") ? "alpha" : "beta";
    const prefix = `/tcs-fixture/${server}`;
    const json = (body: unknown) => route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify(body),
    });
    if (url.pathname === `${prefix}/tcs/v2/server-info`) {
      await json({
        spec: { version: "2.0", capabilities: ["sort.recommended"] },
        server: { name: `Fixture ${server}`, software: { name: "fixture", version: "1" }, baseUrl: `${origin}${prefix}` },
        listings: { count: PAGE_SIZE * 2 },
        categories: [],
      });
      return;
    }
    if (url.pathname === listPath(server)) {
      const key = server;
      listReads.set(key, (listReads.get(key) ?? 0) + 1);
      const pageTwo = url.searchParams.get("cursor") === "page-two";
      const hasMore = server === "beta" ? betaHasMore : true;
      await json({
        items: pageTwo ? rows[server].slice(PAGE_SIZE) : rows[server].slice(0, PAGE_SIZE),
        ...(!pageTwo && hasMore ? { nextCursor: "page-two" } : {}),
      });
      return;
    }
    if (/\/tcs\/v2\/listings\/fixture\/app-\d+$/u.test(url.pathname)) {
      detailReads++;
      const slug = url.pathname.split("/").at(-1);
      await json(rows[server].find((row) => slug && row.id.endsWith(slug)) ?? null);
      return;
    }
    if (url.pathname.endsWith("/events")) {
      await route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
      return;
    }
    await route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
  });
  return {
    listReads,
    detailReads: () => detailReads,
    unpublishLast() {
      rows.alpha.pop();
    },
    removeAlpha() {
      betaHasMore = false;
    },
  };
}

async function openSecondPage(page: Page, origin: string) {
  const fixture = await storeFixture(page, origin);
  await page.addInitScript((store) => {
    localStorage.setItem("tg_lang", "en");
    localStorage.setItem("tcs.stores", JSON.stringify([store]));
  }, origin + "/tcs-fixture/alpha");
  await page.setViewportSize({ width: 390, height: 844 });
  const start = Date.now();
  await page.clock.setFixedTime(start);
  await page.goto("/new", { waitUntil: "domcontentloaded" });
  const search = page.getByRole("searchbox", { name: "Search apps…" });
  await search.fill("Needle");
  const more = page.getByRole("button", { name: "Load more" });
  await more.click();
  const target = page.getByRole("button", { name: "Needle alpha app 48", exact: true });
  await target.click();
  await expect.poll(fixture.detailReads).toBe(1);
  await page.clock.setFixedTime(start + 70_000);
  return { fixture, start, search, more, target };
}

export function registerStoreReturnCases(mode: string): void {
  test.describe("Store search return", () => {
    test.skip(mode !== "portable", "synthetic Store fixtures; no live Store reads");

    test("large text leaves a readable Store title and a distinct install target", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin);
      await page.addInitScript((store) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
      }, `${origin}/tcs-fixture/alpha`);
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto("/new");
      const title = page.getByRole("button", { name: "Needle alpha app 01", exact: true });
      await expect(title).toBeVisible();
      await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      const card = page.locator(".tcs-card").filter({ has: title });
      const action = card.locator(".tcs-card-actions .tcs-btn");
      await expect(action).toBeVisible();
      expect(await card.evaluate(block => {
        const text = block.querySelector(".tcs-card-main")!.getBoundingClientRect();
        const action = block.querySelector(".tcs-card-actions")!.getBoundingClientRect();
        return text.width >= block.clientWidth / 2 && action.top >= text.bottom && action.right <= innerWidth;
      })).toBe(true);
      await action.click({ trial: true });
      await title.click();
      await expect(page.getByRole("heading", { name: "Needle alpha app 01", level: 1 })).toBeVisible();
      await expect.poll(fixture.detailReads).toBe(1);
    });

    test("back restores the filtered card and scroll without rereading the catalogue", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin);
      await page.addInitScript(({ alpha, beta }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([alpha, beta]));
      }, { alpha: `${origin}/tcs-fixture/alpha`, beta: `${origin}/tcs-fixture/beta` });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/new", { waitUntil: "domcontentloaded" });

      const search = page.getByRole("searchbox", { name: "Search apps…" });
      await expect(search).toBeVisible();
      await expect(page.getByRole("button", { name: "Needle alpha app 01", exact: true })).toBeVisible();
      expect(await page.locator("html").evaluate((node) => getComputedStyle(node).scrollBehavior)).not.toBe("smooth");
      await search.fill("Needle");
      await page.getByRole("button", { name: "Display options" }).click();
      await page.locator('select[name="storeSource"]').selectOption(`${origin}/tcs-fixture/alpha`);
      await expect(page.locator("[data-tcs-listing-id]")).toHaveCount(PAGE_SIZE);
      await page.getByRole("button", { name: "Load more" }).click();

      const target = page.getByRole("button", { name: "Needle alpha app 48", exact: true });
      await expect(target).toBeVisible();
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await target.scrollIntoViewIfNeeded();
      const before = await target.evaluate((node) => node.getBoundingClientRect().top);
      await target.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/new\?/u);
      await expect(page.getByRole("heading", { name: "Needle alpha app 48", exact: true })).toBeVisible();
      // The pending page already shows the selected name. Wait for the
      // detail read before leaving on each completed round trip.
      await expect.poll(fixture.detailReads).toBe(1);
      const readsAtDetail = Object.fromEntries(fixture.listReads);

      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(/\/new$/u);
      await expect(search).toHaveValue("Needle");
      await expect(page.locator('select[name="storeSource"]')).toHaveValue(`${origin}/tcs-fixture/alpha`);
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
      const after = await target.evaluate((node) => node.getBoundingClientRect().top);
      expect(Math.abs(after - before)).toBeLessThan(120);
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(target).toBeInViewport();
      expect(Object.fromEntries(fixture.listReads)).toEqual(readsAtDetail);

      // A second trip consumes the return marker once and still reuses the list.
      await target.click();
      await expect(page).toHaveURL(/\/new\?/u);
      await expect(page.getByRole("heading", { name: "Needle alpha app 48", exact: true })).toBeVisible();
      await expect.poll(fixture.detailReads).toBe(2);
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
      expect(Object.fromEntries(fixture.listReads)).toEqual(readsAtDetail);

      // Rotate while details are open; focus restoration keeps the card fully
      // visible in the shorter viewport instead of replaying its old pixel top.
      await target.click();
      await expect(page).toHaveURL(/\/new\?/u);
      await expect(page.getByRole("heading", { name: "Needle alpha app 48", exact: true })).toBeVisible();
      await expect.poll(fixture.detailReads).toBe(3);
      await page.setViewportSize({ width: 844, height: 390 });
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(target).toBeFocused();
      const rotated = await target.evaluate((node) => {
        const rect = node.closest("[data-tcs-listing-id]")!.getBoundingClientRect();
        return {
          top: rect.top,
          bottom: rect.bottom,
          header: document.querySelector(".topbar")!.getBoundingClientRect().bottom,
          tabs: document.querySelector(".mobile-tabs")!.getBoundingClientRect().top,
        };
      });
      expect(rotated.top).toBeGreaterThanOrEqual(rotated.header);
      expect(rotated.bottom).toBeLessThanOrEqual(rotated.tabs);
      expect(fixture.detailReads()).toBe(3);
    });

    test("an expired catalogue restores the second page with fresh listings only", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const { fixture, start, search, target } = await openSecondPage(page, origin);
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
      await expect(search).toHaveValue("Needle");
      expect(fixture.listReads.get("alpha")).toBe(4);

      await target.click();
      await expect.poll(fixture.detailReads).toBe(2);
      fixture.unpublishLast();
      await page.clock.setFixedTime(start + 140_000);
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(search).toBeFocused();
      await expect(target).toHaveCount(0);
      await expect(page.locator("[data-tcs-listing-id]")).toHaveCount(2 * PAGE_SIZE - 1);
      expect(fixture.listReads.get("alpha")).toBe(6);
    });

    test("a failed second page keeps the fresh first page and its manual continuation", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const { fixture, search, more, target } = await openSecondPage(page, origin);
      const second = (url: URL) => url.pathname === listPath("alpha") && url.searchParams.has("cursor");
      let failed = 0;
      await page.route(second, (route) => {
        failed++;
        return route.fulfill({ status: 503, json: { error: "fixture_maintenance" } });
      }, { times: 1 });
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(search).toBeFocused();
      expect(failed).toBe(1);
      await expect(page.locator("[data-tcs-listing-id]")).toHaveCount(PAGE_SIZE);
      await more.click();
      await expect(target).toBeVisible();
      expect(fixture.listReads.get("alpha")).toBe(4);
    });

    test("new input wins over a late second page on Back", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const { search, more, target } = await openSecondPage(page, origin);
      const requested = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route(url => url.pathname === listPath("alpha") && url.searchParams.has("cursor"), async (route) => {
        requested.resolve();
        await release.promise;
        await route.fallback();
      }, { times: 1 });
      try {
        await page.goBack({ waitUntil: "domcontentloaded" });
        await requested.promise;
        await search.click();
        await search.fill("alpha app 01");
        release.resolve();
        await expect(more).toBeEnabled();
        await expect(search).toBeFocused();
        await expect(search).toHaveValue("alpha app 01");
        await search.fill("Needle");
        await expect(target).toHaveCount(0);
        await expect(page.locator("[data-tcs-listing-id]")).toHaveCount(PAGE_SIZE);
      } finally {
        release.resolve();
      }
    });

    test("a removed listing returns focus to the visible search field", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin);
      await page.addInitScript(({ alpha, beta }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([alpha, beta]));
      }, { alpha: `${origin}/tcs-fixture/alpha`, beta: `${origin}/tcs-fixture/beta` });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/new", { waitUntil: "domcontentloaded" });

      const search = page.getByRole("searchbox", { name: "Search apps…" });
      await expect(search).toBeVisible();
      await search.fill("Needle");
      await page.getByRole("button", { name: "Display options" }).click();
      await page.locator('select[name="storeSource"]').selectOption(`${origin}/tcs-fixture/alpha`);
      await page.getByRole("button", { name: "Load more" }).click();
      const target = page.getByRole("button", { name: "Needle alpha app 48", exact: true });
      await expect(target).toBeVisible();
      await target.scrollIntoViewIfNeeded();
      await target.click();
      await expect(page).toHaveURL(/\/new\?/u);
      await expect(page.getByRole("heading", { name: "Needle alpha app 48", exact: true })).toBeVisible();
      await expect.poll(fixture.detailReads).toBe(1);
      fixture.removeAlpha();
      await page.evaluate(({ beta }) => localStorage.setItem("tcs.stores", JSON.stringify([beta])), {
        beta: `${origin}/tcs-fixture/beta`,
      });

      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(search).toHaveValue("Needle");
      await expect(target).toHaveCount(0);
      await expect(search).toBeFocused();
      const rect = await search.evaluate((node) => node.getBoundingClientRect());
      const viewportHeight = await page.evaluate(() => window.innerHeight);
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.bottom).toBeLessThanOrEqual(viewportHeight);
      expect(fixture.detailReads()).toBe(1);
    });
  });
}
