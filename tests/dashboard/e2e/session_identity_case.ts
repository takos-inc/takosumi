import { expect, test } from "@playwright/test";
import type { DashboardE2EMode } from "./traffic-policy.ts";

export function registerSessionIdentityCases(mode: DashboardE2EMode) {
  test.describe("Session identity boundary", () => {
    test.skip(mode !== "portable", "isolated account-switch fixture only");

    test("a protected non-Home route verifies a cookie switch made in another tab", async ({ page, context }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let subject = "account-a";
      let returning = false;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const reads: string[] = [];
      const sharedRead = { "x-takosumi-shared-auth-read": "1" };
      await context.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
      await context.route("**/api/v1/dashboard/bootstrap?**", async route => {
        const path = new URL(route.request().url()).pathname + new URL(route.request().url()).search;
        reads.push(path);
        if (returning && path === "/api/v1/dashboard/bootstrap?includeWorkspaces=false") {
          entered.resolve();
          await release.promise;
        }
        return route.fulfill({ headers: sharedRead, json: { session: { subject }, notifications: [] } });
      });
      await context.route("**/api/v1/connections**", route => route.fulfill({ headers: sharedRead, json: { connections: [] } }));
      await context.route("**/__fixture/switch-account", async route => {
        subject = "account-b";
        return route.fulfill({ status: 204 });
      });

      await page.goto("/connections", { waitUntil: "domcontentloaded" });
      await expect(page.locator("main#main")).toBeVisible();
      await page.evaluate(() => {
        document.documentElement.dataset.identityProof = "original";
        document.querySelector("main#main")?.setAttribute("data-identity-proof", "original");
      });

      const secondTab = await context.newPage();
      await secondTab.goto("/sign-in", { waitUntil: "domcontentloaded" });
      await secondTab.evaluate(async () => {
        const response = await fetch("/__fixture/switch-account", { method: "POST" });
        if (!response.ok) throw new Error("fixture account switch failed");
      });
      returning = true;
      try {
        await page.evaluate(() => {
          for (const state of ["hidden", "visible"]) {
            Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
            document.dispatchEvent(new Event("visibilitychange"));
          }
        });
        await entered.promise;
        await expect(page).toHaveURL(/\/connections$/u);
        await expect(page.locator("main#main")).toHaveAttribute("data-identity-proof", "original");
        await expect(page.locator(".auth-loading")).toHaveCount(0);
        release.resolve();
        await expect(page.locator("main#main")).not.toHaveAttribute("data-identity-proof", "original");
        await expect(page).toHaveURL(/\/connections$/u);
        await expect(page.locator(".auth-loading")).toHaveCount(0);
      } finally {
        release.resolve();
        await secondTab.close();
      }
      expect(subject).toBe("account-b");
      expect(reads.filter(path => path === "/api/v1/dashboard/bootstrap?includeWorkspaces=false")).toHaveLength(2);
    });

    for (const samePerson of [false, true]) {
      test(`Home verifies the current session on tab return (same person: ${samePerson})`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const sharedRead = { "x-takosumi-shared-auth-read": "1" };
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const enteredApps = Promise.withResolvers<void>();
        const releaseApps = Promise.withResolvers<void>();
        const app = { capsuleId: "cap_home_identity", name: "First app", role: "owner", applied: true, screens: [] };
        let returning = false;
        let person = "first";
        let returnReads = 0;
        let appReads = 0;
        const writes: string[] = [];
        page.on("request", request => {
          const path = new URL(request.url()).pathname;
          if (path.startsWith("/api/v1/") && request.method() !== "GET") writes.push(path);
        });
        await page.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
        await page.route("**/api/v1/dashboard/bootstrap?**", async route => {
          if (returning && new URL(route.request().url()).search === "?includeWorkspaces=false") {
            returnReads++;
            entered.resolve();
            await release.promise;
            person = samePerson ? "first" : "second";
          }
          return route.fulfill({ headers: sharedRead, json: { session: { subject: person }, notifications: [] } });
        });
        await page.route(url => url.pathname === "/api/v1/apps", async route => {
          appReads++;
          if (returning) {
            enteredApps.resolve();
            await releaseApps.promise;
          }
          return route.fulfill({ headers: sharedRead, json: { apps: person === "first" ? [app] : [] } });
        });
        await page.route(url => url.pathname === "/api/v1/ownership-transfers", route => route.fulfill({
          headers: sharedRead,
          json: { ownershipTransfers: !samePerson && person === "first" ? [{
            transferId: "transfer_first", capsuleId: app.capsuleId,
            fromAccountId: "sender", toAccountId: "first", state: "pending",
          }] : [] },
        }));
        await page.goto("/", { waitUntil: "domcontentloaded" });
        const firstApp = page.getByTestId("home-apps").getByText("First app", { exact: true });
        const transferDialog = page.getByRole("dialog", { name: "Accept ownership" });
        await expect(firstApp).toBeVisible();
        if (!samePerson) {
          await page.getByRole("button", { name: "Accept ownership", exact: true }).click();
          await expect(transferDialog).toContainText("First app");
        }
        const previousApp = await firstApp.elementHandle();
        await page.evaluate(() => {
          document.documentElement.dataset.homeProof = "original";
          document.querySelector("header.topbar")?.setAttribute("data-home-proof", "original");
          document.querySelector("main#main")?.setAttribute("data-home-proof", "original");
        });
        returning = true;
        try {
          await page.evaluate(() => {
            for (const state of ["hidden", "visible"]) {
              Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
              document.dispatchEvent(new Event("visibilitychange"));
            }
          });
          await entered.promise;
          // Quiet background revalidation keeps the current Home mounted and
          // interactive without flashing skeletons or unmounting chrome.
          if (samePerson) {
            await expect(page.locator("header.topbar[inert]")).toHaveCount(0);
            await expect(page.getByRole("button", { name: "User menu" })).toBeVisible();
          } else {
            // The ownership confirmation dialog opened before hiding stays open
            // (marking background chrome inert via modal-dialog) until the
            // session check confirms the account actually changed.
            await expect(transferDialog).toBeVisible();
          }
          await expect(page.locator("header.topbar")).toHaveAttribute("data-home-proof", "original");
          await expect(firstApp).toBeVisible();
          await expect(page.getByRole("main").locator(".av-tile-skel")).toHaveCount(0);
          await expect(page.getByRole("main")).toHaveAttribute("data-home-proof", "original");
          await expect(page.locator(".auth-loading")).toHaveCount(0);
          release.resolve();
          if (!samePerson) {
            await enteredApps.promise;
            await expect(firstApp).toHaveCount(0);
            await expect(transferDialog).toHaveCount(0);
            await expect(page.locator(".auth-loading")).toHaveCount(0);
          }
        } finally {
          release.resolve();
          releaseApps.resolve();
        }
        if (samePerson) {
          await expect(firstApp).toBeVisible();
          expect(await previousApp!.evaluate(node => node.isConnected)).toBe(true);
          expect(appReads).toBe(1);
          await expect(page.locator("header.topbar")).toHaveAttribute("data-home-proof", "original");
          await expect(page.getByRole("main")).toHaveAttribute("data-home-proof", "original");
        } else {
          await expect(page.getByText("No apps yet", { exact: true })).toBeVisible();
          expect(await previousApp!.evaluate(node => node.isConnected)).toBe(false);
          await expect(firstApp).toHaveCount(0);
          await expect(transferDialog).toHaveCount(0);
          await expect(page.locator('[aria-label="Accept ownership"]')).toHaveCount(0);
        }
        await expect(page.locator("html")).toHaveAttribute("data-home-proof", "original");
        expect(returnReads).toBe(1);
        expect(writes).toEqual([]);
      });
    }

    for (const [width, height, scale] of [[375, 776, 100], [320, 640, 200]] as const) {
      test("late Account details keep language and billing targets in place at " + width + "px", async ({ page }) => {
        const identity = Promise.withResolvers<void>();
        const usage = Promise.withResolvers<void>();
        const owner = "tsub_profile_layout";
        const headers = { "x-takosumi-shared-auth-read": "1" };
        const writes: string[] = [];
        let quotaReads = 0;
        await page.setViewportSize({ width, height });
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        page.on("request", request => {
          if (request.method() !== "GET") writes.push(new URL(request.url()).pathname);
        });
        await page.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
        await page.route("**/api/v1/dashboard/bootstrap?**", route => route.fulfill({
          headers, json: { session: { subject: owner }, notifications: [] },
        }));
        await page.route("**/api/v1/account/session/me?include=profile", async route => {
          await identity.promise;
          return route.fulfill({ headers, json: { subject: owner, displayName: "Guest", email: "hana@example.test" } });
        });
        await page.route(url => url.pathname === "/api/v1/usage", async route => {
          quotaReads++;
          await usage.promise;
          return route.fulfill({ headers, json: {
            usageEvents: [],
            runQuota: {
              active: 0, usedToday: 3, maxPerDay: 12, usedMonth: 14,
              resources: { capsules: 3, maxCapsules: 5, connections: 2, sources: 1 },
            },
          } });
        });
        try {
          await page.goto("/account", { waitUntil: "domcontentloaded" });
          const language = page.getByRole("combobox", { name: "Language", exact: true });
          const billing = page.locator('[data-account-section="usage"]');
          const quota = page.getByTestId("account-run-quota-summary");
          await expect(page.locator(".acct-profile-pending")).toBeVisible();
          await expect(language).toBeVisible();
          await page.evaluate(size => { document.documentElement.style.fontSize = size + "%"; }, scale);
          const initial = await billing.evaluate(el => el.getBoundingClientRect().top + window.scrollY);
          identity.resolve();
          await expect(page.locator(".tg-settings-values")).toContainText("hana@example.test");
          const loaded = await billing.evaluate(el => el.getBoundingClientRect().top + window.scrollY);
          expect(Math.abs(loaded - initial)).toBeLessThan(1);
          await language.focus();
          const point = await language.evaluate(el => {
            el.scrollIntoView({ block: "center", behavior: "instant" });
            const rect = el.getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          });
          await expect.poll(() => quotaReads).toBe(1);
          await expect(quota).toHaveCount(0);
          usage.resolve();
          await expect(quota.locator('[data-quota-metric="today"]')).toContainText("3 / 12");
          await expect(quota.locator('[data-quota-metric="apps"]')).toContainText("3 / 5");
          await expect(language).toBeFocused();
          expect(await language.evaluate((el, spot) => {
            const rect = el.getBoundingClientRect();
            return Math.abs(rect.y + rect.height / 2 - spot.y) < 1 &&
              el.contains(document.elementFromPoint(spot.x, spot.y));
          }, point)).toBe(true);
          const summary = quota.getByRole("link", { name: "Run quota usage", exact: true });
          await expect(summary).toHaveAttribute("href", "/account/usage");
          expect(await summary.evaluate(el => {
            const rect = el.getBoundingClientRect();
            return rect.height >= 44 && rect.left >= 0 && rect.right <= window.innerWidth &&
              el.scrollWidth <= el.clientWidth + 1;
          })).toBe(true);
          expect(quotaReads).toBe(1);
          expect(writes).toEqual([]);
        } finally {
          identity.resolve();
          usage.resolve();
        }
      });
    }

    test("Account compact quota shows the exhausted month window and full active limit", async ({ page }) => {
      const headers = { "x-takosumi-shared-auth-read": "1" };
      const writes: string[] = [];
      let quotaReads = 0;
      page.on("request", request => {
        if (request.method() !== "GET") writes.push(new URL(request.url()).pathname);
      });
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
      await page.route("**/api/v1/dashboard/bootstrap?**", route => route.fulfill({
        headers, json: { session: { subject: "account-quota-summary" }, notifications: [] },
      }));
      await page.route("**/api/v1/account/session/me?include=profile", route => route.fulfill({
        headers, json: { subject: "account-quota-summary", displayName: "Guest" },
      }));
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        quotaReads++;
        return route.fulfill({ headers, json: { usageEvents: [], runQuota: {
          active: 2, maxConcurrent: 2,
          usedToday: 3, maxPerDay: 12,
          usedMonth: 140, maxPerMonth: 140,
          resources: { capsules: 3, maxCapsules: 5 },
        } } });
      });

      await page.goto("/account", { waitUntil: "domcontentloaded" });
      const quota = page.getByTestId("account-run-quota-summary");
      await expect(quota.locator('[data-quota-metric="month"]')).toContainText("140 / 140");
      await expect(quota.locator('[data-quota-metric="active"]')).toContainText("2 / 2");
      await expect(quota.locator('[data-quota-metric="today"]')).toHaveCount(0);
      await expect(quota.locator('[data-quota-metric="apps"]')).toHaveCount(0);
      expect(quotaReads).toBe(1);
      expect(writes).toEqual([]);
    });

    test("usage reuses the current check for the connection list only and refreshes on retry", async ({ page }) => {
      const marker = "x-takosumi-shared-auth-read";
      const headers = { [marker]: "1" };
      const reads: string[] = [];
      const lists: boolean[] = [];
      const probes: string[] = [];
      const writes: string[] = [];
      const usageReads: boolean[] = [];
      const subject = "account_usage";
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      page.on("request", request => {
        if (request.method() !== "GET") writes.push(new URL(request.url()).pathname);
      });
      await page.route("**/auth/oidc/session", route => {
        reads.push("session");
        return route.fulfill({ json: { authenticated: true } });
      });
      await page.route("**/api/v1/dashboard/bootstrap?**", route =>
        route.fulfill({ headers, json: { session: { subject }, notifications: [] } }));
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        probes.push(new URL(route.request().url()).search);
        return route.fulfill({ headers, json: { apps: [] } });
      });
      await page.route(url => url.pathname === "/api/v1/usage", route => {
        usageReads.push(route.request().headers()[marker] === "1");
        return route.fulfill({ json: { usageEvents: [] } });
      });
      await page.route(url => url.pathname === "/api/v1/connections", route => {
        lists.push(route.request().headers()[marker] === "1");
        // A response without the required confirmation must not supply usage rows.
        return route.fulfill({ json: { connections: [{
          id: "test_usage", status: "verified", scope: "personal", displayName: "Usage sample",
          ownerAccountId: subject, providerSource: "example.org/demo/cloud",
        }] } });
      });
      await page.route("**/api/v1/connections/test_usage/usage", route => {
        usageReads.push(route.request().headers()[marker] === "1");
        return route.fulfill({ json: {
          usage: { status: "available", quotas: [{ key: "requests", used: 3, limit: 10, unit: "runs" }] },
        } });
      });
      await page.goto("/account/usage");
      const section = page.getByTestId("provider-usage-section");
      await expect.poll(() => lists.length).toBe(1);
      expect(lists).toEqual([true]);
      const retry = section.getByRole("button", { name: "Retry", exact: true });
      await expect(retry).toBeVisible();
      await expect(section.getByText("Usage sample")).toHaveCount(0);
      expect(usageReads).toEqual([false]);
      expect(probes.filter(search => !search)).toHaveLength(0);
      // With an empty history only the small route probes are needed.
      expect(probes.length).toBeGreaterThan(0);
      expect(probes.every(search => new URLSearchParams(search).get("limit") === "1")).toBe(true);
      const beforeRetry = reads.length;
      await retry.click();
      await expect(section).toContainText("7 runs remaining");
      expect(reads.length).toBeGreaterThan(beforeRetry);
      expect(lists).toEqual([true, false]);
      expect(usageReads).toEqual([false, false]);
      expect(probes.filter(search => !search)).toHaveLength(0);
      expect(writes).toEqual([]);
    });

    test("a short Account visit reads the profile without also requesting quota and operator pages", async ({ page }) => {
      const start = Date.parse("2026-12-13T00:00:00Z");
      await page.clock.install({ time: start });
      await page.clock.pauseAt(start + 30_000);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const reads: string[] = [];
      const headers = { "x-takosumi-shared-auth-read": "1" };
      const subject = "tsub_short_account_visit";
      await page.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
      await page.route("**/api/v1/dashboard/bootstrap?**", route => route.fulfill({
        headers, json: { session: { subject }, notifications: [] },
      }));
      await page.route("**/api/v1/account/session/me?include=profile", route => route.fulfill({
        headers, json: { subject, displayName: "Guest" },
      }));
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        if (pathname === "/api/v1/usage" || pathname === "/__takosumi/platform/contributions") reads.push(pathname);
      });
      await page.goto("/account", { waitUntil: "domcontentloaded" });
      await expect(page.locator(".tg-settings-values")).toContainText("Guest");
      await page.clock.runFor(80);
      await page.locator('[data-account-section="cli"]').click();
      await expect(page.getByRole("heading", { name: "CLI & API", exact: true })).toBeVisible();
      await page.clock.runFor(500);
      expect(reads).toEqual([]);
      await page.locator(".tg-settings-back").click();
      await expect(page.getByRole("combobox", { name: "Language", exact: true })).toBeVisible();
      await page.clock.runFor(500);
      await expect.poll(() => [...reads].sort()).toEqual(["/__takosumi/platform/contributions", "/api/v1/usage"]);
    });

    test("shows the verified shared profile only when personal Account settings are opened", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const reads: string[] = [];
      const subject = "tsub_profile_fixture";
      const sharedRead = { "x-takosumi-shared-auth-read": "1" };
      const profilePath = "/api/v1/account/session/me?include=profile";
      const heldProfile = Promise.withResolvers<void>();
      page.on("request", (request) => {
        const url = new URL(request.url());
        reads.push(url.pathname + url.search);
      });
      await page.route("**/auth/oidc/session", (route) => route.fulfill({ json: { authenticated: true } }));
      await page.route("**/api/v1/dashboard/bootstrap?**", (route) => route.fulfill({
        headers: sharedRead, json: { session: { subject }, notifications: [] },
      }));
      await page.route("**/api/v1/apps?**", (route) => route.fulfill({ headers: sharedRead, json: { apps: [] } }));
      await page.route((url) => url.pathname + url.search === profilePath, async (route) => {
        await heldProfile.promise;
        return route.fulfill({
          json: { subject, displayName: "Profile Fixture", email: "profile@example.test" },
        });
      });

      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("home-apps")).toBeVisible();
      expect(reads).not.toContain(profilePath);
      const identity = page.getByRole("region", { name: "Signed in as" });
      try {
        await page.getByRole("link", { name: "Account", exact: true }).first().click();
        await expect(identity.getByRole("status")).toHaveText("Loading…");
        await expect(identity.locator(".tg-settings-values")).toHaveCount(0);
        await expect(identity).not.toContainText("Not set");
        await expect(page.getByRole("navigation", { name: "Account sections" }).getByRole("link", { name: "CLI & API" })).toBeVisible();
        await page.getByRole("combobox", { name: "Appearance" }).selectOption("light");
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      } finally {
        heldProfile.resolve();
      }
      const profile = page.locator(".tg-settings-values");
      await expect(profile).toContainText("Profile Fixture");
      await expect(profile).toContainText("profile@example.test");
      await expect(identity.getByRole("status")).toHaveCount(0);
      expect(reads.filter((path) => path === profilePath)).toEqual([profilePath]);
      expect(reads).not.toContain("/api/v1/account/sign-in-methods");
    });

    for (const visit of ["return", "expired", "refused"] as const) test({
      return: "Account section return shows the same-session profile while its fresh read is pending",
      expired: "Account return after the display window leaves prior profile details out",
      refused: "Account return clears the transient profile when the fresh read is refused",
    }[visit], async ({ page }) => {
      const now = Date.parse("2026-12-13T00:00:00Z");
      await page.clock.setFixedTime(now);
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const subject = "tsub_profile_return_fixture";
      const sharedRead = { "x-takosumi-shared-auth-read": "1" };
      const profilePath = "/api/v1/account/session/me?include=profile";
      const releaseRefresh = Promise.withResolvers<void>();
      let profileReads = 0;
      await page.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
      await page.route("**/api/v1/dashboard/bootstrap?**", route => route.fulfill({
        headers: sharedRead, json: { session: { subject, primaryAccountId: "acct_profile_return" }, notifications: [] },
      }));
      await page.route(url => url.pathname === "/api/v1/account/tokens/scopes", route => route.fulfill({
        json: { kind: "takosumi.account-pat-scope-catalog@v1", scopes: [] },
      }));
      await page.route(url => url.pathname === "/api/v1/account/tokens", route => route.fulfill({ json: { tokens: [] } }));
      await page.route(url => url.pathname + url.search === profilePath, async route => {
        profileReads++;
        if (profileReads === 1) return route.fulfill({ json: {
          subject, displayName: "Earlier name", email: "same-person@example.test",
        } });
        await releaseRefresh.promise;
        if (visit === "refused") return route.fulfill({ status: 403, json: { error: "forbidden" } });
        return route.fulfill({ json: {
          subject, displayName: "Fresh name", email: "same-person@example.test",
        } });
      });

      try {
        await page.goto("/account", { waitUntil: "domcontentloaded" });
        const identity = page.getByRole("region", { name: "Signed in as" });
        const profile = identity.locator(".tg-settings-values");
        await expect(profile).toContainText("Earlier name");
        await page.getByRole("navigation", { name: "Account sections" })
          .getByRole("link", { name: "CLI & API" }).click();
        await expect(page).toHaveURL(/\/account\/cli$/u);
        await expect(page.getByRole("heading", { name: "CLI & API" })).toBeVisible();
        if (visit === "expired") await page.clock.setFixedTime(now + 31_000);
        await page.locator(".tg-settings-back").click();
        await expect(page).toHaveURL(/\/account$/u);
        await expect.poll(() => profileReads).toBe(2);
        if (visit === "expired") {
          await expect(identity.locator(".acct-profile-pending")).toBeVisible();
          await expect(profile).toHaveCount(0);
        } else {
          await expect(profile).toContainText("Earlier name");
          await expect(identity.locator(".acct-profile-pending")).toHaveCount(0);
        }
        expect(profileReads).toBe(2);
        if (visit === "return") {
          await page.getByRole("navigation", { name: "Account sections" })
            .getByRole("link", { name: "CLI & API" }).click();
          await expect(page).toHaveURL(/\/account\/cli$/u);
          await page.locator(".tg-settings-back").click();
          await expect(page).toHaveURL(/\/account$/u);
          await expect(profile).toContainText("Earlier name");
          expect(profileReads).toBe(2);
        }
      } finally {
        releaseRefresh.resolve();
      }
      const identity = page.getByRole("region", { name: "Signed in as" });
      if (visit === "refused") {
        await expect(identity.getByRole("alert")).toBeVisible();
        await expect(identity.locator(".tg-settings-values")).toHaveCount(0);
      } else {
        await expect(identity.locator(".tg-settings-values")).toContainText("Fresh name");
      }
      expect(await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])))
        .not.toMatch(/Earlier name|Fresh name|same-person@example\.test/u);
      expect(profileReads).toBe(2);
    });

    test("profile failure retries only identity without interrupting account navigation", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const subject = "tsub_retry_fixture";
      const sharedRead = { "x-takosumi-shared-auth-read": "1" };
      const writes: string[] = [];
      let profiles = 0;
      let bootstraps = 0;
      page.on("request", request => {
        if (request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
      await page.route("**/api/v1/dashboard/bootstrap?**", route => {
        bootstraps++;
        return route.fulfill({ headers: sharedRead, json: { session: { subject }, notifications: [] } });
      });
      const pending = Promise.withResolvers<void>();
      await page.route(url => url.pathname + url.search === "/api/v1/account/session/me?include=profile", async route => {
        if (++profiles === 1) return route.fulfill({ status: 503, json: { error: "unavailable" } });
        await pending.promise;
        return route.fulfill({ json: { subject, displayName: "Recovered name" } });
      });
      await page.goto("/account", { waitUntil: "domcontentloaded" });
      const identity = page.getByRole("region", { name: "Signed in as" });
      const navigation = page.getByRole("navigation", { name: "Account sections" });
      try {
        await expect(identity.getByRole("alert")).toHaveText("Couldn’t load your profile.");
        await expect(identity).not.toContainText("Not set");
        await expect(navigation.getByRole("link")).toHaveCount(3);
        await page.getByRole("combobox", { name: "Appearance" }).selectOption("light");
        const retry = identity.getByRole("button", { name: "Retry" });
        await retry.click();
        await expect(identity.getByRole("status")).toHaveText("Loading…");
        await expect(retry).toBeFocused();
        await expect(retry).toBeDisabled();
        await expect(retry).toHaveAttribute("aria-busy", "true");
        await expect(navigation).toBeVisible();
        await expect(identity).not.toContainText("Not set");
      } finally {
        pending.resolve();
      }
      await expect(identity).toContainText("Recovered name");
      await expect(identity.getByText("Not set", { exact: true })).toHaveCount(1);
      await expect(identity.getByRole("alert")).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      expect(bootstraps).toBe(1);
      expect(profiles).toBe(2);
      expect(writes).toEqual([]);
    });

    for (const [description, nextSubject, nextAccount, nextDisplayName, preservePage] of [
      ["preserves its own page", "a", "account-a", "Renamed person a", true],
      ["replaces the previous person's page identity", "b", "account-b", "Person b", false],
      ["replaces the page when the canonical account changes", "a", "account-b", "Other account profile", false],
    ] as const) {
      test(`a revalidated account ${description}`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const start = Date.parse("2026-11-04T00:00:00Z");
        await page.clock.setFixedTime(start);
        let revalidate = false;
        let sessionHeld = false;
        const release = Promise.withResolvers<void>();
        await page.route("**/api/v1/dashboard/bootstrap?**", async (route) => {
          const isRevalidation = revalidate && new URL(route.request().url()).search === "?includeWorkspaces=false";
          const subject = isRevalidation ? nextSubject : "a";
          if (isRevalidation) {
            sessionHeld = true;
            await release.promise;
          }
          return route.fulfill({ json: {
            session: {
              subject,
              primaryAccountId: isRevalidation ? nextAccount : "account-a",
              displayName: isRevalidation ? nextDisplayName : "Person a",
              email: `${subject}@example.test`,
            },
            notifications: [],
          } });
        });
        await page.goto("/", { waitUntil: "domcontentloaded" });
        await expect(page.getByTestId("home-apps")).toBeVisible();

        // Advance session age while leaving the router and browser timers real.
        revalidate = true;
        await page.clock.setFixedTime(start + 31_000);
        let previousPage;
        const profile = page.locator(".acct-section");
        try {
          await page.getByRole("link", { name: "Account", exact: true }).first().click();
          await expect(page).toHaveURL(/\/account$/u);
          await expect.poll(() => sessionHeld).toBe(true);
          await expect(profile).toContainText("Person a");
          previousPage = await page.locator(".acct-page").elementHandle();
        } finally {
          release.resolve();
        }
        if (!previousPage) throw new Error("Account page did not mount");
        await expect(profile).toContainText(nextDisplayName);
        expect(await previousPage.evaluate((node) => node.isConnected)).toBe(preservePage);
        if (!preservePage) await expect(profile).not.toContainText("Person a");
      });
    }
  });
}
