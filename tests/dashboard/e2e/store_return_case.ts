import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";

const PAGE_SIZE = 24;
const listPath = (server: "alpha" | "beta") => `/tcs-fixture/${server}/tcs/v2/listings`;

function portableActivityKey() {
  return "takosumi.installActivity.v1." + createHash("sha256").update(JSON.stringify([
    "sub_portable_e2e", "sub_portable_e2e", "ws_alpha",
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
      await page.route(url => url.pathname.startsWith("/api/v1/install-plans/"), async route => {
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
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("home-install-activity")).toContainText(ids.map(() => "Preparing"));
      expect([...reads].sort()).toEqual(ids);
      failKnown = true;
      await page.evaluate(() => { document.documentElement.dataset.sameInstallDocument = "yes"; });
      if (variant === "unknown") await page.evaluate(({ key, unknownId }) => {
        const entries = JSON.parse(localStorage.getItem(key) ?? "[]");
        localStorage.setItem(key, JSON.stringify([{ attemptId: unknownId, at: Date.now() }, ...entries]));
      }, { key: portableActivityKey(), unknownId });
      await page.locator('a.av-home-browse[href="/new"]').click();
      await expect(page).toHaveURL(/\/new$/u);
      if (variant === "reload") await page.reload({ waitUntil: "domcontentloaded" });
      else expect(await page.locator("html").getAttribute("data-same-install-document")).toBe("yes");
      return { id, unknownId, reads, writes, posts };
    }

    test("a known attempt outage holds its own Store app but leaves another repository installable", async ({ page, baseURL }) => {
      const { writes, posts } = await verifiedAttemptThenStore(page, baseURL, "different");
      const saved = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
      const other = page.locator('[data-tcs-listing-id="fixture/app-02"]').first();
      await expect(saved.getByTestId("store-check-install-status")).toBeVisible();
      await expect(other.getByRole("button", { name: "Install Needle alpha app 02" })).toBeVisible();
      await saved.getByTestId("store-check-install-status").click();
      await expect(page.getByTestId("install-activity-unavailable")).toBeVisible();
      expect(posts).toEqual([]);
      await page.getByRole("link", { name: "Back to Store" }).click();
      await other.getByRole("button", { name: "Install Needle alpha app 02" }).click();
      await expect.poll(() => posts.length).toBe(1);
      expect(posts[0]).toMatchObject({
        mode: "attempt", source: { url: "https://github.com/store-return-alpha/app-02" },
      });
      expect(writes).toEqual(["POST /api/v1/install-plans"]);
    });

    test("a slow known status does not delay a different Store repository", async ({ page, baseURL }) => {
      const hold = Promise.withResolvers<void>();
      try {
        const { id, reads, writes, posts } = await verifiedAttemptThenStore(page, baseURL, "different", hold.promise);
        await expect.poll(() => reads).toEqual([id, id]);
        const first = page.locator('[data-tcs-listing-id="fixture/app-01"]').first();
        await expect(first.getByTestId("store-check-install-status")).toBeVisible();
        const next = page.locator('[data-tcs-listing-id="fixture/app-02"]').first();
        const install = next.getByRole("button", { name: "Install Needle alpha app 02" });
        await expect(install).toBeVisible();
        await install.click();
        await expect.poll(() => posts.length).toBe(1);
        expect(posts[0]).toMatchObject({ source: { url: "https://github.com/store-return-alpha/app-02" } });
        expect(writes).toEqual(["POST /api/v1/install-plans"]);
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

    test("reader chunk 503 recovers without another install action", async ({ page }) => {
      const id = "gip_0000000000000075";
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
      await page.route("**/api/v1/apps**", route => route.fulfill({ json: { projection: "home", apps: [] } }));
      await page.route("**/api/v1/install-plans/*", route => {
        planReads++;
        return route.fulfill({ json: installStatus(id, "Recovered", "preparing") });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect.poll(() => chunkReads).toBe(1);
      await expect(page.getByTestId("home-install-activity")).toHaveCount(0);
      await expect(page.getByTestId("home-install-activity")).toContainText("Preparing", { timeout: 6_000 });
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
        await page.route("**/api/v1/install-plans/*", async route => {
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
      await expect(title).toHaveAttribute("aria-description", "Open app details");
      await expect(title.locator(".tcs-card-detail-cue")).toBeVisible();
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
      // Actual hit testing matters: the title button covers the description
      // and icon with its pseudo-element, leaving the Install action separate.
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

    for (const pending of [false, true]) test(pending
      ? "an install completing in another tab before its first status read still refreshes Home"
      : "a slow install and another tab finishing keep the other Home icon usable",
    async ({ page, context }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const finished = "gip_0000000000000005";
      const active = "gip_0000000000000006";
      const receiptKey = portableActivityKey();
      const sibling = await context.newPage();
      await sibling.goto("/__e2e/ready");
      await sibling.evaluate(({ receiptKey, ids }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(receiptKey, JSON.stringify(ids.map((attemptId) => ({ attemptId, at: Date.now() - 1_000 }))));
      }, { receiptKey, ids: [finished, active] });
      await page.bringToFront();
      const slow = Promise.withResolvers<void>();
      const updated = Promise.withResolvers<void>();
      const writes: string[] = [];
      let completed = false;
      let gardenReads = 0;
      let notesReads = 0;
      page.on("request", (request) => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/api/v1/apps**", (route) => route.fulfill({ json: {
        projection: "home",
        apps: completed ? [{
          capsuleId: "cap_garden", name: "Garden", role: "owner", state: "installed", applied: true, screens: [],
        }] : [],
      } }));
      await page.route("**/api/v1/install-plans/*", async (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        if (id === finished) {
          gardenReads++;
          await slow.promise;
          return route.fulfill({ json: installStatus(id, "Garden", "preparing") });
        }
        notesReads++;
        if (completed) await updated.promise;
        return route.fulfill({ json: installStatus(id, "Notes", notesReads === 1 ? "preparing" : "installing") });
      });

      const tiles = page.getByTestId("home-install-activity");
      const notes = tiles.locator('a[href="/new?installPlan=' + active + '"]');
      try {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        // Both the first result and later polls are independent of the stalled GET.
        await expect(notes).toContainText("Preparing");
        await page.clock.fastForward(8_100);
        await expect(notes).toContainText("Installing");
        expect(gardenReads).toBe(1);
        expect(notesReads).toBe(2);
        if (!pending) {
          slow.resolve();
          await expect(tiles).toHaveCount(2);
        }
        await notes.focus();
        completed = true;
        await sibling.evaluate(({ receiptKey, active }) => {
          localStorage.setItem(receiptKey, JSON.stringify([{ attemptId: active, at: Date.now() - 1_000 }]));
        }, { receiptKey, active });
        // No timer or resize is required to fill an existing spare cell.
        await expect(page.getByTestId("home-app")).toContainText("Garden");
        await expect(tiles).toHaveCount(1);
        await expect(notes).toBeFocused();
        await expect.poll(() => notesReads).toBe(3);
        updated.resolve();
        slow.resolve();
        await page.clock.fastForward(8_100);
        await expect(notes).toBeFocused();
        await expect(tiles).toHaveCount(1);
        expect(gardenReads).toBe(1);
        expect(writes).toEqual([]);
      } finally {
        slow.resolve();
        updated.resolve();
        await sibling.close();
      }
    });

    for (const alreadyFinished of [true, false]) test(alreadyFinished
      ? "first install already finished on return keeps Home usable through the inventory read"
      : "first install keeps its status link until the launcher can take over",
    async ({ page }) => {
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_0000000000000007";
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id });
      let complete = false;
      let inventoryReads = 0;
      const inventory = Promise.withResolvers<void>();
      await page.route("**/api/v1/apps**", async (route) => {
        inventoryReads++;
        if (complete) await inventory.promise;
        return route.fulfill({ json: {
          projection: "home",
          apps: complete ? [{
            capsuleId: "cap_notes", name: "Notes", role: "owner", state: "installed", applied: true, screens: [],
          }] : [],
        } });
      });
      await page.route("**/api/v1/install-plans/*", (route) => {
        if (alreadyFinished) complete = true;
        return route.fulfill({ json: installStatus(id, "Notes", complete ? "complete" : "installing") });
      });
      try {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        const status = page.getByTestId("home-install-activity").getByRole("link");
        const home = page.getByTestId("home-apps");
        const browse = home.getByRole("link", { name: "Find apps" });
        if (!alreadyFinished) {
          await expect(status).toContainText("Installing");
          await status.focus();
          complete = true;
          await page.clock.fastForward(8_100);
        }
        await expect.poll(() => inventoryReads).toBe(2);
        if (alreadyFinished) {
          await expect(home.getByText("Checking installs…", { exact: true })).toBeVisible();
          await expect(browse).toBeVisible();
          await browse.focus();
          await expect(status).toHaveCount(0);
        } else {
          await expect(status).toHaveAttribute("href", "/new?installPlan=" + id);
          await expect(status).toContainText("Refreshing");
          await expect(status).toBeFocused();
        }
        await expect(home.locator(".av-tile-skel")).toHaveCount(0);
        await expect(page.getByRole("heading", { name: "No apps yet" })).toHaveCount(0);
        await expect(page.getByTestId("home-app")).toHaveCount(0);
        inventory.resolve();
        const tile = page.getByTestId("home-app").locator(".av-tile");
        await expect(tile).toHaveAttribute("href", "/apps/cap_notes");
        await expect(alreadyFinished ? browse : tile).toBeFocused();
        await expect(home.getByText("Checking installs…", { exact: true })).toHaveCount(0);
        await expect(status).toHaveCount(0);
      } finally {
        inventory.resolve();
      }
    });

    for (const scenario of [
      "Home", "Store", "early Home return", "browser Back", "completed app", "new focus", "other app",
    ] as const) {
      test("saved progress opened from " + scenario + " uses only its own presentation and return", async ({ page, baseURL }) => {
        const id = "gip_00000000000000a1";
        const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
        const iconUrl = "https://example.test/icons/morning-notes.svg";
        const store = scenario === "Store";
        const title = store ? "Needle alpha app 01" : "Morning Notes";
        const query = store ? "Needle" : "morning";
        const writes: string[] = [];
        let planReads = 0;
        let sawDetails = false;
        let completed = false;
        const release = Promise.withResolvers<void>();
        const fixture = store ? await storeFixture(page, origin, (rows) => {
          Object.assign(rows.alpha[0]!, { iconUrl });
        }) : undefined;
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
          return route.fulfill({ json: { projection: "home", appliedQuery: url.searchParams.get("q") ?? "",
            apps: store ? [] : [{ capsuleId: "cap_notes", name: "Notes", role: "owner",
              state: completed ? "installed" : "installing", applied: completed,
              displayName: { en: title, ja: "朝のノート" }, iconUrl, screens: [] }],
          } });
        });
        await page.route("**/api/v1/install-plans/*", async (route) => {
          if (new URL(route.request().url()).pathname !== "/api/v1/install-plans/" + id) return route.fallback();
          planReads++;
          const details = new URL(route.request().url()).searchParams.get("summary") !== "0";
          if (details) {
            sawDetails = true;
            if (scenario === "early Home return") await release.promise;
          } else if (sawDetails && scenario === "new focus") {
            await release.promise;
          }
          const data = installStatus(id, details && scenario === "other app" ? "Other" : "Notes",
            completed ? "complete" : "preparing");
          if (store) data.installPlan.source.url = "https://github.com/store-return-alpha/app-01.git";
          return route.fulfill({ json: data });
        });
        await page.setViewportSize({ width: 375, height: 812 });
        await page.goto(store ? "/new" : "/", { waitUntil: "domcontentloaded" });
        await page.evaluate(() => { document.documentElement.dataset.sameDocument = "yes"; });
        const search = store ? page.getByRole("searchbox", { name: "Search apps…" }) : page.locator('input[name="homeSearch"]');
        await search.fill(query);
        const receipt = page.locator('main a[href="/new?installPlan=' + id + '"]').first();
        await expect(receipt).toBeVisible();
        await expect(receipt).toHaveAccessibleName(store ? "Preparing: " + title : title + " · Preparing");
        const before = planReads;
        const catalogue = Array.from(fixture?.listReads ?? []);
        try {
          await receipt.click();
          await expect(page).toHaveURL("/new?installPlan=" + id);
          await expect.poll(() => planReads).toBeGreaterThan(before);
          const main = page.locator("main");
          await expect(main.getByRole("link", { name: "Back to Git" })).toHaveCount(0);
          const back = main.locator(store ? 'a[href="/new"]' : 'a[href="/"]');
          await expect(back).toHaveCount(1);
          await expect(back).toHaveAccessibleName(store ? "Back to Store" : "Back to Home");
          if (scenario === "early Home return") {
            await expect.poll(() => sawDetails).toBe(true);
            await expect(main.getByTestId("install-starting-progress")).toBeVisible();
          } else {
            await expect(main.getByTestId("background-install-progress")).toBeVisible();
            await expect(main.locator("h1")).toHaveText(scenario === "other app" ? "Other" : title);
            await expect(main.locator(".iv-app-icon img")).toHaveCount(scenario === "other app" ? 0 : 1);
            if (scenario !== "other app") await expect(main.locator(".iv-app-icon img")).toHaveAttribute("src", iconUrl);
            await expect(back).toHaveCount(1);
          }
          if (scenario !== "other app") {
            completed = scenario === "completed app";
            if (scenario === "browser Back") await page.goBack();
            else await back.click();
            await expect(page).toHaveURL(store ? "/new" : "/");
            await expect(search).toHaveValue(query);
            if (scenario === "new focus") {
              await search.click();
              release.resolve();
            }
            if (completed) {
              await expect(receipt).toHaveCount(0);
              await expect(page.getByTestId("home-app").locator(".av-tile")).toBeFocused();
            } else if (scenario === "new focus") {
              await expect(receipt).toBeVisible();
              await expect(search).toBeFocused();
            } else if (store) {
              await expect(receipt).toBeVisible();
              await expect(page.getByRole("button", { name: title, exact: true })).toBeFocused();
              expect(Array.from(fixture!.listReads)).toEqual(catalogue);
            } else {
              await expect(receipt).toBeFocused();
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

    test("Home keeps the authorized app name and icon before and after installation without enabling early launch", async ({ page }) => {
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_000000000000000d";
      const key = portableActivityKey();
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key, id });
      const face = "https://icons.example.test/notes.svg";
      const icons: string[] = [];
      const writes: string[] = [];
      let complete = false;
      let reads = 0;
      page.on("request", (request) => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("https://icons.example.test/**", async (route) => {
        const request = route.request();
        icons.push(request.url());
        expect(request.headers().referer).toBeUndefined();
        await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle fill="teal" cx="32" cy="32" r="32"/></svg>' });
      });
      await page.route("**/api/v1/apps**", (route) => {
        reads++;
        return route.fulfill({ json: { projection: "home", apps: [
          { capsuleId: "cap_other", name: "Notes", role: "owner", state: "installing", applied: false,
            displayName: { ja: "別のアプリ", en: "Different app" }, iconUrl: "https://icons.example.test/other.svg" },
          { capsuleId: "cap_notes", name: "Notes", role: "owner", state: complete ? "installed" : "installing",
            applied: complete, displayName: { ja: "朝のノート", en: "Morning notes" }, iconUrl: face,
            screens: complete ? [] : [{ interfaceId: "pending", url: "https://unready.example.test/" }] },
        ] } });
      });
      await page.route("**/api/v1/install-plans/*", (route) =>
        route.fulfill({ json: installStatus(id, "Notes", complete ? "complete" : "preparing") }));
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const pending = page.getByTestId("home-install-activity");
      await expect(pending).toHaveCount(1);
      await expect(pending.getByRole("link")).toHaveAccessibleName("朝のノート · 準備中");
      await expect(pending.getByRole("link")).toHaveAttribute("href", "/new?installPlan=" + id);
      await expect(pending.locator("img")).toHaveAttribute("src", face);
      await expect(pending.locator("img")).toHaveAttribute("referrerpolicy", "no-referrer");
      await expect(pending.locator(".av-tile-icon-image")).toHaveCount(1);
      const iconY = await pending.locator(".av-tile-face").evaluate((face) => face.getBoundingClientRect().top);
      await expect(page.getByTestId("home-app")).toHaveCount(0);
      expect(reads).toBe(1);
      expect(await page.evaluate((key) => Object.keys(JSON.parse(localStorage.getItem(key)!)[0]).sort(), key))
        .toEqual(["at", "attemptId"]);
      complete = true;
      await page.clock.fastForward(8_100);
      await expect(pending).toHaveCount(0);
      const installed = page.getByTestId("home-app");
      await expect(installed).toHaveCount(1);
      await expect(installed).toContainText("朝のノート");
      await expect(installed.locator("img")).toHaveAttribute("src", face);
      expect(await installed.locator(".av-tile-face").evaluate((face) => face.getBoundingClientRect().top)).toBeCloseTo(iconY, 0);
      expect(reads).toBe(2);
      expect(icons.length).toBeGreaterThan(0);
      expect(new Set(icons)).toEqual(new Set([face]));
      expect(writes).toEqual([]);
    });

    test("Home continues low-frequency status checks after the fast install polling budget", async ({ page }) => {
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_0000000000000010";
      const finished = completedPlanReads(page, id);
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id });
      let stage: "preparing" | "installing" | "complete" = "preparing";
      let planReads = 0;
      let homeReads = 0;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/api/v1/apps**", (route) => {
        homeReads++;
        return route.fulfill({ json: { projection: "home", apps: stage === "complete" ? [{
          capsuleId: "cap_long_wait", name: "Long Wait", role: "owner", state: "installed", applied: true, screens: [],
        }] : [] } });
      });
      await page.route("**/api/v1/install-plans/*", (route) => {
        planReads++;
        return route.fulfill({ json: installStatus(id, "Long Wait", stage) });
      });

      await page.goto("/", { waitUntil: "domcontentloaded" });
      const receipt = page.getByTestId("home-install-activity");
      await expect(receipt).toContainText("Preparing");
      await expect.poll(finished).toBe(1);
      expect(planReads).toBe(1);
      for (let expected = 2; expected <= 31; expected++) {
        // Leave enough simulated time for each bounded-backoff interval, then
        // let the request settle before advancing the next interval.
        await page.clock.fastForward(31_000);
        await expect.poll(finished).toBe(expected);
        expect(planReads).toBe(expected);
      }
      await expect(receipt).toContainText("Preparing");
      expect(homeReads).toBe(1);

      // The thirty fast/backoff refreshes are bounded. A pending attempt then
      // keeps one slow timer while this same Home page remains visible.
      await page.clock.runFor(59_000);
      expect(planReads).toBe(31);
      await page.clock.runFor(2_000);
      await expect.poll(finished).toBe(32);
      expect(planReads).toBe(32);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect.poll(finished).toBe(33);
      expect(planReads).toBe(33);
      await page.clock.runFor(59_000);
      expect(planReads).toBe(33);
      // A storage notification rebuilds the readers. The current attempt
      // is checked again, but must not start another fast polling period.
      stage = "installing";
      await page.evaluate(key => window.dispatchEvent(new StorageEvent("storage", { key })), portableActivityKey());
      await expect(receipt).toContainText("Installing");
      expect(planReads).toBe(34);
      await page.clock.runFor(59_000);
      expect(planReads).toBe(34);
      stage = "complete";
      await page.clock.runFor(2_000);
      await expect.poll(() => planReads).toBe(35);
      await expect(receipt).toHaveCount(0);
      await expect(page.locator('[data-capsule-id="cap_long_wait"] .av-tile')).toBeAttached();
      await expect.poll(() => homeReads).toBe(2);
      expect(writes).toEqual([]);
    });

    test("unverified install attempts do not enter low-frequency polling after repeated read failures", async ({ page }) => {
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_0000000000000011";
      const finished = completedPlanReads(page, id);
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id });
      let planReads = 0;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      let otherReads = 0;
      const other = "gip_0000000000000012";
      await page.route("**/api/v1/install-plans/*", (route) => {
        if (new URL(route.request().url()).pathname.endsWith(other)) otherReads++;
        else planReads++;
        return route.fulfill({ status: 503, json: { error: "temporary_failure" } });
      });

      await page.goto("/", { waitUntil: "domcontentloaded" });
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

    for (const sameWorkspace of [true, false]) test(sameWorkspace
      ? "a receipt beyond the first Home page reads only its own appearance once"
      : "a receipt rejects a later-page appearance from another workspace",
    async ({ page }) => {
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_000000000000000f";
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id });
      let reads = 0;
      let polls = 0;
      const details: string[] = [];
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes("/api/v1/") && request.method() !== "GET") writes.push(request.method());
      });
      const finding = Promise.withResolvers<void>();
      await page.route("**/api/v1/apps**", async (route) => {
        reads++;
        if (new URL(route.request().url()).searchParams.get("q") === "morning") {
          await finding.promise;
          return route.fulfill({ json: { projection: "home", appliedQuery: "morning", apps: [{
            capsuleId: "cap_notes", name: "Notes", role: "owner", state: "installing", applied: false,
            displayName: { en: "Morning Notes", ja: "朝のノート" },
          }] } });
        }
        return route.fulfill({ json: { projection: "home", nextCursor: "later", apps: Array.from({ length: 50 }, (_, i) => ({
          capsuleId: "cap_" + i, name: "Example " + i, state: "installed", role: "owner", applied: true, screens: [],
        })) } });
      });
      await page.route("**/api/v1/install-plans/*", (route) =>
        route.fulfill({ json: installStatus(id, "Notes", ++polls === 1 ? "preparing" : "installing") }));
      await page.route("**/api/v1/capsules/*/app", (route) => {
        details.push(new URL(route.request().url()).pathname);
        return route.fulfill({ json: { app: {
          kind: "takosumi.capsule-app@v1", capsuleId: "cap_notes", viewerRole: "owner",
          workspaceId: sameWorkspace ? "ws_alpha" : "ws_other", applied: false,
          name: "Notes", displayName: { en: "Morning Notes", ja: "朝のノート" },
          state: "installing", primaryAction: "none", problems: [], version: {}, progress: {}, uninstall: {},
          screens: [{ interfaceId: "pending", url: "https://unready.example.test/" }],
        } } });
      });
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const receipt = page.getByTestId("home-install-activity").getByRole("link");
      await expect(receipt).toBeVisible();
      await expect.poll(() => details).toEqual(["/api/v1/capsules/cap_notes/app"]);
      const name = sameWorkspace ? "Morning Notes" : "Notes";
      await expect(receipt).toHaveAccessibleName(name + " · Preparing");
      await page.clock.fastForward(8_100);
      await expect(receipt).toHaveAccessibleName(name + " · Installing");
      await expect(receipt).toHaveAttribute("href", "/new?installPlan=" + id);
      expect(reads).toBe(1);
      if (sameWorkspace) {
        const search = page.locator('input[name="homeSearch"]');
        try {
          await search.fill("morning");
          await page.clock.fastForward(300);
          await expect.poll(() => reads).toBe(2);
          await expect(receipt).toHaveAccessibleName("Morning Notes · Installing");
        } finally { finding.resolve(); }
        await expect(page.getByTestId("home-app")).toHaveCount(0);
        await expect(receipt).toHaveAccessibleName("Morning Notes · Installing");
        await search.press("Escape");
        await expect(page.getByTestId("home-app").first()).toBeVisible();
        await expect(receipt).toHaveAccessibleName("Morning Notes · Installing");
      }
      expect(details).toHaveLength(1);
      expect(writes).toEqual([]);
    });

    test("a legacy saved review ignores another Plan then follows its own Apply without a revisit", async ({ page }) => {
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_0000000000000078";
      const otherId = "gip_0000000000000079";
      const otherKey = "takosumi.installActivity.v1." + createHash("sha256").update(JSON.stringify([
        "sub_other_actor", "sub_other_actor", "ws_alpha",
      ])).digest("hex");
      await page.addInitScript(({ key, id, otherKey, otherId }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
        localStorage.setItem(otherKey, JSON.stringify([{ attemptId: otherId, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id, otherKey, otherId });
      let phase: "foreign_workspace" | "separate_review" | "own_apply" = "foreign_workspace";
      const planReads: string[] = [];
      const runReads: string[] = [];
      const writes: string[] = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/v1/") && request.method() !== "GET") writes.push(`${request.method()} ${path}`);
      });
      await page.route("**/api/v1/apps**", route => route.fulfill({ json: { projection: "home", apps: [] } }));
      await page.route("**/api/v1/install-plans/*", route => {
        const attemptId = new URL(route.request().url()).pathname.split("/").at(-1)!;
        planReads.push(attemptId);
        if (attemptId !== id) return route.fulfill({ status: 404, json: { error: "not_found" } });
        const { backgroundInstall: _unused, ...legacy } = installStatus(id, "Notes", "preparing");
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

      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect.poll(() => runReads.length).toBe(1);
      await expect(page.getByTestId("home-install-activity")).toHaveCount(0);
      expect(runReads).toEqual(["plan_other"]);
      expect(planReads).toEqual([id]);

      phase = "separate_review";
      await page.clock.fastForward(8_100);
      await expect.poll(() => runReads.length).toBe(2);
      await expect(page.getByTestId("home-install-activity")).toHaveCount(0);
      expect(runReads).toEqual(["plan_other", "plan_other"]);

      phase = "own_apply";
      await page.clock.fastForward(8_100);
      const receipt = page.getByTestId("home-install-activity").getByRole("link");
      await expect(receipt).toHaveAccessibleName("Notes · Installing");
      await expect(receipt).toHaveAttribute("href", "/new?installPlan=" + id);
      expect(runReads).toEqual(["plan_other", "plan_other", "apply_notes"]);
      expect(planReads).toEqual([id, id, id]);
      expect(writes).toEqual([]);
    });

    test("a first install stays searchable by its displayed name and never exposes other drafts", async ({ page }) => {
      const id = "gip_000000000000000e";
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id });
      const queries: string[] = [];
      await page.route("**/api/v1/apps**", (route) => {
        const q = new URL(route.request().url()).searchParams.get("q");
        queries.push(q ?? "");
        const apps = [
          { capsuleId: "cap_notes", role: "owner", applied: false, state: "installing",
            name: "Notes", displayName: { ja: "朝のノート", en: "Morning Notes" } },
          { capsuleId: "cap_silent", role: "owner", applied: false, state: "installing", name: "Unsubmitted" },
        ];
        return route.fulfill({ json: { projection: "home", ...(q ? { appliedQuery: q } : {}),
          apps: q ? apps.filter((app) => app.name.toLowerCase().includes(q) || app.displayName?.ja.includes(q)) : apps } });
      });
      await page.route("**/api/v1/install-plans/*", (route) =>
        route.fulfill({ json: installStatus(id, "Notes", "preparing") }));
      await page.goto("/");
      const pending = page.getByTestId("home-install-activity");
      await expect(pending).toContainText("朝のノート");
      const search = page.locator('input[name="homeSearch"]');
      await expect(search).toBeVisible();
      await search.fill("朝");
      await expect.poll(() => queries).toContain("朝");
      await expect(pending.getByRole("link")).toHaveAttribute("href", "/new?installPlan=" + id);
      await expect(page.locator(".av-search-empty")).toHaveCount(0);
      await search.fill("unsubmitted");
      await expect(page.locator(".av-search-empty")).toBeVisible();
      await expect(pending).toHaveCount(0);
      await expect(page.getByTestId("home-app")).toHaveCount(0);
      await search.press("Escape");
      await expect(pending).toContainText("朝のノート");
      await expect(search).toBeFocused();
    });

    for (const scenario of ["focused", "desktop", "other-control", "scrolled"] as const) test(scenario === "focused" || scenario === "desktop"
      ? "a focused install transfers focus to its offscreen app after a large reorder on " + (scenario === "desktop" ? "desktop" : "mobile")
      : scenario === "other-control"
        ? "a completed offscreen app does not take focus from the search field"
        : "a completed offscreen app preserves the scroll position after the person scrolls",
    async ({ page }) => {
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const id = "gip_000000000000000b";
      const appId = "cap_zzztarget";
      await page.addInitScript(({ key, id }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: id, at: Date.now() - 1_000 }]));
      }, { key: portableActivityKey(), id });
      let complete = false;
      let homeReads = 0;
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
        { capsuleId: appId, name: "ZzzTarget", role: "owner", state: "installed", applied: true, screens: [] },
      ];
      await page.route("**/api/v1/apps**", (route) => {
        homeReads++;
        return route.fulfill({ json: { projection: "home", apps: complete ? reordered : baseline } });
      });
      await page.route("**/api/v1/install-plans/*", (route) =>
        route.fulfill({ json: installStatus(id, "ZzzTarget", complete ? "complete" : "installing") }));

      await page.setViewportSize(scenario === "desktop" ? { width: 1280, height: 720 } : { width: 375, height: 812 });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const receipt = page.getByTestId("home-install-activity").getByRole("link");
      await expect(receipt).toContainText("Installing");
      await receipt.focus();
      const search = page.locator('input[name="homeSearch"]');
      if (scenario === "other-control") {
        await search.focus();
        await expect(search).toBeFocused();
      } else if (scenario === "scrolled") {
        await page.evaluate(() => window.scrollTo({ top: 160, behavior: "instant" }));
        expect(await page.evaluate(() => window.scrollY)).toBe(160);
      }
      const scrollBeforeCompletion = await page.evaluate(() => window.scrollY);

      complete = true;
      await page.clock.fastForward(8_100);
      const installedTile = page.locator(`[data-capsule-id="${appId}"] .av-tile`);
      await expect(receipt).toHaveCount(0);
      await expect.poll(() => homeReads).toBe(2);
      if (scenario === "other-control") {
        await expect(search).toBeFocused();
        await expect(installedTile).toHaveCount(0);
      } else if (scenario === "scrolled") {
        expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeCompletion);
        await expect(installedTile).toHaveCount(0);
      } else {
        await expect(installedTile).toBeAttached();
        await expect(installedTile).toBeFocused();
        const withinFixedChrome = await installedTile.evaluate((tile) => {
          const rect = tile.getBoundingClientRect();
          const header = document.querySelector(".topbar")!.getBoundingClientRect().bottom;
          const tabs = document.querySelector(".mobile-tabs")?.getBoundingClientRect();
          return rect.top >= header && rect.bottom <= (tabs?.height ? tabs.top : innerHeight);
        });
        expect(withinFixedChrome).toBe(true);
      }
      expect(await page.getByTestId("home-app").count()).toBeLessThan(reordered.length);
      expect(homeReads).toBe(2);
    });

    for (const staggered of [false, true]) test(staggered
      ? "two completions recheck only an app missing from the in-flight inventory"
      : "two completions share one inventory refresh without dropping an icon",
    async ({ page }) => {
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      const ids = ["gip_0000000000000008", "gip_0000000000000009"];
      const otherId = "gip_000000000000000a";
      const startOther = Promise.withResolvers<void>();
      await page.addInitScript(({ key, ids }) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify(ids.map((attemptId) => ({ attemptId, at: Date.now() - 1_000 }))));
      }, { key: portableActivityKey(), ids: [...ids, otherId] });
      let complete = false;
      let inventories = 0;
      const listingStarted = Promise.withResolvers<void>();
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const names = ["Garden", "Notes"];
      await page.route("**/api/v1/apps**", async (route) => {
        const read = ++inventories;
        if (read === 2) {
          listingStarted.resolve();
          await first.promise;
        }
        if (read === 3) await second.promise;
        const count = read === 1 ? 0 : read === 2 && staggered ? 1 : 2;
        return route.fulfill({ json: {
          projection: "home",
          apps: names.slice(0, count).map((name) => ({
            capsuleId: "cap_" + name.toLowerCase(), name, role: "owner", state: "installed", applied: true, screens: [],
          })),
        } });
      });
      await page.route("**/api/v1/install-plans/*", async (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        if (id === otherId) {
          await startOther.promise;
          return route.fulfill({ json: installStatus(id, "Sketch", complete ? "installing" : "preparing") });
        }
        // Status responses can arrive in the opposite order to the list.
        if (complete && staggered && id === ids[0]) await listingStarted.promise;
        return route.fulfill({ json: installStatus(id, names[ids.indexOf(id)]!, complete ? "complete" : "installing") });
      });
      try {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        const statuses = page.getByTestId("home-install-activity");
        await expect(statuses).toHaveCount(2);
        // Offset the next status read so it lands during the inventory refresh.
        await page.clock.fastForward(2_000);
        startOther.resolve();
        const sketch = statuses.getByRole("link", { name: /Sketch/ });
        await expect(sketch).toContainText("Preparing");
        const notes = statuses.getByRole("link", { name: /Notes/ });
        await notes.focus();
        complete = true;
        await page.clock.fastForward(6_100);
        await expect(statuses.getByText("Refreshing")).toHaveCount(2);
        await expect(notes).toBeFocused();
        await expect.poll(() => inventories).toBe(2);
        await page.clock.fastForward(2_100);
        await expect(sketch).toContainText("Installing");
        first.resolve();
        if (staggered) {
          await expect.poll(() => inventories).toBe(3);
          await expect(page.getByTestId("home-app")).toHaveCount(1);
          await expect(notes).toBeFocused();
          second.resolve();
        }
        await expect(page.getByTestId("home-app")).toHaveCount(2);
        await expect(statuses).toHaveCount(1);
        await expect(sketch).toBeVisible();
        await expect(page.locator('[data-capsule-id="cap_notes"] .av-tile')).toBeFocused();
        await page.clock.fastForward(60_000);
        expect(inventories).toBe(staggered ? 3 : 2);
      } finally {
        listingStarted.resolve();
        startOther.resolve();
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
        await page.route(url => url.pathname.startsWith("/api/v1/install-plans/"), route => {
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
      await page.route("**/api/v1/install-plans/*", async (route) => {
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
      await expect(nestedCard.getByRole("button", { name: "Install Needle beta app 01" })).toBeVisible();
      await page.locator('select[name="storeSource"]').selectOption(`${origin}/tcs-fixture/alpha`);
      const foreignCard = page.locator("[data-tcs-listing-id]").filter({ hasText: "Needle alpha app 03" }).first();
      await expect(foreignCard.getByRole("button", { name: "Install Needle alpha app 03" })).toBeVisible();
      const expiredCard = page.locator("[data-tcs-listing-id]").filter({ hasText: "Needle alpha app 04" }).first();
      await expect(expiredCard.getByRole("button", { name: "Install Needle alpha app 04" })).toBeVisible();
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
