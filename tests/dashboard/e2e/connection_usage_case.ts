/** Browser regressions for read-only provider usage on the Connections page. */
import { expect, test } from "@playwright/test";
import {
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
  });
}
