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
