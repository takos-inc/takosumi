/**
 * Navigation, 接続 and アカウント (TASK-0115) against the portable fixture.
 *
 * Reads the fixture server for the workspace list, apps and activity, and stubs
 * only the reads these pages add (connections, bindings, members, billing,
 * API keys). Set TAKOSUMI_E2E_SHOTS_DIR to save desktop (1440x900) and phone
 * (390x844) screenshots of each surface.
 */
import { expect, test, type Page, type Route } from "@playwright/test";
import { createTakosumiWellKnownDocument } from "../../../contract/capabilities.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../providers/credential-recipes.generated.ts";
import {
  PORTABLE_APPS,
  PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS,
  PORTABLE_EXPECTATIONS,
  portableUsageResponse,
} from "./fixture-data.ts";

const DESKTOP = { width: 1440, height: 900 } as const;
const PHONE = { width: 390, height: 844 } as const;
const shotsDir = process.env.TAKOSUMI_E2E_SHOTS_DIR?.trim();

async function shot(page: Page, name: string): Promise<void> {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, `${name}.png`), fullPage: true });
}

/** Desktop and phone screenshots of the current route. */
async function shots(page: Page, name: string): Promise<void> {
  if (!shotsDir) return;
  await page.setViewportSize(DESKTOP);
  await page.waitForTimeout(150);
  await shot(page, `${name}-desktop`);
  await page.setViewportSize(PHONE);
  await page.waitForTimeout(150);
  await shot(page, `${name}-mobile`);
  await page.setViewportSize(DESKTOP);
}

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  return errors;
}

const DIRECT = PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1];
const OPERATOR = PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[0];

type AccountFixture = { readonly mutations: string[]; readonly reads: string[] };

/** Stubs the reads 接続 and アカウント add on top of the fixture server. */
async function accountFixture(page: Page): Promise<AccountFixture> {
  const mutations: string[] = [];
  const reads: string[] = [];
  const handle = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${path}`);
      return route.fulfill({ status: 500, json: { error: "fixture_read_only" } });
    }
    reads.push(`${path}${url.search}`);
    if (path === "/api/v1/apps") {
      return route.fulfill({ json: { apps: PORTABLE_APPS } });
    }
    if (path === "/api/v1/connections") {
      return route.fulfill({ json: { connections: [DIRECT, OPERATOR] } });
    }
    if (path === "/api/v1/usage") {
      return route.fulfill({ json: portableUsageResponse() });
    }
    if (path === "/api/v1/provider-connections") {
      return route.fulfill({
        json: {
          providerConnections:
            url.searchParams.get("projection") === "release-owned"
              ? []
              : [DIRECT, OPERATOR],
        },
      });
    }
    if (path === "/api/v1/credential-recipes") {
      return route.fulfill({
        json: { recipes: REFERENCE_CREDENTIAL_RECIPES, oauthHelpers: [] },
      });
    }
    if (path === "/api/v1/capsules/cap_repository_office/provider-bindings") {
      return route.fulfill({
        json: {
          providerBindingSet: {
            id: "pbs_repository_office",
            workspaceId: "ws_alpha",
            capsuleId: "cap_repository_office",
            environment: "production",
            bindings: [
              {
                provider: "registry.opentofu.org/cloudflare/cloudflare",
                connectionId: DIRECT.id,
              },
            ],
            createdAt: "2026-08-01T00:00:00.000Z",
            updatedAt: "2026-08-01T00:00:00.000Z",
          },
        },
      });
    }
    if (path === "/api/v1/account/tokens/scopes") {
      const scope = (
        name: string,
        ja: string,
        en: string,
        selfService: boolean,
        workspaceBinding: "optional" | "required",
      ) => ({
        scope: name,
        label: { ja, en },
        description: { ja: `${ja}の権限です。`, en: `${en} access.` },
        selfService,
        workspaceBinding,
      });
      return route.fulfill({
        json: {
          kind: "takosumi.account-pat-scope-catalog@v1",
          scopes: [
            scope("read", "読み取り", "Read", true, "optional"),
            scope("write", "変更", "Write", true, "optional"),
          ],
        },
      });
    }
    if (path === "/api/v1/account/tokens") {
      return route.fulfill({
        json: {
          tokens: [
            {
              id: "pat_cli",
              subject: "sub_portable_e2e",
              name: "開発用 CLI",
              prefix: "tks_8f2a",
              scopes: ["read", "write"],
              created_at: "2026-10-01T00:00:00.000Z",
              expires_at: "2026-12-30T00:00:00.000Z",
              last_used_at: new Date(Date.now() - 5 * 60_000).toISOString(),
            },
          ],
          next_cursor: null,
        },
      });
    }
    if (path === "/api/v1/account/notification-pushers") {
      return route.fulfill({
        json: {
          web_push_public_key: "BFixtureVapidPublicKey",
          web_push_unavailable_reason: null,
          pushers: [
            {
              id: "npsh_fixture_pixel",
              kind: "webpush",
              app_id: "com.takosumi",
              pushkey: "BFixturePushKey",
              data: { url: "https://relay.example.test/push/fixture" },
              device_display_name: "Pixel 9",
              lang: "ja-JP",
              created_at: "2026-10-01T00:00:00.000Z",
              updated_at: "2026-10-01T00:00:00.000Z",
              last_success_at: "2026-10-28T00:00:00.000Z",
              last_failure_at: "2026-10-29T00:00:00.000Z",
              last_failure_status: 403,
              failing: true,
            },
          ],
        },
      });
    }
    return route.fallback();
  };
  await page.route("**/api/v1/**", handle);
  return { mutations, reads };
}

export function registerNavigationAccountCases(mode: string): void {
  test.describe("Navigation, connections and account", () => {
    test.skip(mode !== "portable", "controlled API fixture; not production evidence");

    for (const mobile of [true, false]) {
      test(`account portal groups subscription and statements without assuming a missing card (${mobile ? "read only" : "web"})`, async ({ page }) => {
        const fixture = await accountFixture(page);
        const errors = collectPageErrors(page);
        await page.setViewportSize({ width: 375, height: 812 });
        await page.addInitScript((readOnly) => {
          localStorage.setItem("tg_lang", "en");
          if (readOnly) Object.defineProperty(navigator, "userAgentData", {
            configurable: true, value: { mobile: true, platform: "Android" },
          });
        }, mobile);
        const account = "https://billing.example.test";
        await page.route(url => url.pathname === "/.well-known/takosumi", route => route.fulfill({
          json: createTakosumiWellKnownDocument({
            origin: new URL(route.request().url()).origin,
            extensions: ["takosumi.standalone-account.v1"],
            endpoints: { "takosumi.standalone-account.v1": account },
          }, true),
        }));
        await page.goto("/account/usage");
        const management = page.getByTestId("management-usage");
        await expect(management).toBeVisible();
        await expect(management).toContainText("free");
        const portal = page.getByRole("region", { name: "Cloud subscription and statements" });
        if (mobile) {
          await expect(management).toContainText("read-only");
          await expect(portal).toHaveCount(0);
          await expect(page.locator('a[href^="https://billing.example.test/"]')).toHaveCount(0);
        } else {
          await expect(portal).toContainText("billing.example.test");
          const subscription = portal.getByRole("link", { name: "View subscription and statements" });
          await expect(subscription).toHaveAttribute("href", account + "/account");
          await expect(subscription).toHaveAttribute("rel", "noopener noreferrer");
          await expect(portal.getByRole("link", { name: "Manage payment method" }))
            .toHaveAttribute("href", account + "/account/payment-method");
          await expect(portal).not.toContainText("Add a payment method");
          expect(await portal.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        }
        expect(fixture.mutations).toEqual([]);
        expect(errors).toEqual([]);
      });
    }

    test("public legal navigation appears while operator discovery is pending", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const discovery = Promise.withResolvers<void>();
      await page.route(url => url.pathname === "/.well-known/takosumi", async route => {
        await discovery.promise;
        return route.fulfill({
          json: createTakosumiWellKnownDocument({
            origin: new URL(route.request().url()).origin,
            legal: { operatorName: "Fixture Operator" },
          }, true),
        });
      });

      try {
        await page.goto("/legal/privacy-policy", { waitUntil: "domcontentloaded" });
        await expect(page.getByRole("heading", { name: "Privacy Policy" })).toBeVisible();
        await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
        await expect(page.locator(".legal-lead")).toHaveCount(0);
      } finally {
        discovery.resolve();
      }
      await expect(page.locator(".legal-lead")).toContainText("Fixture Operator");
    });

    test("protected Home can retry discovery before making a session read", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let discoveryReads = 0;
      let privateReads = 0;
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        if (pathname === "/auth/oidc/session" || pathname === "/api/v1/dashboard/bootstrap" ||
            pathname === "/api/v1/apps") privateReads++;
      });
      await page.route(url => url.pathname === "/.well-known/takosumi", async route => {
        if (++discoveryReads === 1) return route.fulfill({ status: 503, json: {} });
        return route.fulfill({
          json: createTakosumiWellKnownDocument({
            origin: new URL(route.request().url()).origin,
          }, true),
        });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("alert")).toContainText("Could not load this server");
      expect(privateReads).toBe(0);
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(page.getByTestId("home-app").first()).toBeVisible();
      expect(discoveryReads).toBe(2);
    });

    for (const [language, scenario, account] of [
      ["ja", "shared"],
      ["en", "shared"],
      ["ja", "shared", true],
      ["en", "shared", true],
      ["ja", "no access", true],
      ["ja", "stock", true],
      ["ja", "stock"],
      ["ja", "no access"],
      ["ja", "unadvertised"],
      ["en", "retired view"],
      ["en", "signed out"],
    ] as const) {
      test(`Account usage links only to advertised Hosted personal billing (${language}, ${scenario}${account ? ", Next" : ""})`, async ({ page }) => {
        const advertisedPath = account ? "/api/v1/billing/account" : "/api/v1/billing";
        const fixture = await accountFixture(page);
        const holdWorkspaceRead = scenario === "retired view" || scenario === "signed out";
        if (scenario === "shared") await page.setViewportSize({ width: 375, height: 812 });
        await page.addInitScript(({ lang, hold }) => {
          localStorage.setItem("tg_lang", lang);
          localStorage.setItem("takosumi.currentWorkspaceId", "ws_team");
          if (!hold) return;
          const fetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input.toString(), location.origin);
            if (url.pathname !== "/api/v1/workspaces" || url.searchParams.get("order") !== "created_asc") {
              return fetch(input, init);
            }
            // Let a response cross the cancellation boundary to check the view/session guard too.
            const response = await fetch(input, { ...init, signal: null });
            requestAnimationFrame(() => requestAnimationFrame(() => {
              document.documentElement.dataset.lateBillingWorkspaceRead = String(response.status);
            }));
            return response;
          };
        }, { lang: language, hold: holdWorkspaceRead });
        const subject = "tsub_usage_fixture";
        const base = { handle: "fixture", displayName: "Fixture", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" };
        const workspace = { ...base, id: "ws_personal", type: "personal", ownerUserId: subject };
        const otherWorkspaces = [
          { ...workspace, id: "ws_team", type: "organization" },
          { ...workspace, id: "ws_foreign", ownerUserId: "tsub_other" },
          { ...workspace, id: "ws_archived", archivedAt: base.createdAt },
          ...Array.from({ length: 47 }, (_, index) => ({ ...workspace, id: `ws_team_${index}`, type: "organization" })),
        ];
        const workspaceReadStarted = Promise.withResolvers<void>();
        const releaseWorkspaceRead = Promise.withResolvers<void>();
        const cursors: Array<string | null> = [];
        const ownedWorkspacesRoute = (url: URL) =>
          url.pathname === "/api/v1/workspaces" && url.searchParams.get("order") === "created_asc";
        await page.route(ownedWorkspacesRoute, async (route) => {
          const cursor = new URL(route.request().url()).searchParams.get("cursor");
          expect(route.request().method()).toBe("GET");
          expect(new URL(route.request().url()).searchParams.get("limit")).toBe("50");
          cursors.push(cursor);
          workspaceReadStarted.resolve();
          if (scenario === "shared" && !cursor) await releaseWorkspaceRead.promise;
          if (holdWorkspaceRead) {
            await releaseWorkspaceRead.promise;
            if (scenario === "retired view") return route.fulfill({ status: 401, json: { error: "unauthenticated" } });
          }
          const workspaces = cursor ? [workspace] : otherWorkspaces;
          const truncated = !cursor && scenario !== "no access";
          return route.fulfill({ json: { workspaces, returned: workspaces.length, limit: 50, truncated,
            ...(truncated ? { nextCursor: "next_workspace_page" } : {}) } });
        });
        let authenticated = true;
        let signOuts = 0;
        if (scenario === "signed out") {
          await page.route("**/api/v1/account/session/me", (route) => {
            if (route.request().method() !== "DELETE") return route.fallback();
            signOuts += 1;
            authenticated = false;
            return route.fulfill({ status: 204 });
          });
        }
        if (scenario !== "stock") {
          await page.route("**/auth/oidc/session", (route) => route.fulfill({ status: authenticated ? 200 : 401, json: { authenticated } }));
        }
        await page.route("**/api/v1/dashboard/bootstrap?**", (route) => {
          const query = new URL(route.request().url()).searchParams;
          return route.fulfill({ headers: { "x-takosumi-shared-auth-read": "1" }, json: {
            session: { subject }, notifications: [],
            ...(query.get("includeWorkspaces") === "true" ? { workspaces: otherWorkspaces } : {}),
          } });
        });
        await page.route("**/__takosumi/platform/contributions", (route) => route.fulfill({
          json: {
            kind: "takosumi.platform-extension-contributions@v1",
            contributions: [{
              id: "hosted-workspace-billing", slot: "workspace.billing",
              href: scenario === "unadvertised" ? "/api/v1/billing/subscription" : advertisedPath,
              presentation: "link", label: "使用量と課金", labels: { en: "Usage and billing", ja: "使用量と課金" },
              descriptions: { en: "Rates and invoices", ja: "料金明細を確認" },
            }],
          },
        }));
        const catalog = page.waitForResponse((response) => new URL(response.url()).pathname === "/__takosumi/platform/contributions");
        const workspaceRead = scenario === "no access"
          ? page.waitForResponse((response) => ownedWorkspacesRoute(new URL(response.url()))) : undefined;
        await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
        await catalog;
        await expect(page.getByRole("heading", { level: 1, name: language === "ja" ? "料金と利用量" : "Billing and usage" })).toBeVisible();
        const label = language === "ja" ? "使用量と課金" : "Usage and billing";
        const link = page.getByRole("link", { name: label, exact: true });
        if (scenario === "shared") {
          const href = `${advertisedPath}?workspaceId=ws_personal${account ? "" : `&lang=${language}`}`;
          const switcher = page.locator(".usage-view button").last();
          const top = () => switcher.evaluate(button => button.getBoundingClientRect().top + window.scrollY);
          let before: number;
          try {
            await expect(switcher).toBeVisible();
            await expect(link).toHaveCount(0);
            await switcher.focus();
            before = await top();
          } finally {
            releaseWorkspaceRead.resolve();
          }
          await expect(link).toHaveAttribute("href", href);
          await expect(switcher).toBeFocused();
          expect(Math.abs(await top() - before)).toBeLessThan(1);
          await expect(page.getByText(label, { exact: true })).toHaveCount(1);
          await expect(page.getByText(language === "ja" ? "料金明細を確認" : "Rates and invoices", { exact: true })).toBeVisible();
          expect(cursors).toEqual([null, "next_workspace_page"]);
          await page.route(`**${advertisedPath}?**`, (route) => {
            expect(route.request().method()).toBe("GET");
            return route.fulfill({
              contentType: "text/html",
              body: '<h1>Hosted billing fixture</h1><a href="/account/usage">Return to usage</a>',
            });
          });
          await link.click();
          await expect(page.getByRole("heading", { name: "Hosted billing fixture" })).toBeVisible();
          expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(href);
          await page.getByRole("link", { name: "Return to usage" }).click();
          await expect(page).toHaveURL((url) => url.pathname === "/account/usage");
          await expect(link).toHaveAttribute("href", href);
          await expect(page.getByText(label, { exact: true })).toHaveCount(1);
          expect(cursors).toEqual([null, "next_workspace_page", null, "next_workspace_page"]);
        } else if (holdWorkspaceRead) {
          try {
            await workspaceReadStarted.promise;
            if (scenario === "signed out") {
              await page.getByRole("button", { name: "User menu" }).click();
              await page.getByRole("button", { name: "Sign out", exact: true }).click();
            } else {
              await page.getByRole("link", { name: "Account", exact: true }).filter({ visible: true }).last().click();
            }
            const path = scenario === "signed out" ? "/sign-in" : "/account";
            await expect(page).toHaveURL((url) => url.pathname === path && url.search === "");
            releaseWorkspaceRead.resolve();
            await expect(page.locator("html")).toHaveAttribute("data-late-billing-workspace-read", scenario === "signed out" ? "200" : "401");
            await expect(page).toHaveURL((url) => url.pathname === path && url.search === "");
            await expect(link).toHaveCount(0);
            expect(cursors).toEqual([null]);
            expect(signOuts).toBe(scenario === "signed out" ? 1 : 0);
          } finally {
            releaseWorkspaceRead.resolve();
          }
        } else {
          await workspaceRead;
          await expect(link).toHaveCount(0);
          expect(cursors).toEqual(scenario === "no access" ? [null] : []);
        }
        expect(fixture.mutations).toEqual([]);
      });
    }

    for (const [language, theme] of [["ja", "dark"], ["en", "light"]] as const) {
      test(`Home, Store, App, Connections and Account fit at five widths (${language}, ${theme})`, async ({ page }, info) => {
        test.setTimeout(75_000);
        const errors = collectPageErrors(page);
        const fixture = await accountFixture(page);
        const homeApps = Array.from({ length: 14 }, (_, index) => {
          const app = PORTABLE_APPS[index % PORTABLE_APPS.length]!;
          const capsuleId = index < PORTABLE_APPS.length ? app.capsuleId : `cap_fit_${index}`;
          const name = index < PORTABLE_APPS.length ? app.name : `Fixture app ${index}`;
          return {
            ...app, capsuleId, name, displayName: name,
            screens: [{ interfaceId: `if_${capsuleId}`, name: "app.launcher", title: name, url: PORTABLE_EXPECTATIONS.appUrl }],
          };
        });
        await page.route(
          url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home",
          (route) => route.fulfill({ json: { projection: "home", apps: homeApps } }),
        );
        await page.addInitScript(({ language, theme }) => {
          localStorage.setItem("tg_lang", language);
          localStorage.setItem("tg_theme", theme);
          localStorage.setItem("tcs.stores", JSON.stringify(["https://store.example.test"]));
        }, { language, theme });
        await page.route("https://store.example.test/tcs/v2/listings**", (route) => route.fulfill({ json: { items: [{
          id: "fixtures/office",
          source: { git: "https://github.com/example/office.git" },
          name: { ja: "共同作業オフィス", en: "Team Office" },
          description: { ja: "チームの作業をまとめるアプリ。", en: "An app for your team's shared work." },
          createdAt: "2026-08-04T00:00:00.000Z",
          updatedAt: "2026-08-04T00:00:00.000Z",
        }] } }));
        const surfaces = [
          { name: "home", route: "/", target: '[data-app-opens="true"] .av-tile' },
          // The listing button's pseudo-element makes the entire card clickable.
          { name: "store", route: "/new", target: '[data-tcs-listing-id="fixtures/office"]', card: true },
          { name: "app", route: "/apps/cap_repository_office", target: '[data-testid="app-primary"] .ap-open > a' },
          { name: "connections", route: "/connections", target: ".conn-details > summary" },
          { name: "account", route: "/account", target: ".acct-page nav a" },
        ] as const;
        for (const { name, route, target, ...options } of surfaces) {
          await page.goto(route, { waitUntil: "domcontentloaded" });
          await expect(page.locator("html")).toHaveAttribute("lang", language);
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          const primary = page.locator(target).first();
          await expect(primary).toBeVisible();
          await expect(page.getByRole("main")).toHaveCount(1);
          if (name === "store") {
            await expect(page.getByTestId("store-category-chips")).toHaveCount(0);
            const options = page.getByRole("button", { name: language === "ja" ? "表示設定" : "Display options" });
            const order = page.getByRole("combobox", { name: language === "ja" ? "並び順" : "Sort", exact: true });
            await expect(order).toBeHidden();
            await options.click();
            await order.selectOption("created");
            await options.click();
            await expect(order).toBeHidden();
            await options.click();
            await expect(order).toHaveValue("created");
            await options.click();
          }
          for (const width of [320, 375, 414, 768, 1440]) {
            const label = `${name}-${language}-${theme}-${width}`;
            await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
            if (name === "home") {
              const apps = page.getByTestId("home-app");
              // At one column the last rows are intentionally virtualized.
              // Visit both ends and prove the complete set, with no overlap
              // between the app link and the separate touch menu.
              const columns = width <= 414 ? 1 : width === 768 ? 2 : 3;
              const expected = homeApps.map(app => app.capsuleId).sort();
              const sample = () => apps.evaluateAll(nodes => nodes.map(node => {
                const box = node.getBoundingClientRect();
                const open = node.querySelector(".av-tile")!.getBoundingClientRect();
                const menu = node.querySelector(".av-tile-menu-btn")!.getBoundingClientRect();
                return { id: node.getAttribute("data-capsule-id"), x: Math.round(box.left),
                  y: Math.round(box.top + scrollY), reachable: open.width >= 44 && open.height >= 44 &&
                    menu.width >= 44 && menu.height >= 44 && open.right <= menu.left + 1 &&
                    menu.right <= innerWidth + 1 && open.left >= -1 };
              }));
              await expect.poll(async () => new Set((await sample()).map(row => row.x)).size,
                `${label} Home columns`).toBe(columns);
              const head = await sample();
              await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
              await expect.poll(async () => {
                const rows = [...head, ...await sample()];
                return { ids: Array.from(new Set(rows.map(row => row.id))).sort(),
                  rows: new Set(rows.map(row => row.y)).size, reachable: rows.every(row => row.reachable) };
              }, `${label} Home layout`).toEqual({
                ids: expected, rows: Math.ceil(homeApps.length / columns), reachable: true,
              });
              await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
              await expect.poll(async () => (await sample())[0]?.id).toBe(head[0]?.id);
            }
            await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth), label).toBeLessThanOrEqual(1);
            const size = await primary.boundingBox();
            expect(size?.width, `${label} target width`).toBeGreaterThanOrEqual(44);
            expect(size?.height, `${label} target height`).toBeGreaterThanOrEqual(44);
            if ("card" in options) {
              await primary.scrollIntoViewIfNeeded();
              expect(await primary.evaluate((card) => {
                const { left, bottom } = card.getBoundingClientRect();
                return Boolean(document.elementFromPoint(left + 12, bottom - 12)?.closest(".tcs-card-open"));
              }), `${label} card hit area`).toBe(true);
              await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
            }
            await page.screenshot({ path: info.outputPath(`${label}.png`), animations: "disabled", fullPage: true });
          }
        }
        expect(fixture.mutations).toEqual([]);
        expect(errors).toEqual([]);
      });
    }

    test("first-party billing opens from the main menu without prefetching financial data", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.setViewportSize(DESKTOP);
      const billingCalls: string[] = [];
      await page.route(url => url.pathname === "/.well-known/takosumi", route => route.fulfill({
        json: createTakosumiWellKnownDocument({
          origin: new URL(route.request().url()).origin,
          extensions: ["takosumi.standalone-account.v1", "takosumi.web-billing.v1"],
          endpoints: { "takosumi.standalone-account.v1": "https://billing.example.test" },
        }, true),
      }));
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        billingCalls.push(route.request().method());
        return route.fulfill({ status: 404, json: { code: "not_found" } });
      });
      await page.goto("/");
      await page.getByRole("button", { name: /ユーザーメニュー|User menu/u }).click();
      const shortcut = page.getByRole("group", { name: /ユーザーメニュー|User menu/u }).getByRole("link", { name: "料金と利用量" });
      await expect(shortcut).toHaveAttribute("href", "/account/usage");
      expect(billingCalls).toEqual([]);
      await shortcut.click();
      await expect(page).toHaveURL(/\/account\/usage$/u);
      await expect.poll(() => billingCalls).toEqual(["GET"]);
    });

    test("primary navigation has no workspace switcher and Home lists owned and shared apps", async ({ page }) => {
      const errors = collectPageErrors(page);
      const apiReads: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "GET" && new URL(request.url()).pathname.startsWith("/api/v1/")) {
          apiReads.push(new URL(request.url()).pathname);
        }
      });
      await page.addInitScript(() => { localStorage.setItem("tg_lang", "ja"); localStorage.setItem("takosumi.currentWorkspaceId", "ws_beta"); });
      await page.setViewportSize(DESKTOP);
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const sidebar = page.locator(".sidebar-nav");
      await expect(sidebar.getByRole("link")).toHaveText(["ホーム", "ストア", "接続", "アカウント"]);
      await expect(page.getByTestId("workspace-switcher")).toHaveCount(0);
      await expect(page.locator(".sidebar")).not.toContainText(/workspace|space|スペース|ワークスペース/iu);
      await expect(page.locator(".topbar")).not.toContainText(/workspace|space|スペース|ワークスペース/iu);
      const home = page.getByTestId("home-apps");
      await expect(home.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName })).toBeVisible();
      await expect(home.getByTestId("home-app").filter({ hasText: "Beta Office" })).toBeVisible();
      await expect(home).toContainText("Hanako Sato");
      expect(apiReads.filter((path) => path === "/api/v1/apps")).toHaveLength(1);
      expect(await page.evaluate(() => localStorage.getItem("takosumi.currentWorkspaceId"))).toBeNull();
      expect(apiReads.some((path) => path === "/api/v1/workspaces" || path.startsWith("/api/v1/workspaces/"))).toBe(false);
      await page.getByRole("button", { name: /ユーザーメニュー|User menu/u }).click();
      const menu = page.getByRole("group", { name: /ユーザーメニュー|User menu/u });
      await expect(menu.getByRole("link", { name: "アカウント" })).toHaveAttribute("href", "/account");
      await expect(menu).not.toContainText("デプロイ履歴");
      await expect(menu.getByRole("link", { name: "料金と利用量" })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await shot(page, "nav-desktop-app-ownership");

      await page.setViewportSize(PHONE);
      const tabs = page.locator(".mobile-tabs");
      await expect(tabs.getByRole("link")).toHaveText(["ホーム", "ストア", "接続", "アカウント"]);
      await expect(page.getByTestId("workspace-switcher")).toHaveCount(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(1);
      await shot(page, "nav-mobile-app-ownership");
      expect(errors).toEqual([]);
    });

    test("Tab and Shift+Tab keep account controls clear of the sticky header and bottom navigation", async ({ page }) => {
      const fixture = await accountFixture(page);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto("/account", { waitUntil: "domcontentloaded" });
      const language = page.getByRole("combobox", { name: "言語", exact: true });
      const lastLink = page.locator(".app-shell-footer a").last();
      await expect(language).toHaveValue("ja");
      await expect(page.locator(".mobile-tabs")).toBeVisible();
      await language.focus();
      for (const [key, destination] of [["Tab", lastLink], ["Shift+Tab", language]] as const) {
        for (let i = 0; i < 24; i++) {
          await page.keyboard.press(key);
          const visible = await page.evaluate(() => {
            const target = document.activeElement!;
            const rect = target.getBoundingClientRect();
            const top = document.querySelector(".topbar")!.getBoundingClientRect().bottom;
            const bottom = document.querySelector(".mobile-tabs")!.getBoundingClientRect().top;
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return rect.top >= top && rect.bottom <= bottom && target.contains(hit);
          });
          expect(visible).toBe(true);
          if (await destination.evaluate(el => el === document.activeElement)) break;
        }
        await expect(destination).toBeFocused();
      }
      expect(fixture.mutations).toEqual([]);
    });

    test("legacy workspace selection remains available only after the apps route is missing", async ({ page }) => {
      await page.addInitScript(() => { localStorage.setItem("tg_lang", "ja"); localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha"); });
      await page.route("**/api/v1/apps**", (route) => route.fulfill({ status: 404, json: { error: { code: "route_not_found" } } }));
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const selector = page.locator(".topbar select.workspace-switcher");
      await expect(selector).toBeVisible();
      await expect(page.getByTestId("home-apps")).toContainText(PORTABLE_EXPECTATIONS.appName);
      const menu = page.getByRole("button", { name: /ユーザーメニュー|User menu/u });
      const tabs = page.locator(".mobile-tabs");
      await page.setViewportSize(DESKTOP);
      await expect(page.locator(".sidebar-nav")).toBeVisible();
      await expect(tabs).toBeHidden();
      await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      for (const width of [900, 320]) {
        await page.setViewportSize({ width, height: 640 });
        await expect(tabs).toBeVisible();
        await expect(page.locator(".sidebar-nav")).toBeHidden();
        await expect(menu).toBeVisible();
        expect(await selector.evaluate(node => {
          const select = node.getBoundingClientRect();
          const wordmark = document.querySelector(".wordmark")!.getBoundingClientRect();
          const button = document.querySelector(".topbar-user")!.getBoundingClientRect();
          return wordmark.right < select.left && select.width >= 100 &&
            select.right < button.left && button.width >= 44 && button.right <= innerWidth;
        })).toBe(true);
      }
      await menu.click();
      await expect(page.getByRole("group", { name: /ユーザーメニュー|User menu/u })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toBeFocused();
      await selector.selectOption("ws_beta");
      await expect(page.getByTestId("home-apps")).toContainText("Beta Office");
      await expect(page.getByTestId("home-apps")).not.toContainText(PORTABLE_EXPECTATIONS.appName);
    });

    test("Home bounds app reads and reports failed screen discovery", async ({ page }) => {
      const apps = Array.from({ length: 9 }, (_, index) => ({ ...PORTABLE_APPS[0]!, capsuleId: `cap_home_${index}`, name: `Home app ${index}` }));
      let active = 0;
      let maximum = 0;
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.route("**/api/v1/apps**", (route) => route.fulfill({ json: { apps } }));
      await page.route((url) => /^\/api\/v1\/capsules\/cap_home_\d+\/app$/u.test(url.pathname), async (route) => {
        active += 1; maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 40));
        active -= 1;
        const id = new URL(route.request().url()).pathname.split("/")[4]!;
        if (id === "cap_home_2") return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
        return route.fulfill({ json: { app: { kind: "takosumi.capsule-app@v1", capsuleId: id, state: "installed", primaryAction: "none",
          problems: [], screens: [], version: {}, progress: {}, uninstall: {} } } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("home-app")).toHaveCount(9);
      await expect(page.getByTestId("home-apps")).toContainText("一部のアプリの起動情報を読み込めませんでした");
      expect(maximum).toBeLessThanOrEqual(4);
      expect(maximum).toBeGreaterThan(1);
    });

    test("接続 shows the apps using each connection and removal names them", async ({ page }) => {
      const errors = collectPageErrors(page);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);
      await page.setViewportSize(DESKTOP);
      let releaseConnections!: () => void;
      const held = new Promise<void>((resolve) => { releaseConnections = resolve; });
      await page.route((url) => url.pathname === "/api/v1/connections", async (route) => {
        await held;
        await route.fallback();
      });
      try {
        await page.goto("/connections", { waitUntil: "domcontentloaded" });
        await expect(page.getByRole("main").getByRole("heading", { name: "接続", exact: true, level: 1 })).toBeVisible();
        await expect(page.locator("main .tg-skel-card")).toHaveCount(2);
        expect(fixture.mutations).toEqual([]);
      } finally {
        releaseConnections();
      }
      await expect(page).toHaveURL(/\/connections$/u);
      await expect(page.getByRole("heading", { name: "接続", exact: true, level: 1 })).toBeVisible();
      const direct = page.locator(".conn-details").filter({ hasText: DIRECT.displayName });
      const operator = page.locator(".conn-details").filter({ hasText: OPERATOR.displayName });
      await expect(direct.locator("summary")).toBeVisible();
      await expect(direct.getByRole("button", { name: "削除" })).toHaveCount(0);
      expect(fixture.reads.some((path) => path.includes("/provider-bindings"))).toBe(false);
      await direct.locator("summary").press("Enter");
      await operator.locator("summary").click();
      await expect(direct.locator(".conn-apps")).toBeVisible();
      expect(fixture.reads.some((path) => path.includes("/provider-bindings"))).toBe(true);
      await expect(direct.locator(".conn-apps")).toContainText("使っているアプリ");
      await expect(direct.getByRole("link", { name: PORTABLE_EXPECTATIONS.appName })).toHaveAttribute(
        "href",
        "/apps/cap_repository_office",
      );
      await expect(operator.locator(".conn-apps")).toBeVisible();
      await expect(operator.locator(".conn-apps")).toContainText("まだどのアプリも使っていません");
      // Operator-provided connections cannot be removed from here.
      await expect(operator.getByRole("button", { name: "削除" })).toHaveCount(0);
      await shots(page, "connections");

      await direct.getByRole("button", { name: "削除" }).click();
      const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog")).first();
      await expect(dialog).toContainText(PORTABLE_EXPECTATIONS.appName);
      await expect(dialog).toContainText("リソースは削除されません");
      await dialog.getByRole("button", { name: /キャンセル/u }).click();
      expect(fixture.mutations).toEqual([]);
      expect(errors).toEqual([]);
    });

    for (const hosted of [true, false]) {
      test(`Direct Login pins a Workspace allowance even with account-owned apps (${hosted ? "Hosted" : "OSS"})`, async ({ page }) => {
        await page.setViewportSize(PHONE);
        await page.addInitScript(() => {
          localStorage.setItem("tg_lang", "en");
          localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
          window.open = () => null;
        });
        await page.clock.install();
        const fixture = await accountFixture(page);
        const provider = "registry.opentofu.org/takos-inc/edge";
        const endpoint = "https://workspace.example.test";
        const shared = hosted ? { "x-takosumi-shared-auth-read": "1" } : undefined;
        if (hosted) await page.route("**/api/v1/dashboard/bootstrap?**", route => route.fulfill({
          headers: shared, json: { session: { subject: "sub_portable_e2e" }, notifications: [] },
        }));
        await page.route("**/api/v1/apps**", route => route.fulfill({ headers: shared, json: { apps: PORTABLE_APPS } }));
        if (hosted) await page.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
        await page.route("**/__takosumi/platform/contributions", route => route.fulfill({ json: {
          kind: "takosumi.platform-extension-contributions@v1",
          contributions: [{
            id: "hosted-workspace-billing", slot: "workspace.billing",
            href: "/api/v1/billing/account", presentation: "link", label: "Billing",
          }],
        } }));
        const starts: unknown[] = [];
        const connection = { ...DIRECT, id: "conn_workspace_fixture", providerSource: provider,
          credentialRecipe: { id: "takoform-v1", authMode: "direct_login", secretPartition: "provider-credentials" },
          workspaceId: "ws_alpha", scope: "workspace", displayName: "Workspace Host", status: "verified",
          scopeHints: { providerSettings: { endpoint } } };
        let saved = false;
        await page.route((url) => url.pathname === "/api/v1/connections", (route) =>
          route.fulfill({ headers: shared, json: { connections: saved ? [connection] : [] } }));
        await page.route("**/api/v1/connections/takoform-v1/login/poll", (route) => {
          saved = true;
          return route.fulfill({ json: { status: "approved", connection, allowanceId: "alw_1" } });
        });
        await page.route((url) => url.pathname === "/api/v1/credential-recipes", (route) => route.fulfill({ headers: shared, json: {
          recipes: REFERENCE_CREDENTIAL_RECIPES,
          oauthHelpers: [],
          takoformV1DirectLogin: {
            enabled: true, recipeId: "takoform-v1", authMode: "direct_login", providerSources: [provider],
            presets: [{ id: "scoped", label: "Workspace Host", endpoint, requiresWorkspaceAllowance: true }],
          },
        } }));
        await page.route("**/api/v1/connections/takoform-v1/login/start", (route) => {
          starts.push(route.request().postDataJSON());
          if (starts.length === 1) return route.fulfill({ status: 409, json: {
            error: { code: "failed_precondition", message: "This Host requires a current Workspace Allowance.", details: { reason: "workspace_allowance_required" } },
          } });
          return route.fulfill({ json: {
            state: "workspace-attempt", userCode: "FIXTURE", verificationUrl: endpoint + "/approve",
            expiresAt: "2099-01-01T00:00:00.000Z", pollIntervalSeconds: 30,
          } });
        });
        await page.goto("/connections", { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Add a connection" }).click();
        await page.getByRole("combobox", { name: "Provider to connect" }).selectOption("takoform-v1");
        const form = page.getByTestId("takoform-v1-direct-login");
        const connectHost = form.getByRole("button", { name: "Connect to Workspace Host" });
        const notice = form.getByText(/Connecting does not start a subscription/u);
        await expect(notice).toBeVisible();
        await expect(notice).toContainText("workspace.example.test");
        await expect(connectHost).toHaveAccessibleDescription(/workspace.example.test/u);
        const beforeReview = form.getByRole("link", { name: /Review this workspace/u });
        await expect(beforeReview).toHaveCount(0);
        expect(starts).toEqual([]);
        await connectHost.click();
        await expect(form.getByText(/requires an approved allowance/u)).toBeVisible();
        await expect(form.getByTestId("direct-login-user-code")).toHaveCount(0);
        const review = form.getByRole("link", { name: /Review this workspace/u });
        if (hosted) {
          await expect(review).toHaveAttribute("href", "/api/v1/billing/account?workspaceId=ws_alpha");
          await expect(review).toHaveAttribute("target", "_blank");
          await expect(review).toHaveAttribute("rel", "noopener noreferrer");
          expect(await review.evaluate(link => link.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
          const visits: string[] = [];
          await page.context().route("**/api/v1/billing/account?**", (route) => {
            const request = route.request();
            visits.push(request.method() + " " + new URL(request.url()).search);
            return route.fulfill({ contentType: "text/html", body: "<h1>Workspace billing</h1>" });
          });
          const opened = page.context().waitForEvent("page");
          await review.click();
          const tab = await opened;
          await expect(tab.getByRole("heading", { name: "Workspace billing" })).toBeVisible();
          await tab.close();
          expect(visits).toEqual(["GET ?workspaceId=ws_alpha"]);
          await expect(connectHost).toBeVisible();
          expect(starts).toHaveLength(1);
        } else {
          await expect(review).toHaveCount(0);
        }
        expect(fixture.reads.some(path => path.startsWith("/api/v1/billing/account"))).toBe(false);
        await connectHost.click();
        await expect(review).toHaveCount(0);
        await expect(form.getByTestId("direct-login-user-code")).toHaveText("FIXTURE");
        await form.getByRole("button", { name: "Cancel", exact: true }).click();
        const custom = form.locator("button[type=submit]");
        await form.getByLabel("Host URL").fill("https://personal.example.test");
        await expect(custom).not.toHaveAttribute("aria-describedby");
        await form.getByLabel("Host URL").fill(endpoint + "/");
        await expect(custom).toHaveAccessibleDescription(/workspace.example.test/u);
        await form.getByLabel("Host URL").press("Enter");
        await expect(form.getByTestId("direct-login-user-code")).toHaveText("FIXTURE");
        expect(starts).toEqual([
          { presetId: "scoped", endpoint, provider, workspaceId: "ws_alpha" },
          { presetId: "scoped", endpoint, provider, workspaceId: "ws_alpha" },
          { endpoint, provider, workspaceId: "ws_alpha" },
        ]);
        await page.clock.fastForward(30_000);
        await expect(page.locator(".conn-details").filter({ hasText: "Workspace Host" })).toBeVisible();
        await expect(form).toHaveCount(0);
        expect(fixture.mutations).toEqual([]);
      });
    }

    test("Direct Login lets a person cancel, retry a denied approval and see the saved connection", async ({ page }) => {
      await page.setViewportSize(PHONE);
      await page.addInitScript(() => {
        localStorage.setItem("tg_lang", "en");
        window.open = () => null;
      });
      await page.clock.install();
      const errors = collectPageErrors(page);
      const fixture = await accountFixture(page);
      const providerSource = "registry.opentofu.org/takos-inc/edge";
      const host = "https://host.example.test";
      const verificationUrl = host + "/approve";
      const starts: unknown[] = [];
      const polls: string[] = [];
      const connection = {
        id: "conn_direct_login_fixture",
        credentialRecipe: { id: "takoform-v1", authMode: "direct_login", secretPartition: "provider-credentials" },
        scopeHints: { providerSettings: { endpoint: host } },
        ownerAccountId: "sub_portable_e2e",
        provider: "edge",
        providerSource,
        displayName: "Fixture Host",
        scope: "personal",
        status: "verified",
        materialization: "env",
        envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      let saved = false;
      await page.route((url) => url.pathname === "/api/v1/connections", (route) =>
        route.fulfill({ json: { connections: saved ? [connection] : [] } }));
      await page.route((url) => url.pathname === "/api/v1/credential-recipes", (route) => route.fulfill({ json: {
        recipes: REFERENCE_CREDENTIAL_RECIPES,
        oauthHelpers: [],
        takoformV1DirectLogin: {
          enabled: true, recipeId: "takoform-v1", authMode: "direct_login", providerSources: [providerSource],
          presets: [{ id: "fixture", label: "Fixture Host", endpoint: host }],
        },
      } }));
      await page.route("**/api/v1/connections/takoform-v1/login/start", (route) => {
        expect(route.request().method()).toBe("POST");
        starts.push(route.request().postDataJSON());
        return route.fulfill({ json: {
          state: `attempt-${starts.length}`, userCode: "FIXTURE", verificationUrl,
          expiresAt: "2099-01-01T00:00:00.000Z", pollIntervalSeconds: 15,
        } });
      });
      await page.route("**/api/v1/connections/takoform-v1/login/poll", (route) => {
        expect(route.request().method()).toBe("POST");
        const { state } = route.request().postDataJSON();
        polls.push(state);
        if (state === "attempt-2") return route.fulfill({ json: { status: "denied" } });
        if (state === "attempt-3") {
          saved = true;
          return route.fulfill({ json: { status: "approved", connection } });
        }
        return route.fulfill({ json: { status: "pending" } });
      });

      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Add a connection" }).click();
      const providerSelect = page.getByRole("combobox", { name: "Provider to connect" });
      await expect(providerSelect).toHaveValue(/.+/u);
      await expect(providerSelect).not.toHaveValue("takoform-v1");
      await providerSelect.selectOption("takoform-v1");
      const form = page.getByTestId("takoform-v1-direct-login");
      const hostInput = form.getByLabel("Host URL");
      const customSubmit = form.getByRole("button", { name: "Connect with Direct Login", exact: true });
      const connect = form.getByRole("button", { name: "Connect to Fixture Host", exact: true });
      const code = form.getByTestId("direct-login-user-code");
      await expect(hostInput).toBeVisible();
      await expect(customSubmit).toHaveClass(/\btg-btn-primary\b/u);
      await expect(connect).toHaveClass(/\btg-btn-secondary\b/u);
      await expect(connect).toHaveClass(/\btg-btn-sm\b/u);
      const customBeforePreset = await customSubmit.evaluate(
        (primary, preset) =>
          Boolean(primary.compareDocumentPosition(preset) & Node.DOCUMENT_POSITION_FOLLOWING),
        await connect.elementHandle(),
      );
      expect(customBeforePreset).toBe(true);

      await connect.click();
      await expect(connect).toBeFocused();
      await expect(connect).toBeDisabled();
      await expect(connect).toHaveAttribute("aria-busy", "true");
      await expect(customSubmit).toBeDisabled();
      await expect(customSubmit).not.toHaveAttribute("aria-busy", "true");
      await expect(hostInput).toHaveAttribute("readonly", "");
      await expect(form.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(1);
      await expect(code).toHaveText("FIXTURE");
      await expect(form.getByRole("link", { name: "Open approval window" })).toHaveAttribute("href", verificationUrl);
      await page.clock.fastForward(15_000);
      await expect.poll(() => polls.includes("attempt-1")).toBe(true);

      await form.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(code).toHaveCount(0);
      await expect(connect).toBeFocused();
      const pollsAtCancellation = polls.length;
      await page.clock.fastForward(45_000);
      expect(polls).toHaveLength(pollsAtCancellation);

      await connect.press("Enter");
      await expect(code).toBeVisible();
      await page.clock.fastForward(15_000);
      await expect(form.getByRole("alert")).toHaveText("Connection was denied. Please try again.");
      await expect(connect).toBeEnabled();

      await hostInput.fill(host + "/");
      await hostInput.press("Enter");
      await expect(hostInput).toBeFocused();
      await expect(hostInput).toHaveAttribute("readonly", "");
      await expect(customSubmit).toHaveAttribute("aria-busy", "true");
      await expect(connect).not.toHaveAttribute("aria-busy", "true");
      await expect(form.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(1);
      await expect(code).toBeVisible();
      await page.clock.fastForward(15_000);
      await expect(page.locator(".conn-details").filter({ hasText: "Fixture Host" })).toBeVisible();
      await expect(form).toHaveCount(0);

      // Once the preset host is actively connected, reopening the Takoform v1 form
      // hides the redundant preset shortcut and shows only the protocol-neutral Host URL form.
      await page.locator(".conn-details > summary").filter({ hasText: "Fixture Host" }).click();
      await expect(page.locator(".conn-details").getByText(host, { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Connect another host" }).click();
      await expect(form).toBeVisible();
      await expect(form.getByLabel("Host URL")).toBeVisible();
      await expect(form.getByRole("button", { name: "Connect with Direct Login", exact: true })).toHaveClass(/\btg-btn-primary\b/u);
      await expect(form.getByRole("button", { name: "Connect to Fixture Host", exact: true })).toHaveCount(0);
      await expect(form.locator(".wc-direct-login-presets")).toHaveCount(0);

      await hostInput.fill(host);
      const manual = form.getByRole("button", { name: "Enter an API token manually" });
      await manual.click();
      const endpoint = page.locator("#connection-field-TAKOFORM_ENDPOINT");
      const token = page.locator("#connection-field-TAKOFORM_TOKEN");
      const allowance = page.locator("#connection-field-TAKOFORM_ALLOWANCE_ID");
      await expect(hostInput).toHaveCount(0);
      await expect(endpoint).toHaveValue(host);
      await token.fill("fixture-first-token");
      await allowance.fill("first-host-allowance");
      await endpoint.fill(host + "/");
      await expect(allowance).toHaveValue("first-host-allowance");
      await expect(token).toHaveValue("fixture-first-token");
      await endpoint.fill("https://second.example.test");
      await expect(allowance).toHaveValue("");
      await expect(token).toHaveValue("");
      await expect(endpoint).toHaveValue("https://second.example.test");
      await token.fill("fixture-second-token");
      await allowance.fill("second-host-allowance");
      await form.getByRole("button", { name: "Back to Direct Login" }).click();
      await expect(hostInput).toHaveValue("https://second.example.test");
      await manual.click();
      await expect(endpoint).toHaveValue("https://second.example.test");
      await expect(token).toHaveValue("");
      await expect(allowance).toHaveValue("");

      expect(starts).toEqual([
        { presetId: "fixture", endpoint: host, provider: providerSource },
        { presetId: "fixture", endpoint: host, provider: providerSource },
        { endpoint: host, provider: providerSource },
      ]);
      expect(polls.slice(pollsAtCancellation)).toEqual(["attempt-2", "attempt-3"]);
      expect(fixture.mutations).toEqual([]);
      expect(errors).toEqual([]);
    });

    test("connection labels distinguish saved OAuth from a token for the same provider", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);
      const credentialRecipe = { id: "cloudflare", secretPartition: "provider-credentials" };
      const token = { ...DIRECT, displayName: "Token connection", credentialRecipe: { ...credentialRecipe, authMode: "api_token" } };
      const oauth = {
        ...DIRECT,
        id: "conn_oauth_fixture",
        displayName: "OAuth connection",
        materialization: "oauth",
        credentialRecipe: { ...credentialRecipe, authMode: "oauth" },
      };
      const legacy = { ...DIRECT, id: "conn_legacy_fixture", displayName: "Legacy connection" };
      await page.route((url) => url.pathname === "/api/v1/connections", (route) =>
        route.fulfill({ json: { connections: [token, oauth, legacy] } }));
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const rowNote = (name: string) => page.locator(".conn-details").filter({ hasText: name }).locator(".tg-settings-note");
      await expect(rowNote(token.displayName)).toHaveText("Cloudflare (API トークン)");
      await expect(rowNote(oauth.displayName)).toHaveText("Cloudflare (OAuth)");
      await expect(rowNote(legacy.displayName)).toHaveText("Cloudflare");
      expect(fixture.mutations).toEqual([]);
    });

    test("connection removal cannot act on rows from the previous legacy workspace", async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
      });
      const fixture = await accountFixture(page);
      await page.route("**/api/v1/apps**", (route) =>
        route.fulfill({ status: 404, json: { error: { code: "route_not_found" } } }));
      const incoming = Promise.withResolvers<Route>();
      const beta = { ...DIRECT, id: "conn_ws_beta", workspaceId: "ws_beta", displayName: "Cloudflare Beta" };
      await page.route((url) => url.pathname === "/api/v1/provider-connections" && !url.searchParams.has("projection"), (route) => {
        expect(route.request().method()).toBe("GET");
        const workspace = new URL(route.request().url()).searchParams.get("workspaceId");
        if (workspace === "ws_beta") {
          incoming.resolve(route);
          return;
        }
        expect(workspace).toBe("ws_alpha");
        return route.fulfill({ json: { providerConnections: [DIRECT] } });
      });
      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const previous = page.locator(".conn-details").filter({ hasText: DIRECT.displayName });
      await expect(previous.locator("summary")).toBeVisible();
      await previous.locator("summary").click();
      await expect(previous.getByRole("button", { name: "削除", exact: true })).toBeEnabled();
      await page.locator(".topbar select.workspace-switcher").selectOption("ws_beta");
      const betaRead = await incoming.promise;
      try {
        await expect(previous).toHaveCount(0);
      } finally {
        await betaRead.fulfill({ json: { providerConnections: [beta] } });
      }
      await expect(page.locator(".conn-details").filter({ hasText: beta.displayName })).toBeVisible();
      expect(fixture.mutations).toEqual([]);
    });

    for (const scenario of ["committed", "retained", "stalled", "readback unavailable", "denied", "acknowledged"] as const) {
      test(`connection removal refreshes its list without repeating the POST (${scenario})`, async ({ page }) => {
        const errors = collectPageErrors(page);
        await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
        if (scenario === "stalled") await page.clock.install();
        const fixture = await accountFixture(page);
        const replacement = { ...DIRECT, id: "conn_personal_replacement", displayName: "代替 Cloudflare キー" };
        let listReads = 0;
        let revokeRequests = 0;
        let stalled: Route | undefined;
        await page.route((url) => url.pathname === "/api/v1/connections", (route) => {
          expect(route.request().method()).toBe("GET");
          listReads += 1;
          if (scenario === "readback unavailable" && listReads === 2) return route.abort("failed");
          void stalled?.abort("failed").catch(() => undefined);
          const retained = revokeRequests === 0 || scenario === "retained" || scenario === "denied";
          return route.fulfill({ json: { connections: retained ? [DIRECT, replacement, OPERATOR] : [replacement, OPERATOR] } });
        });
        await page.route(`**/api/v1/connections/${DIRECT.id}/revoke`, (route) => {
          expect(route.request().method()).toBe("POST");
          revokeRequests += 1;
          if (scenario === "stalled") {
            stalled = route;
            return;
          }
          if (scenario === "acknowledged") return route.fulfill({ status: 204 });
          if (scenario === "denied") return route.fulfill({ status: 403, json: { error: "forbidden" } });
          return route.abort("failed");
        });

        await page.goto("/connections", { waitUntil: "domcontentloaded" });
        const direct = page.locator(".conn-details").filter({ hasText: DIRECT.displayName });
        const operator = page.locator(".conn-details").filter({ hasText: OPERATOR.displayName });
        await direct.locator("summary").click();
        await direct.getByRole("button", { name: "削除", exact: true }).click();
        const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog")).first();
        await dialog.getByRole("button", { name: "削除する", exact: true }).click();
        await expect.poll(() => revokeRequests).toBe(1);
        if (scenario === "stalled") await page.clock.fastForward(30_001);

        const notice = page.getByText(/接続の削除結果を確認できませんでした/u);
        if (scenario === "denied") {
          await expect(page.getByRole("alert")).toBeVisible();
          await expect(notice).toHaveCount(0);
          expect(listReads).toBe(1);
        } else {
          if (scenario === "acknowledged") await expect(notice).toHaveCount(0);
          else await expect(notice).toBeVisible();
          await expect.poll(() => listReads).toBe(2);
        }
        if (scenario === "readback unavailable") {
          await page.getByRole("button", { name: "再試行", exact: true }).click();
          await expect.poll(() => listReads).toBe(3);
        }
        await expect(operator).toBeVisible();
        await expect(page.locator(".conn-details").filter({ hasText: replacement.displayName })).toBeVisible();
        if (scenario === "retained" || scenario === "denied") {
          await expect(direct).toBeVisible();
          await expect(direct.getByRole("button", { name: "削除", exact: true })).toBeEnabled();
        } else {
          await expect(direct).toHaveCount(0);
        }
        expect(revokeRequests).toBe(1);
        expect(fixture.mutations).toEqual([]);
        expect(errors).toEqual([]);
      });
    }

    for (const scenario of ["stalled success body", "lost response", "refused", "acknowledged"] as const) {
      test(`connection test settles without repeating the POST (${scenario})`, async ({ page }) => {
        const errors = collectPageErrors(page);
        await page.addInitScript(() => {
          localStorage.setItem("tg_lang", "ja");
          const send = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const response = await send(...args);
            if (response.headers.has("x-fixture-held-verification-body")) {
              Object.defineProperty(response, "json", {
                value: () => {
                  document.documentElement.dataset.verificationBodyHeld = "true";
                  return new Promise(() => {});
                },
              });
            }
            return response;
          };
        });
        const fixture = await accountFixture(page);
        let reads = 0;
        let posts = 0;
        await page.route((url) => url.pathname === "/api/v1/connections", (route) => {
          expect(route.request().method()).toBe("GET");
          reads += 1;
          const status = posts && (scenario === "stalled success body" || scenario === "acknowledged")
            ? "verified" : "pending";
          return route.fulfill({ json: { connections: [{ ...DIRECT, status }, OPERATOR] } });
        });
        await page.route(`**/api/v1/connections/${DIRECT.id}/test`, (route) => {
          expect(route.request().method()).toBe("POST");
          posts += 1;
          if (scenario === "lost response") return route.abort("failed");
          if (scenario === "refused") return route.fulfill({ status: 403, json: { error: "forbidden" } });
          return route.fulfill({ json: { status: "verified" },
            ...(scenario === "stalled success body" ? { headers: { "x-fixture-held-verification-body": "1" } } : {}) });
        });
        await page.goto("/connections", { waitUntil: "domcontentloaded" });
        const connection = page.locator(".conn-details").filter({ hasText: DIRECT.displayName });
        await connection.locator("summary").click();
        const verify = connection.getByRole("button", { name: "接続を確認", exact: true });
        if (scenario === "stalled success body") await page.clock.install();
        await verify.click();
        await expect.poll(() => posts).toBe(1);
        if (scenario === "stalled success body") {
          await expect(page.locator("html")).toHaveAttribute("data-verification-body-held", "true");
          await page.clock.fastForward(30_001);
        }
        const uncertain = page.getByText(/接続の確認結果を取得できませんでした/u);
        if (scenario === "stalled success body" || scenario === "lost response") {
          await expect(uncertain).toBeVisible({ timeout: 2_000 });
        } else {
          await expect(uncertain).toHaveCount(0);
          if (scenario === "refused") await expect(page.getByRole("alert")).toBeVisible();
        }
        await expect(verify).toBeEnabled({ timeout: 2_000 });
        await expect.poll(() => reads).toBe(scenario === "refused" ? 1 : 2);
        const verified = scenario === "stalled success body" || scenario === "acknowledged";
        await expect(connection.getByText("確認済み", { exact: true }).first()).toHaveCount(verified ? 1 : 0);
        expect(posts).toBe(1);
        expect(fixture.mutations).toEqual([]);
        expect(errors).toEqual([]);
      });
    }

    test("Account preference selects reflect saved settings on a fresh visit", async ({ page }) => {
      const fixture = await accountFixture(page);
      const localeAssets: string[] = [];
      const usageAssets: string[] = [];
      page.on("request", (request) => {
        const asset = new URL(request.url()).pathname.split("/").at(-1);
        if (asset && /^BillingTab-[^/]+\.(js|css)$/u.test(asset)) usageAssets.push(asset);
        if (asset && /^(?:ja|en)-[^/]+\.js$/u.test(asset)) localeAssets.push(asset);
      });
      await page.addInitScript(() => {
        if (!localStorage.getItem("tg_lang")) localStorage.setItem("tg_lang", "en");
        if (!localStorage.getItem("tg_theme")) localStorage.setItem("tg_theme", "light");
      });
      await page.goto("/account", { waitUntil: "domcontentloaded" });
      const language = page.getByRole("combobox", { name: /^(Language|言語)$/u });
      const appearance = page.getByRole("combobox", { name: /^(Appearance|表示)$/u });
      const documentRoot = page.locator("html");
      await expect(documentRoot).toHaveAttribute("lang", "en");
      await expect(documentRoot).toHaveAttribute("data-theme", "light");
      await expect(language).toHaveValue("en");
      await expect(appearance).toHaveValue("light");
      await expect.poll(() => localeAssets.some((asset) => asset.startsWith("en-"))).toBe(true);
      expect(localeAssets.some((asset) => asset.startsWith("ja-"))).toBe(false);
      expect(usageAssets).toEqual([]);

      let failedLocaleRequests = 0;
      const japaneseAsset = /\/assets\/ja-[^/]+\.js$/u;
      await page.route(japaneseAsset, async (route) => {
        failedLocaleRequests++;
        await route.abort();
      });
      await language.selectOption("ja");
      await expect.poll(() => failedLocaleRequests).toBeGreaterThan(0);
      await expect(page.locator("main").getByRole("alert").filter({ hasText: "Could not change the language." })).toBeVisible();
      await expect(documentRoot).toHaveAttribute("lang", "en");
      await expect(language).toHaveValue("en");
      expect(await page.evaluate(() => localStorage.getItem("tg_lang"))).toBe("en");
      await page.unroute(japaneseAsset);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(language).toHaveValue("en");

      let releaseJapanese!: () => void;
      const japaneseGate = new Promise<void>((resolve) => { releaseJapanese = resolve; });
      let heldJapaneseRequests = 0;
      await page.route(japaneseAsset, async (route) => {
        heldJapaneseRequests++;
        await japaneseGate;
        await route.continue();
      });
      const japaneseLoaded = page.waitForResponse((response) =>
        new URL(response.url()).pathname.match(japaneseAsset) !== null,
      );
      await language.selectOption("ja");
      await expect.poll(() => heldJapaneseRequests).toBeGreaterThan(0);
      await expect(language).toHaveAttribute("aria-busy", "true");
      await expect(language).toHaveValue("en");
      await language.selectOption("en");
      await expect(language).toHaveAttribute("aria-busy", "false");
      releaseJapanese();
      await japaneseLoaded;
      await expect(documentRoot).toHaveAttribute("lang", "en");
      await expect(language).toHaveValue("en");
      await page.unroute(japaneseAsset);

      await language.selectOption("ja");
      await appearance.selectOption("dark");
      await expect(documentRoot).toHaveAttribute("lang", "ja");
      await expect(documentRoot).toHaveAttribute("data-theme", "dark");
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(language).toHaveValue("ja");
      await expect(appearance).toHaveValue("dark");
      await expect(documentRoot).toHaveAttribute("lang", "ja");
      await expect(documentRoot).toHaveAttribute("data-theme", "dark");
      expect(fixture.mutations).toEqual([]);
    });

    for (const scenario of ["all", "manual", "session"] as const) {
      test(`an interrupted usage entry checks only failed scripts (${scenario})`, async ({ page }) => {
        const blocked = scenario === "manual";
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const fixture = await accountFixture(page);
        const documents: string[] = [];
        const checks: string[] = [];
        const failed = new Set<string>();
        const recovered = new Set<string>();
        let ready = !blocked;
        const names = scenario === "session" ? ["session"] : ["AccountView", "ShellLayout", "session"];
        page.on("request", request => {
          if (request.isNavigationRequest()) documents.push(new URL(request.url()).pathname);
        });
        await page.route("**/assets/*.js", route => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          const name = names.find(id => path.startsWith("/assets/" + id + "-"));
          if (request.resourceType() === "fetch") {
            checks.push(name ?? path);
            if (name === "session" && !ready) return route.fulfill({ status: 200, contentType: "text/html", body: "<p>wait</p>" });
            if (name) recovered.add(name);
          } else if (name && documents.length === 1 && !recovered.has(name)) {
            failed.add(name);
            return route.fulfill({ status: 404, contentType: "text/plain", body: "not found" });
          }
          return route.continue();
        });
        // Also exercise the generated hint losing the session asset before
        // the entry module is available to register its import listeners.
        const entry = Promise.withResolvers<void>();
        if (blocked) await page.route(/\/assets\/(?:index|startup)-[^/]+\.js$/u, async route => {
          await entry.promise;
          await route.continue();
        });
        try {
          await page.goto("/account/usage", { waitUntil: "commit" });
          if (blocked) await expect.poll(() => failed.has("session")).toBe(true);
        } finally {
          entry.resolve();
        }
        await expect.poll(() => [...checks].sort()).toEqual(names);
        if (blocked) {
          const reload = page.getByRole("button", { name: "Reload", exact: true });
          await expect(reload).toBeEnabled();
          expect(documents).toEqual(["/account/usage"]);
          // The fixture can advertise its public capabilities separately.
          expect(fixture.reads.filter(path => path !== "/api/v1/capabilities")).toEqual([]);
          expect(await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"))).toBeNull();
          ready = true;
          await reload.click();
        }
        await expect(page.locator(".acct-usage-history .usage-event").first()).toBeVisible();
        expect([...failed].sort()).toEqual(names);
        expect([...recovered].sort()).toEqual(names);
        expect(documents).toEqual(["/account/usage", "/account/usage"]);
        expect(checks.sort()).toEqual(blocked ? [...names, "session"] : names);
        expect(fixture.reads.filter(path => path.startsWith("/api/v1/usage?"))).toHaveLength(1);
        expect(fixture.mutations).toEqual([]);
      });
    }

    test("a direct usage visit fetches its code during session verification and keeps personal reads behind it", async ({ page }) => {
      const errors = collectPageErrors(page);
      const fixture = await accountFixture(page);
      const release = Promise.withResolvers<void>();
      const reads: string[] = [];
      const downloads: string[] = [];
      let sessions = 0;
      await page.route(url => url.pathname === "/api/v1/dashboard/bootstrap", async route => {
        sessions++;
        await release.promise;
        await route.continue();
      });
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (/^\/assets\/BillingTab-[^/]+\.js$/u.test(path)) downloads.push(path);
        if (/^\/api\/v1\/(?:usage|connections|workspaces|apps)(?:\/|$)/u.test(path) ||
          path === "/__takosumi/platform/contributions") reads.push(path);
      });

      try {
        await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
        await expect.poll(() => [sessions, downloads.length]).toEqual([1, 1]);
        await expect(page.locator(".acct-usage-history")).toHaveCount(0);
        expect(reads).toEqual([]);
      } finally {
        release.resolve();
      }
      await expect(page.locator(".usage-event").first()).toBeVisible();
      expect(sessions).toBe(1);
      expect(downloads).toHaveLength(1);
      expect(reads.filter(path => path === "/api/v1/usage")).toHaveLength(1);
      expect(fixture.mutations).toEqual([]);
      expect(errors).toEqual([]);
    });

    test("personal usage checks a full run window without losing open history or paging", async ({ page }) => {
      const start = Date.parse("2026-12-14T08:58:30.000Z");
      await page.clock.install({ time: start });
      await page.clock.pauseAt(start + 30_000);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.setViewportSize({ width: 375, height: 812 });
      const fixture = await accountFixture(page);
      const [first] = portableUsageResponse().usageEvents;
      const release = Promise.withResolvers<void>();
      const reads: string[] = [];
      const refreshed = Promise.withResolvers<void>();
      const orders: (string | null)[] = [];
      const estimate = "2026-12-14T09:00:00.000Z";
      const full = { usedToday: 3, maxPerDay: 12, usedMonth: 20, maxPerMonth: 20, active: 0, rollingSlotEstimateAt: estimate };
      await page.route(url => url.pathname === "/api/v1/usage", async route => {
        const params = new URL(route.request().url()).searchParams;
        reads.push(params.get("cursor") ?? params.get("limit") ?? "none");
        orders.push(params.get("order"));
        if (params.get("limit") === "1") {
          if (reads.length === 2) {
            await release.promise;
            return route.fulfill({ status: 503, json: { error: "unavailable" } });
          }
          await refreshed.promise;
          return route.fulfill({ json: {
            usageEvents: [{ ...first, quantity: 99999 }], runQuota: { ...full, usedMonth: 19 },
          } });
        }
        if (params.has("cursor")) return route.fulfill({ json: {
          usageEvents: [{ ...first, id: "second" }], appliedOrder: "created_desc",
        } });
        return route.fulfill({ json: { usageEvents: [first], runQuota: full, nextCursor: "page-two", appliedOrder: "created_desc" } });
      });
      await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
      const limits = page.getByTestId("run-quota-summary");
      const time = limits.locator("time");
      const action = limits.getByRole("button", { name: "残りを確認" });
      await expect(time).toHaveAttribute("datetime", estimate);
      await expect(limits).toContainText("両方の枠に空きが必要です");
      await expect(page.getByRole("button", { name: "新しい順" })).toHaveAttribute("aria-pressed", "true");
      await expect(time).toHaveText(await page.evaluate(iso => new Intl.DateTimeFormat("ja-JP", {
        dateStyle: "medium", timeStyle: "short",
      }).format(Date.parse(iso)), estimate));
      await page.getByRole("button", { name: "アプリ別" }).click();
      const group = page.locator(".usage-app").first();
      await group.click();
      await expect(group).toHaveAttribute("aria-expanded", "true");
      await page.clock.fastForward(61_000);
      await expect(time).toHaveCount(0);
      await expect(limits).toContainText("目安の時刻を過ぎました");
      expect(reads).toEqual(["25"]);
      try {
        await action.press("Enter");
        const busy = limits.locator('[aria-busy="true"]');
        await expect(busy).toBeFocused();
        await busy.press("Enter");
        await expect.poll(() => reads).toEqual(["25", "1"]);
      } finally {
        release.resolve();
      }
      await expect(limits.getByRole("alert")).toContainText("前回の値");
      await expect(group).toHaveAttribute("aria-expanded", "true");
      try {
        await action.press("Enter");
        const busy = limits.locator('[aria-busy="true"]');
        await expect(busy).toBeFocused();
        await busy.press("Enter");
        await expect.poll(() => reads).toEqual(["25", "1", "1"]);
      } finally {
        refreshed.resolve();
      }
      await expect(limits).toContainText("残り 1 回");
      await expect(limits).toBeFocused();
      await expect(action).toHaveCount(0);
      await expect(group).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator(".usage-event")).toHaveCount(1);
      await expect(page.locator(".usage-event")).not.toContainText("99,999");
      await page.getByRole("button", { name: "さらに読み込む" }).click();
      await expect(page.locator(".usage-event")).toHaveCount(2);
      expect(reads).toEqual(["25", "1", "1", "page-two"]);
      expect(orders).toEqual(["created_desc", null, null, "created_desc"]);
      expect(fixture.mutations).toEqual([]);
    });

    for (const startWithNewest of [false, true]) {
      test("usage keeps the first page order across a host update from " + (startWithNewest ? "newest" : "legacy"), async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const fixture = await accountFixture(page);
        const [event] = portableUsageResponse().usageEvents;
        const reads: [string | null, string | null][] = [];
        await page.route(url => url.pathname === "/api/v1/usage", route => {
          const params = new URL(route.request().url()).searchParams;
          reads.push([params.get("cursor"), params.get("order")]);
          if (reads.length === 1) return route.fulfill({ json: {
            usageEvents: [{ ...event, quantity: 12 }],
            ...(startWithNewest ? { appliedOrder: "created_desc" } : {}),
            nextCursor: "next",
          } });
          // An older backend does not acknowledge a descending request.
          return route.fulfill({ json: { usageEvents: [{ ...event, id: "other", quantity: 42 }] } });
        });
        await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
        const history = page.locator(".acct-usage-history");
        await expect(history.getByRole("button", { name: startWithNewest ? "Newest first" : "Timeline" })).toBeVisible();
        await history.getByRole("button", { name: "Load more" }).click();
        if (startWithNewest) {
          await expect(history).toContainText("The order changed.");
          await expect(history.locator(".usage-event")).toHaveCount(0);
          await history.getByRole("button", { name: "Retry" }).click();
          await expect(history.locator(".usage-event")).toHaveCount(1);
          await expect(history.getByRole("button", { name: "Timeline" })).toBeVisible();
          expect(reads).toEqual([[null, "created_desc"], ["next", "created_desc"], [null, "created_desc"]]);
        } else {
          await expect(history.locator(".usage-event")).toHaveCount(2);
          expect(reads).toEqual([[null, "created_desc"], ["next", null]]);
        }
        expect(fixture.mutations).toEqual([]);
      });
    }

    test("a partial usage subtotal spells out its range without claiming all history is loaded", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.setViewportSize({ width: 320, height: 740 });
      const fixture = await accountFixture(page);
      const [record] = portableUsageResponse().usageEvents;
      const read: (string | null)[] = [];
      const timestamps = ["2026-12-14T00:10:00.000Z", "2026-12-02T00:10:00.000Z", "2025-12-31T01:00:00.000Z"];
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        const params = new URL(route.request().url()).searchParams;
        const cursor = params.get("cursor");
        read.push(cursor);
        return route.fulfill({ json: {
          appliedOrder: "created_desc",
          usageEvents: (cursor ? [2] : [0, 1]).map(i => ({
            ...record, id: "item-" + i, ratingStatus: "rated", usdMicros: 12500, createdAt: timestamps[i],
          })),
          ...(!cursor ? { nextCursor: "older" } : {}),
        } });
      });
      await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
      const view = page.locator(".acct-usage-history");
      const recap = view.locator(".usage-recap");
      const dates = recap.locator(".usage-dates");
      await expect(recap).toContainText("2 records");
      expect(await recap.innerText()).not.toContain("All 2 records loaded");
      await expect(recap).toContainText("$0.025");
      await expect(dates).toBeVisible();
      const before = await dates.innerText();
      await view.getByRole("button", { name: "By app" }).click();
      await expect(dates).toHaveText(before);
      await view.getByRole("button", { name: "Load more" }).click();
      await expect(recap).toContainText("3 records");
      await expect(recap).toContainText("$0.0375");
      await expect(dates).toContainText("2025");
      await expect(dates).toContainText("2026");
      await expect(recap).not.toContainText(before);
      expect(await recap.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect(read).toEqual([null, "older"]);
      expect(fixture.mutations).toEqual([]);
    });

    test("a denied quota check clears personal history and never estimates an over-limit window", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const fixture = await accountFixture(page);
      let reads = 0;
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        if (++reads === 2) return route.fulfill({ status: 403, json: { error: "permission_denied" } });
        return route.fulfill({ json: {
          ...portableUsageResponse(),
          runQuota: {
            active: 0, usedToday: 13, maxPerDay: 12, usedMonth: 15,
            rollingSlotEstimateAt: "2027-01-01T00:00:00.000Z",
          },
        } });
      });
      await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
      const limits = page.getByTestId("run-quota-summary");
      await expect(limits).toBeVisible();
      await expect(limits.locator("time")).toHaveCount(0);
      await expect(page.locator(".usage-event").first()).toBeVisible();
      const history = page.locator(".acct-usage-history");
      await history.getByRole("button", { name: "By app" }).click();
      const first = history.locator(".usage-app").first();
      await first.click();
      await expect(first).toHaveAttribute("aria-expanded", "true");
      await limits.getByRole("button", { name: "Check remaining runs" }).click();
      await expect(limits).toHaveCount(0);
      await expect(page.locator(".usage-event")).toHaveCount(0);
      await expect(history.locator(".usage-app")).toHaveCount(0);
      await history.getByRole("button", { name: "Retry" }).click();
      await expect(first).toHaveAttribute("aria-expanded", "false");
      await expect(history.locator(".usage-event")).toHaveCount(0);
      expect(reads).toBe(3);
      expect(fixture.mutations).toEqual([]);
    });

    test("usage shows remaining runs and groups only loaded records without a new request", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.setViewportSize({ width: 375, height: 776 });
      const fixture = await accountFixture(page);
      const cursors: (string | null)[] = [];
      const [minutes, action] = portableUsageResponse().usageEvents;
      const second = "cap_other_fixture";
      await page.route(url => url.pathname === "/api/v1/apps", (route) => route.fulfill({ json: {
        apps: [
          { capsuleId: minutes!.capsuleId, role: "owner", name: "internal-one", displayName: { ja: "朝のノート", en: "Notes" }, state: "installed" },
          { capsuleId: second, role: "owner", name: "internal-two", displayName: { ja: "会議メモ", en: "Meetings" }, state: "installed" },
        ],
      } }));
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        cursors.push(cursor);
        return route.fulfill({ json: cursor ? {
          usageEvents: [{ ...minutes, id: "more", quantity: 2 }],
        } : {
          runQuota: { usedToday: 3, maxPerDay: 12, usedMonth: 21, maxPerMonth: 20, active: 0, maxDurationMs: 90_000 },
          usageEvents: [minutes, action, { ...minutes, id: "free", capsuleId: second, usdMicros: 0 }],
          nextCursor: "more",
        } });
      });
      await page.goto("/account/usage");
      const summary = page.getByTestId("run-quota-summary");
      await expect(summary.locator(".usage-remaining")).toHaveText("残り 0 回");
      await expect(summary).toContainText("過去30日間の上限です。");
      await expect(summary.locator('[data-quota-metric="today"]')).toContainText("3 / 12 回 使用");
      await expect(summary.locator('[data-quota-metric="month"]')).toContainText("21 / 20 回 使用");
      await expect(summary.locator('[data-quota-metric="maxDuration"]')).toContainText("1 分 30 秒");
      const bothLimits = summary.getByText(/両方の枠に空き/);
      await expect(bothLimits).toBeVisible();
      const help = summary.getByRole("button", { name: "数え方" });
      await help.press("Enter");
      await expect(help).toHaveAttribute("aria-expanded", "true");
      await expect(summary.getByText(/集計期間/)).toBeVisible();
      await expect(summary.locator('[data-quota-metric="today"]')).toContainText("残り 9 回");
      await expect(summary.locator('[data-quota-metric="month"]')).toContainText("残り 0 回");
      await help.press("Space");
      await expect(help).toHaveAttribute("aria-expanded", "false");
      await expect(bothLimits).toBeVisible();
      await expect(summary.getByText(/集計期間/)).toBeHidden();
      const history = page.getByRole("region", { name: "利用履歴" });
      await expect(history.locator(".acct-row-amount")).toHaveCount(3);
      const recap = history.locator(".usage-recap");
      await expect(recap).toContainText("読み込んだ3件のうち2件分");
      await expect(recap.locator(".usage-dates")).toHaveCount(0);
      await expect(recap).toContainText("概算 $0.012");
      await expect(history.getByText("未計算", { exact: true })).toHaveCount(1);
      await expect(history.getByText("$0.00", { exact: true })).toHaveCount(1);
      await expect(history.getByText("朝のノート", { exact: true })).toHaveCount(2);
      await expect(history).not.toContainText("internal-one");
      await history.getByRole("button", { name: "アプリ別" }).click();
      await expect(history).toContainText("読み込んだ3件");
      const group = history.getByRole("button", { name: /朝のノート/ });
      await expect(group).toContainText("実行 3分");
      await expect(group).toContainText("概算 $0.012");
      await expect(group).toContainText("（2件中1件分）");
      await expect(group).toContainText("操作 1回");
      await group.press("Enter");
      await expect(group).toHaveAttribute("aria-expanded", "true");
      await expect(history.locator(".acct-row-amount")).toHaveCount(2);
      expect(cursors).toEqual([null]);
      await history.getByRole("button", { name: "さらに読み込む" }).click();
      await expect(recap).toContainText("読み込んだ4件のうち3件分");
      await expect(recap).toContainText("概算 $0.024");
      await expect(group).toContainText("（3件中2件分）");
      await expect(group).toContainText("実行 5分");
      await expect(group).toHaveAttribute("aria-expanded", "true");
      await expect(history.locator(".acct-row-amount")).toHaveCount(3);
      await history.getByRole("button", { name: "時系列" }).click();
      await expect(history.locator(".acct-row-amount")).toHaveCount(4);
      expect(cursors).toEqual([null, "more"]);
      expect(fixture.mutations).toEqual([]);
    });

    test("usage distinguishes a full run slot, tiny metered quantities and a delayed name lookup", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.setViewportSize({ width: 320, height: 740 });
      const fixture = await accountFixture(page);
      const [minutes] = portableUsageResponse().usageEvents;
      const names = Promise.withResolvers<void>();
      const rows = [minutes!.capsuleId, "cap_missing_1", "cap_missing_2"].map((capsuleId, index) => ({
        ...minutes, capsuleId, id: "charge-" + index, quantity: index || 0.0003,
        kind: index ? "storage" : "runner_minute", usdMicros: index ? 0 : 1,
      }));
      await page.route(url => url.pathname === "/api/v1/apps", async route => {
        if (new URL(route.request().url()).searchParams.has("projection")) return route.fallback();
        await names.promise;
        return route.fulfill({ json: { apps: [{
          capsuleId: minutes!.capsuleId, role: "owner", name: "test", displayName: { ja: "朝のノート" }, state: "installed",
        }] } });
      });
      let reads = 0;
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        reads++;
        return route.fulfill({ json: {
          runQuota: { usedToday: 3, maxPerDay: 12, usedMonth: 138, maxPerMonth: 140, active: 2, maxConcurrent: 2 },
          usageEvents: rows,
        } });
      });
      try {
        await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
        const history = page.locator(".acct-usage-history");
        await expect(history.locator(".acct-row-amount")).toHaveCount(3);
        await expect(page.getByTestId("run-quota-summary")).toContainText("同時実行の上限");
        await expect(page.locator(".usage-remaining")).toHaveText("残り 2 回");
        await expect(history.locator(".usage-recap")).toContainText("概算 $0.000001");
        await expect(history).toContainText("0.0003 分");
        await expect(history).toContainText("1（単位不明）");
        await expect(history).not.toContainText("アプリ名不明");
        names.resolve();
        await expect(history).toContainText("朝のノート");
        await history.getByRole("button", { name: "アプリ別" }).click();
        for (const number of [1, 2]) {
          await expect(history.getByRole("button", { name: new RegExp("アプリ名不明 \\(" + number + "\\)") })).toBeVisible();
        }
        await expect(history).not.toContainText("cap_missing");
        await expect(history).toContainText("実行 0.0003分");
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
        expect(reads).toBe(1);
        expect(fixture.mutations).toEqual([]);
      } finally {
        names.resolve();
      }
    });

    test("empty usage history does not read app-name pages", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);
      const appReads: (string | null)[] = [];
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        const url = new URL(route.request().url());
        if (url.searchParams.has("projection")) return route.fallback();
        appReads.push(url.searchParams.get("cursor"));
        return route.fulfill({ json: { apps: [], nextCursor: "names-two" } });
      });
      await page.route(url => url.pathname === "/api/v1/usage", route => route.fulfill({
        json: { ...portableUsageResponse(), usageEvents: [] },
      }));

      await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
      const history = page.locator(".acct-usage-history");
      await expect(history.locator(".acct-row-amount")).toHaveCount(0);
      await expect(history).toContainText("まだ利用履歴はありません。");
      expect(appReads).toEqual([]);
      expect(fixture.mutations).toEqual([]);
    });

    test("usage reads only app-name pages needed by loaded records and retries the failed page", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);
      const appReads: (string | null)[] = [];
      const usageCursors: (string | null)[] = [];
      const [firstEvent, secondEvent] = portableUsageResponse().usageEvents;
      const firstId = firstEvent!.capsuleId;
      const secondId = "cap_usage_name_page_two";

      await page.route(url => url.pathname === "/api/v1/apps", async route => {
        const url = new URL(route.request().url());
        if (url.searchParams.has("projection")) return route.fallback();
        const cursor = url.searchParams.get("cursor");
        appReads.push(cursor);
        if (cursor === "names-two") {
          if (appReads.filter(value => value === "names-two").length === 1) {
            return route.fulfill({ status: 503, json: { error: "temporary_names_failure" } });
          }
          return route.fulfill({ json: { apps: [
            { capsuleId: secondId, role: "owner", name: "internal-two", displayName: { ja: "会議メモ", en: "Meetings" }, state: "installed" },
          ] } });
        }
        return route.fulfill({ json: {
          apps: [
            { capsuleId: firstId, role: "owner", name: "internal-one", displayName: { ja: "朝のノート", en: "Notes" }, state: "installed" },
          ],
          nextCursor: "names-two",
        } });
      });
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        usageCursors.push(cursor);
        if (cursor === "history-two") {
          return route.fulfill({ json: { usageEvents: [{ ...secondEvent!, id: "history-second", capsuleId: secondId }] } });
        }
        return route.fulfill({ json: {
          ...portableUsageResponse(),
          usageEvents: [{ ...firstEvent!, id: "history-first", capsuleId: firstId }],
          nextCursor: "history-two",
        } });
      });

      await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
      const history = page.locator(".acct-usage-history");
      await expect(history.locator(".acct-row-amount")).toHaveCount(1);
      await expect(history).toContainText("朝のノート");
      await expect.poll(() => appReads).toEqual([null]);
      await history.getByRole("button", { name: "アプリ別" }).click();
      await expect(history.getByRole("button", { name: /朝のノート/u })).toBeVisible();
      await history.getByRole("button", { name: "時系列" }).click();
      expect(appReads).toEqual([null]);
      await history.getByRole("button", { name: "アプリ別" }).click();
      const firstGroup = history.getByRole("button", { name: /朝のノート/u });
      await firstGroup.press("Enter");
      await expect(firstGroup).toHaveAttribute("aria-expanded", "true");

      await history.getByRole("button", { name: "さらに読み込む" }).click();
      // The second app is collapsed. Only the open group's event is rendered.
      await expect(history.locator(".usage-app")).toHaveCount(2);
      await expect(history.locator(".acct-row-amount")).toHaveCount(1);
      await expect(history.getByRole("button", { name: /アプリ名不明/u })).toBeVisible();
      await expect(history.getByRole("button", { name: "アプリ名を再取得", exact: true })).toBeVisible();
      await expect(history).toContainText("朝のノート");
      await expect(firstGroup).toHaveAttribute("aria-expanded", "true");
      expect(appReads).toEqual([null, "names-two"]);
      expect(usageCursors).toEqual([null, "history-two"]);

      await history.getByRole("button", { name: "アプリ名を再取得", exact: true }).press("Enter");
      await expect(history.getByRole("button", { name: /会議メモ/u })).toBeFocused();
      await expect(history).toContainText("会議メモ");
      await expect(history).toContainText("朝のノート");
      await expect(firstGroup).toHaveAttribute("aria-expanded", "true");
      expect(appReads).toEqual([null, "names-two", "names-two"]);
      expect(usageCursors).toEqual([null, "history-two"]);
      expect(fixture.mutations).toEqual([]);
    });

    test("usage discards resolved app names after a later names page is forbidden", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);
      const appReads: (string | null)[] = [];
      const usageCursors: (string | null)[] = [];
      const [firstEvent, secondEvent] = portableUsageResponse().usageEvents;
      const firstId = firstEvent!.capsuleId;
      const secondId = "cap_usage_forbidden_name_page";

      await page.route(url => url.pathname === "/api/v1/apps", async route => {
        const url = new URL(route.request().url());
        if (url.searchParams.has("projection")) return route.fallback();
        const cursor = url.searchParams.get("cursor");
        appReads.push(cursor);
        if (cursor === "names-two") {
          return route.fulfill({ status: 403, json: { error: "names_forbidden" } });
        }
        return route.fulfill({ json: {
          apps: [
            { capsuleId: firstId, role: "owner", name: "internal-one", displayName: { ja: "朝のノート", en: "Notes" }, state: "installed" },
          ],
          nextCursor: "names-two",
        } });
      });
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        usageCursors.push(cursor);
        return route.fulfill({ json: cursor === "history-two"
          ? { usageEvents: [{ ...secondEvent!, id: "history-second", capsuleId: secondId }] }
          : {
              ...portableUsageResponse(),
              usageEvents: [{ ...firstEvent!, id: "history-first", capsuleId: firstId }],
              nextCursor: "history-two",
            } });
      });

      await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
      const history = page.locator(".acct-usage-history");
      await expect(history).toContainText("朝のノート");
      await history.getByRole("button", { name: "さらに読み込む" }).click();
      await expect(history.locator(".acct-row-amount")).toHaveCount(2);
      await expect(history).toContainText("アプリ名不明");
      await expect(history).not.toContainText("朝のノート");
      await expect(history.getByRole("button", { name: "アプリ名を再取得", exact: true })).toHaveCount(0);
      expect(appReads).toEqual([null, "names-two"]);
      expect(usageCursors).toEqual([null, "history-two"]);
      expect(fixture.mutations).toEqual([]);
    });

    test("returning to usage rechecks app names instead of trusting another visit", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);
      const first = portableUsageResponse().usageEvents[0]!;
      let nameReads = 0;
      let visible = true;
      await page.route(url => url.pathname === "/api/v1/apps" && !url.searchParams.has("projection"), route => {
        nameReads++;
        if (!visible) return route.fulfill({ status: 403, json: { error: "forbidden" } });
        return route.fulfill({ json: { apps: [{
          capsuleId: first.capsuleId, role: "owner", name: "reading",
          displayName: { ja: "週末の読書", en: "Weekend reading" }, state: "installed",
        }] } });
      });
      await page.goto("/account/usage");
      const history = page.locator(".acct-usage-history");
      await expect(history).toContainText("週末の読書");
      await page.locator(".tg-settings-back").click();
      visible = false;
      await page.locator('[data-account-section="usage"]').click();
      await expect(history).toContainText("アプリ名不明");
      await expect(history).not.toContainText("週末の読書");
      await expect(history.getByRole("button", { name: "アプリ名を再取得" })).toHaveCount(0);
      expect(nameReads).toBe(2);
      expect(fixture.mutations).toEqual([]);
    });

    test("matching app titles stay distinct and show local record times inside a group", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.setViewportSize({ width: 375, height: 812 });
      const fixture = await accountFixture(page);
      const [minutes, action] = portableUsageResponse().usageEvents;
      const firstApp = minutes!.capsuleId;
      const otherApp = "cap_other_notes";
      const recorded = "2026-10-15T12:34:00.000Z";
      await page.route(url => url.pathname === "/api/v1/apps", route => route.fulfill({ json: {
        apps: [firstApp, otherApp].map((capsuleId, i) => ({
          capsuleId, name: i ? "team" : "personal", displayName: { en: "Notes", ja: "ノート" },
          role: "owner", state: "installed",
        })),
      } }));
      let reads = 0;
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        reads++;
        return route.fulfill({ json: { usageEvents: [
          { ...minutes, createdAt: recorded }, { ...action, capsuleId: otherApp },
        ] } });
      });
      await page.goto("/account/usage");
      const history = page.getByRole("region", { name: "Usage history" });
      await expect(history.getByText("Notes · personal")).toBeVisible();
      await expect(history.getByText("Notes · team")).toBeVisible();
      await history.getByRole("button", { name: "By app", exact: true }).click();
      const personal = history.getByRole("button", { name: /Notes · personal/ });
      const team = history.getByRole("button", { name: /Notes · team/ });
      await personal.press("Space");
      await expect(personal).toHaveAttribute("aria-expanded", "true");
      await expect(team).toHaveAttribute("aria-expanded", "false");
      const local = await page.evaluate(iso => new Intl.DateTimeFormat("en-US", {
        dateStyle: "medium", timeStyle: "short",
      }).format(Date.parse(iso)), recorded);
      await expect(history.locator("time")).toHaveText(local);
      await expect(history.locator("time")).toHaveAttribute("datetime", recorded);
      await expect(history.locator(".acct-row-amount")).toHaveCount(1);
      const timeline = history.getByRole("button", { name: "Timeline" });
      const byApp = history.getByRole("button", { name: "By app" });
      await timeline.click();
      await expect(history.locator(".usage-app")).toHaveCount(0);
      await expect(history.locator(".usage-event")).toHaveCount(2);
      await byApp.press("Enter");
      await expect(personal).toHaveAttribute("aria-expanded", "true");
      await expect(team).toHaveAttribute("aria-expanded", "false");
      await expect(history.locator("time")).toHaveAttribute("datetime", recorded);
      await team.click();
      await expect(history.locator(".usage-event")).toHaveCount(2);
      await personal.click();
      await timeline.click();
      await byApp.click();
      await expect(personal).toHaveAttribute("aria-expanded", "false");
      await expect(team).toHaveAttribute("aria-expanded", "true");
      await expect(history.locator(".usage-event")).toHaveCount(1);
      await expect(history).not.toContainText(firstApp);
      expect(reads).toBe(1);
      expect(fixture.mutations).toEqual([]);
    });

    test("unpriced usage is explained once, without inventing an allowance or a charge", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const fixture = await accountFixture(page);
      await page.route(url => url.pathname === "/api/v1/usage", route => route.fulfill({ json: {
        appliedOrder: "created_desc",
        usageEvents: [1, 2].map(id => ({
          ...portableUsageResponse().usageEvents[1], id: "unpriced-" + id, createdAt: "2026-12-12T12:00:00.000Z",
        })),
      } }));
      await page.goto("/account/usage");
      const history = page.locator(".acct-usage-history");
      await expect(history.locator(".acct-row-amount")).toHaveCount(2);
      await expect(history.getByText("None of the records shown have been priced.")).toHaveCount(1);
      await expect(history.locator(".usage-coverage")).toContainText("2 records");
      await expect(history.locator(".usage-dates")).toBeVisible();
      await expect(history.locator(".usage-recap strong")).toHaveCount(0);
      await expect(history).not.toContainText("$0.00");
      await expect(page.getByTestId("run-quota-summary")).toHaveCount(0);
      expect(fixture.mutations).toEqual([]);
    });

    test("usage history stays readable while optional account and cloud reads settle", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.setViewportSize({ width: 375, height: 776 });
      const fixture = await accountFixture(page);
      const catalog = Promise.withResolvers<void>();
      const late = Promise.withResolvers<void>();
      const retry = Promise.withResolvers<void>();
      const providerReads: string[] = [];
      const history = Array.from({ length: 25 }, (_, index) => ({
        ...portableUsageResponse().usageEvents[0], id: "usage_" + index,
      }));
      const personal = Array.from({ length: 16 }, (_, index) => ({
        ...DIRECT, id: "pc_billing_" + index, displayName: "Studio " + (index + 1),
        scope: "personal", ownerAccountId: "sub_portable_e2e",
      }));
      await page.route("**/__takosumi/platform/contributions", async route => {
        await catalog.promise;
        return route.fulfill({ json: { kind: "takosumi.platform-extension-contributions@v1", contributions: [] } });
      });
      await page.route(url => url.pathname === "/api/v1/usage", route => route.fulfill({ json: {
        usageEvents: history,
        runQuota: { usedToday: 3, maxPerDay: 12, usedMonth: 14, active: 0 },
      } }));
      await page.route(url => url.pathname === "/api/v1/connections", route =>
        route.fulfill({ json: {
          connections: [OPERATOR, { ...personal[0], status: "revoked", id: "no_usage" }, ...personal],
        } }));
      await page.route(url => /^\/api\/v1\/connections\/[^/]+\/usage$/u.test(url.pathname), async route => {
        const id = new URL(route.request().url()).pathname.split("/")[4]!;
        providerReads.push(id);
        if (id === "pc_billing_0") await late.promise;
        if (id === "pc_billing_1") {
          if (providerReads.filter(value => value === id).length === 1) {
            return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
          }
          await retry.promise;
        }
        const usage = id === "pc_billing_3" ? { status: "unsupported" } : {
          status: "available", quotas: [{ key: "requests", label: "Requests", used: 3, limit: 10, unit: "runs" }],
        };
        return route.fulfill({ json: { usage } });
      });
      try {
        await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
        const events = page.locator(".acct-row-amount");
        await expect(events).toHaveCount(25);
        const y = () => events.first().evaluate(el => el.getBoundingClientRect().top + window.scrollY);
        const initial = await y();
        const quota = page.getByTestId("run-quota-summary");
        await expect(quota).toContainText("3 / 12");
        catalog.resolve();
        const clouds = page.getByTestId("provider-usage-section");
        await expect(clouds).not.toBeInViewport();
        const jump = page.getByRole("button", { name: "Connected cloud usage" });
        await expect(jump).toBeVisible();
        expect(providerReads).toEqual([]);
        await jump.click();
        await expect(clouds.getByRole("heading")).toBeFocused();
        const row = (i: number) => clouds.getByRole("listitem").filter({
          has: page.getByText("Studio " + i, { exact: true }),
        });
        await expect(row(3)).toContainText("3 / 10");
        await expect(row(1)).not.toContainText("3 / 10");
        expect(providerReads).not.toContain("pc_billing_11");
        const again = row(2).getByRole("button", { name: "Retry usage" });
        await again.click();
        await expect.poll(() => providerReads.filter(id => id === "pc_billing_1").length).toBe(2);
        await expect(row(2).getByRole("button")).toHaveAttribute("aria-disabled", "true");
        await row(2).getByRole("button").evaluate((el: HTMLButtonElement) => el.click());
        retry.resolve();
        await expect(row(2)).toContainText("3 / 10");
        await expect(row(2).getByText("Studio 2", { exact: true })).toBeFocused();
        late.resolve();
        await expect(row(1)).toContainText("3 / 10");
        await expect(row(4)).toHaveCount(0);
        await expect(events).toHaveCount(25);
        expect(Math.abs(await y() - initial)).toBeLessThan(1);
        await row(12).scrollIntoViewIfNeeded();
        await expect(row(12)).toContainText("3 / 10");
        await expect(row(13)).toHaveCount(0);
        expect(providerReads.every(id => personal.slice(0, 12).some(connection => connection.id === id))).toBe(true);
        expect(providerReads.filter(id => id === "pc_billing_1")).toHaveLength(2);
        expect(new Set(providerReads).size).toBe(providerReads.length - 1);

        const showMore = clouds.getByRole("button", { name: "Show 4 more connections", exact: true });
        await showMore.scrollIntoViewIfNeeded();
        await showMore.click();
        await expect(row(13)).toContainText("7 runs remaining");
        await row(16).scrollIntoViewIfNeeded();
        await expect(row(16)).toContainText("3 / 10 runs used");
        await expect(clouds.getByRole("listitem")).toHaveCount(15);
        expect(providerReads.every(id => personal.some(connection => connection.id === id))).toBe(true);
        for (const id of new Set(providerReads)) {
          expect(providerReads.filter(value => value === id)).toHaveLength(id === "pc_billing_1" ? 2 : 1);
        }
        expect(fixture.mutations).toEqual([]);
      } finally {
        catalog.resolve();
        late.resolve();
        retry.resolve();
      }
    });

    test("usage can reveal the one supported connection after the first twelve are unsupported", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const fixture = await accountFixture(page);
      const historyReads: string[] = [];
      const providerReads: string[] = [];
      const personal = Array.from({ length: 13 }, (_, index) => ({
        ...DIRECT, id: `pc_unsupported_${index}`, displayName: `Cloud ${index + 1}`,
        scope: "personal", status: "verified", ownerAccountId: "sub_portable_e2e",
      }));
      page.on("request", request => {
        const url = new URL(request.url());
        if (request.method() === "GET" && url.pathname === "/api/v1/usage") historyReads.push(url.pathname);
      });
      await page.route(url => url.pathname === "/api/v1/connections", route => route.fulfill({ json: {
        connections: [OPERATOR, { ...DIRECT, id: "pc_revoked", displayName: "Revoked cloud", scope: "personal", status: "revoked" }, ...personal],
      } }));
      await page.route(url => url.pathname === "/api/v1/usage", route => route.fulfill({ json: portableUsageResponse() }));
      await page.route(url => /^\/api\/v1\/connections\/[^/]+\/usage$/u.test(url.pathname), route => {
        const id = new URL(route.request().url()).pathname.split("/")[4]!;
        providerReads.push(id);
        const index = personal.findIndex(connection => connection.id === id);
        if (index < 0) return route.fulfill({ status: 404, json: { error: "unknown_fixture_connection" } });
        const usage = index < 12 ? { status: "unsupported" } : {
          status: "available", quotas: [{ key: "requests", label: "Requests", used: 3, limit: 10, unit: "runs" }],
        };
        return route.fulfill({ json: { usage } });
      });

      await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
      const events = page.locator(".acct-row-amount");
      await expect(events).toHaveCount(2);
      const clouds = page.getByTestId("provider-usage-section");
      await clouds.scrollIntoViewIfNeeded();
      const row = (number: number) => clouds.getByRole("listitem").filter({
        has: page.getByText(`Cloud ${number}`, { exact: true }),
      });
      // Several unsupported rows may disappear together. Their order of
      // arrival is irrelevant; none may pull in the thirteenth connection.
      await expect.poll(() => providerReads.length).toBe(12);
      await expect(clouds.getByRole("listitem")).toHaveCount(0);
      await expect(clouds.getByText("No connected clouds currently report live usage.", { exact: true })).toHaveCount(0);
      expect(new Set(providerReads)).toEqual(new Set(personal.slice(0, 12).map(connection => connection.id)));
      const showMore = clouds.getByRole("button", { name: "Show 1 more connection", exact: true });
      await showMore.focus();
      await page.keyboard.press("Enter");
      await expect(row(13).getByText("Cloud 13", { exact: true })).toBeFocused();
      await expect(row(13)).toContainText("3 / 10");
      expect(providerReads.at(-1)).toBe(personal[12]!.id);
      await expect(events).toHaveCount(2);
      expect(historyReads).toHaveLength(1);
      expect(providerReads).not.toContain(OPERATOR.id);
      expect(providerReads).not.toContain("pc_revoked");
      expect(new Set(providerReads).size).toBe(providerReads.length);
      expect(fixture.mutations).toEqual([]);
    });

    test("cloud usage distinguishes reported balances, whole quotas, empty data and time periods", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await page.setViewportSize({ width: 375, height: 812 });
      const fixture = await accountFixture(page);
      const asOf = "2026-12-14T01:00:00.000Z";
      const resetsAt = "2026-12-15T00:00:00.000Z";
      const responses = [
        { quotas: [
          { key: "builds", label: "ビルド", used: 3, limit: 10, unit: "回", resetsAt },
          { key: "searches", label: "検索", used: 14, limit: 10, unit: "回" },
          { key: "jobs", label: "ジョブ", used: 4, limit: 4 },
          { key: "storage", label: "ストレージ", used: 1.5, limit: 5.2, unit: "GB" },
          { key: "archives", label: "アーカイブ", used: 1, limit: 0, unit: "GB" },
        ] },
        { budgets: [
          { asset: "USD", remaining: "12.50", spent: "7.50", limit: "20", label: "制作費",
            periodStart: "2026-12-01T12:00:00Z", periodEnd: "2026-12-31T12:00:00Z" },
          { asset: "CREDITS", limit: "150", label: "上限だけ" },
          { asset: "CREDITS", activeAllowances: 0, label: "利用枠だけ" },
          { asset: "USD", spent: "4.999999", remaining: "0.000001", limit: "5", label: "少額の残り" },
          { asset: "POINTS", remaining: "0.00000000000000000000000000000000000003" },
        ] },
        {},
      ];
      const connections = responses.map((_, index) => ({
        ...DIRECT, id: "pc_cloud_" + index, displayName: "接続 " + index, scope: "personal",
        ownerAccountId: "sub_portable_e2e", status: "verified",
      }));
      await page.route(url => url.pathname === "/api/v1/connections", route =>
        route.fulfill({ json: { connections } }));
      await page.route(url => url.pathname === "/api/v1/usage", route =>
        route.fulfill({ json: { usageEvents: [] } }));
      await page.route(url => /^\/api\/v1\/connections\/[^/]+\/usage$/u.test(url.pathname), route => {
        const index = connections.findIndex(c => c.id === new URL(route.request().url()).pathname.split("/")[4]);
        return route.fulfill({ json: { usage: { status: "available", asOf, ...responses[index] } } });
      });
      await page.goto("/account/usage");
      const clouds = page.getByTestId("provider-usage-section");
      const rows = clouds.getByRole("listitem");
      const counts = rows.nth(0);
      await expect(counts).toContainText("残り 7 回");
      await expect(counts).toContainText("3 / 10 回 使用");
      await expect(counts).toContainText("4 回 超過");
      await expect(counts).toContainText("14 / 10 回 使用");
      await expect(counts).toContainText("残り 0");
      await expect(counts).toContainText("単位の記載なし");
      await expect(counts).toContainText("1.5 / 5.2 GB 使用");
      await expect(counts).toContainText("使用 1 GB・上限 0 GB");
      await expect(counts.locator("time").first()).toHaveAttribute("datetime", asOf);
      await expect(counts.locator("time").last()).toHaveAttribute("datetime", resetsAt);
      const budgets = rows.nth(1);
      await budgets.scrollIntoViewIfNeeded();
      await expect(budgets).toContainText("残り $12.50 / $20.00");
      await expect(budgets).toContainText("利用済み $7.50");
      await expect(budgets).toContainText("上限 150 CREDITS");
      await expect(budgets).not.toContainText("残り 150");
      await expect(budgets).toContainText("利用枠 0 件");
      await expect(budgets).toContainText("残り $0.000001 / $5.00");
      await expect(budgets).toContainText("利用済み $4.999999");
      await expect(budgets).toContainText("0.00000000000000000000000000000000000003 POINTS");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await expect(budgets).toContainText("期間:");
      const empty = rows.nth(2);
      await empty.scrollIntoViewIfNeeded();
      await expect(empty).toContainText("利用量の数値は届いていません");
      await expect(empty).not.toContainText("$0.00");
      expect(fixture.mutations).toEqual([]);
    });

    for (const failure of ["service", "offline", "deadline"] as const) {
      test("usage connection discovery can retry a temporary failure without rerunning history " + failure, async ({ page }) => {
        if (failure === "deadline") await page.clock.install();
        const firstRequest = Promise.withResolvers<void>();
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const fixture = await accountFixture(page);
        const historyReads: string[] = [];
        const connectionReads: string[] = [];
        const retryResponse = Promise.withResolvers<void>();
        page.on("request", request => {
          const url = new URL(request.url());
          if (request.method() === "GET" && url.pathname === "/api/v1/usage") historyReads.push(url.pathname);
        });
        await page.route(url => url.pathname === "/api/v1/connections", async route => {
          connectionReads.push(route.request().method());
          if (connectionReads.length === 1) {
            if (failure === "offline") return route.abort("internetdisconnected");
            if (failure === "deadline") {
              await firstRequest.promise;
              return route.fulfill({ json: { connections: [] } });
            }
            return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
          }
          if (connectionReads.length === 2) {
            await retryResponse.promise;
            return route.fulfill({ json: { connections: [DIRECT] } });
          }
          return route.fulfill({ status: 500, json: { error: "duplicate_connection_read" } });
        });
        await page.route(url => url.pathname === "/api/v1/usage", route => route.fulfill({ json: portableUsageResponse() }));
        await page.route(url => /^\/api\/v1\/connections\/[^/]+\/usage$/u.test(url.pathname), route => route.fulfill({ json: {
          usage: { status: "available", quotas: [{ key: "requests", label: "Requests", used: 3, limit: 10, unit: "runs" }] },
        } }));

        try {
          await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
          const events = page.locator(".acct-row-amount");
          await expect(events).toHaveCount(2);
          if (failure === "deadline") {
            await expect.poll(() => connectionReads.length).toBe(1);
            await page.clock.fastForward(30_001);
          }
          const clouds = page.getByTestId("provider-usage-section");
          const retry = clouds.getByRole("button", { name: "Retry", exact: true });
          await expect(retry).toBeVisible();
          await retry.click();
          await expect.poll(() => connectionReads.length).toBe(2);
          const pending = clouds.getByRole("button");
          await expect(pending).toBeFocused();
          await expect(pending).toHaveAttribute("aria-disabled", "true");
          await pending.evaluate((button: HTMLButtonElement) => button.click());
          expect(connectionReads).toEqual(["GET", "GET"]);
          expect(historyReads).toHaveLength(1);
          retryResponse.resolve();
          await expect(clouds.getByRole("listitem")).toHaveCount(1);
          expect(await clouds.evaluate(section => section.contains(document.activeElement))).toBe(true);
          await expect(events).toHaveCount(2);
          expect(connectionReads).toEqual(["GET", "GET"]);
          expect(historyReads).toHaveLength(1);
          expect(fixture.mutations).toEqual([]);
        } finally {
          retryResponse.resolve();
          firstRequest.resolve();
        }
      });
    }

    for (const view of ["timeline", "expanded", "collapsed"] as const) {
      test(`paging usage preserves the reading position (${view})`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
        await page.setViewportSize({ width: 375, height: 812 });
        const fixture = await accountFixture(page);
        const cursors: (string | null)[] = [];
        const next = Promise.withResolvers<void>();
        const last = Promise.withResolvers<void>();
        const [sample] = portableUsageResponse().usageEvents;
        await page.route(url => url.pathname === "/api/v1/connections", route => route.fulfill({ json: { connections: [] } }));
        await page.route(url => url.pathname === "/api/v1/usage", async route => {
          const cursor = new URL(route.request().url()).searchParams.get("cursor");
          cursors.push(cursor);
          if (cursor) await (cursor === "25" ? next : last).promise;
          const start = Number(cursor);
          return route.fulfill({ json: {
            usageEvents: Array.from({ length: 25 }, (_, i) => ({ ...sample, id: "line-" + (start + i) })),
            ...(start < 50 ? { nextCursor: String(start + 25) } : {}),
          } });
        });

        try {
          await page.goto("/account/usage");
          const history = page.getByRole("region", { name: "利用履歴" });
          const more = history.getByRole("button", { name: "さらに読み込む" });
          const pending = history.locator('button[aria-busy="true"]');
          const rows = history.locator(".usage-event");
          await expect(rows).toHaveCount(25);
          if (view !== "timeline") await history.getByRole("button", { name: "アプリ別", exact: true }).click();
          if (view === "expanded") await history.locator(".usage-app").click();
          await more.press("Enter");
          await expect(pending).toBeFocused();
          await expect(pending).toHaveAttribute("aria-disabled", "true");
          if (view === "collapsed") await page.keyboard.press("Enter");
          next.resolve();
          if (view === "collapsed") {
            await expect(history.locator(".usage-app")).toContainText("50件");
            await expect(history.locator('[aria-live="polite"].usage-note')).toContainText("50件");
            await expect(rows).toHaveCount(0);
          } else {
            await expect(rows.nth(25)).toBeFocused();
            expect(await rows.nth(25).evaluate(row => {
              const rect = row.getBoundingClientRect();
              const bottom = document.querySelector(".mobile-tabs")?.getBoundingClientRect();
              return rect.top >= (document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0)
                && rect.bottom <= (bottom?.height ? bottom.top : window.innerHeight);
            })).toBe(true);
            await page.keyboard.press("Tab");
          }
          await expect(more).toBeFocused();
          await page.keyboard.press("Space");
          await expect(pending).toBeFocused();
          const timeline = history.getByRole("button", { name: "時系列", exact: true });
          if (view === "expanded") await timeline.press("Enter");
          last.resolve();
          const end = history.getByRole("status");
          await expect(end).toContainText("75件");
          if (view === "collapsed") await expect(end).toBeFocused();
          else if (view === "expanded") await expect(timeline).toBeFocused();
          else await expect(rows.nth(50)).toBeFocused();
          await expect(more).toHaveCount(0);
          expect(cursors).toEqual([null, "25", "50"]);
          expect(fixture.mutations).toEqual([]);
        } finally {
          next.resolve();
          last.resolve();
        }
      });
    }

    for (const status of [503, 403, "offline"] as const) {
      test("paging usage distinguishes an interrupted page from refusal " + status, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const fixture = await accountFixture(page);
        const cursors: (string | null)[] = [];
        await page.route(url => url.pathname === "/api/v1/connections", route =>
          route.fulfill({ json: { connections: [] } }));
        await page.route(url => url.pathname === "/api/v1/usage", route => {
          const cursor = new URL(route.request().url()).searchParams.get("cursor");
          cursors.push(cursor);
          if (!cursor) return route.fulfill({ json: { ...portableUsageResponse(), nextCursor: "page-two" } });
          if (cursors.length === 2) {
            if (status === "offline") return route.abort("internetdisconnected");
            return route.fulfill({ status, json: { error: "fixture_response" } });
          }
          return route.fulfill({ json: { usageEvents: [{ ...portableUsageResponse().usageEvents[0], id: "last" }] } });
        });
        await page.goto("/account/usage", { waitUntil: "domcontentloaded" });
        const history = page.locator(".acct-usage-history");
        const events = history.locator(".acct-row-amount");
        await expect(events).toHaveCount(2);
        await history.getByRole("button", { name: "Load more" }).click();
        const again = history.getByRole("button", { name: "Retry", exact: true });
        await expect(again).toBeVisible();
        await expect(events).toHaveCount(status !== 403 ? 2 : 0);
        expect(cursors).toEqual([null, "page-two"]);
        if (status !== 403) {
          await again.click();
          await expect(events).toHaveCount(3);
          await expect(again).toHaveCount(0);
          expect(cursors).toEqual([null, "page-two", "page-two"]);
        }
        expect(fixture.mutations).toEqual([]);
      });
    }

    test("アカウント has only personal profile, usage, CLI and notification device sections", async ({ page }) => {
      const errors = collectPageErrors(page);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);
      await page.setViewportSize(DESKTOP);

      await page.goto("/account", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "アカウント", level: 1 })).toBeVisible();
      const sections = page.getByRole("navigation", { name: "アカウントの項目" });
      const accountBack = page.getByRole("main").getByRole("link", { name: "アカウント", exact: true });
      await expect(sections.getByRole("link")).toHaveText([
        "料金と利用量",
        "CLI・APIから使う",
        "通知を受け取る端末",
      ]);
      await expect(sections).not.toContainText(/メンバー|スペース|workspace/iu);
      await expect(page.getByRole("button", { name: "このブラウザからサインアウト" })).toBeVisible();
      await shots(page, "account-profile");

      await page.locator(".sidebar").getByRole("link", { name: "接続", exact: true }).click();
      await expect(page).toHaveURL(/\/connections$/u);
      await expect(page.getByRole("heading", { name: "接続", exact: true, level: 1 })).toBeVisible();
      await expect(page.locator(".sidebar").getByRole("link", { name: "接続", exact: true })).toHaveAttribute("aria-current", "page");
      await expect(page.getByText(DIRECT.displayName, { exact: true })).toBeVisible();
      await expect(page.getByText(OPERATOR.displayName, { exact: true })).toBeVisible();
      expect(fixture.reads).toContain("/api/v1/connections");
      expect(fixture.reads.some((path) => path.startsWith("/api/v1/connections?"))).toBe(false);
      await shots(page, "account-connections");

      await page.locator(".sidebar").getByRole("link", { name: "アカウント", exact: true }).click();
      const usageLink = sections.getByRole("link", { name: "料金と利用量" });
      const usageHeading = page.getByRole("heading", { name: "料金と利用量", level: 1 });
      await usageLink.press("Enter");
      await expect(page).toHaveURL(/\/account\/usage$/u);
      await expect(usageHeading).toBeFocused();
      await expect(page).toHaveTitle(/^料金と利用量 \| /u);
      await expect(sections).toHaveCount(0);
      await page.goBack();
      await expect(usageLink).toBeFocused();
      await expect(page).toHaveTitle(/^アカウント \| /u);
      await page.goForward();
      await expect(usageHeading).toBeFocused();
      await expect(page).toHaveTitle(/^料金と利用量 \| /u);
      await expect(page.getByRole("heading", { name: "利用履歴", level: 2 })).toBeVisible();
      await expect(page.getByText("3 分", { exact: true })).toBeVisible();
      await expect(page.getByText("1 回", { exact: true })).toBeVisible();
      await expect(page.locator(".acct-row-amount").filter({ hasText: "未計算" })).toHaveCount(1);
      expect(fixture.reads.some((path) => path === "/api/v1/usage" || path.startsWith("/api/v1/usage?"))).toBe(true);
      expect(fixture.reads.some((path) => path.startsWith("/api/v1/workspaces/"))).toBe(false);
      await shots(page, "account-usage");
      await accountBack.press("Enter");
      await expect(page).toHaveURL(/\/account$/u);
      await expect(usageLink).toBeFocused();

      await sections.getByRole("link", { name: "CLI・APIから使う" }).click();
      await expect(page).toHaveURL(/\/account\/cli$/u);
      await expect(page.getByText("開発用 CLI")).toBeVisible();
      await expect(page.getByRole("textbox", { name: /キーの名前/u })).toHaveCount(0);
      await page.getByRole("button", { name: "キーを作成" }).click();
      await expect(page.getByRole("textbox", { name: /キーの名前/u })).toBeVisible();
      await page.getByRole("button", { name: "キャンセル" }).click();
      await shots(page, "account-cli");
      await accountBack.click();
      await expect(page).toHaveURL(/\/account$/u);

      await sections.getByRole("link", { name: "通知を受け取る端末" }).click();
      await expect(page).toHaveURL(/\/account\/devices$/u);
      await expect(page.getByText("Pixel 9", { exact: true })).toBeVisible();
      await expect(page.getByText("届いていません", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "削除: Pixel 9", exact: true }).click();
      await expect(page.getByText("この端末には通知が届かなくなります。")).toBeVisible();
      await page.getByRole("button", { name: "キャンセル" }).click();
      expect(fixture.reads).toContain("/api/v1/account/notification-pushers");
      await shots(page, "account-devices");
      expect(fixture.mutations).toEqual([]);
      expect(errors).toEqual([]);
    });

    for (const scenario of [
      "lost response", "late commit", "stalled response", "truncated receipt", "redirected response", "foreign receipt", "denied",
      "confirmed",
    ] as const) {
      test(`API key issuance handles its one-time receipt (${scenario})`, async ({ page }) => {
        const errors = collectPageErrors(page);
        await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
        const fixture = await accountFixture(page);
        const key = {
          id: "pat_new",
          subject: "sub_portable_e2e",
          name: "新しい CLI キー",
          prefix: "tks_fixture",
          scopes: ["read"],
          created_at: "2026-10-01T00:00:00.000Z",
        };
        const secret = "one-time-token-fixture";
        if (scenario === "stalled response") {
          await page.addInitScript(() => {
            const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
            AbortSignal.timeout = (ms) => nativeTimeout(ms === 30_000 ? 100 : ms);
          });
        }
        let listReads = 0;
        let issueRequests = 0;
        let stalled: Route | undefined;
        await page.route((url) => url.pathname === "/api/v1/account/tokens", (route) => {
          if (route.request().method() === "GET") {
            listReads += 1;
            const saved = issueRequests > 0 && scenario !== "denied" && scenario !== "foreign receipt" &&
              (scenario !== "late commit" || listReads > 2);
            void stalled?.abort("failed").catch(() => undefined);
            return route.fulfill({ json: { tokens: saved ? [key] : [], next_cursor: null } });
          }
          expect(route.request().method()).toBe("POST");
          expect(route.request().postDataJSON()).toMatchObject({ name: key.name, scopes: key.scopes });
          issueRequests += 1;
          if (scenario === "lost response" || scenario === "late commit") return route.abort("failed");
          if (scenario === "stalled response") {
            stalled = route;
            return;
          }
          if (scenario === "truncated receipt") {
            return route.fulfill({ status: 201, contentType: "application/json", body: '{"token":' });
          }
          if (scenario === "redirected response" && issueRequests === 1) {
            return route.fulfill({ status: 307, headers: { location: "/api/v1/account/tokens?fixture_redirect=1" } });
          }
          if (scenario === "denied") {
            return route.fulfill({ status: 403, json: { error: "forbidden" } });
          }
          return route.fulfill({
            status: 201,
            json: {
              token: secret,
              token_record: scenario === "foreign receipt" ? { ...key, subject: "sub_other_account" } : key,
            },
          });
        });

        await page.goto("/account/cli", { waitUntil: "domcontentloaded" });
        await expect(page.getByText("まだキーはありません。")).toBeVisible();
        await page.getByRole("button", { name: "キーを作成" }).click();
        const name = page.getByRole("textbox", { name: /キーの名前/u });
        await name.fill(key.name);
        await page.getByRole("checkbox", { name: /^読み取り/u }).check();
        await page.getByRole("button", { name: "作成", exact: true }).click();

        const notice = page.getByText(/キーの発行結果を確認できませんでした/u);
        const shownSecret = page.getByText(secret, { exact: true });
        const row = page.getByRole("listitem").filter({ hasText: key.name });
        if (scenario === "denied") {
          await expect(page.getByText(/API キーの操作を完了できませんでした/u)).toBeVisible();
          await expect(name).toBeVisible();
          await expect(notice).toHaveCount(0);
          expect(listReads).toBe(1);
        } else {
          await expect(name).toHaveCount(0);
          if (scenario === "confirmed") {
            await expect(shownSecret).toBeVisible();
            await expect(notice).toHaveCount(0);
          } else {
            await expect(notice).toBeVisible();
          }
          await expect.poll(() => listReads).toBe(2);
        }
        if (scenario === "late commit") {
          await expect(row).toHaveCount(0);
          await page.getByRole("button", { name: "キー一覧を更新" }).click();
          await expect.poll(() => listReads).toBe(3);
        }
        if (scenario !== "denied" && scenario !== "foreign receipt") {
          await expect(row.getByRole("button", { name: `無効にする: ${key.name}`, exact: true })).toBeEnabled();
        } else {
          await expect(row).toHaveCount(0);
        }
        if (scenario !== "confirmed") await expect(shownSecret).toHaveCount(0);
        expect(issueRequests).toBe(1);
        expect(fixture.mutations).toEqual([]);
        expect(errors).toEqual([]);
      });
    }

    for (const scenario of ["committed", "uncommitted", "account switched"] as const) {
      test(`API key revocation reads back after a lost response (${scenario})`, async ({ page }) => {
        const errors = collectPageErrors(page);
        await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
        const fixture = await accountFixture(page);
        const token = {
          id: "pat_cli",
          subject: "sub_portable_e2e",
          name: "開発用 CLI",
          prefix: "tks_8f2a",
          scopes: ["read"],
          created_at: "2026-10-01T00:00:00.000Z",
        };
        let listReads = 0;
        let revokeRequests = 0;
        await page.route((url) => url.pathname === "/api/v1/account/tokens", (route) => {
          expect(route.request().method()).toBe("GET");
          listReads += 1;
          const switched = revokeRequests > 0 && scenario === "account switched";
          const shownToken = switched
            ? { ...token, subject: "sub_other_account", name: "別アカウントのキー" }
            : token;
          const revoked = revokeRequests > 0 && scenario !== "uncommitted";
          return route.fulfill({
            json: {
              tokens: [
                { ...shownToken, ...(revoked ? { revoked_at: "2026-10-02T00:00:00.000Z" } : {}) },
                { ...shownToken, id: "pat_other", name: "別のキー", revoked_at: "2026-10-02T00:00:00.000Z" },
              ],
              next_cursor: null,
            },
          });
        });
        await page.route("**/api/v1/account/tokens/pat_cli/revoke", (route) => {
          expect(route.request().method()).toBe("POST");
          revokeRequests += 1;
          return route.abort("failed");
        });

        await page.goto("/account/cli", { waitUntil: "domcontentloaded" });
        const row = page.getByRole("listitem").filter({ hasText: token.name });
        const revoke = row.getByRole("button", { name: `無効にする: ${token.name}`, exact: true });
        const error = page.getByText(/API キーの操作を完了できませんでした/u);
        await expect(row.getByText("有効", { exact: true })).toBeVisible();
        await revoke.click();
        await expect(row.getByRole("group")).toBeVisible();
        await revoke.click();

        if (scenario === "committed") {
          await expect(row.getByText("無効", { exact: true })).toBeVisible();
          await expect(revoke).toHaveCount(0);
          await expect(error).toHaveCount(0);
        } else if (scenario === "uncommitted") {
          await expect(error).toBeVisible();
          await expect(row.getByText("有効", { exact: true })).toBeVisible();
          await expect(revoke).toBeEnabled();
        } else {
          await expect(error).toBeVisible();
          await expect(row).toHaveCount(0);
          await expect(page.getByText("別アカウントのキー", { exact: true })).toHaveCount(0);
        }
        expect(listReads).toBe(2);
        expect(revokeRequests).toBe(1);
        expect(fixture.mutations).toEqual([]);
        expect(errors).toEqual([]);
      });
    }

    test("notifications mark-all-read updates the banner, menu count, focus, and live region immediately", async ({ page }) => {
      const errors = collectPageErrors(page);
      await page.addInitScript(() => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.removeItem("takosumi.notifications.acknowledgedAt");
      });
      await page.route("**/api/v1/dashboard/bootstrap*", async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("includeWorkspaces") !== "false") {
          return route.continue();
        }
        const response = await route.fetch();
        const { session } = await response.json();
        return route.fulfill({
          response,
          json: {
            session,
            ...(url.searchParams.get("includeNotifications") === "true"
              ? {
                  notifications: [{
                    workspaceHandle: "ws_alpha",
                    event: {
                      id: "event_wave4_failure",
                      workspaceId: "ws_alpha",
                      action: "run.failed",
                      targetType: "run",
                      targetId: "run_wave4_failure",
                      metadata: { capsuleId: "app_wave4", capsuleName: "Wave4 App" },
                      createdAt: "2026-11-04T00:00:00Z",
                    },
                  }],
                }
              : {}),
          },
        });
      });

      await page.goto("/notifications", { waitUntil: "domcontentloaded" });
      const summary = page.locator(".wc-notif-summary");
      const markAll = page.getByRole("button", { name: "すべて既読にする", exact: true });
      const toggle = page.locator("button.topbar-user");
      const notifications = page.locator('.user-menu-item[href="/notifications"]');
      const badge = notifications.locator(".user-menu-count");
      await expect(summary).toContainText("要対応の出来事が 1 件あります。");
      await expect(markAll).toBeVisible();
      await toggle.click();
      await expect(badge).toHaveText("1");
      await page.keyboard.press("Escape");
      await expect(toggle).toBeFocused();

      await markAll.click();
      await expect(summary).toHaveCount(0);
      await expect(markAll).toHaveCount(0);
      await expect(page.locator("#main")).toBeFocused();
      await expect(page.locator('p.sr-only[role="status"]')).toHaveText(
        "要対応の出来事が 0 件あります。",
      );
      await toggle.click();
      await expect(notifications).toBeVisible();
      await expect(badge).toHaveCount(0);
      expect(errors).toEqual([]);
    });

    test("account inline confirmations preserve focus, disable sibling triggers while busy, and restore focus after confirm", async ({ page }) => {
      const errors = collectPageErrors(page);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);

      // Part 1: /account/cli API keys
      let tokens = [
        {
          id: "pat_cli_1",
          subject: "sub_portable_e2e",
          name: "開発用 CLI",
          prefix: "tks_8f2a",
          scopes: ["read"],
          created_at: "2026-10-01T00:00:00.000Z",
        },
        {
          id: "pat_cli_2",
          subject: "sub_portable_e2e",
          name: "補助 CLI",
          prefix: "tks_9b3c",
          scopes: ["read"],
          created_at: "2026-10-02T00:00:00.000Z",
        },
      ];
      let releaseRevoke!: () => void;
      const revokeHeld = new Promise<void>((resolve) => {
        releaseRevoke = resolve;
      });
      await page.route((url) => url.pathname === "/api/v1/account/tokens", (route) => {
        expect(route.request().method()).toBe("GET");
        return route.fulfill({ json: { tokens, next_cursor: null } });
      });
      await page.route("**/api/v1/account/tokens/pat_cli_1/revoke", async (route) => {
        expect(route.request().method()).toBe("POST");
        await revokeHeld;
        tokens = tokens.map((token) =>
          token.id === "pat_cli_1"
            ? { ...token, revoked_at: "2026-10-03T00:00:00.000Z" }
            : token
        );
        return route.fulfill({ status: 200, json: { ok: true } });
      });

      await page.goto("/account/cli", { waitUntil: "domcontentloaded" });
      const keyRow1 = page.getByRole("listitem").filter({ hasText: "開発用 CLI" });
      const keyRow2 = page.getByRole("listitem").filter({ hasText: "補助 CLI" });
      const keyRow1Trigger = keyRow1.getByRole("button", { name: "無効にする: 開発用 CLI", exact: true });
      const keyRow2Trigger = keyRow2.getByRole("button", { name: "無効にする: 補助 CLI", exact: true });
      await keyRow1Trigger.click();
      const keyConfirmGroup = keyRow1.getByRole("group", { name: "無効にする: 開発用 CLI" });
      await expect(keyConfirmGroup).toBeVisible();
      const keyCancel = keyConfirmGroup.getByRole("button", { name: "キャンセル", exact: true });
      await expect(keyCancel).toBeFocused();
      await keyCancel.click();
      await expect(keyConfirmGroup).toHaveCount(0);
      await expect(keyRow1Trigger).toBeFocused();

      await keyRow1Trigger.click();
      await expect(keyCancel).toBeFocused();
      await keyConfirmGroup.getByRole("button", { name: "無効にする: 開発用 CLI", exact: true }).click();
      await expect(keyCancel).toBeDisabled();
      await expect(keyRow2Trigger).toBeDisabled();
      releaseRevoke();
      await expect(keyRow1.getByText("無効", { exact: true })).toBeVisible();
      await expect(keyRow1Trigger).toHaveCount(0);
      await expect(keyRow2Trigger).toBeFocused();

      // Part 2: /account/devices notification pushers
      let pushers = [
        {
          id: "npsh_pixel",
          kind: "webpush",
          app_id: "com.takosumi",
          pushkey: "BFixturePushKey1",
          data: { url: "https://relay.example.test/push/1" },
          device_display_name: "Pixel 9",
          lang: "ja-JP",
          created_at: "2026-10-01T00:00:00.000Z",
          updated_at: "2026-10-01T00:00:00.000Z",
          last_success_at: "2026-10-28T00:00:00.000Z",
          last_failure_at: null,
          last_failure_status: null,
          failing: false,
        },
        {
          id: "npsh_iphone",
          kind: "webpush",
          app_id: "com.takosumi",
          pushkey: "BFixturePushKey2",
          data: { url: "https://relay.example.test/push/2" },
          device_display_name: "iPhone 16",
          lang: "ja-JP",
          created_at: "2026-10-02T00:00:00.000Z",
          updated_at: "2026-10-02T00:00:00.000Z",
          last_success_at: "2026-10-28T00:00:00.000Z",
          last_failure_at: null,
          last_failure_status: null,
          failing: false,
        },
      ];
      let releaseDelete!: () => void;
      const deleteHeld = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      await page.route((url) => url.pathname === "/api/v1/account/notification-pushers", (route) => {
        expect(route.request().method()).toBe("GET");
        return route.fulfill({
          json: {
            web_push_public_key: "BFixtureVapidPublicKey",
            web_push_unavailable_reason: null,
            pushers,
          },
        });
      });
      await page.route((url) => url.pathname.startsWith("/api/v1/account/notification-pushers/"), async (route) => {
        expect(route.request().method()).toBe("DELETE");
        const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
        if (id === "npsh_pixel") await deleteHeld;
        pushers = pushers.filter((entry) => entry.id !== id);
        return route.fulfill({ status: 204, body: "" });
      });

      await page.goto("/account/devices", { waitUntil: "domcontentloaded" });
      const devRow1 = page.getByRole("listitem").filter({ hasText: "Pixel 9" });
      const devRow2 = page.getByRole("listitem").filter({ hasText: "iPhone 16" });
      const devRow1Trigger = devRow1.getByRole("button", { name: "削除: Pixel 9", exact: true });
      const devRow2Trigger = devRow2.getByRole("button", { name: "削除: iPhone 16", exact: true });
      await devRow1Trigger.click();
      const devConfirmGroup = devRow1.getByRole("group", { name: "削除: Pixel 9" });
      await expect(devConfirmGroup).toBeVisible();
      const devCancel = devConfirmGroup.getByRole("button", { name: "キャンセル", exact: true });
      await expect(devCancel).toBeFocused();
      await devCancel.click();
      await expect(devConfirmGroup).toHaveCount(0);
      await expect(devRow1Trigger).toBeFocused();

      await devRow1Trigger.click();
      await expect(devCancel).toBeFocused();
      await devConfirmGroup.getByRole("button", { name: "端末を削除: Pixel 9", exact: true }).click();
      await expect(devCancel).toBeDisabled();
      await expect(devRow2Trigger).toBeDisabled();
      releaseDelete();
      await expect(devRow1).toHaveCount(0);
      await expect(devRow2Trigger).toBeFocused();

      // Removing the final device restores focus to #main once the empty state renders.
      await devRow2Trigger.click();
      const lastGroup = devRow2.getByRole("group", { name: "削除: iPhone 16" });
      await lastGroup.getByRole("button", { name: "端末を削除: iPhone 16", exact: true }).click();
      await expect(page.getByText("まだ端末はありません。", { exact: true })).toBeVisible();
      await expect(page.locator("#main")).toBeFocused();

      expect(fixture.mutations).toEqual([]);
      expect(errors).toEqual([]);
    });

    test("empty-state connections form can be closed back to the empty state and restores focus", async ({ page }) => {
      const errors = collectPageErrors(page);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const fixture = await accountFixture(page);
      await page.route((url) => url.pathname === "/api/v1/connections", (route) => {
        expect(route.request().method()).toBe("GET");
        return route.fulfill({ json: { connections: [] } });
      });
      await page.route((url) => url.pathname === "/api/v1/provider-connections", (route) => {
        expect(route.request().method()).toBe("GET");
        return route.fulfill({ json: { providerConnections: [] } });
      });

      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      const addButton = page.locator("[data-add-connection]");
      await expect(addButton).toBeVisible();
      await addButton.click();
      const closeButton = page.getByRole("button", { name: "閉じる", exact: true });
      await expect(closeButton).toBeVisible();
      await closeButton.click();
      await expect(closeButton).toHaveCount(0);
      await expect(addButton).toBeVisible();
      await expect(addButton).toBeFocused();
      expect(fixture.mutations).toEqual([]);
      expect(errors).toEqual([]);
    });

    test("old URLs land where the behavior lives now", async ({ page }) => {
      const errors = collectPageErrors(page);
      await accountFixture(page);
      for (const [from, to] of [
        ["/settings", "/account"],
        ["/settings/account", "/account"],
        ["/settings/account?from=legacy", "/account"],
        ["/workspace/settings", "/account"],
        ["/members", "/account"],
        ["/backups", "/account"],
        ["/output-shares", "/account"],
        ["/account/settings", "/account"],
        ["/account/profile", "/account"],
        ["/account/sessions", "/account"],
        ["/settings/billing", "/account/usage"],
        ["/settings/manage", "/account"],
        ["/advanced/workspace", "/account"],
        ["/advanced/workspace/members", "/account"],
        ["/advanced/workspace/connections", "/connections"],
        ["/account/connections", "/connections"],
        ["/account/members", "/account"],
        ["/account/workspace", "/account"],
        ["/runs", "/"],
        ["/activity", "/"],
        ["/graph", "/"],
        ["/workloads", "/"],
      ] as const) {
        await page.goto(from, { waitUntil: "domcontentloaded" });
        await expect(page, `${from} → ${to}`).toHaveURL(
          new RegExp(`${to.replace(/\//gu, "\\/")}$`, "u"),
        );
      }
      for (const from of ["/billing", "/account/billing", "/settings/billing"]) {
        await page.goto(from + "?workspaceId=ws_alpha", { waitUntil: "domcontentloaded" });
        await expect(page).toHaveURL(/\/account\/usage\?workspaceId=ws_alpha$/u);
      }
      expect(errors).toEqual([]);
    });
  });
}
