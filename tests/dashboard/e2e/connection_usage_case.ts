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

    test("a stopped app review shows held capacity and estimated monthly spend only in the open row", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const url = "https://host.example.com/account/resume/" + "A".repeat(24) + "." + "B".repeat(43);
      const writes: string[] = [];
      page.on("request", request => {
        if (new URL(request.url()).pathname.startsWith("/api/v1/") && request.method() !== "GET") {
          writes.push(request.method());
        }
      });
      await page.route(
        value => value.pathname === `/api/v1/connections/${CONNECTION.id}/usage`,
        route => route.fulfill({ json: { usage: {
          status: "available", provider: "takoform-v1", asOf: "2026-12-29T00:00:00Z",
          periodStart: "2026-12-01T00:00:00Z", periodEnd: "2027-01-01T00:00:00Z",
          budgets: [{
            asset: "USD", limit: "10.00", remaining: "9.95448015", spent: "0.00194053",
            spentIsEstimate: true, held: "0.04357932",
            periodStart: "2026-12-27T12:00:00Z", periodEnd: "2027-01-01T00:00:00Z",
          }],
          resumeUrl: url,
        } } }),
      );
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const row = page.locator(".conn-details").filter({ hasText: CONNECTION.displayName });
      await expect(row.locator("summary")).not.toContainText("$9.95");
      await expect(row.locator("summary")).not.toContainText("Estimated spend");
      await row.locator("summary").click();
      const usage = row.getByTestId("connection-usage-summary");
      await expect(usage).toContainText("Connection allowance (USD)");
      await expect(usage).toContainText("For your monthly account limit, see Billing and usage.");
      await expect(usage).toContainText("$9.95448015");
      await expect(usage).toContainText("Estimated spend this month $0.00194053");
      await expect(usage).toContainText(
        "$0.04357932 reserved. This is already deducted from the available balance. Charges depend on actual usage.",
      );
      await expect(usage).toContainText("Reporting period");
      await expect(usage).toContainText("Allowance period");
      const link = usage.getByRole("link", { name: "Review stopped apps on host.example.com" });
      await expect(link).toHaveAttribute("href", url);
      await expect(link).toHaveAttribute("rel", /noreferrer/u);
      expect(writes).toEqual([]);
    });

    test("install return stays with the workspace that opened provider setup", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const target = "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fnotes.git&ref=main";
      const setup = "/connections?return=" + encodeURIComponent(target);
      const back = page.locator('a[href="' + target + '"]');
      await page.goto(setup);
      await expect(back).toBeVisible();
      await page.goto("/connections?connection_error=oauth_failed");
      await expect(back).toBeVisible();
      await page.evaluate(() => localStorage.setItem("takosumi.currentWorkspaceId", "ws_beta"));
      await page.goto("/connections?connected=1&connection_id=pc_example");
      await expect(page.locator("main .conn-list")).toBeVisible();
      await expect(back).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.installReturn"))).toBeNull();
    });

    test("install return stays with the account that opened provider setup", async ({ page }) => {
      const target = "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fnotes.git&ref=main";
      const back = page.locator('a[href="' + target + '"]');
      await page.goto("/connections?return=" + encodeURIComponent(target));
      await expect(back).toBeVisible();
      await page.goto("/connections?connected=1&connection_id=pc_example");
      await expect(back).toBeVisible();
      await page.route(url => ["/api/v1/dashboard/bootstrap", "/api/v1/account/session/me"].includes(url.pathname), async route => {
        const response = await route.fetch();
        const body = await response.json();
        (body.session ?? body).subject = "sub_another_user";
        await route.fulfill({ response, json: body });
      });
      await page.goto("/connections?connection_error=oauth_failed");
      await expect(page.locator("main .conn-list")).toBeVisible();
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.installReturn"))).toBeNull();
      await expect(back).toHaveCount(0);
    });

    test("schema fields keep false and zero separate from the credential", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const saves: unknown[] = [];
      await page.route(url => url.pathname === "/api/v1/credential-recipes", route =>
        route.fulfill({ json: { recipes: [{
          id: "team", displayName: "Team Cloud", terraformSource: ["private.example/team/cloud"],
          secretPartition: "provider-credentials",
          authModes: { key: {
            env: { CLOUD_KEY: { from: "secret" } },
            presentation: {
              showInConnectionSetup: true,
              providerConfigFields: { replicas: "Replicas", enabled: "Enabled", region: "Region" },
              providerConfigOptions: {
                replicas: { type: "number", required: true },
                enabled: { type: "bool", required: false },
                region: { type: "string", required: false },
              },
            },
          } },
        }], oauthHelpers: [] } }));
      await page.route(url => url.pathname === "/api/v1/connections", route => {
        if (route.request().method() !== "POST") return route.fulfill({ json: { connections: [] } });
        saves.push(route.request().postDataJSON());
        return route.fulfill({ status: 400, json: { error: { code: "invalid_request" } } });
      });
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      await page.locator("[data-add-connection]").click();
      const key = page.locator("#connection-field-CLOUD_KEY");
      await expect(key).toHaveAttribute("type", "password");
      await key.fill("001");
      const replicas = page.locator('[name="field:config:replicas"]');
      await replicas.fill("invalid");
      const save = page.getByRole("button", { name: "Save connection", exact: true });
      await save.click();
      await expect(page.getByText("Check the value for Replicas.")).toBeVisible();
      expect(saves).toEqual([]);
      await replicas.fill("0");
      await page.locator('[name="field:config:enabled"]').selectOption("false");
      await save.click();
      await expect.poll(() => saves.length).toBe(1);
      expect(saves[0]).toMatchObject({
        provider: "private.example/team/cloud", values: { CLOUD_KEY: "001" },
        scopeHints: { providerConfig: { replicas: 0, enabled: false } },
      });
      expect(saves[0]).not.toHaveProperty("scopeHints.providerConfig.region");
    });

    test("provider finder separates private sources from public search and clears draft keys", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.setViewportSize({ width: 375, height: 740 });
      const queries: string[] = [];
      await page.route("https://api.opentofu.org/**", route => {
        queries.push(route.request().url());
        return route.fulfill({ json: [{ type: "provider", addr: "hashicorp/aws" }] });
      });
      await page.route(url => url.pathname === "/api/v1/credential-recipes", route =>
        route.fulfill({ json: { recipes: REFERENCE_CREDENTIAL_RECIPES, oauthHelpers: [] } }));
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      await page.locator("[data-add-connection]").click();
      const finder = page.getByRole("search", { name: "Find a provider or enter its source" });
      const input = finder.getByRole("textbox");
      await input.fill("private.example/hashicorp/aws");
      await input.press("Enter");
      const source = page.locator("#connection-generic-provider");
      await expect(source).toHaveValue("private.example/hashicorp/aws");
      const key = page.locator("#connection-generic-env-value-0");
      await key.fill("demo-only");
      await source.fill("second.example/hashicorp/aws");
      await expect(key).toHaveValue("");
      await input.fill("aws");
      expect(queries).toEqual([]);
      await finder.getByRole("button", { name: "Search", exact: true }).click();
      await finder.getByRole("button", { name: "registry.opentofu.org/hashicorp/aws" }).click();
      await expect(page.locator("#connection-provider")).toHaveValue("aws");
      expect(queries).toEqual(["https://api.opentofu.org/registry/docs/search?q=aws"]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    });

    test("provider finder cannot override the workspace allowlist", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.route(url => url.pathname === "/api/v1/credential-recipes", route =>
        route.fulfill({ json: {
          recipes: REFERENCE_CREDENTIAL_RECIPES,
          allowedProviders: ["hashicorp/aws"],
          oauthHelpers: [],
        } }));
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      await page.locator("[data-add-connection]").click();
      const finder = page.getByRole("search", { name: "Find a provider or enter its source" });
      const input = finder.getByRole("textbox");
      for (const address of ["other.example/hashicorp/aws", "cloudflare/cloudflare"]) {
        await input.fill(address);
        await input.press("Enter");
        await expect(finder).toContainText("unavailable under the current connection policy");
        await expect(page.locator("#connection-provider")).toHaveValue("aws");
        await expect(page.locator("#connection-generic-provider")).toHaveCount(0);
      }
    });

    test("an allowed custom Registry provider can use generic credentials without a guided recipe", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const source = "registry.example.com/team/service";
      const recipe = REFERENCE_CREDENTIAL_RECIPES.find((item) => item.id === "generic-env");
      expect(recipe).toBeDefined();
      const saves: unknown[] = [];
      await page.route(url => url.pathname === "/api/v1/credential-recipes", route =>
        route.fulfill({ json: { recipes: [recipe], allowedProviders: [source], oauthHelpers: [] } }));
      await page.route(url => url.pathname === "/api/v1/connections", route => {
        if (route.request().method() === "POST") {
          saves.push(route.request().postDataJSON());
          return route.fulfill({ status: 400, json: { error: { code: "invalid_request" } } });
        }
        return route.fulfill({ json: { connections: [] } });
      });
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      await page.locator("[data-add-connection]").click();
      const finder = page.getByRole("search", { name: "Find a provider or enter its source" });
      await expect(finder).toBeVisible();
      await finder.getByRole("textbox").fill(source);
      await finder.getByRole("textbox").press("Enter");
      await expect(page.locator("#connection-generic-provider")).toHaveValue(source);
      await expect(page.locator("#connection-generic-provider")).toHaveAttribute("readonly", "");
      await page.locator("#connection-generic-env-name-0").fill("SERVICE_TOKEN");
      await page.locator("#connection-generic-env-value-0").fill("synthetic-only");
      await page.getByRole("button", { name: "Save connection", exact: true }).click();
      await expect.poll(() => saves.length).toBe(1);
      expect(saves[0]).toMatchObject({
        provider: source,
        credentialRecipe: { id: "generic-env", authMode: "env" },
        values: { SERVICE_TOKEN: "synthetic-only" },
      });
    });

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

    test("brief and background visits skip provider reads while an explicit open stays immediate", async ({ page }) => {
      // A visible but closed row must not read live provider usage.
      const start = Date.parse("2026-12-13T00:00:00Z");
      await page.clock.install({ time: start });
      await page.clock.pauseAt(start + 30_000);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.setViewportSize({ width: 375, height: 740 });
      const connections = ["first", "second"].map((label) => ({
        ...PORTABLE_PERSONAL_CONNECTIONS[0], id: "pc_dwell_" + label, displayName: label,
      }));
      const reads: string[] = [];
      await page.route(url => url.pathname === "/api/v1/connections", route =>
        route.fulfill({ json: { connections } }));
      await page.route(url => /^\/api\/v1\/connections\/pc_dwell_\w+\/usage$/u.test(url.pathname), route => {
        reads.push(new URL(route.request().url()).pathname.split("/")[4]!);
        return route.fulfill({ json: usageResponse(3) });
      });
      const visibility = (hidden: boolean) => page.evaluate(value => {
        Object.defineProperty(document, "hidden", { configurable: true, value });
        Object.defineProperty(document, "visibilityState", { configurable: true, value: value ? "hidden" : "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      }, hidden);
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const rows = page.locator(".conn-details");
      await expect(rows).toHaveCount(2);
      await expect(rows.last()).toBeInViewport();
      await page.clock.runFor(80);
      await visibility(true);
      await page.clock.runFor(1_000);
      expect(reads).toEqual([]);

      await visibility(false);
      await rows.first().locator("summary").click();
      await expect(rows.first().getByTestId("connection-usage-summary")).toContainText("3 / 10 runs");
      expect(reads).toEqual(["pc_dwell_first"]);
      await rows.first().locator("summary").click();
      await expect(rows.last()).toBeInViewport();
      await page.clock.runFor(500);
      expect(reads).toEqual(["pc_dwell_first"]);
      await rows.last().locator("summary").click();
      await expect(rows.last().getByTestId("connection-usage-summary")).toContainText("3 / 10 runs");
      expect(reads).toEqual(["pc_dwell_first", "pc_dwell_second"]);
    });

    test("leaving the list before it settles cancels optional usage even during a slow navigation", async ({ page }) => {
      const start = Date.parse("2026-12-13T00:00:00Z");
      await page.clock.install({ time: start });
      await page.clock.pauseAt(start + 30_000);
      const pending = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const usage: string[] = [];
      await page.route(url => url.pathname === "/api/v1/connections", route =>
        route.fulfill({ json: { connections: PORTABLE_PERSONAL_CONNECTIONS.slice(0, 1) } }));
      await page.route(url => /^\/api\/v1\/connections\/[^/]+\/usage$/u.test(url.pathname), route => {
        usage.push(new URL(route.request().url()).pathname);
        return route.fulfill({ json: usageResponse(3) });
      });
      await page.route(/\/assets\/AccountView-[^/]+\.js$/u, async route => {
        pending.resolve();
        await release.promise;
        await route.continue();
      });
      try {
        await page.goto("/connections", { waitUntil: "domcontentloaded" });
        await expect(page.locator(".conn-details")).toBeInViewport();
        await page.locator('a[href="/account"]').filter({ visible: true }).last().click();
        await pending.promise;
        await page.clock.runFor(750);
        expect(usage).toEqual([]);
      } finally {
        release.resolve();
      }
      await expect(page.locator('select[name="language"]')).toBeVisible();
      await page.clock.runFor(500);
      expect(usage).toEqual([]);
    });

    test("scrolling the connection list makes no usage requests and any row can be opened directly", async ({ page }) => {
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
      expect(reads).toEqual([]);
      await expect(rows.nth(11)).not.toBeInViewport();
      await rows.nth(11).scrollIntoViewIfNeeded();
      expect(reads).toEqual([]);
      await rows.last().scrollIntoViewIfNeeded();
      expect(reads).toEqual([]);
      await rows.last().locator("summary").click();
      await expect(rows.last().getByTestId("connection-usage-summary")).toContainText("3 / 10 runs");
      await rows.first().scrollIntoViewIfNeeded();
      await expect(rows.first()).toBeInViewport();
      expect(reads).toEqual(["pc_scroll_19"]);
      expect(new Set(reads).size).toBe(reads.length);
    });

    test("small connection lists do not add a search control", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const connections = Array.from({ length: 5 }, (_, index) => ({
        ...PORTABLE_PERSONAL_CONNECTIONS[0],
        id: `pc_few_${index}`,
        displayName: `Account ${index + 1}`,
      }));
      await page.route(url => url.pathname === "/api/v1/connections", route =>
        route.fulfill({ json: { connections } }));
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      await expect(page.locator(".conn-details")).toHaveCount(5);
      await expect(page.getByRole("searchbox", { name: "Search connections" })).toHaveCount(0);
    });

    test("keeps an engaged search visible and focused when a refreshed list drops below its threshold", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let connections = Array.from({ length: 6 }, (_, index) => ({
        ...PORTABLE_PERSONAL_CONNECTIONS[0],
        id: `pc_shrink_${index}`,
        displayName: `Account ${index + 1}`,
      }));
      let listReads = 0;
      const writes: string[] = [];
      page.on("request", request => {
        const url = new URL(request.url());
        if (url.pathname.startsWith("/api/v1/") && request.method() !== "GET") {
          writes.push(`${request.method()} ${url.pathname}`);
        }
      });
      await page.route(url => url.pathname === "/api/v1/connections", route => {
        listReads++;
        return route.fulfill({ json: { connections } });
      });
      await page.route(url => /^\/api\/v1\/connections\/pc_shrink_\d+\/usage$/u.test(url.pathname), route =>
        route.fulfill({ json: usageResponse(3) }));
      await page.route(url => url.pathname === "/api/v1/connections/pc_shrink_5/test", route => {
        expect(route.request().method()).toBe("POST");
        connections = connections.slice(0, 5);
        return route.fulfill({ json: { status: "verified" } });
      });

      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const search = page.getByRole("searchbox", { name: "Search connections" });
      const rows = page.locator(".conn-details");
      await expect(rows).toHaveCount(6);
      await expect(search).toBeVisible();
      await search.fill("Account 6");
      await expect(rows).toHaveCount(1);
      await rows.locator("summary").click();
      // This explicit read-only test triggers the list's existing refresh;
      // model another row becoming invisible in that updated snapshot.
      await rows.getByRole("button", { name: "Test connection", exact: true }).click();
      await expect.poll(() => listReads).toBe(2);
      await expect(rows).toHaveCount(0);
      await expect(page.locator(".conn-search-empty")).toBeVisible();

      await search.press("Escape");
      await expect(rows).toHaveCount(5);
      await expect(search).toBeVisible();
      await expect(search).toBeFocused();

      await search.fill("Account 5");
      await expect(rows).toHaveCount(1);
      await page.locator(".conn-search").getByRole("button", { name: "Clear search", exact: true }).click();
      await expect(rows).toHaveCount(5);
      await expect(search).toBeVisible();
      await expect(search).toBeFocused();
      expect(listReads).toBe(2);
      expect(writes).toEqual(["POST /api/v1/connections/pc_shrink_5/test"]);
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
        expect(usageReads).toBe(0);
        await connection.locator("summary").click();
        const usageReadState = connection.locator(".conn-detail-body > .conn-usage-state[aria-busy]");
        await expect.poll(() => usageReads).toBe(1);
        await expect(usageReadState.getByText("Usage unavailable", { exact: true })).toBeVisible();

        const retry = usageReadState.getByRole("button", { name: "Retry usage", exact: true });
        await retry.click();
        await retryStarted.promise;
        await expect(usageReadState.getByRole("status")).toHaveText("Loading usage…");
        await expect(retry).toHaveAttribute("aria-disabled", "true");
        await expect(retry).toBeFocused();

        // aria-disabled keeps focusable feedback; a rapid second activation is
        // ignored by the in-flight guard and does not dispatch another GET.
        await retry.evaluate((button: HTMLButtonElement) => button.click());
        await expect(retry).toBeFocused();
        expect(usageReads).toBe(2);

        releaseRetry.resolve();
        await expect(connection.getByTestId("connection-usage-summary")).toContainText("3 / 10 runs");
        await expect(connection.locator("summary")).not.toContainText("3 / 10 runs");
        await expect(connection.locator("summary")).toBeFocused();
        expect(usageReads).toBe(2);
        expect(writes).toEqual([]);
      } finally {
        releaseRetry.resolve();
      }
    });

    test("an HTTP 200 unavailable usage summary can be retried while preserving manageUrl and focus", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let usageReads = 0;
      const firstRetryStarted = Promise.withResolvers<void>();
      const releaseFirstRetry = Promise.withResolvers<void>();
      const secondRetryStarted = Promise.withResolvers<void>();
      const releaseSecondRetry = Promise.withResolvers<void>();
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
            return route.fulfill({
              status: 200,
              json: {
                usage: {
                  status: "unavailable",
                  reason: "unauthorized",
                  provider: "cloudflare",
                  manageUrl: "https://dash.cloudflare.com/billing",
                },
              },
            });
          }
          if (usageReads === 2) {
            firstRetryStarted.resolve();
            await releaseFirstRetry.promise;
            return route.fulfill({
              status: 200,
              json: {
                usage: {
                  status: "unavailable",
                  reason: "provider_unreachable",
                  provider: "cloudflare",
                  manageUrl: "https://dash.cloudflare.com/billing",
                },
              },
            });
          }
          if (usageReads === 3) {
            secondRetryStarted.resolve();
            await releaseSecondRetry.promise;
            return route.fulfill({ json: usageResponse(4) });
          }
          return route.fulfill({ status: 500, json: { error: "duplicate_usage_read" } });
        },
      );

      try {
        await page.goto("/connections", { waitUntil: "domcontentloaded" });
        const connection = page.locator(".conn-details").filter({ hasText: CONNECTION.displayName });
        await expect(connection).toBeVisible();
        expect(usageReads).toBe(0);
        await connection.locator("summary").click();
        await expect.poll(() => usageReads).toBe(1);
        const usageSummary = connection.getByTestId("connection-usage-summary");
        const manageLink = usageSummary.getByRole("link", { name: "Manage on provider" });
        const usageReadState = connection.locator(".conn-detail-body > .conn-usage-state[aria-busy]");
        const retry = usageReadState.getByRole("button", { name: "Retry usage", exact: true });
        await expect(usageSummary).toContainText("Usage unavailable. Check the connection and its permission to read usage.");
        await expect(connection.locator("summary")).not.toContainText("Check access");
        await expect(manageLink).toHaveAttribute("href", "https://dash.cloudflare.com/billing");
        await expect(retry).toBeVisible();

        // First retry resolves back to HTTP 200 unavailable: manageUrl and Retry focus stay intact.
        await retry.click();
        await firstRetryStarted.promise;
        await expect(usageReadState.getByRole("status")).toHaveText("Loading usage…");
        await expect(manageLink).toBeVisible();
        await expect(retry).toHaveAttribute("aria-disabled", "true");
        await expect(retry).toBeFocused();
        await retry.evaluate((button: HTMLButtonElement) => button.click());
        expect(usageReads).toBe(2);

        releaseFirstRetry.resolve();
        await expect(usageReadState.getByRole("status")).toHaveCount(0);
        await expect(retry).toBeFocused();
        await expect(retry).toHaveAttribute("aria-disabled", "false");
        await expect(manageLink).toBeVisible();

        await expect(usageSummary).toContainText("The provider could not return usage.");
        await expect(connection.locator("summary")).not.toContainText("Usage read failed");
        // Second retry resolves available: focus moves cleanly to <summary> and usage renders.
        await retry.click();
        await secondRetryStarted.promise;
        await expect(manageLink).toBeVisible();
        await expect(retry).toBeFocused();

        releaseSecondRetry.resolve();
        await expect(usageSummary).toContainText("4 / 10 runs");
        await expect(connection.locator("summary")).not.toContainText("4 / 10 runs");
        await expect(connection.locator("summary")).toBeFocused();
        await expect(retry).toHaveCount(0);
        expect(usageReads).toBe(3);
        expect(writes).toEqual([]);
      } finally {
        releaseFirstRetry.resolve();
        releaseSecondRetry.resolve();
      }
    });

    for (const changed of [false, true]) test(
      changed ? "a late response for the prior list revision cannot replace the current summary"
        : "same-revision recheck refreshes only the selected summary and ignores the old response", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let listReads = 0;
      let usageReads = 0;
      const oldReadStarted = Promise.withResolvers<void>();
      const releaseOldRead = Promise.withResolvers<void>();
      const oldReadReturned = Promise.withResolvers<void>();
      const writes: string[] = [];
      const usagePaths: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.startsWith("/api/v1/connections/") && url.pathname.endsWith("/usage")) {
          usagePaths.push(url.pathname);
        }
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
          const updatedAt = changed && listReads > 1 ? "2026-12-02T00:00:00.000Z" : "2026-12-01T00:00:00.000Z";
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
        const connection = page.locator(".conn-details").filter({ hasText: CONNECTION.displayName });
        await connection.locator("summary").click();
        await oldReadStarted.promise;
        const retained = await connection.elementHandle();
        await expect(connection.getByRole("button", { name: "Retry usage" })).toHaveCount(0);
        // Simulate the explicit connection check that refreshes this same
        // list, while the old revision's provider read is still outstanding.
        await connection.getByRole("button", { name: "Test connection", exact: true }).click();
        const usageSummary = connection.getByTestId("connection-usage-summary");
        await expect(usageSummary).toHaveText(/8 \/ 10 runs/u);
        expect(listReads).toBe(2);
        expect(usageReads).toBe(2);
        expect(usagePaths).toEqual([
          `/api/v1/connections/${CONNECTION.id}/usage`,
          `/api/v1/connections/${CONNECTION.id}/usage`,
        ]);
        expect(await retained?.evaluate(node => node.isConnected && node.hasAttribute("open"))).toBe(true);
        releaseOldRead.resolve();
        await oldReadReturned.promise;
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await expect(usageSummary).toHaveText(/8 \/ 10 runs/u);
        expect(writes).toEqual(["POST " + check]);
      } finally {
        releaseOldRead.resolve();
      }
    });

    for (const visit of ["long", "filtered", "moved"] as const) test({
      long: "returning from an app restores its expanded connection and list position",
      filtered: "a filtered connection restores its link at the nearest reachable scroll position",
      moved: "a late connection app link never takes focus from a new selection",
    }[visit], async ({ page }) => {
      const moveOn = visit === "moved";
      const filtered = visit === "filtered";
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
      const targetBindingStarted = Promise.withResolvers<void>();
      const releaseTargetBinding = Promise.withResolvers<void>();
      const otherBindingsStarted = Promise.withResolvers<void>();
      const usageReads: string[] = [];
      let connectionListReads = 0;
      let selectedUsageReads = 0;
      let targetReturnBindingReads = 0;
      let otherReturnBindingReads = 0;
      const returnOwnerApps = [
        ...Array.from({ length: 19 }, (_, index) => ({
          capsuleId: `cap_return_extra_${index}`,
          name: `Other app ${index + 1}`,
          role: "owner",
          ownerDisplayName: "Portable E2E",
          state: "installed",
          primaryAction: "open",
        })),
        { ...PORTABLE_APPS[0]!, role: "owner" },
      ];
      const initialOwnerApps = [returnOwnerApps[0]!, returnOwnerApps.at(-1)!];
      await page.route(url => /^\/api\/v1\/connections\/pc_return_\d+\/usage$/u.test(url.pathname), route => {
        if (new URL(route.request().url()).pathname.endsWith(`/${selected.id}/usage`)) selectedUsageReads++;
        if (returning) usageReads.push(new URL(route.request().url()).pathname.split("/")[4]!);
        return route.fulfill({ json: usageResponse(3) });
      });
      await page.route(url => url.pathname === "/api/v1/connections", route => {
        connectionListReads++;
        return route.fulfill({ json: { connections } });
      });
      await page.route(
        url => url.pathname === "/api/v1/apps",
        route => route.fulfill({ json: { apps: returning
          ? returnOwnerApps
          : initialOwnerApps } }),
      );
      await page.route(
        url => /^\/api\/v1\/capsules\/cap_(?:repository_office|beta_office|return_extra_\d+)\/provider-bindings$/u.test(url.pathname),
        async route => {
          const capsuleId = new URL(route.request().url()).pathname.split("/")[4]!;
          if (returning && capsuleId === "cap_repository_office") {
            targetReturnBindingReads++;
            targetBindingStarted.resolve();
            await releaseTargetBinding.promise;
          }
          if (returning && capsuleId.startsWith("cap_return_extra_")) {
            otherReturnBindingReads++;
            otherBindingsStarted.resolve();
            await releaseBindings.promise;
          }
          return route.fulfill({ json: { providerBindingSet: {
            id: `pbs_${capsuleId}`,
            workspaceId: capsuleId === "cap_beta_office" ? "ws_beta" : "ws_alpha",
            capsuleId,
            environment: "production",
            bindings: capsuleId === "cap_return_extra_0" ? [{
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              connectionId: selected.id,
            }] : capsuleId.startsWith("cap_return_extra_") ? [] : [{
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              connectionId: selected.id,
            }],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          } } });
        },
      );

      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const search = page.getByRole("searchbox", { name: "Search connections" });
      const rows = page.locator(".conn-details");
      if (filtered) {
        await expect(rows).toHaveCount(20);
        await expect(search).toBeVisible();
        expect(connectionListReads).toBe(1);
        await search.fill("missing account");
        await expect(rows).toHaveCount(0);
        await expect(page.locator(".conn-search-empty")).toContainText("No connections match that search.");
        await search.evaluate(input => input.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Escape", isComposing: true, keyCode: 229, bubbles: true,
        })));
        await expect(search).toHaveValue("missing account");
        await expect(rows).toHaveCount(0);
        await search.press("Escape");
        await expect(rows).toHaveCount(20);
        await expect(search).toBeFocused();
        await search.fill("cloudflare");
        await expect(rows).toHaveCount(20);
        await search.fill("account 20");
        await expect(rows).toHaveCount(1);
        await expect(rows.first()).toContainText("Account 20");
        expect(connectionListReads).toBe(1);
        expect(selectedUsageReads).toBe(0);
        await page.locator(".conn-search").getByRole("button", { name: "Clear search", exact: true }).click();
        await expect(rows).toHaveCount(20);
        await expect(search).toBeFocused();
        await search.fill("Account 20");
        await expect(rows).toHaveCount(1);
      }
      const row = page.locator(".conn-details").filter({ hasText: selected.displayName });
      await expect(row).toBeVisible();
      expect(await page.evaluate(() => history.state?.takosumiConnectionListReturn)).toBeUndefined();
      if (moveOn) await page.locator(".conn-details").nth(16).locator("summary").click();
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
      if (!moveOn) {
        expect(JSON.stringify(await page.evaluate(() => history.state))).not.toContain("Account 20");
      }

      returning = true;
      const returned = page.locator(".conn-details").filter({ hasText: selected.displayName });
      const restoredLink = returned.getByRole("link", { name: "Repository Office", exact: true });
      let earlyLinkHandle: Awaited<ReturnType<typeof restoredLink.elementHandle>> | null = null;
      try {
        await page.goBack();
        await expect(page).toHaveURL(/\/connections$/u);
        if (filtered) {
          await expect(search).toHaveValue("Account 20");
          await expect(rows).toHaveCount(1);
        }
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
        if (!moveOn) {
          await targetBindingStarted.promise;
          await expect(returned.locator("summary")).toBeFocused();
          releaseTargetBinding.resolve();
          await otherBindingsStarted.promise;
          await expect(restoredLink).toBeVisible();
          await expect(restoredLink).toBeFocused();
          earlyLinkHandle = await restoredLink.elementHandle();
          expect(targetReturnBindingReads).toBe(1);
          expect(otherReturnBindingReads).toBeGreaterThan(0);
        }
        if (moveOn) {
          await targetBindingStarted.promise;
          await page.keyboard.press("Shift+Tab");
          releaseTargetBinding.resolve();
        }
      } finally {
        releaseTargetBinding.resolve();
        releaseBindings.resolve();
      }
      await expect(restoredLink).toBeVisible();
      if (!moveOn) {
        await expect(returned.getByRole("link", { name: "Other app 1", exact: true })).toBeVisible();
        await expect(restoredLink).toBeFocused();
        expect(targetReturnBindingReads).toBe(1);
        expect(await earlyLinkHandle?.evaluate((node) => node.isConnected)).toBe(true);
      }
      if (moveOn) {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(page.locator(".conn-details").nth(18).locator("summary")).toBeFocused();
      } else {
        await expect(restoredLink).toBeFocused();
        await expect(restoredLink).toBeInViewport({ ratio: 1 });
        if (filtered) {
          // A single match can now fit without a scrollbar. Returning does
          // not trigger another live usage read, so there may be less content
          // above the link than before. Check both physical scroll limits.
          await expect.poll(() => restoredLink.evaluate((node, saved) => {
            const top = node.getBoundingClientRect().top;
            const max = top + scrollY;
            const min = max - Math.max(0, document.documentElement.scrollHeight - innerHeight);
            return Math.abs(top - Math.max(min, Math.min(max, saved)));
          }, position.link)).toBeLessThanOrEqual(2);
        } else {
          await expect.poll(() => restoredLink.evaluate((node, saved) =>
            Math.abs(node.getBoundingClientRect().top - saved), position.link)).toBeLessThanOrEqual(2);
        }
      }
      expect(usageReads).not.toContain("pc_return_16");
      expect(usageReads).not.toContain(selected.id);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(returned).toBeVisible();
      await expect(page.locator(".conn-details[open]")).toHaveCount(0);
    });

    test("a partial priority return retries fresh and then shows the complete app list", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const selected = {
        ...PORTABLE_PERSONAL_CONNECTIONS[0],
        id: "pc_priority_retry",
        displayName: "Priority account",
      };
      let returning = false;
      let returnUsageReads = 0;
      let targetBindingReads = 0;
      let listReads = 0;
      const writes: string[] = [];
      const releaseFirstFanout = Promise.withResolvers<void>();
      const releaseBalance = Promise.withResolvers<void>();
      let returnedBalanceReads = 0;
      const firstOtherRead = Promise.withResolvers<void>();
      const retryStarted = Promise.withResolvers<void>();
      const releaseRetry = Promise.withResolvers<void>();
      const returnOwnerApps = [
        ...Array.from({ length: 19 }, (_, index) => ({
          capsuleId: `cap_retry_extra_${index}`,
          name: `Other app ${index + 1}`,
          role: "owner",
          ownerDisplayName: "Portable E2E",
          state: "installed",
          primaryAction: "open",
        })),
        { ...PORTABLE_APPS[0]!, role: "owner" },
      ];
      page.on("request", request => {
        const url = new URL(request.url());
        if (url.pathname.startsWith("/api/v1/") && request.method() !== "GET") {
          writes.push(`${request.method()} ${url.pathname}`);
        }
      });
      await page.route(url => url.pathname === "/api/v1/connections", route => {
        listReads++;
        return route.fulfill({ json: { connections: [selected] } });
      });
      await page.route(url => url.pathname === `/api/v1/connections/${selected.id}/usage`, async route => {
        if (returning) {
          returnedBalanceReads++;
          await releaseBalance.promise;
        }
        return route.fulfill({ json: usageResponse(3) });
      });
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        if (returning) returnUsageReads++;
        return route.fulfill({ json: { apps: returning
          ? returnOwnerApps
          : [{ ...PORTABLE_APPS[0]!, role: "owner" }] } });
      });
      await page.route(
        url => /^\/api\/v1\/capsules\/cap_(?:repository_office|retry_extra_\d+)\/provider-bindings$/u.test(url.pathname),
        async route => {
          const capsuleId = new URL(route.request().url()).pathname.split("/")[4]!;
          const target = capsuleId === "cap_repository_office";
          if (returning && target) targetBindingReads++;
          if (returning && returnUsageReads === 1 && !target) {
            firstOtherRead.resolve();
            await releaseFirstFanout.promise;
          }
          if (returning && returnUsageReads >= 2) {
            retryStarted.resolve();
            await releaseRetry.promise;
          }
          if (returning && returnUsageReads === 1 && capsuleId === "cap_retry_extra_0") {
            return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
          }
          const connectionIds = target || returnUsageReads >= 2 && capsuleId === "cap_retry_extra_0"
            ? [selected.id]
            : [];
          return route.fulfill({ json: { providerBindingSet: {
            id: `pbs_${capsuleId}`,
            workspaceId: "ws_alpha",
            capsuleId,
            environment: "production",
            bindings: connectionIds.map((connectionId) => ({
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              connectionId,
            })),
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          } } });
        },
      );

      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const row = page.locator(".conn-details").filter({ hasText: selected.displayName });
      await expect(row).toBeVisible();
      await row.locator("summary").click();
      const originalAppLink = row.getByRole("link", { name: "Repository Office", exact: true });
      await expect(originalAppLink).toBeVisible();
      await originalAppLink.click();
      await expect(page).toHaveURL(/\/apps\/cap_repository_office$/u);
      returning = true;

      const returned = page.locator(".conn-details").filter({ hasText: selected.displayName });
      try {
        await page.goBack();
        await expect(page).toHaveURL(/\/connections$/u);
        await expect(returned).toHaveAttribute("open", "");
        const restoredAppLink = returned.getByRole("link", { name: "Repository Office", exact: true });
        await firstOtherRead.promise;
        await expect(restoredAppLink).toBeVisible();
        await expect(restoredAppLink).toBeFocused();
        expect(targetBindingReads).toBe(1);

        releaseFirstFanout.resolve();
        await expect(returned.locator(".conn-apps").getByRole("button", { name: "Retry", exact: true })).toBeVisible();
        await expect(restoredAppLink).toBeFocused();
        await expect(returned.getByRole("link", { name: "Other app 1", exact: true })).toHaveCount(0);
        await returned.locator(".conn-apps").getByRole("button", { name: "Retry", exact: true }).click();
        await retryStarted.promise;
        await expect(restoredAppLink).toHaveCount(0);
        // Restoring and retrying the app list do not start a provider read.
        const appCheck = returned.locator(".conn-apps").getByRole("status");
        await expect(appCheck).toHaveText("Checking…");
        await expect(appCheck).toHaveAccessibleName("Used by");
        expect(returnedBalanceReads).toBe(0);
        await expect(returned.locator(".conn-usage-state")).toHaveCount(0);
        releaseRetry.resolve();
        await expect(returned.getByRole("link", { name: "Repository Office", exact: true })).toBeVisible();
        await expect(returned.getByRole("link", { name: "Other app 1", exact: true })).toBeVisible();
        await expect(appCheck).toHaveCount(0);
        // A restored detail can request usage without closing and reopening it.
        const showUsage = returned.getByRole("button", { name: "Show usage", exact: true });
        await showUsage.focus();
        await page.keyboard.press("Enter");
        await expect(returned.locator("summary")).toBeFocused();
        await expect(returned).toHaveAttribute("open", "");
        await expect(showUsage).toHaveCount(0);
        const balance = returned.locator(".conn-usage-state").getByRole("status");
        await expect(balance).toHaveText("Loading usage…");
        releaseBalance.resolve();
        await expect(returned.getByTestId("connection-usage-summary")).toContainText("3 / 10 runs");
        await expect(balance).toHaveCount(0);
        expect(returnedBalanceReads).toBe(1);
        expect(returnUsageReads).toBe(2);
        expect(targetBindingReads).toBe(2);
        expect(listReads).toBe(2);
        expect(writes).toEqual([]);
      } finally {
        releaseFirstFanout.resolve();
        releaseBalance.resolve();
        releaseRetry.resolve();
      }
    });
  });
}
