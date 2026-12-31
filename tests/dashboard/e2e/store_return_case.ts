import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { PORTABLE_SESSION_COOKIE, PORTABLE_SOURCE_COMMIT } from "./fixture-data.ts";

const PAGE_SIZE = 24;
const listPath = (server: "alpha" | "beta") => `/tcs-fixture/${server}/tcs/v2/listings`;

// Status reads target a remembered attempt, never the runner-preference GET.
const isInstallPlanStatusPath = (url: URL) =>
  /^\/api\/v1\/install-plans\/gip_[a-f0-9]{16}$/u.test(url.pathname);

function portableActivityKey(workspaceId = "ws_alpha") {
  return "takosumi.installActivity.v1." + createHash("sha256").update(JSON.stringify([
    "sub_portable_e2e", "sub_portable_e2e", workspaceId,
  ])).digest("hex");
}

// Count full responses for the active attempt before advancing the virtual
// clock. Entering the route handler alone can leave the previous GET in flight.
function completedPlanReads(page: Page, id: string) {
  let finished = 0;
  page.on("requestfinished", request => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/v1/install-plans/" + id) finished++;
  });
  return () => finished;
}

function installStatus(id: string, name: string, stage: "preparing" | "installing" | "complete") {
  const capsuleId = "cap_" + name.toLowerCase();
  const planRunId = "plan_" + name.toLowerCase();
  const now = new Date().toISOString();
  return {
    installPlan: {
      id, workspaceId: "ws_alpha", createdBy: "sub_portable_e2e", mode: "attempt", operation: "install",
      requestDigest: "sha256:own", source: { name, url: "https://example.test/" + name + ".git", ref: "main", path: "." },
      capsule: { name, environment: "production" }, options: {}, phase: "reviewable",
      capsuleId, planRunId, generation: 1, createdAt: now, updatedAt: now,
    },
    backgroundInstall: { stage, ...(stage === "preparing" ? {} : { applyRunId: "apply_" + name.toLowerCase() }) },
    nextAction: "review_run", userAction: { kind: "review_run", capsuleId, planRunId },
    links: { self: "/api/v1/install-plans/" + id },
  };
}

function catalogInstallStatus(id: string) {
  const status = installStatus(id, "Pending app", "preparing");
  return { ...status, installPlan: {
    ...status.installPlan,
    source: { ...status.installPlan.source, url: "https://github.com/store-return-alpha/app-01.git" },
  } };
}

function listings(server: "alpha" | "beta", count: number) {
  return Array.from({ length: count }, (_, index) => {
    const serial = String(index + 1).padStart(2, "0");
    return {
      id: `fixture/app-${serial}`,
      source: { git: `https://github.com/store-return-${server}/app-${serial}.git`, path: "." as string | undefined },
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

async function storeFixture(page: Page, origin: string, adjustRows?: (rows: {
  alpha: ReturnType<typeof listings>;
  beta: ReturnType<typeof listings>;
}) => void) {
  const rows = {
    alpha: listings("alpha", PAGE_SIZE * 2),
    beta: listings("beta", PAGE_SIZE * 2),
  };
  adjustRows?.(rows);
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

    async function verifiedAttemptThenStore(
      page: Page,
      baseURL: string | undefined,
      variant: "different" | "reload" | "unknown" | "same-repo-path" | "recent-404" | "pair",
      holdStatus?: Promise<void>,
    ) {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const id = "gip_0000000000000081";
      const unknownId = "gip_0000000000000082";
      await storeFixture(page, origin, rows => {
        // The catalog omits .git while the already verified Plan includes it.
        rows.alpha[0]!.source.git = "https://github.com/store-return-alpha/app-01";
        // Store aggregation keeps one card per repository even if several
        // paths are advertised. Exercise a different path on that very card.
        if (variant === "same-repo-path") rows.alpha[0]!.source.path = "deploy/other";
      });
      const writes: string[] = [];
      const posts: unknown[] = [];
      const resolutions: Array<{ method: string; url: string; body: unknown; cookie: string | null; contentType: string | null; client: string | null }> = [];
      const reads: string[] = [];
      let failKnown = false;
      const ids = variant === "pair" ? [id, unknownId] : [id];
      await page.addInitScript(({ key, ids, store }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        if (!localStorage.getItem(key)) localStorage.setItem(key,
          JSON.stringify(ids.map(attemptId => ({ attemptId, at: Date.now() - 1_000 }))));
      }, { key: portableActivityKey(), ids, store: `${origin}/tcs-fixture/alpha` });
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/v1/") && request.method() !== "GET") writes.push(`${request.method()} ${path}`);
      });
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        return route.fulfill({ json: projection === "installed"
          ? { projection: "installed", installedApps: [], complete: true }
          : { projection: "home", apps: [] } });
      });
      await page.route(isInstallPlanStatusPath, async route => {
        const attemptId = new URL(route.request().url()).pathname.split("/").at(-1)!;
        reads.push(attemptId);
        if (variant === "pair" && !failKnown && attemptId === unknownId) {
          const other = installStatus(unknownId, "Notes", "preparing");
          other.installPlan.source.url = "https://github.com/store-return-alpha/app-02";
          return route.fulfill({ json: other });
        }
        if (attemptId === id && (!failKnown || variant === "pair" && reads.filter(key => key === id).length === 3)) {
          return route.fulfill({ json: catalogInstallStatus(id) });
        }
        if (holdStatus && (variant !== "pair" || attemptId !== id)) await holdStatus;
        return variant === "recent-404"
          ? route.fulfill({ status: 404, json: { error: "not_found" } })
          : route.fulfill({ status: 503, json: { error: "temporary_failure" } });
      });
      await page.route(url => url.pathname === "/api/v1/install-plans", route => {
        if (route.request().method() !== "POST") return route.fallback();
        posts.push(route.request().postDataJSON());
        return route.fulfill({ status: 422, json: { error: { code: "fixture_stop", message: "No install was accepted." } } });
      });
      await page.route(url => url.pathname === "/api/v1/source-ref-resolutions", async route => {
        const request = route.request();
        resolutions.push({ method: request.method(), url: request.url(), body: request.postDataJSON(),
          cookie: await request.headerValue("cookie"), contentType: await request.headerValue("content-type"),
          client: await request.headerValue("takosumi-client") });
        return route.fallback();
      });
      // The Store checks only remembered, owner-scoped attempts. Home no
      // longer mounts receipt tiles or reads local install pointers.
      await page.goto("/new", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("searchbox", { name: "Search apps…" })).toBeVisible();
      await expect.poll(() => [...reads].sort()).toEqual(ids);
      await expect(page.getByTestId("home-install-activity")).toHaveCount(0);
      failKnown = true;
      await page.evaluate(() => { document.documentElement.dataset.sameInstallDocument = "yes"; });
      if (variant === "unknown") await page.evaluate(({ key, unknownId }) => {
        const entries = JSON.parse(localStorage.getItem(key) ?? "[]");
        localStorage.setItem(key, JSON.stringify([{ attemptId: unknownId, at: Date.now() }, ...entries]));
      }, { key: portableActivityKey(), unknownId });
      await page.locator('a.iv-git-link[href="/new?entry=git"]').click();
      await expect(page).toHaveURL(/\/new\?entry=git$/u);
      await page.getByRole("link", { name: "Back to Store" }).click();
      await expect(page).toHaveURL(/\/new$/u);
      if (variant === "reload") await page.reload({ waitUntil: "domcontentloaded" });
      else expect(await page.locator("html").getAttribute("data-same-install-document")).toBe("yes");
      expect(writes).toEqual([]);
      expect(posts).toEqual([]);
      expect(resolutions).toEqual([]);
      return { id, unknownId, reads, writes, posts, resolutions, origin };
    }

    function expectDifferentRepositoryInstall(result: Awaited<ReturnType<typeof verifiedAttemptThenStore>>) {
      const { writes, posts, resolutions, origin } = result;
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0]).toMatchObject({
        method: "POST", url: `${origin}/api/v1/source-ref-resolutions`,
        body: { url: "https://github.com/store-return-alpha/app-02" },
        contentType: "application/json", client: "takosumi-dashboard",
      });
      expect(resolutions[0]?.cookie).toContain(PORTABLE_SESSION_COOKIE);
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({
        mode: "attempt", source: { url: "https://github.com/store-return-alpha/app-02", ref: PORTABLE_SOURCE_COMMIT },
      });
      expect(writes).toEqual(["POST /api/v1/source-ref-resolutions", "POST /api/v1/install-plans"]);
    }

    test("a known attempt outage holds its own Store app but leaves another repository installable", async ({ page, baseURL }) => {
      const result = await verifiedAttemptThenStore(page, baseURL, "different");
      const { writes, posts } = result;
      const saved = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
      const other = page.locator('[data-tcs-listing-id="fixture/app-02"]').first();
      await expect(saved.getByTestId("store-check-install-status")).toBeVisible();
      await expect(other.locator(".tcs-card-open")).toHaveAccessibleName("Needle alpha app 02");
      await expect(other.locator(".tcs-card-actions button")).toHaveCount(0);
      await saved.getByTestId("store-check-install-status").click();
      await expect(page.getByTestId("install-activity-unavailable")).toBeVisible();
      expect(posts).toEqual([]);
      expect(writes).toEqual([]);
      await page.getByRole("link", { name: "Back to Store" }).click();
      await other.locator(".tcs-card-open").click();
      expect(posts).toEqual([]);
      expect(writes).toEqual([]);
      await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
      await expect.poll(() => posts.length).toBe(1);
      expectDifferentRepositoryInstall(result);
    });

    test("a slow known status does not delay a different Store repository", async ({ page, baseURL }) => {
      const hold = Promise.withResolvers<void>();
      try {
        const result = await verifiedAttemptThenStore(page, baseURL, "different", hold.promise);
        const { id, reads, writes, posts } = result;
        await expect.poll(() => reads).toEqual([id, id]);
        const first = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
        await expect(first.getByTestId("store-check-install-status")).toBeVisible();
        const next = page.locator('[data-tcs-listing-id="fixture/app-02"]').first();
        const detail = next.locator(".tcs-card-open");
        await expect(detail).toHaveAccessibleName("Needle alpha app 02");
        await expect(next.locator(".tcs-card-actions button")).toHaveCount(0);
        await detail.click();
        expect(posts).toEqual([]);
        expect(writes).toEqual([]);
        await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
        await expect.poll(() => posts.length).toBe(1);
        expectDifferentRepositoryInstall(result);
      } finally {
        hold.resolve();
      }
    });

    for (const pending of [true, false]) {
      test(`retrying one Store app neither waits for nor retries another ${pending ? "pending" : "failed"} lookup`, async ({ page, baseURL }) => {
        const other = Promise.withResolvers<void>();
        try {
          const { id, unknownId, reads, writes } = await verifiedAttemptThenStore(page, baseURL, "pair", pending ? other.promise : undefined);
          await expect.poll(() => reads.length).toBe(4);
          await page.locator('[data-tcs-listing-id="fixture/app-01"]').first().getByTestId("store-check-install-status").click();
          const retry = page.getByTestId("install-activity-unavailable").getByRole("button");
          await expect(retry).toBeEnabled();
          await retry.press("Enter");
          const saved = page.getByTestId("install-saved-activity").getByRole("link");
          await expect(saved).toBeFocused();
          await expect(saved).toHaveAttribute("href", new RegExp(`installPlan=${id}`, "u"));
          expect(reads.filter(key => key === unknownId)).toHaveLength(2);
          expect(writes).toEqual([]);
        } finally {
          other.resolve();
        }
      });
    }

    for (const variant of ["reload", "unknown", "same-repo-path", "recent-404"] as const) {
      test(`${variant} keeps an uncertain Store install on read-only status checking`, async ({ page, baseURL }) => {
        const { unknownId, reads, writes, posts } = await verifiedAttemptThenStore(page, baseURL, variant);
        const slug = variant === "same-repo-path" ? "app-01" : "app-02";
        const target = page.locator(`[data-tcs-listing-id="fixture/${slug}"]`).first();
        await expect(target.getByTestId("store-check-install-status")).toBeVisible();
        await target.getByTestId("store-check-install-status").click();
        await expect(page.getByTestId("install-activity-unavailable")).toBeVisible();
        expect(posts).toEqual([]);
        expect(writes).toEqual([]);
        if (variant === "unknown") expect(reads).toContain(unknownId);
      });
    }

    test("Store reader chunk 503 recovers without another install action", async ({ page, baseURL }) => {
      const id = "gip_0000000000000075";
      const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
      await storeFixture(page, origin);
      await page.addInitScript((store) => localStorage.setItem("tcs.stores", JSON.stringify([store])),
        `${origin}/tcs-fixture/alpha`);
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id });
      let chunkReads = 0;
      let planReads = 0;
      const writes: string[] = [];
      page.on("request", request => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.url());
      });
      await page.route(url => /^\/assets\/install-activity-reader-[\w-]+\.js$/u.test(url.pathname), route => {
        chunkReads++;
        return chunkReads === 1 ? route.fulfill({ status: 503, contentType: "text/javascript", body: "" }) : route.continue();
      });
      await page.route("**/api/v1/apps**", route => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        return route.fulfill({ json: projection === "installed"
          ? { projection: "installed", installedApps: [], complete: true }
          : { projection: "home", apps: [] } });
      });
      await page.route(isInstallPlanStatusPath, route => {
        planReads++;
        return route.fulfill({ json: catalogInstallStatus(id) });
      });
      await page.goto("/new", { waitUntil: "domcontentloaded" });
      await expect.poll(() => chunkReads).toBe(1);
      await expect.poll(() => chunkReads).toBe(2);
      await expect.poll(() => planReads).toBe(1);
      const card = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
      await expect(card.getByRole("link", { name: "Preparing: Needle alpha app 01" })).toBeVisible();
      expect(chunkReads).toBe(2);
      expect(planReads).toBe(1);
      expect(writes).toEqual([]);
    });

    for (const failure of ["reader chunk", "progress read", "account app lookup"] as const) {
      test(`${failure} unavailable blocks a second install and recovers by explicit retry`, async ({ page, baseURL }) => {
        const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
        await storeFixture(page, origin);
        const id = failure === "reader chunk" ? "gip_0000000000000076" : "gip_0000000000000077";
        const writes: string[] = [];
        let readerRequests = 0;
        let planRequests = 0;
        let recovered = failure === "reader chunk";
        const firstPlanStarted = Promise.withResolvers<void>();
        const releaseFirstPlan = Promise.withResolvers<void>();
        page.on("request", request => {
          if (new URL(request.url()).pathname.startsWith("/api/v1/") && request.method() !== "GET") {
            writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
          }
        });
        await page.addInitScript(({ key, id, store }) => {
          localStorage.setItem("tg_lang", "en");
          localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
          localStorage.setItem("tcs.stores", JSON.stringify([store]));
          localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
        }, { key: portableActivityKey(), id, store: `${origin}/tcs-fixture/alpha` });
        if (failure === "reader chunk") {
          await page.route(url => /^\/assets\/install-activity-reader-[\w-]+\.js$/u.test(url.pathname), route => {
            readerRequests++;
            return readerRequests <= 2
              ? route.fulfill({ status: 503, contentType: "text/javascript", body: "" })
              : route.continue();
          });
        }
        await page.route("**/api/v1/apps**", route => {
          const projection = new URL(route.request().url()).searchParams.get("projection");
          if (failure === "account app lookup" && projection === "home" && !recovered) {
            firstPlanStarted.resolve();
            return route.fulfill({ status: 503, json: { error: "temporary_failure" } });
          }
          return route.fulfill({ json: projection === "installed"
            ? { projection: "installed", installedApps: [], complete: true }
            : { projection: "home", apps: [] } });
        });
        await page.route(isInstallPlanStatusPath, async route => {
          if (route.request().method() !== "GET") return route.fallback();
          planRequests++;
          if (failure === "progress read" && planRequests === 1) {
            firstPlanStarted.resolve();
            await releaseFirstPlan.promise;
          }
          return recovered
            ? route.fulfill({ json: catalogInstallStatus(id) })
            : route.fulfill({ status: 503, json: { error: "temporary_failure" } });
        });

        try {
          await page.goto("/new", { waitUntil: "domcontentloaded" });
          const card = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
          await expect(card).toBeVisible();
          if (failure === "reader chunk") await expect.poll(() => readerRequests).toBe(2);
          else if (failure === "progress read") await firstPlanStarted.promise;
          const check = card.getByTestId("store-check-install-status");
          await expect(check).toBeVisible();
          await check.click();
          expect(writes).toEqual([]);
          if (failure === "progress read") {
            const notice = page.getByTestId("install-activity-pending");
            await expect(notice).toHaveText("Checking installed apps…");
            await expect(page.locator("#install-start-form")).toHaveCount(0);
            await expect(page.getByRole("link", { name: "Back to Store", exact: true })).toBeVisible();
            releaseFirstPlan.resolve();
          }
          const unavailable = page.getByTestId("install-activity-unavailable");
          await expect(unavailable).toBeVisible();
          expect(writes).toEqual([]);
          if (failure === "account app lookup") expect(planRequests).toBe(0);
          recovered = true;
          await unavailable.getByRole("button").press("Enter");
          const saved = page.getByTestId("install-saved-activity").getByRole("link");
          await expect(saved).toHaveAttribute("href", new RegExp(`installPlan=${id}`, "u"));
          await expect(saved).toBeFocused();
          await saved.press("Enter");
          await expect(page.getByTestId("background-install-progress")).toBeVisible();
          expect(writes).toEqual([]);
          expect(planRequests).toBeGreaterThan(0);
          if (failure === "reader chunk") expect(readerRequests).toBe(3);
        } finally {
          releaseFirstPlan.resolve();
        }
      });
    }

    test("large text leaves one readable full-card detail target", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin);
      await page.addInitScript((store) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
      }, `${origin}/tcs-fixture/alpha`);
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto("/new");
      const title = page.locator('[data-tcs-listing-id="fixture/app-01"] .tcs-card-open');
      await expect(title).toBeVisible();
      await expect(title).toHaveAccessibleName("Needle alpha app 01");
      await expect(title).toHaveAttribute("aria-description", "Open app details");
      await expect(title.locator(".tcs-card-detail-cue")).toBeVisible();
      await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      const card = page.locator('[data-tcs-listing-id="fixture/app-01"]');
      expect(await card.evaluate(block => {
        block.scrollIntoView({ block: "center" });
        const button = block.querySelector<HTMLElement>(".tcs-card-open")!;
        const box = block.getBoundingClientRect();
        // The ::after hit area stretches beyond the title's own text box.
        const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button") === button;
        return block.querySelectorAll("button").length === 1 && box.left >= 0 && box.right <= innerWidth &&
          block.scrollWidth <= block.clientWidth &&
          hit(box.left + 10, box.top + 10) && hit(box.right - 10, box.bottom - 10);
      })).toBe(true);
      await title.click();
      await expect(page.getByRole("heading", { name: "Needle alpha app 01", level: 1 })).toBeVisible();
      await expect.poll(fixture.detailReads).toBe(1);
      // The title, description, and icon all route through the same full-card button.
      const tapCard = async (selector: string) => {
        const point = await card.locator(selector).evaluate(node => {
          node.scrollIntoView({ block: "center" });
          const box = node.getBoundingClientRect();
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        });
        await page.mouse.click(point.x, point.y);
      };
      await page.getByRole("link", { name: "Back to Store" }).click();
      await expect(title).toBeFocused();
      await tapCard(".tcs-card-desc");
      await expect(page.getByRole("heading", { name: "Needle alpha app 01", level: 1 })).toBeVisible();
      await expect.poll(fixture.detailReads).toBe(2);
      await page.getByRole("link", { name: "Back to Store" }).click();
      await expect(title).toBeFocused();
      await tapCard(".tcs-app-icon");
      await expect(page.getByRole("heading", { name: "Needle alpha app 01", level: 1 })).toBeVisible();
      await expect.poll(fixture.detailReads).toBe(3);
    });

    test("a stalled Store status leaves another card usable and lets its progress advance", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
      await storeFixture(page, origin);
      const firstId = "gip_0000000000000005";
      const secondId = "gip_0000000000000006";
      await page.clock.install();
      await page.addInitScript(({ key, ids, store }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        localStorage.setItem(key, JSON.stringify(ids.map(attemptId => ({ attemptId, at: Date.now() - 1_000 }))));
      }, { key: portableActivityKey(), ids: [firstId, secondId], store: `${origin}/tcs-fixture/alpha` });
      const held = Promise.withResolvers<void>();
      let firstReads = 0;
      let secondReads = 0;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname.startsWith("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/api/v1/apps**", (route) => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        return route.fulfill({ json: projection === "installed"
          ? { projection: "installed", installedApps: [], complete: true }
          : { projection: "home", apps: [] } });
      });
      await page.route(isInstallPlanStatusPath, async (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        if (id === firstId) {
          firstReads++;
          await held.promise;
        } else secondReads++;
        const result = installStatus(id, id === firstId ? "First" : "Second",
          id === firstId || secondReads === 1 ? "preparing" : "installing");
        result.installPlan.source.url = `https://github.com/store-return-alpha/app-0${id === firstId ? "1" : "2"}.git`;
        return route.fulfill({ json: result });
      });
      try {
        await page.goto("/new", { waitUntil: "domcontentloaded" });
        const other = page.locator('[data-tcs-listing-id="fixture/app-02"]').first();
        await expect(other.getByRole("link", { name: "Preparing: Needle alpha app 02" })).toBeVisible();
        expect(firstReads).toBe(1);
        await page.clock.fastForward(8_100);
        await expect(other.getByRole("link", { name: "Installing: Needle alpha app 02" })).toBeVisible();
        expect(firstReads).toBe(1);
        expect(secondReads).toBe(2);
        held.resolve();
        await expect(page.locator('[data-tcs-listing-id="fixture/app-01"]').first()
          .getByRole("link", { name: "Preparing: Needle alpha app 01" })).toBeVisible();
        expect(writes).toEqual([]);
      } finally {
        held.resolve();
      }
    });

    for (const alreadyFinished of [true, false]) test(alreadyFinished
      ? "a completed Store attempt waits for its installed inventory before showing Manage"
      : "Store replaces an installing status with Manage only after installed inventory",
    async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
      await storeFixture(page, origin);
      const id = "gip_0000000000000007";
      await page.clock.install();
      await page.addInitScript(({ key, id, store }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id, store: `${origin}/tcs-fixture/alpha` });
      let complete = alreadyFinished;
      let inventoryReads = 0;
      const firstInventory = Promise.withResolvers<void>();
      const inventory = Promise.withResolvers<void>();
      const writes: string[] = [];
      page.on("request", request => {
        if (new URL(request.url()).pathname.startsWith("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/api/v1/apps**", async (route) => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        if (projection !== "installed") return route.fulfill({ json: { projection: "home", apps: [] } });
        inventoryReads++;
        if (inventoryReads === 1) {
          firstInventory.resolve();
          return route.fulfill({ json: { projection: "installed", installedApps: [], complete: true } });
        }
        await inventory.promise;
        return route.fulfill({ json: { projection: "installed", installedApps: [{
          capsuleId: "cap_notes", name: "Needle alpha app 01", state: "installed",
          installedFrom: { url: "https://github.com/store-return-alpha/app-01.git", path: "." },
        }], complete: true } });
      });
      await page.route(isInstallPlanStatusPath, async (route) => {
        await firstInventory.promise;
        const result = installStatus(id, "Notes", complete ? "complete" : "installing");
        result.installPlan.source.url = "https://github.com/store-return-alpha/app-01.git";
        return route.fulfill({ json: result });
      });
      try {
        await page.goto("/new", { waitUntil: "domcontentloaded" });
        const card = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
        if (!alreadyFinished) {
          await expect(card.getByRole("link", { name: "Installing: Needle alpha app 01" })).toBeVisible();
          complete = true;
          await page.clock.fastForward(8_100);
        }
        await expect.poll(() => inventoryReads).toBe(2);
        await expect(card.locator(".tcs-card-open")).toHaveAccessibleName("Needle alpha app 01");
        inventory.resolve();
        await expect(card.getByRole("link", { name: "Manage Needle alpha app 01" }))
          .toHaveAttribute("href", "/apps/cap_notes");
        await expect(card.locator("a.tcs-install-activity")).toHaveCount(0);
        expect(writes).toEqual([]);
      } finally {
        firstInventory.resolve();
        inventory.resolve();
      }
    });

    for (const scenario of ["Store", "early Store return", "new focus", "other app"] as const) {
      test("saved progress opened from " + scenario + " uses only its own presentation and return", async ({ page, baseURL }) => {
        const id = "gip_00000000000000a1";
        const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
        const iconUrl = "https://example.test/icons/morning-notes.svg";
        const title = "Needle alpha app 01";
        const query = "Needle";
        const writes: string[] = [];
        let planReads = 0;
        let sawDetails = false;
        const release = Promise.withResolvers<void>();
        const fixture = await storeFixture(page, origin, (rows) => {
          Object.assign(rows.alpha[0]!, { iconUrl });
        });
        page.on("request", (request) => {
          if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
        });
        await page.addInitScript(({ key, id, origin }) => {
          localStorage.setItem("tg_lang", "en");
          localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
          localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
          localStorage.setItem("tcs.stores", JSON.stringify([origin + "/tcs-fixture/alpha"]));
          const states: string[] = [];
          Object.defineProperty(window, "__progressHistory", { value: states });
          const remember = (state: unknown) => {
            try { states.push(JSON.stringify(state ?? null) ?? "null"); }
            catch { states.push("[unserializable]"); }
          };
          const push = history.pushState.bind(history);
          history.pushState = ((state: unknown, title: string, url?: string | URL | null) => {
            remember(state); push(state, title, url);
          }) as History["pushState"];
          const replace = history.replaceState.bind(history);
          history.replaceState = ((state: unknown, title: string, url?: string | URL | null) => {
            remember(state); replace(state, title, url);
          }) as History["replaceState"];
        }, { key: portableActivityKey(), id, origin });
        await page.route(iconUrl, (route) => route.fulfill({
          contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="teal"/></svg>',
        }));
        await page.route("**/api/v1/apps**", (route) => {
          const url = new URL(route.request().url());
          if (url.searchParams.get("projection") === "installed") {
            return route.fulfill({ json: { projection: "installed", installedApps: [], complete: true } });
          }
          if (url.searchParams.get("projection") !== "home") return route.fallback();
          return route.fulfill({ json: { projection: "home", appliedQuery: url.searchParams.get("q") ?? "", apps: [] } });
        });
        await page.route(isInstallPlanStatusPath, async (route) => {
          if (new URL(route.request().url()).pathname !== "/api/v1/install-plans/" + id) return route.fallback();
          planReads++;
          const details = new URL(route.request().url()).searchParams.get("summary") !== "0";
          if (details) {
            sawDetails = true;
            if (scenario === "early Store return") await release.promise;
          } else if (sawDetails && scenario === "new focus") {
            await release.promise;
          }
          const data = installStatus(id, details && scenario === "other app" ? "Other" : "Notes", "preparing");
          data.installPlan.source.url = "https://github.com/store-return-alpha/app-01.git";
          return route.fulfill({ json: data });
        });
        await page.setViewportSize({ width: 375, height: 812 });
        await page.goto("/new", { waitUntil: "domcontentloaded" });
        await page.evaluate(() => { document.documentElement.dataset.sameDocument = "yes"; });
        const search = page.getByRole("searchbox", { name: "Search apps…" });
        await search.fill(query);
        const receipt = page.locator('main a[href="/new?installPlan=' + id + '"]').first();
        await expect(receipt).toBeVisible();
        await expect(receipt).toHaveAccessibleName("Preparing: " + title);
        const before = planReads;
        const catalogue = Array.from(fixture.listReads);
        try {
          await receipt.click();
          await expect(page).toHaveURL("/new?installPlan=" + id);
          await expect.poll(() => planReads).toBeGreaterThan(before);
          const main = page.locator("main");
          await expect(main.getByRole("link", { name: "Back to Git" })).toHaveCount(0);
          const back = main.locator('a[href="/new"]');
          await expect(back).toHaveCount(1);
          await expect(back).toHaveAccessibleName("Back to Store");
          if (scenario === "early Store return") {
            await expect.poll(() => sawDetails).toBe(true);
            await expect(main.getByTestId("install-starting-progress")).toBeVisible();
          } else {
            await expect(main.getByTestId("background-install-progress")).toBeVisible();
            await expect(main.locator("h1")).toHaveText(scenario === "other app" ? "app-01" : title);
            if (scenario === "other app") await expect(main.locator("h1")).not.toContainText(title);
            await expect(main.locator(".iv-app-icon img")).toHaveCount(scenario === "other app" ? 0 : 1);
            if (scenario !== "other app") await expect(main.locator(".iv-app-icon img")).toHaveAttribute("src", iconUrl);
            await expect(back).toHaveCount(1);
          }
          if (scenario !== "other app") {
            await back.click();
            await expect(page).toHaveURL("/new");
            await expect(search).toHaveValue(query);
            if (scenario === "new focus") {
              await search.click();
              release.resolve();
            }
            if (scenario === "new focus") {
              await expect(receipt).toBeVisible();
              await expect(search).toBeFocused();
            } else {
              await expect(receipt).toBeVisible();
              await expect(page.getByRole("button", { name: title, exact: true })).toBeFocused();
              expect(Array.from(fixture.listReads)).toEqual(catalogue);
            }
          }
        } finally { release.resolve(); }
        expect(await page.locator("html").getAttribute("data-same-document")).toBe("yes");
        const recorded = await page.evaluate(() => JSON.stringify([
          ...(window as Window & { __progressHistory: string[] }).__progressHistory, history.state,
        ]));
        for (const value of [title, query, iconUrl]) expect(recorded).not.toContain(value);
        expect(writes).toEqual([]);
      });
    }

    test("Home shows an authorized app icon only after an explicit installed-app refresh", async ({ page }) => {
      const id = "gip_000000000000000d";
      await page.clock.install();
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id });
      const face = "https://icons.example.test/notes.svg";
      const icons: string[] = [];
      const writes: string[] = [];
      let complete = false;
      let reads = 0;
      let planReads = 0;
      page.on("request", request => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("https://icons.example.test/**", async route => {
        icons.push(route.request().url());
        expect(route.request().headers().referer).toBeUndefined();
        await route.fulfill({ contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle fill="teal" cx="32" cy="32" r="32"/></svg>' });
      });
      await page.route("**/api/v1/apps**", route => {
        reads++;
        return route.fulfill({ json: { projection: "home", apps: [
          { capsuleId: "cap_other", name: "Other", role: "owner", state: "installed", applied: true,
            displayName: { ja: "別のアプリ", en: "Different app" }, screens: [] },
          ...(complete ? [{ capsuleId: "cap_notes", name: "Notes", role: "owner", state: "installed",
            applied: true, displayName: { ja: "朝のノート", en: "Morning notes" }, iconUrl: face, screens: [] }] : []),
        ] } });
      });
      await page.route(isInstallPlanStatusPath, route => {
        planReads++;
        return route.fulfill({ json: installStatus(id, "Notes", "complete") });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await expect(home.getByTestId("home-app")).toContainText("別のアプリ");
      await expect(home.getByText("朝のノート")).toHaveCount(0);
      const initialReads = reads;
      complete = true;
      await page.evaluate(key => window.dispatchEvent(new StorageEvent("storage", { key })), portableActivityKey());
      await page.clock.fastForward(8_100);
      expect(reads).toBe(initialReads);
      expect(planReads).toBe(0);
      await expect(home.getByText("朝のノート")).toHaveCount(0);
      await page.reload({ waitUntil: "domcontentloaded" });
      const installed = home.getByTestId("home-app").filter({ hasText: "朝のノート" });
      await expect(installed).toBeVisible();
      await expect(installed.locator("img")).toHaveAttribute("src", face);
      expect(new Set(icons)).toEqual(new Set([face]));
      expect(writes).toEqual([]);
    });

    test("Store keeps bounded slow status checks after the fast polling budget", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
      await storeFixture(page, origin);
      const id = "gip_0000000000000010";
      const finished = completedPlanReads(page, id);
      await page.clock.install();
      await page.addInitScript(({ key, id, store }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id, store: `${origin}/tcs-fixture/alpha` });
      let stage: "preparing" | "installing" | "complete" = "preparing";
      let planReads = 0;
      let installedReads = 0;
      const writes: string[] = [];
      page.on("request", request => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/api/v1/apps**", route => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        if (projection !== "installed") return route.fulfill({ json: { projection: "home", apps: [] } });
        installedReads++;
        return route.fulfill({ json: { projection: "installed", complete: true, installedApps: stage === "complete" ? [{
          capsuleId: "cap_long_wait", name: "Needle alpha app 01", state: "installed",
          installedFrom: { url: "https://github.com/store-return-alpha/app-01.git", path: "." },
        }] : [] } });
      });
      await page.route(isInstallPlanStatusPath, route => {
        planReads++;
        const result = installStatus(id, "Long Wait", stage);
        result.installPlan.source.url = "https://github.com/store-return-alpha/app-01.git";
        return route.fulfill({ json: result });
      });

      await page.goto("/new", { waitUntil: "domcontentloaded" });
      const card = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
      const receipt = card.locator("a.tcs-install-activity");
      await expect(receipt).toContainText("Preparing");
      await expect.poll(finished).toBe(1);
      expect(planReads).toBe(1);
      for (let expected = 2; expected <= 31; expected++) {
        await page.clock.fastForward(31_000);
        await expect.poll(finished).toBe(expected);
        expect(planReads).toBe(expected);
      }
      await expect(receipt).toContainText("Preparing");
      expect(installedReads).toBe(1);

      await page.clock.runFor(59_000);
      expect(planReads).toBe(31);
      await page.clock.runFor(2_000);
      await expect.poll(finished).toBe(32);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect.poll(finished).toBe(33);
      await page.clock.runFor(59_000);
      expect(planReads).toBe(33);
      stage = "installing";
      await page.evaluate(key => window.dispatchEvent(new StorageEvent("storage", { key })), portableActivityKey());
      await expect(receipt).toContainText("Installing");
      expect(planReads).toBe(34);
      await page.clock.runFor(59_000);
      expect(planReads).toBe(34);
      stage = "complete";
      await page.clock.runFor(2_000);
      await expect.poll(() => planReads).toBe(35);
      await expect(card.getByRole("link", { name: "Manage Needle alpha app 01" }))
        .toHaveAttribute("href", "/apps/cap_long_wait");
      await expect(receipt).toHaveCount(0);
      await expect.poll(() => installedReads).toBe(2);
      expect(writes).toEqual([]);
    });

    test("unverified Store attempts do not enter slow polling after repeated read failures", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
      await storeFixture(page, origin);
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_0000000000000011";
      const finished = completedPlanReads(page, id);
      await page.addInitScript(({ key, id, store }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id, store: `${origin}/tcs-fixture/alpha` });
      let planReads = 0;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      let otherReads = 0;
      const other = "gip_0000000000000012";
      await page.route(isInstallPlanStatusPath, (route) => {
        if (new URL(route.request().url()).pathname.endsWith(other)) otherReads++;
        else planReads++;
        return route.fulfill({ status: 503, json: { error: "temporary_failure" } });
      });
      await page.route("**/api/v1/apps**", route => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        return route.fulfill({ json: projection === "installed"
          ? { projection: "installed", installedApps: [], complete: true }
          : { projection: "home", apps: [] } });
      });

      await page.goto("/new", { waitUntil: "domcontentloaded" });
      await expect.poll(finished).toBe(1);
      expect(planReads).toBe(1);
      for (let expected = 2; expected <= 31; expected++) {
        await page.clock.fastForward(31_000);
        await expect.poll(finished).toBe(expected);
        expect(planReads).toBe(expected);
      }
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.clock.runFor(61_000);
      expect(planReads).toBe(31);
      await page.evaluate(({ key, other }) => {
        const existing = JSON.parse(localStorage.getItem(key)!);
        localStorage.setItem(key, JSON.stringify([{ attemptId: other, at: Date.now() }, ...existing]));
        window.dispatchEvent(new StorageEvent("storage", { key }));
      }, { key: portableActivityKey(), other });
      await expect.poll(() => otherReads).toBe(1);
      await page.clock.runFor(10_000);
      expect(planReads).toBe(31);
      expect(writes).toEqual([]);
    });

    for (const scenario of ["own", "other workspace", "other actor", "revoked"] as const) {
      test(`Store status links require the exact owner scope: ${scenario}`, async ({ page, baseURL }) => {
        const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
        await storeFixture(page, origin);
        const id = "gip_000000000000000f";
        const key = portableActivityKey(scenario === "other workspace" ? "ws_beta" : "ws_alpha");
        const finished = completedPlanReads(page, id);
        await page.addInitScript(({ key, id, store }) => {
          localStorage.setItem("tg_lang", "en");
          localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
          localStorage.setItem("tcs.stores", JSON.stringify([store]));
          localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
        }, { key, id, store: `${origin}/tcs-fixture/alpha` });
        let planReads = 0;
        let appDetailReads = 0;
        const writes: string[] = [];
        page.on("request", request => {
          if (new URL(request.url()).pathname.startsWith("/api/v1/") && request.method() !== "GET") writes.push(request.method());
        });
        await page.route("**/api/v1/apps**", route => {
          const projection = new URL(route.request().url()).searchParams.get("projection");
          return route.fulfill({ json: projection === "installed"
            ? { projection: "installed", installedApps: [], complete: true }
            : { projection: "home", apps: [] } });
        });
        await page.route("**/api/v1/capsules/*/app", route => {
          appDetailReads++;
          return route.fulfill({ status: 403, json: { error: { code: "forbidden" } } });
        });
        await page.route(isInstallPlanStatusPath, route => {
          planReads++;
          if (scenario === "revoked") return route.fulfill({ status: 403, json: { error: { code: "forbidden" } } });
          const result = catalogInstallStatus(id);
          if (scenario === "other actor") result.installPlan.createdBy = "other_actor";
          return route.fulfill({ json: result });
        });
        await page.goto("/new", { waitUntil: "domcontentloaded" });
        const card = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
        const authorized = card.getByRole("link", { name: "Preparing: Needle alpha app 01" });
        if (scenario === "own") {
          await expect(authorized).toHaveAttribute("href", "/new?installPlan=" + id);
          expect(planReads).toBe(1);
        } else {
          // A listing can be visible before the lazy status reader has even
          // started. Check the denial after the scoped response was consumed.
          if (scenario !== "other workspace") {
            await expect.poll(finished).toBe(1);
            await expect.poll(() => page.evaluate((scopeKey) => localStorage.getItem(scopeKey), key)).toBeNull();
          }
          await expect(authorized).toHaveCount(0);
          await expect(card.locator(".tcs-card-open")).toHaveAccessibleName("Needle alpha app 01");
          expect(planReads).toBe(scenario === "other workspace" ? 0 : 1);
        }
        expect(appDetailReads).toBe(0);
        expect(writes).toEqual([]);
      });
    }

    test("a legacy Store review ignores another Plan then follows only its own Apply", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
      await storeFixture(page, origin);
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_0000000000000078";
      const otherId = "gip_0000000000000079";
      const otherKey = "takosumi.installActivity.v1." + createHash("sha256").update(JSON.stringify([
        "sub_other_actor", "sub_other_actor", "ws_alpha",
      ])).digest("hex");
      await page.addInitScript(({ key, id, otherKey, otherId, store }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
        localStorage.setItem(otherKey, JSON.stringify([{ attemptId: otherId, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id, otherKey, otherId, store: `${origin}/tcs-fixture/alpha` });
      let phase: "foreign_workspace" | "separate_review" | "own_apply" = "foreign_workspace";
      const planReads: string[] = [];
      const runReads: string[] = [];
      const writes: string[] = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/v1/") && request.method() !== "GET") writes.push(`${request.method()} ${path}`);
      });
      await page.route("**/api/v1/apps**", route => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        return route.fulfill({ json: projection === "installed"
          ? { projection: "installed", installedApps: [], complete: true }
          : { projection: "home", apps: [] } });
      });
      await page.route(isInstallPlanStatusPath, route => {
        const attemptId = new URL(route.request().url()).pathname.split("/").at(-1)!;
        planReads.push(attemptId);
        if (attemptId !== id) return route.fulfill({ status: 404, json: { error: "not_found" } });
        const status = installStatus(id, "Notes", "preparing");
        status.installPlan.source.url = "https://github.com/store-return-alpha/app-01.git";
        const { backgroundInstall: _unused, ...legacy } = status;
        return route.fulfill({ json: legacy });
      });
      await page.route("**/api/v1/capsules/cap_notes/app", route => {
        const own = phase === "own_apply";
        const latest = { id: own ? "apply_notes" : "plan_other", type: own ? "apply" : "plan",
          status: own ? "running" : "succeeded", createdAt: new Date().toISOString() };
        return route.fulfill({ json: { app: {
          kind: "takosumi.capsule-app@v1", capsuleId: "cap_notes", workspaceId: "ws_alpha",
          viewerRole: "owner", applied: false, name: "Notes", state: "installing", primaryAction: "none",
          problems: [], version: {}, uninstall: {}, screens: [], latestRun: latest,
          progress: own ? { run: latest } : { review: { runId: "plan_other", runType: "plan" } },
        } } });
      });
      await page.route("**/api/v1/runs/*", route => {
        const runId = new URL(route.request().url()).pathname.split("/").at(-1)!;
        runReads.push(runId);
        return route.fulfill({ json: { run: {
          id: runId, capsuleId: "cap_notes",
          workspaceId: phase === "foreign_workspace" ? "ws_other" : "ws_alpha",
          type: runId === "apply_notes" ? "apply" : "plan",
          status: runId === "apply_notes" ? "running" : "succeeded",
          ...(runId === "apply_notes" ? { planRunId: "plan_notes" } : {}),
        } } });
      });

      await page.goto("/new", { waitUntil: "domcontentloaded" });
      const card = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
      await expect.poll(() => runReads.length).toBe(1);
      await expect(card.locator("a.tcs-install-activity")).toHaveCount(0);
      expect(runReads).toEqual(["plan_other"]);
      expect(planReads).toEqual([id]);

      phase = "separate_review";
      await page.clock.fastForward(8_100);
      await expect.poll(() => runReads.length).toBe(2);
      await expect(card.locator("a.tcs-install-activity")).toHaveCount(0);
      expect(runReads).toEqual(["plan_other", "plan_other"]);

      phase = "own_apply";
      await page.clock.fastForward(8_100);
      const receipt = card.locator("a.tcs-install-activity");
      await expect(receipt).toHaveAccessibleName("Installing: Needle alpha app 01");
      await expect(receipt).toHaveAttribute("href", "/new?installPlan=" + id);
      expect(runReads).toEqual(["plan_other", "plan_other", "apply_notes"]);
      expect(planReads).toEqual([id, id, id]);
      expect(writes).toEqual([]);
    });

    test("Store search keeps only the matching submitted app and never exposes another draft", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
      await storeFixture(page, origin);
      const id = "gip_000000000000000e";
      const otherKey = portableActivityKey("ws_other");
      await page.addInitScript(({ key, otherKey, id, store }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
        localStorage.setItem(otherKey, JSON.stringify([{ attemptId: "gip_foreign_draft", at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), otherKey, id, store: `${origin}/tcs-fixture/alpha` });
      const reads: string[] = [];
      const writes: string[] = [];
      page.on("request", request => {
        if (new URL(request.url()).pathname.startsWith("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/api/v1/apps**", route => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        return route.fulfill({ json: projection === "installed"
          ? { projection: "installed", installedApps: [], complete: true }
          : { projection: "home", apps: [] } });
      });
      await page.route(isInstallPlanStatusPath, route => {
        const attemptId = new URL(route.request().url()).pathname.split("/").at(-1)!;
        reads.push(attemptId);
        const result = catalogInstallStatus(attemptId);
        return route.fulfill({ json: result });
      });
      await page.goto("/new");
      const search = page.getByRole("searchbox", { name: "Search apps…" });
      const saved = page.locator('[data-tcs-listing-id="fixture/app-01"]').first()
        .getByRole("link", { name: "Preparing: Needle alpha app 01" });
      await expect(saved).toHaveAttribute("href", "/new?installPlan=" + id);
      await search.fill("Needle alpha app 01");
      await expect(saved).toBeVisible();
      await search.fill("unsubmitted");
      await expect(page.locator('[data-tcs-listing-id="fixture/app-01"]')).toHaveCount(0);
      await expect(page.getByText("gip_foreign_draft")).toHaveCount(0);
      await search.fill("");
      await expect(saved).toBeVisible();
      expect(reads).toEqual([id]);
      expect(writes).toEqual([]);
    });

    for (const scenario of ["focused", "search", "scrolled"] as const) {
      test(`a completed pointer does not steal Home focus or scroll: ${scenario}`, async ({ page }) => {
        const id = "gip_000000000000000b";
        await page.clock.install();
        await page.addInitScript(({ key, id }) => {
          localStorage.setItem("tg_lang", "en");
          localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
          localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
        }, { key: portableActivityKey(), id });
        let complete = false;
        let homeReads = 0;
        let planReads = 0;
        const baseline = Array.from({ length: 32 }, (_, index) => ({
          capsuleId: `cap_existing_${String(index).padStart(2, "0")}`,
          name: `A Existing App ${String(index).padStart(2, "0")}`,
          role: "owner", state: "installed", applied: true, screens: [],
        }));
        const reordered = [
          ...Array.from({ length: 60 }, (_, index) => ({
            capsuleId: `cap_app_${String(index).padStart(2, "0")}`,
            name: `App ${String(index).padStart(2, "0")}`,
            role: "owner", state: "installed", applied: true, screens: [],
          })),
          { capsuleId: "cap_zzztarget", name: "ZzzTarget", role: "owner", state: "installed", applied: true, screens: [] },
        ];
        await page.route("**/api/v1/apps**", route => {
          homeReads++;
          return route.fulfill({ json: { projection: "home", apps: complete ? reordered : baseline } });
        });
        await page.route(isInstallPlanStatusPath, route => {
          planReads++;
          return route.fulfill({ json: installStatus(id, "ZzzTarget", "complete") });
        });
        await page.setViewportSize({ width: 375, height: 812 });
        await page.goto("/", { waitUntil: "domcontentloaded" });
        const tile = page.locator('[data-capsule-id="cap_existing_00"] .av-tile');
        const search = page.getByRole("searchbox", { name: "Search your apps" });
        await expect(tile).toBeVisible();
        if (scenario === "focused") await tile.focus();
        if (scenario === "search") await search.focus();
        if (scenario === "scrolled") await page.evaluate(() => window.scrollTo({ top: 160, behavior: "instant" }));
        const scrollBefore = await page.evaluate(() => window.scrollY);
        const readsBefore = homeReads;
        complete = true;
        await page.evaluate(key => window.dispatchEvent(new StorageEvent("storage", { key })), portableActivityKey());
        await page.clock.fastForward(8_100);
        expect(homeReads).toBe(readsBefore);
        expect(planReads).toBe(0);
        await expect(page.locator('[data-capsule-id="cap_zzztarget"]')).toHaveCount(0);
        if (scenario === "focused") await expect(tile).toBeFocused();
        if (scenario === "search") await expect(search).toBeFocused();
        if (scenario === "scrolled") expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
      });
    }

    for (const staggered of [false, true]) test(staggered
      ? "two Store completions recheck only the app absent from the first inventory"
      : "two Store completions share an installed-inventory refresh without duplicate Install",
    async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4513").origin;
      await storeFixture(page, origin);
      const ids = ["gip_0000000000000008", "gip_0000000000000009"];
      await page.clock.install();
      await page.addInitScript(({ key, ids, store }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        localStorage.setItem(key, JSON.stringify(ids.map(attemptId => ({ attemptId, at: Date.now() - 1_000 }))));
      }, { key: portableActivityKey(), ids, store: `${origin}/tcs-fixture/alpha` });
      let complete = false;
      let inventories = 0;
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const writes: string[] = [];
      page.on("request", request => {
        if (new URL(request.url()).pathname.startsWith("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/api/v1/apps**", async route => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        if (projection !== "installed") return route.fulfill({ json: { projection: "home", apps: [] } });
        const read = ++inventories;
        if (read === 2) await first.promise;
        if (read === 3) await second.promise;
        const count = read === 1 ? 0 : read === 2 && staggered ? 1 : 2;
        return route.fulfill({ json: { projection: "installed", complete: true,
          installedApps: Array.from({ length: count }, (_, i) => ({
            capsuleId: i === 0 ? "cap_first" : "cap_second", name: `Needle alpha app 0${i + 1}`,
            state: "installed", installedFrom: {
              url: `https://github.com/store-return-alpha/app-0${i + 1}.git`, path: ".",
            },
          })),
        } });
      });
      await page.route(isInstallPlanStatusPath, route => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        const index = ids.indexOf(id);
        const status = installStatus(id, index === 0 ? "First" : "Second", complete ? "complete" : "installing");
        status.installPlan.source.url = `https://github.com/store-return-alpha/app-0${index + 1}.git`;
        return route.fulfill({ json: status });
      });
      try {
        await page.goto("/new", { waitUntil: "domcontentloaded" });
        const cards = [1, 2].map(i => page.locator(`[data-tcs-listing-id="fixture/app-0${i}"]`).first());
        for (const [i, card] of cards.entries()) {
          await expect(card.getByRole("link", { name: `Installing: Needle alpha app 0${i + 1}` })).toBeVisible();
        }
        const search = page.getByRole("searchbox", { name: "Search apps…" });
        await search.focus();
        complete = true;
        await page.clock.fastForward(8_100);
        await expect.poll(() => inventories).toBe(2);
        for (const [i, card] of cards.entries()) {
          await expect(card.locator(".tcs-card-open")).toHaveAccessibleName(`Needle alpha app 0${i + 1}`);
        }
        first.resolve();
        if (staggered) {
          await expect.poll(() => inventories).toBe(3);
          second.resolve();
        }
        for (const [i, card] of cards.entries()) {
          await expect(card.getByRole("link", { name: `Manage Needle alpha app 0${i + 1}` }))
            .toHaveAttribute("href", i === 0 ? "/apps/cap_first" : "/apps/cap_second");
        }
        await expect(search).toBeFocused();
        expect(inventories).toBe(staggered ? 3 : 2);
        expect(writes).toEqual([]);
      } finally {
        first.resolve();
        second.resolve();
      }
    });

    for (const entry of ["card", "bookmark"] as const) {
      test(`a Store ${entry} with no module hint offers the ongoing configurations without starting another`, async ({ page, baseURL }) => {
        const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
        const store = origin + "/tcs-fixture/alpha";
        const git = "https://github.com/store-return-alpha/app-01.git";
        const paths = ["deploy/office", entry === "card" ? "deploy/worker" : "deploy/office", "deploy/other", "deploy/foreign"];
        const ids = paths.map((_, i) => "gip_000000000000002" + i);
        const first = ids[0]!;
        const writes: string[] = [];
        const reads = new Set<string>();
        await page.setViewportSize({ width: 320, height: 720 });
        await storeFixture(page, origin, rows => {
          rows.alpha[0]!.source.path = undefined;
        });
        await page.addInitScript(({ key, ids, store }) => {
          localStorage.setItem("tg_lang", "en");
          localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
          localStorage.setItem("tcs.stores", JSON.stringify([store]));
          localStorage.setItem(key, JSON.stringify(ids.map(attemptId => ({ attemptId, at: Date.now() - 1_000 }))));
        }, { key: portableActivityKey(), ids, store });
        page.on("request", request => {
          const path = new URL(request.url()).pathname;
          if (path.startsWith("/api/v1/") && request.method() !== "GET") writes.push(path);
        });
        await page.route("**/api/v1/apps**", route => {
          const installed = new URL(route.request().url()).searchParams.get("projection") === "installed";
          return route.fulfill({ json: installed ? { projection: "installed", installedApps: [], complete: true }
            : { projection: "home", apps: [] } });
        });
        await page.route(isInstallPlanStatusPath, route => {
          const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
          reads.add(id);
          const index = ids.indexOf(id);
          const status = catalogInstallStatus(id);
          return route.fulfill({ json: { ...status, installPlan: {
            ...status.installPlan, installModulePath: paths[index],
            source: { ...status.installPlan.source, path: index === 2 ? "another-source" : ".",
              ref: index === 1 ? "v1.0.0" : "v2.0.0" },
            ...(index === 3 ? { createdBy: "other_actor" } : {}),
            capsuleId: "cap_pending_" + index,
          }, userAction: { ...status.userAction, capsuleId: "cap_pending_" + index } } });
        });
        const url = "/new?" + new URLSearchParams({ tcsBase: store, tcsListing: "fixture/app-01", git });
        await page.goto(entry === "card" ? "/new" : url);
        await expect.poll(() => reads.size).toBe(ids.length);
        if (entry === "card") {
          const card = page.locator('[data-tcs-listing-id="fixture/app-01"]');
          const check = card.getByRole("button", { name: "Check status: Needle alpha app 01" });
          await expect(check).toBeVisible();
          await check.click();
          expect(new URL(page.url()).searchParams.has("path")).toBe(false);
        }
        const choices = page.getByTestId("install-related-activity");
        await expect(choices.getByRole("link")).toHaveCount(2);
        const office = choices.getByRole("link", { name: /deploy\/office.*v2\.0\.0/u });
        await expect(office).toHaveAttribute("href", "/new?installPlan=" + first);
        const older = choices.getByRole("link", { name: /v1\.0\.0/u });
        await expect(older).toContainText(paths[1]!);
        await expect(older).toHaveAttribute("href", "/new?installPlan=" + ids[1]);
        await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Install as a separate app", exact: true })).toHaveCount(0);
        await page.getByTestId("install-separate-toggle").click();
        await expect(page.getByRole("button", { name: "Install as a separate app", exact: true })).toBeEnabled();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
        if (entry === "card") {
          await office.click();
          await expect(page).toHaveURL("/new?installPlan=" + first);
          await expect(page.getByTestId("background-install-progress")).toBeVisible();
        } else {
          await page.goto(url + "&ref=v1.0.0");
          await expect(choices.getByRole("link")).toHaveCount(1);
          await expect(older).toHaveAttribute("href", "/new?installPlan=" + ids[1]);
          // Neither an explicit module nor a different version is interchangeable.
          for (const selector of ["path=.", "path=deploy/elsewhere", "ref=other"]) {
            await page.goto(url + "&" + selector);
            await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
            await expect(choices).toHaveCount(0);
          }
        }
        expect(writes).toEqual([]);
      });
    }

    test("only the exact remembered module is continued and completion returns to Open", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      // The number of automatic refreshes must not depend on host load.
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const attemptId = "gip_0000000000000001";
      const foreignId = "gip_0000000000000002";
      const expiredId = "gip_0000000000000003";
      const installUrl = "https://github.com/store-return-alpha/app-01.git";
      const receiptKey = portableActivityKey();
      const storedAttempts = [attemptId, foreignId, expiredId].map((id) => ({
        attemptId: id,
        at: start - 1_000,
      }));
      await page.addInitScript(({ store, receiptKey, attempts }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(receiptKey, JSON.stringify(attempts));
        localStorage.setItem("tcs.stores", JSON.stringify(store));
      }, {
        store: [`${origin}/tcs-fixture/alpha`, `${origin}/tcs-fixture/beta`],
        receiptKey,
        attempts: storedAttempts,
      });
      const fixture = await storeFixture(page, origin, (rows) => {
        rows.alpha[0]!.source = { git: installUrl, path: "." };
        rows.beta[0]!.source = { git: installUrl, path: "nested" };
        rows.alpha[2]!.source = { git: "https://github.com/store-return-alpha/app-03.git", path: "." };
      });
      let completed = false;
      const planReads = new Map<string, number>();
      let installedReads = 0;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.url());
      });
      await page.route("**/api/v1/apps**", async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("projection") === "home") {
          return route.fulfill({ json: { projection: "home", apps: [] } });
        }
        if (url.searchParams.get("projection") === "installed") {
          installedReads++;
          const installedApps = completed ? [{
            capsuleId: "cap_store_return_01",
            name: "Needle alpha app 01",
            state: "installed",
            installedFrom: { url: installUrl, path: "." },
          }] : [];
          return route.fulfill({ json: { projection: "installed", installedApps, complete: true } });
        }
        return route.fallback();
      });
      await page.route(isInstallPlanStatusPath, async (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        if (id !== attemptId && id !== foreignId && id !== expiredId) return route.fallback();
        planReads.set(id, (planReads.get(id) ?? 0) + 1);
        if (id === expiredId) {
          return route.fulfill({ json: {
            installPlan: {
              id, workspaceId: "ws_alpha", createdBy: "sub_portable_e2e", mode: "attempt", operation: "install",
              requestDigest: "sha256:expired", source: { name: "app-04", url: "https://github.com/store-return-alpha/app-04.git", ref: "main", path: "." },
              capsule: { name: "expired-app", environment: "production" }, options: {}, phase: "failed",
              generation: 2, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
            },
            nextAction: "none", userAction: { kind: "retry", code: "install_attempt_expired", restart: true },
            invalidated: "install_attempt_expired",
            links: { self: `/api/v1/install-plans/${id}` },
          } });
        }
        if (id === foreignId) {
          return route.fulfill({ json: {
            installPlan: {
              id, workspaceId: "ws_alpha", createdBy: "other_actor", mode: "attempt", operation: "install",
              requestDigest: "sha256:foreign", source: { name: "foreign", url: "https://github.com/store-return-alpha/app-03.git", ref: "main", path: "." },
              capsule: { name: "foreign-app", environment: "production" }, options: {}, phase: "planning",
              capsuleId: "cap_foreign", planRunId: "run_foreign", generation: 1,
              createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
            },
            nextAction: "reconcile", userAction: { kind: "wait", phase: "planning" },
            links: { self: `/api/v1/install-plans/${id}` },
          } });
        }
        return route.fulfill({ json: {
          installPlan: {
            id, workspaceId: "ws_alpha", createdBy: "sub_portable_e2e", mode: "attempt", operation: "install",
            requestDigest: "sha256:own", source: { name: "app-01", url: installUrl, ref: "main", path: "." },
            capsule: { name: "Needle alpha app 01", environment: "production" }, options: { modulePath: "." },
            phase: "reviewable", capsuleId: "cap_store_return_01", planRunId: "run_store_return_01", generation: 1,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          },
          backgroundInstall: {
            stage: completed ? "complete" : "installing",
            applyRunId: "run_store_apply_01",
          },
          nextAction: "review_run",
          userAction: { kind: "review_run", capsuleId: "cap_store_return_01", planRunId: "run_store_return_01" },
          links: { self: `/api/v1/install-plans/${id}` },
        } });
      });
      await page.goto("/new", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("button", { name: "Needle alpha app 01", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Display options" }).click();
      await page.locator('select[name="storeSource"]').selectOption(`${origin}/tcs-fixture/alpha`);
      const firstCard = page.locator("[data-tcs-listing-id]").filter({ hasText: "Needle alpha app 01" }).first();
      await expect(firstCard.getByRole("link", { name: /Installing: Needle alpha app 01/u })).toHaveAttribute("href", `/new?installPlan=${attemptId}`);
      await page.locator('select[name="storeSource"]').selectOption(`${origin}/tcs-fixture/beta`);
      const nestedCard = page.locator("[data-tcs-listing-id]").filter({ hasText: "Needle beta app 01" }).first();
      await expect(nestedCard.locator(".tcs-card-open")).toHaveAccessibleName("Needle beta app 01");
      await page.locator('select[name="storeSource"]').selectOption(`${origin}/tcs-fixture/alpha`);
      const foreignCard = page.locator("[data-tcs-listing-id]").filter({ hasText: "Needle alpha app 03" }).first();
      await expect(foreignCard.locator(".tcs-card-open")).toHaveAccessibleName("Needle alpha app 03");
      const expiredCard = page.locator("[data-tcs-listing-id]").filter({ hasText: "Needle alpha app 04" }).first();
      await expect(expiredCard.locator(".tcs-card-open")).toHaveAccessibleName("Needle alpha app 04");
      expect(planReads.get(attemptId)).toBe(1);
      expect(planReads.get(foreignId)).toBe(1);
      expect(planReads.get(expiredId)).toBe(1);
      expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "[]").map((entry: { attemptId: string }) => entry.attemptId), receiptKey))
        .toEqual([attemptId]);
      expect(writes).toEqual([]);

      const readsBeforeCompletion = installedReads;
      completed = true;
      await page.clock.fastForward(8_100);
      await expect.poll(() => planReads.get(attemptId)).toBe(2);
      await expect.poll(() => installedReads, { timeout: 4_000 }).toBeGreaterThan(readsBeforeCompletion);
      await expect(firstCard.getByRole("link", { name: "Manage Needle alpha app 01" }))
        .toHaveAttribute("href", "/apps/cap_store_return_01");
      await expect(firstCard.getByRole("link", { name: "Open Needle alpha app 01" })).toHaveCount(0);
      expect(writes).toEqual([]);
      expect(fixture.listReads.get("alpha")).toBe(1);
    });

    test("a typed Store search reaches the next page without sending the query or changing focus", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin, ({ alpha }) => {
        // A publisher or a description on page one can match before the actual app.
        alpha[0]!.description.en = "Works with Pocket Canvas";
        alpha[PAGE_SIZE]!.name.en = "Pocket Canvas";
      });
      const requests: string[] = [];
      page.on("request", request => {
        if (request.url().includes("/tcs-fixture/")) requests.push(request.url());
      });
      await page.addInitScript((store) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
      }, origin + "/tcs-fixture/alpha");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/new");
      const search = page.getByRole("searchbox", { name: "Search apps…" });
      await expect(page.getByRole("button", { name: "Needle alpha app 01", exact: true })).toBeVisible();
      await search.fill("Pocket Canvas");
      const cards = page.locator("[data-tcs-listing-id] .tcs-card-open");
      await expect(cards.first()).toHaveAccessibleName("Pocket Canvas");
      await expect(cards).toHaveCount(2);
      await expect(search).toBeFocused();
      await expect(search).toHaveValue("Pocket Canvas");
      expect(fixture.listReads.get("alpha")).toBe(2);
      expect(fixture.detailReads()).toBe(0);
      expect(requests.some(url => /pocket|canvas|\/search\b/iu.test(decodeURIComponent(url)))).toBe(false);
      await cards.first().click();
      await expect.poll(fixture.detailReads).toBe(1);
      await page.goBack();
      await expect(search).toHaveValue("Pocket Canvas");
      await expect(cards.first()).toBeFocused();
      expect(fixture.listReads.get("alpha")).toBe(2);
    });

    test("a filtered Store search reads only its own next page and never retries a failed cursor", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin);
      let failures = 0;
      await page.route("**/tcs-fixture/alpha/tcs/v2/listings?*", async (route) => {
        if (new URL(route.request().url()).searchParams.get("cursor") !== "page-two") return route.fallback();
        failures++;
        await route.fulfill({ status: 503, body: "" });
      });
      await page.addInitScript((base) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([base + "/alpha", base + "/beta"]));
      }, origin + "/tcs-fixture");
      await page.goto("/new");
      await page.getByRole("button", { name: "Display options" }).click();
      await page.locator('select[name="storeSource"]').selectOption(origin + "/tcs-fixture/alpha");
      const search = page.getByRole("searchbox", { name: "Search apps…" });
      await search.fill("Needle alpha app 48");
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await expect(retry).toBeVisible();
      await expect(search).toBeFocused();
      await search.fill("Needle alpha app 01");
      await expect(page.getByRole("button", { name: "Needle alpha app 01", exact: true })).toBeVisible();
      await expect(retry).toBeVisible();
      expect(failures).toBe(1);
      expect(fixture.listReads.get("beta")).toBe(1);
      expect(fixture.detailReads()).toBe(0);
    });

    test("a missing name searches up to three pages and leaves the next cursor to the user", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      await storeFixture(page, origin);
      const cursors: string[] = [];
      const rows = listings("alpha", 4);
      rows[3]!.name.en = "Compass";
      await page.route(url => url.pathname === listPath("alpha"), async (route) => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        cursors.push(cursor ?? "first");
        const index = cursor ? Number(cursor) : 0;
        await route.fulfill({ json: {
          items: [rows[index]],
          ...(index < 3 ? { nextCursor: String(index + 1) } : {}),
        } });
      });
      await page.addInitScript((store) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
      }, origin + "/tcs-fixture/alpha");
      await page.goto("/new");
      const search = page.getByRole("searchbox", { name: "Search apps…" });
      await expect(page.getByRole("button", { name: "Needle alpha app 01", exact: true })).toBeVisible();
      await search.fill("Compass");
      await expect(page.getByText(/Load more to search more listings/u).first()).toBeAttached();
      await expect(search).toBeFocused();
      expect(cursors).toEqual(["first", "1", "2"]);
      await page.getByRole("button", { name: "Load more" }).click();
      await expect(page.getByRole("button", { name: "Compass", exact: true })).toBeVisible();
      expect(cursors).toEqual(["first", "1", "2", "3"]);
    });

    test("exact app name comes first in Store search unless a sort is selected", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin, ({ alpha }) => {
        Object.assign(alpha[0]!, {
          publisher: { handle: "orbit", displayName: "Orbit" },
          updatedAt: "2026-06-03T00:00:00.000Z",
        });
        Object.assign(alpha[1]!, {
          name: { ja: "オービットツール", en: "Orbit Tools" },
          updatedAt: "2026-06-02T00:00:00.000Z",
        });
        Object.assign(alpha[2]!, {
          name: { ja: "オービット", en: "Orbit" },
          updatedAt: "2026-06-01T00:00:00.000Z",
        });
      });
      await page.addInitScript((store) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
      }, origin + "/tcs-fixture/alpha");
      await page.setViewportSize({ width: 854, height: 552 });
      await page.goto("/new");
      const search = page.getByRole("searchbox", { name: "Search apps…" });
      await search.fill(" ＯＲＢＩＴ ");
      const buttons = page.locator("[data-tcs-listing-id] .tcs-card-open");
      await expect(buttons).toHaveCount(3);
      await expect(buttons.first()).toHaveAccessibleName("Orbit");
      await expect(buttons.nth(1)).toHaveAccessibleName("Orbit Tools");
      await expect(buttons.last()).toHaveAccessibleName("Needle alpha app 01");
      await page.getByRole("button", { name: "Display options" }).click();
      const sort = page.locator('select[name="storeSort"]');
      await sort.selectOption("updated");
      await expect(buttons.first()).toHaveAccessibleName("Needle alpha app 01");
      await sort.selectOption("recommended");
      await expect(buttons.first()).toHaveAccessibleName("Orbit");
      await search.fill("オービット");
      await expect(buttons).toHaveCount(2);
      await expect(buttons.first()).toHaveAccessibleName("Orbit");
      expect(fixture.detailReads()).toBe(0);
    });

    test("a Store outage keeps the working result on Back and retries only the unavailable catalogue", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin);
      await page.addInitScript((stores) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify(stores));
      }, [origin + "/tcs-fixture/alpha", origin + "/tcs-fixture/beta"]);
      let offline = true;
      let attempts = 0;
      await page.route(url => url.pathname === listPath("beta"), route => {
        attempts++;
        return offline
          ? route.fulfill({ status: 503, json: { error: "fixture_maintenance" } })
          : route.fallback();
      });
      await page.goto("/new");
      const notice = page.getByTestId("store-partial-results");
      await expect(notice).toBeVisible();
      await expect(notice).toContainText("Additional store unavailable");
      // The visible notice is itself the announced status, never a second copy.
      await expect(page.getByText("Additional store unavailable")).toHaveCount(1);
      await expect(notice.getByRole("status")).toContainText("Additional store unavailable");
      await expect(notice).toContainText(new URL(origin).host);
      await expect(notice).not.toContainText("/tcs-fixture/");
      await page.setViewportSize({ width: 390, height: 844 });
      const saved = notice.getByRole("button", { name: "Review saved stores" });
      await saved.click();
      const affected = page.locator("[data-failed-store]");
      await expect(affected).toHaveCount(1);
      await expect(affected).toContainText("/tcs-fixture/beta");
      await expect(affected).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.keyboard.press("Escape");
      await expect(saved).toBeFocused();
      await expect(saved).toHaveAttribute("aria-expanded", "false");
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem("tcs.stores") ?? "[]")))
        .toEqual([origin + "/tcs-fixture/alpha", origin + "/tcs-fixture/beta"]);
      await page.setViewportSize({ width: 1440, height: 900 });
      const target = page.getByRole("button", { name: "Needle alpha app 01", exact: true });
      await target.click();
      await expect.poll(fixture.detailReads).toBe(1);
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(target).toBeFocused();
      await expect(notice).toBeVisible();
      expect(fixture.listReads.get("alpha")).toBe(1);
      expect(attempts).toBe(1);
      offline = false;
      await notice.getByRole("button", { name: "Retry" }).click();
      await expect.poll(() => fixture.listReads.get("beta")).toBe(1);
      expect(attempts).toBe(2);
      expect(fixture.listReads.get("alpha")).toBe(1);
      await expect(target).toBeVisible();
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

    test("management round trips restore Store search, card focus, and loaded pages only on Back", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const directUrl = "https://github.com/store-return-alpha/app-40.git";
      const chooseUrl = "https://github.com/store-return-alpha/app-48.git";
      const fixture = await storeFixture(page, origin, (rows) => {
        rows.alpha[39]!.source = { git: directUrl, path: "." };
        rows.alpha[47]!.source = { git: chooseUrl, path: "." };
      });
      await page.addInitScript((store) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
      }, `${origin}/tcs-fixture/alpha`);
      const installedApps = [
        { capsuleId: "cap_store_return_direct", name: "Needle alpha app 40", state: "installed", installedFrom: { url: directUrl, path: "." } },
        { capsuleId: "cap_store_return_team", name: "team-instance", state: "installed", installedFrom: { url: chooseUrl, path: "." } },
        { capsuleId: "cap_store_return_personal", name: "personal-instance", state: "installed", installedFrom: { url: chooseUrl, path: "." } },
      ];
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/api/v1/apps**", (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("projection") === "installed") {
          return route.fulfill({ json: { projection: "installed", installedApps, complete: true } });
        }
        if (url.searchParams.get("projection") === "home") {
          return route.fulfill({ json: {
            projection: "home",
            apps: installedApps.map((app) => ({
              capsuleId: app.capsuleId, name: app.name, role: "owner", state: app.state, screens: [],
            })),
          } });
        }
        return route.fallback();
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/new", { waitUntil: "domcontentloaded" });
      const search = page.getByRole("searchbox", { name: "Search apps…" });
      await search.fill("Needle");
      await page.getByRole("button", { name: "Load more" }).click();
      const direct = page.getByRole("button", { name: "Needle alpha app 40", exact: true });
      await expect(direct).toBeVisible();
      await direct.scrollIntoViewIfNeeded();
      const directCard = page.locator('[data-tcs-listing-id="fixture/app-40"]');
      await directCard.getByRole("link", { name: "Manage Needle alpha app 40" }).click();
      await expect(page).toHaveURL(/\/apps\/cap_store_return_direct$/u);
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(search).toHaveValue("Needle");
      await expect(direct).toBeFocused();
      await expect(direct).toBeInViewport();

      const choose = page.getByRole("button", { name: "Needle alpha app 48", exact: true });
      await choose.scrollIntoViewIfNeeded();
      const chooseCard = page.locator('[data-tcs-listing-id="fixture/app-48"]');
      await chooseCard.getByRole("button", { name: "Choose Needle alpha app 48" }).click();
      await expect(page).toHaveURL(/\/new\?/u);
      await expect(page.getByRole("heading", { name: "Needle alpha app 48", exact: true })).toBeVisible();
      const manage = page.locator('a[href="/apps/cap_store_return_personal"]');
      await expect(manage).toBeVisible();
      await manage.click();
      await expect(page).toHaveURL(/\/apps\/cap_store_return_personal$/u);
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "Needle alpha app 48", exact: true })).toBeVisible();
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(/\/new$/u);
      await expect(search).toHaveValue("Needle");
      await expect(choose).toBeFocused();
      await expect(choose).toBeInViewport();
      const cardBounds = await choose.evaluate((node) => {
        const card = node.closest<HTMLElement>("[data-tcs-listing-id]")!.getBoundingClientRect();
        return {
          top: card.top,
          bottom: card.bottom,
          header: document.querySelector(".topbar")!.getBoundingClientRect().bottom,
          tabs: document.querySelector(".mobile-tabs")!.getBoundingClientRect().top,
        };
      });
      expect(cardBounds.top).toBeGreaterThanOrEqual(cardBounds.header);
      expect(cardBounds.bottom).toBeLessThanOrEqual(cardBounds.tabs);
      expect(Object.fromEntries(fixture.listReads)).toEqual({ alpha: 2 });
      expect(writes).toEqual([]);
      const stored = await page.evaluate(() => ({
        history: JSON.stringify(history.state),
        local: JSON.stringify(Object.fromEntries(Array.from({ length: localStorage.length }, (_, i) => {
          const key = localStorage.key(i)!;
          return [key, localStorage.getItem(key)];
        }))),
      }));
      expect(stored.history).not.toContain("Needle");
      expect(stored.history).not.toContain("fixture/app-48");
      expect(stored.local).not.toContain("Needle");
      expect(stored.local).not.toContain("fixture/app-48");
    });

    for (const screen of ["app detail", "pending detail", "configuration", "Git entry"] as const) {
      test(`Back to Store from ${screen} returns to the same results without a history loop`, async ({ page, baseURL }) => {
        const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
        const fixture = await storeFixture(page, origin, rows => {
          if (screen === "configuration") rows.alpha[47]!.source.path = "deploy/office";
        });
        await page.addInitScript(store => {
          localStorage.setItem("tg_lang", "en");
          localStorage.setItem("tcs.stores", JSON.stringify([store]));
        }, origin + "/tcs-fixture/alpha");
        await page.setViewportSize({ width: 375, height: 812 });
        const writes: string[] = [];
        page.on("request", request => {
          const path = new URL(request.url()).pathname;
          if (path.startsWith("/api/v1/") && request.method() !== "GET") writes.push(path);
        });
        const chunk = Promise.withResolvers<void>();
        if (screen === "pending detail") {
          await page.route("**/assets/AppInstallPage-*.js", async route => {
            await chunk.promise;
            await route.continue().catch(() => {});
          });
        }
        const search = page.getByRole("searchbox", { name: "Search apps…" });
        const title = page.getByRole("button", { name: "Needle alpha app 48", exact: true });
        try {
          await page.goto("/");
          await page.locator('.mobile-tabs a[href="/new"]').click();
          await search.fill("Needle");
          await page.getByRole("button", { name: "Load more" }).click();
          await expect(title).toBeVisible();
          if (screen === "Git entry") {
            await page.locator(".iv-git-link").click();
            await page.locator('input[name="gitUrl"]').fill("https://github.com/example/notes");
          } else {
            await title.click();
            await expect(page.getByTestId(screen === "pending detail" ? "pending-store-app" : "install-app-header")).toBeVisible();
          }
          if (screen === "configuration") {
            await page.getByTestId("install-source-fields").locator("summary").click();
            await page.locator("#install-source-configuration").selectOption("choose");
            await expect(page).toHaveURL(/chooseConfiguration=1/u);
          }
          const depth = await page.evaluate(() => history.length);
          const back = page.getByRole("link", { name: "Back to Store", exact: true });
          await expect(back).toHaveAttribute("href", "/new");
          await back.click();
          await expect(page).toHaveURL(/\/new$/u);
          await expect(search).toHaveValue("Needle");
          if (screen !== "Git entry") {
            await expect(title).toBeFocused();
            await expect(title).toBeInViewport();
          }
          expect(await page.evaluate(() => history.length)).toBe(depth);
          expect(fixture.listReads.get("alpha")).toBe(2);
          await page.goBack();
          await expect(page).toHaveURL("/");
          await expect(page.getByTestId("home-apps")).toBeVisible();
          expect(fixture.detailReads()).toBe(screen === "app detail" || screen === "configuration" ? 1 : 0);
        } finally {
          chunk.resolve();
        }
        await page.goForward();
        await expect(page).toHaveURL(/\/new$/u);
        await page.goForward();
        if (screen === "Git entry") {
          await expect(page.locator('input[name="gitUrl"]')).toHaveValue("https://github.com/example/notes");
        } else {
          await expect(page.getByTestId("install-app-header")).toContainText("Needle alpha app 48");
          if (screen === "configuration") await expect(page).toHaveURL(/chooseConfiguration=1/u);
        }
        expect(writes).toEqual([]);
      });
    }

    test("Back to Store on a reopened link cannot pop an unrelated page", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      await storeFixture(page, origin);
      await page.addInitScript(store => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
      }, origin + "/tcs-fixture/alpha");
      await page.goto("/");
      await page.goto("/new?entry=git");
      await expect(page.locator('input[name="gitUrl"]')).toBeVisible();
      await page.evaluate(() => history.replaceState({ ...history.state, takosumiStoreEntry: "another-tab" }, ""));
      await page.reload();
      await page.getByRole("link", { name: "Back to Store" }).click();
      await expect(page).toHaveURL(/\/new$/u);
      await expect(page.getByRole("searchbox", { name: "Search apps…" })).toBeVisible();
      await page.getByRole("button", { name: "Needle alpha app 01", exact: true }).click();
      await expect(page.getByTestId("install-app-header")).toBeVisible();
      const bookmark = page.url();
      await page.goto("/");
      await page.goto(bookmark);
      await page.getByRole("link", { name: "Back to Store" }).click();
      await expect(page).toHaveURL(/\/new$/u);
      await expect(page.getByRole("searchbox", { name: "Search apps…" })).toBeVisible();
    });

    test("a different Store history entry cannot inherit the previous listing focus", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      const fixture = await storeFixture(page, origin);
      await page.addInitScript((store) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
      }, `${origin}/tcs-fixture/alpha`);
      await page.route("**/api/v1/apps**", (route) => {
        const url = new URL(route.request().url());
        return route.fulfill({ json: url.searchParams.get("projection") === "installed"
          ? { projection: "installed", installedApps: [], complete: true }
          : { projection: "home", apps: [] } });
      });
      await page.goto("/new", { waitUntil: "domcontentloaded" });
      const search = page.getByRole("searchbox", { name: "Search apps…" });
      await search.fill("Needle");
      await page.getByRole("button", { name: "Load more" }).click();
      const original = page.getByRole("button", { name: "Needle alpha app 48", exact: true });
      await original.click();
      await expect(page.getByRole("heading", { name: "Needle alpha app 48", exact: true })).toBeVisible();
      const originalKey = await page.evaluate(() => (history.state as Record<string, unknown>).takosumiStoreEntry);
      expect(originalKey).toEqual(expect.any(String));
      // The Store tab opens a separate visit. The detail's Back link reuses
      // the existing catalogue entry and would not create this history.
      await page.locator('nav:visible a[href="/new"]').click();
      await expect(page).toHaveURL(/\/new$/u);
      await search.fill("Needle alpha app 01");
      const next = page.getByRole("button", { name: "Needle alpha app 01", exact: true });
      await next.click();
      await expect(page.getByRole("heading", { name: "Needle alpha app 01", exact: true })).toBeVisible();
      const newHistoryKey = await page.evaluate(() => (history.state as Record<string, unknown>).takosumiStoreEntry);
      expect(newHistoryKey).toEqual(expect.any(String));
      expect(newHistoryKey).not.toBe(originalKey);

      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(search).toHaveValue("Needle alpha app 01");
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "Needle alpha app 48", exact: true })).toBeVisible();
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(/\/new$/u);
      await expect(search).not.toHaveValue("Needle alpha app 01");
      const historyState = await page.evaluate(() => JSON.stringify(history.state));
      expect(historyState).not.toContain("Needle");
      expect(historyState).not.toContain("fixture/app-48");
      expect(fixture.listReads.get("alpha")).toBeGreaterThan(0);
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
