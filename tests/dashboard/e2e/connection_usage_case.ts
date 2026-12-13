/** Browser regressions for read-only provider usage on the Connections page. */
import { expect, test } from "@playwright/test";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../providers/credential-recipes.generated.ts";
import {
  PORTABLE_APPS,
  PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS,
  PORTABLE_PERSONAL_CONNECTIONS,
} from "./fixture-data.ts";
import type { DashboardE2EMode } from "./traffic-policy.ts";

const CONNECTION = PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1];

function usageResponse(used: number) {
  return {
    usage: {
      status: "available",
      provider: "cloudflare",
      asOf: "2026-12-12T00:00:00.000Z",
      quotas: [{ key: "requests", label: "Requests", used, limit: 10, unit: "runs" }],
    },
  };
}

export function registerConnectionUsageCase(mode: DashboardE2EMode): void {
  test.describe("Connection provider usage recovery", () => {
    test.skip(mode !== "portable", "uses the read-only portable API fixture");

    test("saved connections open while setup is pending and opening Add is cancellable", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.setViewportSize({ width: 375, height: 740 });
      const release = Promise.withResolvers<void>();
      const writes: string[] = [];
      let recipeReads = 0;
      let formDownloads = 0;
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        if (request.method() !== "GET") writes.push(pathname);
        if (/^\/assets\/ConnectionCreateForm-.*\.js$/u.test(pathname)) formDownloads++;
      });
      await page.route(url => url.pathname === "/api/v1/credential-recipes", async route => {
        recipeReads++;
        await release.promise;
        return route.fulfill({ json: { recipes: REFERENCE_CREDENTIAL_RECIPES, oauthHelpers: [] } });
      });
      await page.route(url => url.pathname === "/api/v1/connections", route =>
        route.fulfill({ json: { connections: PORTABLE_PERSONAL_CONNECTIONS } }));
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const row = page.locator(".conn-details").filter({ hasText: PORTABLE_PERSONAL_CONNECTIONS[0].displayName });
      const add = page.locator("[data-add-connection]");
      const close = page.getByRole("button", { name: "Close", exact: true });
      try {
        await expect.poll(() => recipeReads).toBe(1);
        await expect(row).toBeVisible();
        await row.locator("summary").click();
        await expect(row).toHaveAttribute("open", "");
        await expect(row.getByTestId("conn-reconnect-btn")).toHaveCount(0);
        expect(formDownloads).toBe(0);
        await add.click();
        await expect(close).toBeVisible();
        await expect(page.locator("#connection-provider")).toHaveCount(0);
        await close.click();
        await expect(add).toBeFocused();
      } finally {
        release.resolve();
      }
      await expect(row).toHaveAttribute("open", "");
      await add.press("Enter");
      await expect(page.locator("#connection-provider")).toBeFocused();
      await close.click();
      await expect(add).toBeFocused();
      expect(recipeReads).toBe(1);
      expect(formDownloads).toBe(1);
      expect(writes).toEqual([]);
    });

    test("only nearby usage badges load eagerly and any row can be opened directly", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const connections = Array.from({ length: 20 }, (_, i) => ({
        ...PORTABLE_PERSONAL_CONNECTIONS[0], id: "pc_scroll_" + i, displayName: "Account " + (i + 1),
      }));
      const reads: string[] = [];
      await page.route(url => url.pathname === "/api/v1/connections", route =>
        route.fulfill({ json: { connections } }));
      await page.route(url => /^\/api\/v1\/connections\/pc_scroll_\d+\/usage$/u.test(url.pathname), route => {
        reads.push(new URL(route.request().url()).pathname.split("/")[4]!);
        return route.fulfill({ json: usageResponse(3) });
      });
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const rows = page.locator(".conn-details");
      await expect(rows).toHaveCount(20);
      await expect(rows.first().getByTestId("conn-usage-inline")).toHaveText("3 / 10 runs");
      await expect(rows.nth(11)).not.toBeInViewport();
      expect(reads).not.toContain("pc_scroll_11");
      await rows.nth(11).scrollIntoViewIfNeeded();
      await expect(rows.nth(11).getByTestId("conn-usage-inline")).toHaveText("3 / 10 runs");
      await rows.last().scrollIntoViewIfNeeded();
      await rows.last().locator("summary").click();
      await expect(rows.last().getByTestId("connection-usage-summary")).toContainText("3 / 10 runs");
      await rows.first().scrollIntoViewIfNeeded();
      await expect(rows.first()).toBeInViewport();
      expect(reads).toContain("pc_scroll_19");
      expect(reads).not.toContain("pc_scroll_18");
      expect(new Set(reads).size).toBe(reads.length);
    });

    test("a failed usage read retries once in place and keeps focus while pending", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let usageReads = 0;
      const retryStarted = Promise.withResolvers<void>();
      const releaseRetry = Promise.withResolvers<void>();
      const writes: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.startsWith("/api/v1/") && request.method() !== "GET") {
          writes.push(`${request.method()} ${url.pathname}`);
        }
      });
      await page.route(
        (url) => url.pathname === `/api/v1/connections/${CONNECTION.id}/usage`,
        async (route) => {
          usageReads++;
          if (usageReads === 1) {
            return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
          }
          if (usageReads === 2) {
            retryStarted.resolve();
            await releaseRetry.promise;
            return route.fulfill({ json: usageResponse(3) });
          }
          return route.fulfill({ status: 500, json: { error: "duplicate_usage_read" } });
        },
      );

      try {
        await page.goto("/connections", { waitUntil: "domcontentloaded" });
        const connection = page.locator(".conn-details").filter({ hasText: CONNECTION.displayName });
        await expect(connection).toBeVisible();
        await expect.poll(() => usageReads).toBe(1);
        await connection.locator("summary").click();
        const usageReadState = connection.locator(".conn-detail-body > .conn-apps[aria-busy]");
        await expect(usageReadState.getByText("Usage unavailable", { exact: true })).toBeVisible();

        const retry = usageReadState.getByRole("button", { name: "Retry usage", exact: true });
        await retry.click();
        await retryStarted.promise;
        await expect(usageReadState.getByRole("status")).toHaveText("Loading…");
        await expect(retry).toHaveAttribute("aria-disabled", "true");
        await expect(retry).toBeFocused();

        // aria-disabled keeps focusable feedback; a rapid second activation is
        // ignored by the in-flight guard and does not dispatch another GET.
        await retry.evaluate((button: HTMLButtonElement) => button.click());
        await expect(retry).toBeFocused();
        expect(usageReads).toBe(2);

        releaseRetry.resolve();
        await expect(connection.getByTestId("connection-usage-summary")).toContainText("3 / 10 runs");
        await expect(connection.locator("[data-testid='conn-usage-inline']")).toContainText("3 / 10 runs");
        await expect(connection.locator("summary")).toBeFocused();
        expect(usageReads).toBe(2);
        expect(writes).toEqual([]);
      } finally {
        releaseRetry.resolve();
      }
    });

    test("a late response for the prior list revision cannot replace the current summary", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let listReads = 0;
      let usageReads = 0;
      const oldReadStarted = Promise.withResolvers<void>();
      const releaseOldRead = Promise.withResolvers<void>();
      const oldReadReturned = Promise.withResolvers<void>();
      const writes: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.startsWith("/api/v1/") && request.method() !== "GET") {
          writes.push(`${request.method()} ${url.pathname}`);
        }
      });
      await page.route(
        (url) => url.pathname === "/api/v1/connections" && !url.searchParams.has("projection"),
        async (route) => {
          listReads++;
          const direct = PORTABLE_PERSONAL_CONNECTIONS[0];
          const operator = PORTABLE_PERSONAL_CONNECTIONS[1];
          const updatedAt = listReads === 1 ? "2026-12-01T00:00:00.000Z" : "2026-12-02T00:00:00.000Z";
          return route.fulfill({
            json: { connections: [{ ...direct, updatedAt }, operator] },
          });
        },
      );
      await page.route(
        (url) => url.pathname === `/api/v1/connections/${CONNECTION.id}/usage`,
        async (route) => {
          usageReads++;
          if (usageReads === 1) {
            oldReadStarted.resolve();
            await releaseOldRead.promise;
            await route.fulfill({ json: usageResponse(1) });
            oldReadReturned.resolve();
            return;
          }
          return route.fulfill({ json: usageResponse(8) });
        },
      );

      const check = "/api/v1/connections/" + CONNECTION.id + "/test";
      await page.route(url => url.pathname === check, route => {
        expect(route.request().method()).toBe("POST");
        return route.fulfill({ json: { status: "verified" } });
      });
      try {
        await page.goto("/connections", { waitUntil: "domcontentloaded" });
        await oldReadStarted.promise;
        const connection = page.locator(".conn-details").filter({ hasText: CONNECTION.displayName });
        await connection.locator("summary").click();
        const retained = await connection.elementHandle();
        await expect(connection.getByRole("button", { name: "Retry usage" })).toHaveCount(0);
        // Simulate the explicit connection check that refreshes this same
        // list, while the old revision's provider read is still outstanding.
        await connection.getByRole("button", { name: "Test connection", exact: true }).click();
        const pill = connection.getByTestId("conn-usage-inline");
        await expect(pill).toHaveText("8 / 10 runs");
        expect(listReads).toBe(2);
        expect(usageReads).toBe(2);
        expect(await retained?.evaluate(node => node.isConnected && node.hasAttribute("open"))).toBe(true);
        releaseOldRead.resolve();
        await oldReadReturned.promise;
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await expect(pill).toHaveText("8 / 10 runs");
        expect(writes).toEqual(["POST " + check]);
      } finally {
        releaseOldRead.resolve();
      }
    });

    for (const moveOn of [false, true]) test(moveOn
      ? "a late connection app link never takes focus from a new selection"
      : "returning from an app restores its expanded connection and list position",
    async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 640 });
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const connections = Array.from({ length: 20 }, (_, index) => ({
        ...PORTABLE_PERSONAL_CONNECTIONS[0],
        id: `pc_return_${index}`,
        displayName: `Account ${index + 1}`,
      }));
      const selected = connections[19]!;
      let returning = false;
      const releaseBindings = Promise.withResolvers<void>();
      const usageReads: string[] = [];
      await page.route(url => /^\/api\/v1\/connections\/pc_return_\d+\/usage$/u.test(url.pathname), route => {
        if (returning) usageReads.push(new URL(route.request().url()).pathname.split("/")[4]!);
        return route.fulfill({ json: usageResponse(3) });
      });
      await page.route(url => url.pathname === "/api/v1/connections", route =>
        route.fulfill({ json: { connections } }));
      await page.route(
        url => url.pathname === "/api/v1/apps",
        route => route.fulfill({ json: { apps: PORTABLE_APPS.map((app) => ({ ...app, role: "owner" })) } }),
      );
      await page.route(
        url => /^\/api\/v1\/capsules\/cap_(?:repository_office|beta_office)\/provider-bindings$/u.test(url.pathname),
        async route => {
          if (returning) await releaseBindings.promise;
          const capsuleId = new URL(route.request().url()).pathname.split("/")[4]!;
          return route.fulfill({ json: { providerBindingSet: {
            id: `pbs_${capsuleId}`,
            workspaceId: capsuleId === "cap_beta_office" ? "ws_beta" : "ws_alpha",
            capsuleId,
            environment: "production",
            bindings: [{
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              connectionId: selected.id,
            }],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          } } });
        },
      );

      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const row = page.locator(".conn-details").filter({ hasText: selected.displayName });
      await expect(row).toBeVisible();
      expect(await page.evaluate(() => history.state?.takosumiConnectionListReturn)).toBeUndefined();
      await page.locator(".conn-details").nth(16).locator("summary").click();
      await row.scrollIntoViewIfNeeded();
      await row.locator("summary").click();
      const appLink = row.getByRole("link", { name: "Repository Office", exact: true });
      await expect(appLink).toBeVisible();
      await appLink.evaluate(link => link.scrollIntoView({ block: "center" }));
      const position = await appLink.evaluate(link => ({
        row: link.closest("details")!.querySelector("summary")!.getBoundingClientRect().top,
        link: link.getBoundingClientRect().top,
      }));
      await appLink.click();
      await expect(page).toHaveURL(/\/apps\/cap_repository_office$/u);
      await expect(page.getByTestId("app-page")).toBeVisible();

      returning = true;
      const returned = page.locator(".conn-details").filter({ hasText: selected.displayName });
      try {
        await page.goBack();
        await expect(page).toHaveURL(/\/connections$/u);
        await expect(returned).toHaveAttribute("open", "");
        await expect(returned.locator("summary")).toBeFocused();
        await expect(returned.locator("summary")).toBeInViewport();
        await expect(page.locator(".conn-details[open]")).toHaveCount(1);
        // Restoring just one disclosure changes the document height. Until
        // its metadata arrives, the last row can hit the end of the document.
        await expect.poll(() => returned.locator("summary").evaluate((node, saved) => {
          const top = node.getBoundingClientRect().top;
          const remaining = document.documentElement.scrollHeight - innerHeight - scrollY;
          return Math.abs(top - Math.max(saved, top - remaining));
        }, position.row)).toBeLessThanOrEqual(2);
        if (moveOn) await page.keyboard.press("Shift+Tab");
      } finally {
        releaseBindings.resolve();
      }
      const restoredLink = returned.getByRole("link", { name: "Repository Office", exact: true });
      await expect(restoredLink).toBeVisible();
      if (moveOn) {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(page.locator(".conn-details").nth(18).locator("summary")).toBeFocused();
      } else {
        await expect(restoredLink).toBeFocused();
        await expect.poll(() => restoredLink.evaluate((node, saved) =>
          Math.abs(node.getBoundingClientRect().top - saved), position.link)).toBeLessThanOrEqual(2);
      }
      expect(usageReads).not.toContain("pc_return_16");
      expect(usageReads).not.toContain(selected.id);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(returned).toBeVisible();
      await expect(page.locator(".conn-details[open]")).toHaveCount(0);
    });
  });
}
