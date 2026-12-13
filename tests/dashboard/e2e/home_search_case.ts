import { expect, test, type Page } from "@playwright/test";
import { PORTABLE_APPS } from "./fixture-data.ts";

function app(id: string, name: string) {
  return { ...PORTABLE_APPS[0], capsuleId: id, name, displayName: name, screens: [] };
}
function heldResponse() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}
async function openHome(page: Page) {
  await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("searchbox", { name: "Search your apps" })).toBeVisible();
  return page.getByTestId("home-apps");
}

export function registerHomeSearchCases(mode: string): void {
  test.describe("Home server search", () => {
    test.skip(mode !== "portable", "synthetic account fixtures; no live account reads");

    test("returning from the Store keeps it visible until the Home app list arrives", async ({ page }) => {
      const initialTime = Date.parse("2026-12-09T00:00:00Z");
      await page.clock.setFixedTime(initialTime);
      const entered = Promise.withResolvers<void>();
      const release = heldResponse();
      let reads = 0;
      const writes: string[] = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/v1/") && request.method() !== "GET") writes.push(path);
      });
      await page.route(url => url.pathname === "/api/v1/apps" && url.search === "?projection=home", async route => {
        if (++reads === 1) return route.fulfill({ json: { apps: [app("initial", "Initial app")] } });
        entered.resolve();
        await release.ready;
        return route.fulfill({ json: { apps: [app("current", "Current app")] } });
      });
      const home = await openHome(page);
      await expect(home.getByTestId("home-app")).toContainText("Initial app");
      const documentMarker = await page.evaluateHandle(() => document.querySelector(".app-shell"));
      const nav = page.locator(".sidebar-nav");
      await nav.getByRole("link", { name: "Store", exact: true }).click();
      const store = page.getByRole("heading", { name: "Store", exact: true });
      await expect(store).toBeVisible();
      const progress = page.locator(".route-progress");
      const animation = () => progress.evaluate(node => getComputedStyle(node, "::before").animationName);
      expect(await animation()).toBe("none");
      await page.clock.setFixedTime(initialTime + 11_000);
      try {
        await nav.getByRole("link", { name: "Home", exact: true }).focus();
        await page.keyboard.press("Enter");
        await entered.promise;
        await expect(store).toBeVisible({ timeout: 1_000 });
        await expect(progress).toHaveClass(/\bactive\b/u);
        expect(await animation()).toBe("route-progress-slide");
        expect(await progress.evaluate(node => {
          const color = getComputedStyle(node, "::before").backgroundColor;
          const muted = getComputedStyle(node).getPropertyValue("--tg-fg-muted").trim();
          const sample = document.createElement("span");
          sample.style.color = muted;
          node.append(sample);
          try {
            return color === getComputedStyle(sample).color;
          } finally {
            sample.remove();
          }
        })).toBe(true);
        await expect(page.locator(".auth-loading, [data-route-pending], .av-tile-skel")).toHaveCount(0);
      } finally {
        release.release();
      }
      await expect(home.getByTestId("home-app")).toContainText("Current app");
      await expect(page.getByRole("main")).toBeFocused();
      await expect(page.getByRole("main")).toHaveCSS("outline-style", "none");
      expect(await documentMarker.evaluate(node => node?.isConnected)).toBe(true);
      expect(await animation()).toBe("none");
      // Within the existing app-list cache lifetime a second round trip needs
      // neither another read nor another document.
      await nav.getByRole("link", { name: "Store", exact: true }).click();
      await expect(store).toBeVisible();
      await nav.getByRole("link", { name: "Home", exact: true }).click();
      await expect(home.getByTestId("home-app")).toContainText("Current app");
      expect(await documentMarker.evaluate(node => node?.isConnected)).toBe(true);
      expect(reads).toBe(2);
      expect(writes).toEqual([]);
    });

    test("switching primary tabs preserves both searches without reloading the Store catalogue", async ({ page, baseURL }) => {
      const origin = new URL(baseURL!).origin;
      const store = origin + "/tab-store";
      const writes: string[] = [];
      let catalogueReads = 0;
      await page.addInitScript(base => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("tcs.stores", JSON.stringify([base]));
      }, store);
      await page.setViewportSize({ width: 375, height: 740 });
      page.on("request", request => {
        if (request.method() !== "GET") writes.push(request.method());
      });
      await page.route(store + "/**", route => {
        catalogueReads++;
        return route.fulfill({ json: { items: [{
          id: "test/calendar",
          source: { git: "https://github.com/example/calendar.git", path: "." },
          name: { en: "Calendar", ja: "カレンダー" },
          description: { en: "Schedule meetings", ja: "予定" },
          suggestedName: "Calendar",
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
        }] } });
      });
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route => {
        const q = new URL(route.request().url()).searchParams.get("q");
        return route.fulfill({ json: {
          projection: "home", apps: [app("office", "Paper notebook")], ...(q ? { appliedQuery: q } : {}),
        } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.locator('input[name="homeSearch"]');
      const search = page.locator('input[name="storeSearch"]');
      const tabs = page.locator(".mobile-tabs");
      await home.fill("Paper");
      await tabs.getByRole("link", { name: "Store" }).click();
      await expect(page.locator(".tcs-card-open")).toHaveText("Calendar");
      await search.fill("meeting");
      await tabs.getByRole("link", { name: "Account" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Account");
      await tabs.getByRole("link", { name: "Home" }).click();
      await expect(home).toHaveValue("Paper");
      await expect(page.getByTestId("home-app")).toContainText("Paper notebook");
      await tabs.getByRole("link", { name: "Store" }).click();
      await expect(search).toHaveValue("meeting");
      await expect(page.locator(".tcs-card-open")).toHaveText("Calendar");
      expect(catalogueReads).toBe(1);
      expect(await page.evaluate(() => JSON.stringify([
        location.href, history.state, sessionStorage, localStorage,
      ]))).not.toMatch(/Paper|meeting/u);
      await page.goBack();
      await expect(home).toHaveValue("Paper");
      await page.goForward();
      await expect(search).toHaveValue("meeting");
      expect(catalogueReads).toBe(1);
      // An explicit return from setup is a fresh Home visit, so an old
      // search cannot conceal a newly installing app.
      await page.locator(".iv-git-link").click();
      await expect(page).toHaveURL(/\/new\?entry=git$/u);
      await tabs.getByRole("link", { name: "Home" }).click();
      await expect(home).toHaveValue("");
      await tabs.getByRole("link", { name: "Store" }).click();
      await expect(search).toHaveValue("meeting");
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(search).toHaveValue("");
      await expect(page.locator(".tcs-card-open")).toHaveText("Calendar");
      expect(catalogueReads).toBe(2);
      await tabs.getByRole("link", { name: "Home" }).click();
      await expect(home).toHaveValue("");
      expect(writes).toEqual([]);
    });

    for (const [description, update] of [
      ["a late Home search preserves the open menu and uses the refreshed app role", "same"],
      ["a removed Home action returns keyboard focus to the remaining menu", "remove-action"],
      ["a removed Home search result cannot leave an actionable menu behind", "replace"],
    ] as const) test(description, async ({ page }) => {
      const retained = update !== "replace";
      const release = heldResponse();
      const pending = Promise.withResolvers<void>();
      const writes: string[] = [];
      const id = "cap_repository_office";
      page.on("request", request => {
        if (request.method() !== "GET") writes.push(request.method());
      });
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", async route => {
        const q = new URL(route.request().url()).searchParams.get("q");
        if (!q) return route.fulfill({ json: { projection: "home", apps: [app(id, "Office")] } });
        pending.resolve();
        await release.ready;
        return route.fulfill({ json: {
          projection: "home", appliedQuery: q,
          apps: retained
            ? [{ ...app(id, "Office refreshed"), role: "member" }]
            : [app("cap_beta_office", "Different Office")],
        } });
      });
      const home = await openHome(page);
      await page.setViewportSize({ width: 375, height: 740 });
      const tile = home.locator('[data-capsule-id="cap_repository_office"]');
      const settings = tile.getByRole("menuitem", { name: "Manage & settings" });
      try {
        await home.getByRole("searchbox").fill("Office");
        await pending.promise;
        await tile.locator(".av-tile").focus();
        await page.keyboard.press("Shift+F10");
        await expect(settings).toBeFocused();
        const uninstall = tile.getByRole("menuitem", { name: "Uninstall" });
        await expect(uninstall).toBeVisible();
        if (update === "remove-action") {
          await page.keyboard.press("End");
          await expect(uninstall).toBeFocused();
        }
      } finally {
        release.release();
      }
      if (retained) {
        await expect(tile).toContainText("Office refreshed");
        await expect(settings).toBeFocused();
        await expect(tile.getByRole("menuitem", { name: "Uninstall" })).toHaveCount(0);
        await page.keyboard.press("Enter");
        await expect(page).toHaveURL(url => url.pathname === "/apps/" + id && !url.hash && !url.search);
      } else {
        await expect(home.getByTestId("home-app")).toContainText("Different Office");
        await expect(tile).toHaveCount(0);
        await expect(home.getByRole("menu")).toHaveCount(0);
      }
      expect(writes).toEqual([]);
    });

    test("a stalled home app list offers Retry and then loads with reads only", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      const held = heldResponse();
      const reads: string[] = [];
      const mutations: string[] = [];
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET") mutations.push(path);
        if (path !== "/api/v1/apps") return route.fallback();
        reads.push(request.method());
        if (reads.length === 1) {
          await held.ready;
          return route.abort().catch(() => {});
        }
        return route.fulfill({ json: { apps: [app("recovered", "Recovered app")] } });
      });
      try {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        await expect.poll(() => reads.length).toBe(1);
        await page.clock.fastForward(30_100);
        const home = page.getByTestId("home-apps");
        const retry = home.getByRole("button", { name: "Retry", exact: true });
        await expect(retry).toBeVisible();
        expect(reads).toEqual(["GET"]);
        await retry.click();
        await expect(home.getByTestId("home-app")).toContainText("Recovered app");
        expect(reads).toEqual(["GET", "GET"]);
        expect(mutations).toEqual([]);
      } finally {
        held.release();
      }
    });

    test("an empty home offers the Store without a broken sample shortcut or write requests", async ({ page }) => {
      const writes: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && path.startsWith("/api/")) writes.push(path);
      });
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.route("**/api/v1/apps**", (route) => route.fulfill({ json: { apps: [] } }));
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await expect(home.getByRole("heading", { level: 1, name: "No apps yet" })).toBeVisible();
      await expect(home.getByRole("link", { name: "Find apps" })).toHaveAttribute("href", "/new");
      await expect(home.getByRole("searchbox")).toHaveCount(0);
      await expect(home.getByRole("link", { name: "Try a sample", exact: true })).toHaveCount(0);
      await home.getByRole("link", { name: "Find apps", exact: true }).click();
      await expect(page).toHaveURL(/\/new$/u);
      expect(writes).toEqual([]);
    });

    test("applied-query search follows an empty candidate page without showing false no-results", async ({ page }) => {
      const held = heldResponse();
      let waiting = false;
      const queries: string[] = [];
      await page.route("**/api/v1/apps**", async (route) => {
        const url = new URL(route.request().url());
        const q = url.searchParams.get("q");
        if (!q) return route.fulfill({ json: { apps: [app("initial", "Initial app")] } });
        queries.push(q);
        if (!url.searchParams.has("cursor")) return route.fulfill({ json: { apps: [], appliedQuery: q, nextCursor: "last" } });
        waiting = true;
        await held.ready;
        return route.fulfill({ json: { apps: [app("archive", "Archive app")], appliedQuery: q } });
      });
      try {
        const home = await openHome(page);
        await page.getByRole("searchbox").fill("Archive");
        await expect.poll(() => waiting).toBe(true);
        await expect(home.locator(".av-search-empty")).toHaveCount(0);
        await expect(home.locator(".av-home-loading")).toBeVisible();
        held.release();
        await expect(home.getByTestId("home-app")).toContainText("Archive app");
        await expect(home.locator(".av-home-loading")).toHaveCount(0);
        await expect(home.locator(".av-search-empty")).toHaveCount(0);
        expect(queries).toEqual(["archive", "archive"]);
      } finally { held.release(); }
    });

    for (const oldFailsFirst of [false, true]) test(oldFailsFirst
      ? "a route waits for the selected language when the previous dictionary fails first"
      : "an in-flight route follows a language change even if the previous dictionary fails", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.goto("/");
      await expect(page.getByTestId("home-app").first()).toBeVisible();
      const held = heldResponse();
      const started = Promise.withResolvers<void>();
      const lateLanguage = /\/assets\/ja-[^/]+\.js$/u;
      const english = heldResponse();
      if (oldFailsFirst) await page.route(/\/assets\/en-[^/]+\.js$/u, async route => {
        await english.ready;
        await route.fallback();
      });
      const reloads: string[] = [];
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("request", request => {
        if (request.isNavigationRequest()) reloads.push(new URL(request.url()).pathname);
      });
      await page.route(lateLanguage, async route => {
        started.resolve();
        await held.ready;
        await route.abort();
      });
      try {
        await page.locator('.mobile-tabs a[href="/account"]').click();
        await started.promise;
        await page.locator(".topbar-user").click();
        await page.getByRole("button", { name: "English", exact: true }).click();
        if (oldFailsFirst) {
          await expect(page.locator(".user-menu-lang[aria-busy]")).toHaveAttribute("aria-busy", "true");
        } else {
          // The old request is still stalled. The loaded language can open Account immediately.
          await expect(page.locator("main h1")).toHaveText("Account", { timeout: 3_000 });
        }
        const retired = page.waitForEvent("requestfailed", request => lateLanguage.test(request.url()));
        held.release();
        await retired;
        if (oldFailsFirst) {
          // Give the failed import a turn to settle before allowing the new language to finish.
          await page.evaluate(() => new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          english.release();
        }
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        await expect(page.locator('select[name="language"]')).toHaveValue("en");
        await expect(page.locator("main h1")).toHaveText("Account");
        expect(reloads).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        held.release();
        english.release();
      }
    });

    test("phone Home and Store only fetch the selected entry language until a full page opens", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.setViewportSize({ width: 390, height: 844 });
      const languages = { ja: new Set<string>(), en: new Set<string>() };
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (/^\/assets\/ja-[^/]+\.js$/u.test(path)) languages.ja.add(path);
        if (/^\/assets\/en-[^/]+\.js$/u.test(path)) languages.en.add(path);
      });
      await page.goto("/");
      await expect(page.getByTestId("home-app").first()).toBeVisible();
      const tabs = page.locator(".mobile-tabs");
      await tabs.locator('a[href="/new"]').click();
      await expect(page.locator(".iv-git-link")).toHaveText("Gitからインストール");
      expect(languages.ja.size).toBe(1);
      expect(languages.en.size).toBe(0);
      await tabs.locator('a[href="/account"]').click();
      await expect(page.locator("main h1")).toHaveText("アカウント");
      const language = page.locator('select[name="language"]');
      await expect(language).toHaveValue("ja");
      expect(languages.ja.size).toBe(2);
      expect(languages.en.size).toBe(0);
      await language.selectOption("en");
      await expect(page.locator("main h1")).toHaveText("Account");
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await tabs.locator('a[href="/"]').click();
      await expect(page.getByRole("searchbox", { name: "Search your apps" })).toBeVisible();
      expect(languages.en.size).toBe(2);
      expect(languages.ja.size).toBe(2);
    });

    test("composing Japanese text keeps the grid stable and submits only the confirmed search", async ({ page }) => {
      const reads: string[] = [];
      await page.clock.install();
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        const q = new URL(route.request().url()).searchParams.get("q");
        if (q) reads.push(q);
        return route.fulfill({ json: {
          projection: "home", apps: [app(q ? "match" : "initial", q || "Initial app")],
          ...(q ? { appliedQuery: q } : {}),
        } });
      });
      const home = await openHome(page);
      const search = home.getByRole("searchbox");
      await search.focus();
      await search.evaluate((field: HTMLInputElement) => {
        field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        field.value = "しゃ";
        field.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }));
      });
      await page.clock.fastForward(500);
      await expect(search).toHaveValue("しゃ");
      await expect(home.getByTestId("home-app")).toContainText("Initial app");
      expect(reads).toEqual([]);
      await search.evaluate((field: HTMLInputElement) => {
        field.value = "写真";
        field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "写真" }));
        field.dispatchEvent(new InputEvent("input", { bubbles: true }));
      });
      await page.clock.fastForward(250);
      await expect(home.getByTestId("home-app")).toContainText("写真");
      await expect(search).toBeFocused();
      expect(reads).toEqual(["写真"]);
      await search.press("Escape");
      await expect(search).toHaveValue("");
      await expect(home.getByTestId("home-app")).toContainText("Initial app");
    });

    test.describe("phone launcher", () => {
      test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

      test("large text keeps the launcher, app management and account navigation usable", async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 640 });
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const writes: string[] = [];
        page.on("request", request => {
          if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.method());
        });
        await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route =>
          route.fulfill({ json: {
            projection: "home", apps: [app("cap_repository_office", "Repository Office"), app("cap_beta_office", "Beta Office")],
          } }));
        await page.goto("/");
        const grid = page.getByTestId("home-apps");
        const tile = grid.locator('[data-capsule-id="cap_repository_office"] .av-tile');
        await expect(tile).toBeVisible();
        // Change text size after the virtual grid has measured its first row.
        // The container width and browser viewport stay identical.
        const layout = grid.locator(".av-home-grid");
        await expect.poll(() => layout.evaluate(el => el.style.gridTemplateColumns !== "")).toBe(true);
        for (const size of ["200%", "100%", "200%"]) {
          await page.evaluate(size => { document.documentElement.style.fontSize = size; }, size);
          await expect.poll(() => layout.evaluate(el => {
            const row = parseFloat(getComputedStyle(el).gridAutoRows);
            return Math.abs(el.clientHeight - row) < 1 && el.scrollHeight <= el.clientHeight + 1 &&
              el.getBoundingClientRect().bottom <= document.querySelector(".app-shell-footer")!.getBoundingClientRect().top;
          })).toBe(true);
        }
        const tabs = page.locator(".mobile-tabs");
        await expect(tabs.getByRole("link")).toHaveCount(4);
        await expect.poll(() => tabs.locator(".mobile-tab-label").evaluateAll(labels =>
          labels.every(el => el.clientWidth >= el.scrollWidth && el.clientHeight >= el.scrollHeight)
        )).toBe(true);
        await expect(page.locator(".wordmark")).toHaveAccessibleName("Takosumi");
        expect(await page.locator(".topbar").evaluate(header => {
          const brand = header.querySelector(".wordmark")!.getBoundingClientRect();
          return brand.width >= 44 && brand.right <= header.querySelector(".topbar-user")!.getBoundingClientRect().left;
        })).toBe(true);
        await expect.poll(() => grid.locator(".av-tile-face").evaluateAll(faces => {
          const rects = faces.map(face => face.getBoundingClientRect());
          return rects.length === 2 && rects.every(r => r.left >= 0 && r.right <= innerWidth) && rects[0]!.right <= rects[1]!.left;
        })).toBe(true);
        await tile.locator(".av-tile-face").tap();
        const management = page.getByTestId("app-management");
        await expect(management).toBeVisible();
        const rows = management.locator(".ap-menu-row");
        await expect(rows.first()).toBeVisible();
        expect(await rows.evaluateAll(links => links.every(link => {
          const r = link.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.height >= 44 && link.scrollWidth <= link.clientWidth + 1;
        }))).toBe(true);
        await page.goBack();
        await expect(tile).toBeFocused();
        await tabs.locator('a[href="/account"]').tap();
        const identity = page.locator(".tg-settings-values .tg-settings-row").first();
        await expect(identity).toBeVisible();
        const title = page.getByRole("heading", { level: 1, name: "Account", exact: true });
        await expect(title).toBeVisible();
        expect(await title.evaluate(heading => heading.getBoundingClientRect().top >=
          document.querySelector(".topbar")!.getBoundingClientRect().bottom)).toBe(true);
        expect(await identity.evaluate(row => row.querySelector("dt")!.getBoundingClientRect().bottom <=
          row.querySelector("dd")!.getBoundingClientRect().top)).toBe(true);
        const lastLink = page.locator(".app-shell-footer a").last();
        await lastLink.focus();
        await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
        await expect(lastLink).toBeFocused();
        expect(await lastLink.evaluate(link => {
          const rect = link.getBoundingClientRect();
          const bar = document.querySelector(".mobile-tabs")!.getBoundingClientRect();
          const reserve = getComputedStyle(document.querySelector(".app-shell-main")!).paddingBottom;
          return parseFloat(reserve) >= bar.height && rect.bottom <= bar.top &&
            link.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
        })).toBe(true);
        expect(writes).toEqual([]);
      });

      test("the right edge of an icon opens it and Back restores a tile on the second page", async ({ page }) => {
        const targetId = "cap_repository_office";
        const rows = Array.from({ length: 100 }, (_, i) =>
          app(i === 99 ? targetId : "entry_" + i, "App " + String(i).padStart(3, "0")));
        const reads: number[] = [];
        const writes: string[] = [];
        page.on("request", request => {
          if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.method());
        });
        await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route => {
          const offset = Number(new URL(route.request().url()).searchParams.get("cursor") || 0);
          reads.push(offset);
          return route.fulfill({ json: {
            projection: "home", apps: rows.slice(offset, offset + 50),
            ...(offset === 0 ? { nextCursor: "50" } : {}),
          } });
        });
        await page.goto("/", { waitUntil: "domcontentloaded" });
        const grid = page.getByTestId("home-apps");
        const tile = grid.locator('[data-capsule-id="cap_repository_office"] .av-tile');
        await expect(grid.getByTestId("home-app").first()).toBeVisible();
        const scrollToEnd = () => page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
        await scrollToEnd();
        await expect.poll(() => reads.length).toBe(2);
        await expect.poll(async () => {
          await scrollToEnd();
          return tile.count();
        }).toBe(1);
        await tile.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
        const top = await tile.evaluate(el => el.getBoundingClientRect().top);
        const face = await tile.locator(".av-tile-face").boundingBox();
        if (!face) throw new Error("Missing app icon");
        await page.touchscreen.tap(face.x + face.width - 3, face.y + 10);
        await expect(page.getByTestId("app-management")).toBeVisible();
        await expect(page).toHaveURL(/\/apps\/cap_repository_office$/u);
        await page.goBack();
        await expect(tile).toBeFocused();
        await expect(tile).toBeInViewport({ ratio: 1 });
        expect(Math.abs(await tile.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThan(2);
        expect(await grid.getByTestId("home-app").count()).toBeLessThan(50);
        expect(reads).toEqual([0, 50]);
        expect(writes).toEqual([]);
      });
    });

    test("Home sends the strict projection selector for browse and applied-query search", async ({ page }) => {
      const selectors: string[] = [];
      await page.route("**/api/v1/apps**", (route) => {
        const url = new URL(route.request().url());
        selectors.push(url.searchParams.get("projection") ?? "");
        const q = url.searchParams.get("q") ?? "";
        return route.fulfill({ json: { projection: "home", apps: [app(q || "initial", q ? "Archive app" : "Initial app")],
          ...(q ? { appliedQuery: q } : {}) } });
      });
      const home = await openHome(page);
      await expect(home.getByTestId("home-app")).toContainText("Initial app");
      await page.getByRole("searchbox").fill("archive");
      await expect(home.getByTestId("home-app")).toContainText("Archive app");
      expect(selectors).toEqual(["home", "home"]);
    });

    test("a delayed old query cannot replace the current search or append stale rows", async ({ page }) => {
      const held = heldResponse();
      let oldStarted = false;
      await page.route("**/api/v1/apps**", async (route) => {
        const q = new URL(route.request().url()).searchParams.get("q");
        if (q === "old") { oldStarted = true; await held.ready; }
        return route.fulfill({ json: { apps: [app(q ?? "initial", q ? `${q} app` : "Initial app")],
          ...(q ? { appliedQuery: q } : {}) } });
      });
      try {
        const home = await openHome(page);
        const search = page.getByRole("searchbox");
        await search.fill("old");
        await expect.poll(() => oldStarted).toBe(true);
        await search.fill("new");
        // Release before the next query's debounce; the old transport is aborted.
        held.release();
        await expect(home.locator('[data-capsule-id="old"]')).toHaveCount(0);
        await expect(search).toHaveValue("new");
        await expect(home.getByTestId("home-app")).toContainText("new app");
        await expect(home.locator('[data-capsule-id="old"]')).toHaveCount(0);
        await expect(home.locator(".av-search-empty")).toHaveCount(0);
      } finally { held.release(); }
    });

    test("legacy ignored-q pages remain searchable and a failed page cannot claim no matches", async ({ page }) => {
      const selectors: string[] = [];
      let fail = true;
      await page.route("**/api/v1/apps**", async (route) => {
        const url = new URL(route.request().url());
        selectors.push(url.searchParams.get("projection") ?? "");
        const q = url.searchParams.get("q");
        if (!q) return route.fulfill({ json: { apps: [app("alpha", "Alpha mail")] } });
        if (!url.searchParams.has("cursor")) {
          // Legacy server deliberately ignores q and omits appliedQuery.
          return route.fulfill({ json: { apps: [app("alpha", "Alpha mail")], nextCursor: "more" } });
        }
        if (q === "missing" && fail) return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
        return route.fulfill({ json: { apps: q === "beta" ? [app("beta", "Beta office")] : [] } });
      });
      const home = await openHome(page);
      const search = page.getByRole("searchbox");
      await search.fill("beta");
      await expect(home.getByTestId("home-app")).toContainText("Beta office");
      await expect(home.locator('[data-capsule-id="alpha"]')).toHaveCount(0);
      await search.fill("missing");
      await expect(home).toContainText("Couldn't load more apps.");
      await expect(home.locator(".av-search-empty")).toHaveCount(0);
      fail = false;
      await home.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(home.locator(".av-search-empty")).toHaveText("No matching apps. Try another name.");
      expect(selectors.length).toBeGreaterThan(0);
      expect(selectors.every((selector) => selector === "home")).toBe(true);
    });

    test("a first search-page failure preserves the search and can retry or clear", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      let unavailable = false;
      let failedReads = 0;
      let healthReads = 0;
      const searches: string[] = [];
      await page.route("**/auth/oidc/session", (route) => {
        healthReads++;
        if (unavailable) {
          failedReads++;
          return route.abort("internetdisconnected");
        }
        return route.fulfill({ json: { authenticated: true } });
      });
      await page.route("**/api/v1/ownership-transfers?**", (route) => {
        const header = "x-takosumi-shared-auth-read";
        const headers = route.request().headers()[header] === "1" ? { [header]: "1" } : undefined;
        return route.fulfill({ headers, json: { ownershipTransfers: [] } });
      });
      await page.route("**/api/v1/apps**", (route) => {
        const request = route.request();
        const q = new URL(request.url()).searchParams.get("q");
        if (q && unavailable) {
          failedReads++;
          return route.abort("internetdisconnected");
        }
        const sharedRead = "x-takosumi-shared-auth-read";
        const headers = request.headers()[sharedRead] === "1" ? { [sharedRead]: "1" } : undefined;
        if (q) {
          searches.push(q);
          return route.fulfill({ headers, json: { apps: [app("matched", "Matching app")], appliedQuery: q } });
        }
        return route.fulfill({ headers, json: { apps: [app("initial", "Initial app")] } });
      });
      const transfers = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/v1/ownership-transfers");
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      const heading = home.getByRole("heading", { level: 1, name: "あなたのアプリ" });
      const search = home.getByRole("searchbox", { name: "アプリを検索" });
      const alert = home.getByRole("alert");
      const retry = alert.getByRole("button", { name: "再試行", exact: true });
      await expect(home.getByTestId("home-app")).toContainText("Initial app");
      expect((await transfers).headers()["x-takosumi-shared-auth-read"]).toBe("1");
      expect(healthReads).toBe(1);

      unavailable = true;
      await search.fill("broken");
      await expect(retry).toBeVisible();
      expect(failedReads).toBeGreaterThan(0);
      expect(searches).toEqual([]);
      expect({
        headingVisible: await heading.isVisible(),
        searchVisible: await search.isVisible(),
        error: await alert.textContent(),
      }).toMatchObject({
        headingVisible: true,
        searchVisible: true,
        error: expect.stringContaining("読み込めませんでした。時間をおいてもう一度お試しください。"),
      });
      await expect(alert).not.toContainText("Hosted session probe");
      await expect(search).toHaveValue("broken");
      await expect(search).toBeFocused();
      await expect(home.locator(".av-search-empty")).toHaveCount(0);

      unavailable = false;
      await retry.click();
      await expect(home.getByTestId("home-app")).toContainText("Matching app");
      await expect(search).toHaveValue("broken");
      await expect(retry).toHaveCount(0);
      expect(searches).toEqual(["broken"]);

      unavailable = true;
      await search.fill("again");
      await expect(retry).toBeVisible();
      unavailable = false;
      await alert.getByRole("button", { name: "検索をクリア", exact: true }).click();
      await expect(search).toHaveValue("");
      await expect(search).toBeFocused();
      await expect(home.getByTestId("home-app")).toContainText("Initial app");
      await expect(retry).toHaveCount(0);
      expect(searches).toEqual(["broken"]);
    });

    test("300 search results keep the rendered tile count bounded and never trigger per-app reads", async ({ page }) => {
      const rows = Array.from({ length: 300 }, (_, index) => app(`library_${index}`, `Library ${String(index).padStart(3, "0")}`));
      const searchPages: string[] = [];
      const detailReads: string[] = [];
      await page.addInitScript(() => {
        const state = globalThis as typeof globalThis & { homeMaxRendered?: number };
        state.homeMaxRendered = 0;
        new MutationObserver(() => {
          state.homeMaxRendered = Math.max(state.homeMaxRendered ?? 0, document.querySelectorAll('[data-testid="home-app"]').length);
        }).observe(document, { childList: true, subtree: true });
      });
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (/^\/api\/v1\/capsules\/[^/]+\/app$/u.test(path)) detailReads.push(path);
      });
      await page.route("**/api/v1/apps**", async (route) => {
        const url = new URL(route.request().url());
        const q = url.searchParams.get("q");
        const start = Number(url.searchParams.get("cursor") ?? "0");
        if (q) searchPages.push(String(start));
        return route.fulfill({ json: { apps: rows.slice(start, start + 50),
          ...(start + 50 < rows.length ? { nextCursor: String(start + 50) } : {}),
          ...(q ? { appliedQuery: q } : {}) } });
      });
      const home = await openHome(page);
      await page.getByRole("searchbox").fill("library");
      await expect.poll(() => searchPages.length).toBe(1);
      await expect(home.locator(".av-home-loading")).toHaveCount(0);
      expect(searchPages).toEqual(["0"]);
      expect(await home.getByTestId("home-app").count()).toBeGreaterThan(0);
      // Each natural scroll requests one more nonempty server page.
      for (let pageCount = 2; pageCount <= 6; pageCount++) {
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await expect.poll(() => searchPages.length).toBe(pageCount);
        await expect(home.locator(".av-home-loading")).toHaveCount(0);
      }
      expect(searchPages).toEqual(["0", "50", "100", "150", "200", "250"]);
      expect(await home.getByTestId("home-app").count()).toBeLessThanOrEqual(120);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expect(home.locator('[data-capsule-id="library_299"]')).toBeVisible();
      expect(await page.evaluate(() => (globalThis as typeof globalThis & { homeMaxRendered: number }).homeMaxRendered)).toBeLessThanOrEqual(120);
      expect(detailReads).toEqual([]);
    });
  });
}
