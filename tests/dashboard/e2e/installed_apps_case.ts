import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { INSTALLED_APP_PROJECTION, installedAppSourceUrl, type InstalledAppSummary } from "../../../contract/installed-apps.ts";
import { normalizeInstallConfigSourcePath } from "../../../contract/install-configs.ts";
import { normalizeInstallConfigSourceUrl } from "../../../contract/install-configs.ts";
import { createInstallAttemptFixture, PORTABLE_CUSTOMER_EXECUTION, PORTABLE_SOURCE_COMMIT } from "./fixture-data.ts";
import type { DashboardE2EMode } from "./traffic-policy.ts";

const repository = "https://github.com/example/repository-office";
const modulePath = "deploy/app";
const hint = "別のアプリとして新しくインストールします。データや設定は共有されません。";
const listing = {
  id: "example/installed-app", source: { git: repository, path: modulePath },
  suggestedName: "another-office", name: { ja: "共有オフィス", en: "Shared Office" },
  description: { ja: "チームの文書と予定をひとつの場所で管理できます。", en: "Manage team documents and schedules in one place." },
  badge: { ja: "アプリ", en: "App" }, createdAt: "2026-10-28T00:00:00.000Z", updatedAt: "2026-10-28T00:00:00.000Z",
};
function app(capsuleId: string, name: string): InstalledAppSummary {
  return { capsuleId, name, state: "installed", installedFrom: { url: `${repository}.git/`, path: `./${modulePath}/` } };
}

function activityKey(principalId = "sub_portable_e2e", accountId = principalId): string {
  return "takosumi.installActivity.v1." + createHash("sha256").update(JSON.stringify([
    principalId, accountId, "ws_alpha",
  ])).digest("hex");
}

function savedInstallStatus(
  id: string,
  name: string,
  stage: "review" | "installing",
  selectedModule = modulePath,
) {
  const capsuleId = `cap_${name.toLowerCase().replaceAll(" ", "_")}`;
  const planRunId = `plan_${name.toLowerCase().replaceAll(" ", "_")}`;
  const now = new Date().toISOString();
  return {
    installPlan: {
      id, workspaceId: "ws_alpha", createdBy: "sub_portable_e2e", mode: "attempt", operation: "install",
      requestDigest: "sha256:owned", source: { name, url: `${repository}.git`, ref: "main", path: "." },
      capsule: { name, environment: "production" }, options: { modulePath: selectedModule }, phase: "reviewable",
      capsuleId, planRunId, generation: 1, createdAt: now, updatedAt: now,
    },
    backgroundInstall: {
      stage,
      ...(stage === "installing" ? { applyRunId: `apply_${name.toLowerCase().replaceAll(" ", "_")}` } : {}),
    },
    nextAction: "review_run",
    userAction: { kind: "review_run", capsuleId, planRunId },
    links: { self: `/api/v1/install-plans/${id}` },
  };
}

type FixtureOptions = { readonly legacy?: boolean; readonly updateAvailableFor?: string };

function isInstalledProjection(url: URL): boolean {
  return url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === INSTALLED_APP_PROJECTION;
}

async function fixture(page: Page, apps: readonly InstalledAppSummary[], complete = true, options: FixtureOptions = {}) {
  await page.addInitScript(() => {
    localStorage.setItem("tg_lang", "ja");
    localStorage.setItem("tcs.stores", JSON.stringify(["https://store.example.test"]));
  });
  const mutations: string[] = [];
  const reads: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/") && request.method() !== "GET") mutations.push(`${request.method()} ${path}`);
    if (path.startsWith("/api/v1/") && request.method() === "GET") reads.push(path);
  });
  // Each case owns its attempt ledger; creating another app cannot leave an
  // unfinished attempt in the next case's Store or screenshots.
  const attempts = createInstallAttemptFixture({ ...PORTABLE_CUSTOMER_EXECUTION, workspaceId: "ws_alpha" });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const reply = attempts.handle({
      method: request.method(), path: url.pathname, search: url.search,
      body: request.postData() ? request.postDataJSON() : undefined,
      idempotencyKey: request.headers()["idempotency-key"],
    });
    if (reply) return route.fulfill({ status: reply.status, json: reply.json });
    return route.fallback();
  });
  // Match nested paths explicitly. A trailing glob attached to "listings"
  // misses the slash in a detail URL and lets the browser contact a fake host.
  await page.route(url => url.origin === "https://store.example.test", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const detail = "/tcs/v2/listings/" + listing.id;
    if (path === "/tcs/v2/listings") return route.fulfill({ json: { items: [listing] } });
    if (path === detail) return route.fulfill({ json: listing });
    if (path === detail + "/reviews") return route.fulfill({ json: { items: [] } });
    if (path === detail + "/events") return route.fulfill({ status: request.method() === "POST" ? 202 : 204 });
    return route.fulfill({ status: 404, json: { error: "fixture_route_not_found" } });
  });
  if (options.legacy) {
    await page.route((url) => url.pathname === "/api/v1/apps", (route) =>
      route.fulfill({ status: 404, json: { error: "route_not_found" } }));
    await page.route("**/api/v1/workspaces/*/installed-apps", (route) => route.fulfill({ json: { installedApps: apps, complete } }));
  } else {
    const appRows = apps.map((row) => ({
      capsuleId: row.capsuleId,
      name: row.name,
      role: "owner",
      ownerDisplayName: "Portable E2E",
      state: row.capsuleId === options.updateAvailableFor ? "update_available" : row.state,
      primaryAction: "open",
    }));
    await page.route((url) => url.pathname === "/api/v1/apps", (route) => route.fulfill({ json: { apps: appRows } }));
    await page.route(isInstalledProjection, (route) => route.fulfill({
      json: {
        projection: INSTALLED_APP_PROJECTION,
        complete,
        installedApps: apps.map((row) => ({
          ...row,
          ...(row.capsuleId === options.updateAvailableFor ? { updateAvailable: true } : {}),
          installedFrom: {
            ...row.installedFrom,
            url: installedAppSourceUrl(row.installedFrom.url),
            path: normalizeInstallConfigSourcePath(row.installedFrom.path),
          },
        })),
      },
    }));
    await page.route("**/api/v1/capsules/*", (route) => {
      const capsuleId = new URL(route.request().url()).pathname.split("/").at(-1)!;
      const row = apps.find((candidate) => candidate.capsuleId === capsuleId);
      if (!row) return route.fulfill({ status: 404, json: { error: "not_found" } });
      return route.fulfill({ json: { capsule: {
        id: row.capsuleId, workspaceId: "ws_alpha", projectId: "prj_alpha", sourceId: "src_store_fixture",
        name: row.name, slug: row.name, installConfigId: `cfg_${row.capsuleId}`, environment: "production",
        currentStateGeneration: 1, status: "active", createdAt: "2026-10-28T00:00:00.000Z", updatedAt: "2026-10-28T00:00:00.000Z",
      } } });
    });
    await page.route("**/api/v1/capsule-configs/*", async (route) => {
      const configId = new URL(route.request().url()).pathname.split("/").at(-1)!;
      const row = apps.find((candidate) => `cfg_${candidate.capsuleId}` === configId);
      if (!row) return route.fulfill({ status: 404, json: { error: "not_found" } });
      return route.fulfill({ json: { installConfig: {
        id: configId,
        name: configId,
        workspaceId: "ws_alpha",
        sourceSelector: { url: row.installedFrom.url, path: row.installedFrom.path },
        modulePath: ".",
        store: { name: { ja: "共有オフィス", en: "Shared Office" } },
      } } });
    });
  }
  await page.route("**/api/v1/source-ref-resolutions", (route) => route.fulfill({ json: { tag: "v1.0.0", commit: PORTABLE_SOURCE_COMMIT } }));
  await page.route("**/api/v1/workspaces/*/source-ref-resolutions/stable-semver", (route) => route.fulfill({ json: { tag: "v1.0.0", commit: PORTABLE_SOURCE_COMMIT } }));
  return { mutations, reads, errors, attempts };
}

async function capture(page: Page, name: string) {
  const original = page.viewportSize();
  for (const [suffix, size] of [["desktop", { width: 1440, height: 900 }], ["mobile", { width: 390, height: 844 }]] as const) {
    await page.setViewportSize(size);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath(`${name}-${suffix}.png`), fullPage: true });
  }
  if (original) await page.setViewportSize(original);
}

export function registerInstalledAppsCases(mode: DashboardE2EMode) {
  test.describe("Store installed apps", () => {
    test.skip(mode !== "portable", "deterministic installed app identity fixture; not production evidence");

    for (const action of ["retry", "no match yet", "keep reading"] as const) {
      test(`the next Store page preserves the search and existing cards (${action})`, async ({ page }) => {
        const f = await fixture(page, []);
        await page.setViewportSize({ width: 375, height: 812 });
        const cursors: (string | null)[] = [];
        const pending = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const rows = Array.from({ length: 48 }, (_, i) => ({
          ...listing,
          id: "example/notebook-" + (i + 1),
          name: { ja: "手帳 " + (i + 1), en: "Notebook " + (i + 1) },
          source: { git: "https://github.com/example/notebook-" + (i + 1), path: "." },
        }));
        await page.route(url => url.origin === "https://store.example.test" && url.pathname === "/tcs/v2/listings", async route => {
          const cursor = new URL(route.request().url()).searchParams.get("cursor");
          cursors.push(cursor);
          if (!cursor) return route.fulfill({ json: { items: rows.slice(0, 24), nextCursor: "next-batch" } });
          if (cursors.length === 2) {
            pending.resolve();
            await release.promise;
            if (action !== "keep reading") return route.fulfill({ status: 503, json: { error: "fixture_busy" } });
          }
          return route.fulfill({ json: { items: rows.slice(24) } });
        });
        try {
          await page.goto("/new");
          const store = page.locator(".tcs-root");
          const search = store.getByRole("searchbox");
          const cards = store.locator("[data-tcs-listing-id]");
          const query = action === "no match yet" ? "手帳 33" : "手帳";
          await expect(cards).toHaveCount(24);
          await search.fill(query);
          const current = store.getByRole("button", { name: "手帳 21", exact: true });
          const kept = action === "no match yet" ? undefined : await current.elementHandle();
          if (action !== "no match yet") {
            await store.getByRole("button", { name: "さらに読み込む" }).press("Enter");
          }
          await pending.promise;
          if (action === "no match yet") await expect(search).toBeFocused();
          if (action === "keep reading") await current.focus();
          release.resolve();
          if (action === "keep reading") {
            await expect(cards).toHaveCount(48);
            await expect(current).toBeFocused();
            expect(cursors).toEqual([null, "next-batch"]);
          } else {
            const retry = store.getByRole("button", { name: "再試行", exact: true });
            await expect(retry).toBeVisible();
            // A background search must leave the insertion point in the
            // field. An explicit keyboard request still moves focus to Retry.
            if (action === "no match yet") await expect(search).toBeFocused();
            else await expect(retry).toBeFocused();
            await expect(retry).toHaveAccessibleDescription("一覧の続きを読み込めませんでした。");
            await expect(cards).toHaveCount(action === "retry" ? 24 : 0);
            await retry.press("Space");
            const target = store.getByRole("button", { name: action === "retry" ? "手帳 25" : "手帳 33", exact: true });
            await expect(target).toBeFocused();
            await expect(target).toBeInViewport();
            await expect(cards).toHaveCount(action === "retry" ? 48 : 1);
            await expect(retry).toHaveCount(0);
            expect(cursors).toEqual([null, "next-batch", "next-batch"]);
          }
          if (kept) expect(await kept.evaluate(node => node.isConnected)).toBe(true);
          await expect(search).toHaveValue(query);
          expect(f.mutations).toEqual([]);
          expect(f.errors).toEqual([]);
        } finally {
          release.resolve();
        }
      });
    }

    test("retrying one Store keeps the focused title when a preferred copy arrives", async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://127.0.0.1:4179").origin;
      await page.addInitScript(({ a, b }) => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("tcs.stores", JSON.stringify([a, b]));
      }, { a: origin + "/alpha", b: origin + "/beta" });
      const reads: string[] = [];
      const writes: string[] = [];
      const requested = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      page.on("request", request => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.method());
      });
      await page.route(url => /^\/(alpha|beta)\/tcs\/v2\/listings$/u.test(url.pathname), async route => {
        const url = new URL(route.request().url());
        const server = url.pathname.split("/")[1]!;
        const cursor = url.searchParams.get("cursor");
        reads.push(server + ":" + (cursor ?? "first"));
        if (server === "beta") return route.fulfill({ json: { items: [listing] } });
        if (!cursor) return route.fulfill({ json: { items: [], nextCursor: "more" } });
        if (reads.filter(x => x === "alpha:more").length === 1) return route.fulfill({ status: 503 });
        requested.resolve();
        await release.promise;
        return route.fulfill({ json: { items: [{
          ...listing, id: "example/current-office", name: { ja: "新版のオフィス", en: "Updated office" },
          source: { git: repository, path: "deploy/current" }, updatedAt: "2026-12-10T00:00:00.000Z",
        }] } });
      });
      try {
        await page.goto("/new");
        const store = page.locator(".tcs-root");
        const old = store.getByRole("button", { name: "共有オフィス", exact: true });
        await expect(old).toBeVisible();
        await store.getByRole("button", { name: "さらに読み込む" }).click();
        await store.getByRole("button", { name: "再試行", exact: true }).press("Enter");
        await requested.promise;
        await old.focus();
        await page.keyboard.press("ArrowRight");
        release.resolve();
        const current = store.getByRole("button", { name: "新版のオフィス", exact: true });
        await expect(current).toBeFocused();
        await expect(old).toHaveCount(0);
        await expect(store.locator("[data-tcs-listing-id]")).toHaveCount(1);
        expect(reads.sort()).toEqual(["alpha:first", "alpha:more", "alpha:more", "beta:first"]);
        expect(writes).toEqual([]);
      } finally {
        release.resolve();
      }
    });

    test("legacy localStorage Store attempt receipts are cleared and never hijack Store cards", async ({ page }) => {
      const installed = app("cap_repository_office", "office-personal");
      const f = await fixture(page, [installed]);
      const storedSelection = JSON.stringify([
        ["sub_portable_e2e", "sub_portable_e2e", "ws_alpha"],
        "https://store.example.test", listing.id, normalizeInstallConfigSourceUrl(repository), modulePath, "",
      ]);
      const receiptKey = `takosumi.store-install:${createHash("sha256").update(storedSelection).digest("hex")}`;
      await page.addInitScript((key) => {
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{
          attemptId: "gip_0000000000000000", workspaceId: "ws_alpha", requestDigest: "sha256:fixture",
        }]));
      }, receiptKey);
      let projected = false;
      await page.route(isInstalledProjection, (route) => route.fulfill({ json: {
        projection: INSTALLED_APP_PROJECTION, complete: true,
        installedApps: projected ? [{ ...installed, installedFrom: {
          url: installedAppSourceUrl(installed.installedFrom.url),
          path: normalizeInstallConfigSourcePath(installed.installedFrom.path),
        } }] : [],
      } }));
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(card.locator(".tcs-card-open")).toHaveAccessibleName("共有オフィス");
      await expect(card.locator(".tcs-card-actions button")).toHaveCount(0);
      await expect(card.getByRole("button", { name: "状況を見る: 共有オフィス" })).toHaveCount(0);
      expect(await page.evaluate((key) => localStorage.getItem(key), receiptKey)).toBeNull();
      projected = true;
      await page.reload();
      await expect(card.getByRole("link", { name: "管理: 共有オフィス" })).toHaveAttribute("href", "/apps/cap_repository_office");
      await expect(card.getByRole("link", { name: /^開く/ })).toHaveCount(0);
      await expect(card.getByRole("button", { name: "状況を見る: 共有オフィス" })).toHaveCount(0);
      expect(f.mutations).toEqual([]);
    });

    test("Store detail reuses one verified projection, then rechecks before creating an attempt", async ({ page }) => {
      const f = await fixture(page, []);
      let projectionReads = 0;
      page.on("request", (request) => {
        if (isInstalledProjection(new URL(request.url()))) projectionReads++;
      });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(card.getByRole("heading", { name: "共有オフィス" })).toBeVisible();
      await card.locator(".tcs-card-open").click();
      await expect(page.getByTestId("install-start")).toBeVisible();
      expect(projectionReads).toBe(1);
      expect(f.mutations).toEqual([]);

      await page.getByTestId("install-start").getByRole("button", { name: "インストール", exact: true }).click();
      await expect.poll(() => projectionReads).toBe(2);
      await expect.poll(() => f.mutations.filter((entry) => entry === "POST /api/v1/install-plans").length).toBe(1);
      expect(f.errors).toEqual([]);
    });

    test("uncertain Store inventory blocks install until a retry completes", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      const f = await fixture(page, []);
      let reads = 0;
      await page.route(isInstalledProjection, (route) => {
        const current = ++reads;
        if (current === 1) return route.fulfill({ status: 503, json: { error: "inventory_unavailable" } });
        return route.fulfill({ json: {
          projection: INSTALLED_APP_PROJECTION,
          installedApps: [],
          complete: current >= 3,
        } });
      });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      const unknown = page.getByTestId("store-installed-inventory-status");
      const detail = card.locator(".tcs-card-open");
      await expect(unknown).toContainText("インストール状況を確認できません");
      await expect(detail).toHaveAccessibleName("共有オフィス");
      expect(reads).toBe(1);
      await unknown.getByRole("button", { name: "再試行", exact: true }).click();
      await expect.poll(() => reads).toBe(2);
      await expect(unknown).toBeVisible();
      await expect(detail).toHaveAccessibleName("共有オフィス");

      const retry = unknown.getByRole("button", { name: "再試行", exact: true });
      expect(await retry.evaluate((button) => {
        const range = document.createRange();
        range.selectNodeContents(button);
        return range.getClientRects().length === 1 && button.offsetHeight >= 44;
      })).toBe(true);
      await retry.press("Enter");
      await expect.poll(() => reads).toBe(3);
      await expect(detail).toBeEnabled();
      await expect(detail).toBeFocused();
      expect(f.mutations).toEqual([]);
      expect(f.errors).toEqual([]);
    });

    test("a confirmed matching app keeps Open while one list-level notice covers incomplete inventory", async ({ page }) => {
      const f = await fixture(page, [app("cap_repository_office", "office-personal")], false);
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home",
        route => route.fulfill({ json: { projection: "home", apps: [{
          capsuleId: "cap_repository_office", name: "office-personal", role: "owner", state: "installed",
          screens: [{ interfaceId: "if_office_web", url: "https://office.example.test/" }],
        }] } }));
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(card.getByRole("link", { name: "開く: 共有オフィス" })).toHaveAttribute("href", "https://office.example.test/");
      const inventoryNotice = page.getByTestId("store-installed-inventory-status");
      await expect(inventoryNotice).toContainText("一部のアプリのインストール状況を確認できません");
      await expect(inventoryNotice.getByRole("button", { name: "再試行", exact: true })).toBeVisible();
      await expect(card.locator(".tcs-card-open")).toHaveAccessibleName("共有オフィス");
      await expect(card.locator(".tcs-card-actions button")).toHaveCount(0);
      expect(f.mutations).toEqual([]);
      expect(f.errors).toEqual([]);
    });

    test("a partial detail recheck blocks installation and Retry reveals the existing app", async ({ page }) => {
      const f = await fixture(page, [app("cap_repository_office", "office-personal")]);
      let reads = 0;
      const checking = Promise.withResolvers<void>();
      await page.route(isInstalledProjection, async route => {
        const current = ++reads;
        if (current > 2) return route.fallback();
        if (current === 2) await checking.promise;
        return route.fulfill({ json: {
          projection: INSTALLED_APP_PROJECTION, installedApps: [], complete: current === 1,
        } });
      });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await card.locator(".tcs-card-open").click();
      const install = page.getByTestId("install-start").getByRole("button", { name: "インストール", exact: true });
      await expect(install).toBeEnabled();
      await install.click();
      try {
        await expect.poll(() => reads).toBe(2);
        await expect(page.getByTestId("install-starting-progress")).toBeVisible();
        await expect(page.getByTestId("install-start")).toHaveCount(0);
        expect(f.mutations).toEqual([]);
      } finally { checking.resolve(); }
      const start = page.getByTestId("install-start");
      await expect(start.getByRole("alert")).toHaveText("インストール済みのアプリを確認できませんでした。");
      await expect(start.locator('button[type="submit"]')).toBeDisabled();
      await start.getByRole("button", { name: "再試行", exact: true }).click();
      await expect(page.getByTestId("install-existing-apps")).toBeVisible();
      await expect(start.getByRole("button", { name: "もう1つインストール", exact: true })).toHaveCount(0);
      await start.getByTestId("install-separate-toggle").click();
      await expect(start.getByRole("button", { name: "もう1つインストール", exact: true })).toBeEnabled();
      expect(reads).toBe(3);
      expect(f.mutations).toEqual([]);
      expect(f.errors).toEqual([]);
    });

    test("leaving the Store recheck retires the request without creating an install", async ({ page }) => {
      const f = await fixture(page, []);
      const release = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const cancelled: string[] = [];
      let reads = 0;
      page.on("requestfailed", request => {
        if (isInstalledProjection(new URL(request.url()))) cancelled.push(request.failure()?.errorText ?? "");
      });
      await page.route(isInstalledProjection, async route => {
        if (++reads === 2) {
          held.resolve();
          await release.promise;
        }
        await route.fallback();
      });
      try {
        await page.goto("/new");
        const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
        const install = card.locator(".tcs-card-open");
        await install.click();
        await page.getByTestId("install-start").getByRole("button", { name: "インストール", exact: true }).click();
        await held.promise;
        await expect(page.getByTestId("install-starting-progress")).toBeVisible();
        await page.goBack({ waitUntil: "domcontentloaded" });
        await expect(install).toBeEnabled();
        await expect.poll(() => cancelled).toEqual([expect.stringMatching(/ERR_ABORTED/u)]);
        release.resolve();
        await expect(page).toHaveURL(/\/new$/u);
        expect(reads).toBe(3);
        expect(f.mutations).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        release.resolve();
      }
    });

    test("the Store recheck shares one deadline across pages and cannot start late", async ({ page }) => {
      const f = await fixture(page, [app("cap_repository_office", "office-personal")]);
      const first = Promise.withResolvers<void>();
      const late = Promise.withResolvers<void>();
      let reads = 0;
      await page.route(isInstalledProjection, async route => {
        const read = ++reads;
        if (read > 3) return route.fallback();
        if (read === 2) await first.promise;
        if (read === 3) await late.promise;
        return route.fulfill({ json: {
          projection: INSTALLED_APP_PROJECTION, installedApps: [], complete: true,
          ...(read === 2 ? { nextCursor: "next" } : {}),
        } });
      });
      await page.clock.install();
      try {
        await page.goto("/new");
        const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
        await card.locator(".tcs-card-open").click();
        await page.getByTestId("install-start").getByRole("button", { name: "インストール", exact: true }).click();
        await expect.poll(() => reads).toBe(2);
        const pending = page.getByTestId("install-starting-progress");
        await expect(pending).toContainText("インストール状況を確認中…");
        await page.clock.fastForward(20_000);
        first.resolve();
        await expect.poll(() => reads).toBe(3);
        await page.clock.fastForward(10_100);
        const start = page.getByTestId("install-start");
        await expect(start.getByRole("alert")).toHaveText("インストール済みのアプリを確認できませんでした。");
        await expect(start.locator('button[type="submit"]')).toBeDisabled();
        late.resolve();
        await start.getByRole("button", { name: "再試行", exact: true }).click();
        await expect(page.getByTestId("install-existing-apps")).toBeVisible();
        expect(reads).toBe(4);
        expect(f.mutations).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        first.resolve();
        late.resolve();
      }
    });

    test("a delayed launcher check cannot redirect a management click to an external screen", async ({ page }) => {
      const id = "cap_repository_office";
      const f = await fixture(page, [app(id, "office-personal")]);
      const release = Promise.withResolvers<void>();
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", async route => {
        await release.promise;
        return route.fulfill({ json: { projection: "home", apps: [{
          capsuleId: id, role: "owner", state: "installed",
          screens: [{ interfaceId: "if_office_web", url: "https://office.example.test/" }],
        }] } });
      });
      try {
        await page.goto("/new");
        const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
        await expect(card.getByText("確認中…", { exact: true })).toBeVisible();
        await expect(card.getByRole("link")).toHaveCount(0);
        await expect(card.getByRole("button", { name: "共有オフィス", exact: true })).toBeEnabled();
        release.resolve();
        const open = card.getByRole("link", { name: "開く: 共有オフィス" });
        await expect(open).toHaveAttribute("href", "https://office.example.test/");
        await expect(open).toHaveAttribute("target", "_blank");
        expect(f.mutations).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        release.resolve();
      }
    });

    test("an inventory retry retires a launch link when the last installed app stops", async ({ page }) => {
      const id = "cap_repository_office";
      const f = await fixture(page, [app(id, "office-personal")]);
      let inventoryReads = 0;
      let launcherReads = 0;
      await page.route(isInstalledProjection, route => {
        const stopped = ++inventoryReads > 1;
        return route.fulfill({ json: {
          projection: INSTALLED_APP_PROJECTION, complete: stopped,
          installedApps: [{
            capsuleId: id, name: "office-personal", state: stopped ? "stopped" : "installed",
            installedFrom: { url: repository, path: modulePath },
          }],
        } });
      });
      await page.route(url => url.pathname === "/api/v1/apps" && !isInstalledProjection(url), route => {
        launcherReads++;
        return route.fulfill({ json: { projection: "home", apps: [{
          capsuleId: id, role: "owner", state: "installed",
          screens: [{ interfaceId: "if_office_web", url: "https://office.example.test/" }],
        }] } });
      });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      const open = card.getByRole("link", { name: "開く: 共有オフィス" });
      await expect(open).toHaveAttribute("href", "https://office.example.test/");
      await page.getByTestId("store-installed-inventory-status").getByRole("button", { name: "再試行" }).click();
      await expect(card.getByRole("link", { name: "管理: 共有オフィス" })).toHaveAttribute("href", "/apps/" + id);
      await expect(open).toHaveCount(0);
      expect(inventoryReads).toBe(2);
      expect(launcherReads).toBe(1);
      expect(f.mutations).toEqual([]);
      expect(f.errors).toEqual([]);
    });

    test("an updating app has only management even if the launcher has an old screen", async ({ page }) => {
      const id = "cap_repository_office";
      const f = await fixture(page, [app(id, "office-personal")]);
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home",
        route => route.fulfill({ json: { projection: "home", apps: [{
          capsuleId: id, role: "owner", state: "updating",
          screens: [{ interfaceId: "if_old", url: "https://old.example.test/" }],
        }] } }));
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(card.getByRole("link", { name: "管理: 共有オフィス" })).toHaveAttribute("href", "/apps/" + id);
      await card.getByRole("button", { name: "共有オフィス", exact: true }).click();
      const existing = page.getByTestId("install-existing-apps");
      await expect(existing.getByRole("link")).toHaveCount(1);
      await expect(existing.getByRole("link", { name: "アプリを管理: 共有オフィス" })).toHaveAttribute("href", "/apps/" + id);
      expect(f.mutations).toEqual([]);
      expect(f.errors).toEqual([]);
    });

    test("the Store asks which installation to use and keeps launch routes with their own app", async ({ page }) => {
      const personal = {
        ...app("cap_repository_office", "office-personal"), state: "stopped" as const,
        displayName: { ja: "個人ノート", en: "My Notes" },
      };
      const team = {
        ...app("cap_imported_state", "office-team"),
        displayName: { ja: "会議ノート", en: "Meeting Notes" },
      };
      const f = await fixture(page, [personal, team]);
      const requests: string[] = [];
      await page.route(url => url.pathname === "/api/v1/apps" && !isInstalledProjection(url), route => {
        const url = new URL(route.request().url());
        requests.push(url.search);
        return route.fulfill({ json: { projection: "home", apps: [{
          capsuleId: team.capsuleId, role: "owner", state: "installed",
          screens: [{ interfaceId: "if_team", url: "https://team.example.test/" }],
        }], nextCursor: "unrelated" } });
      });
      await page.setViewportSize({ width: 320, height: 680 });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await card.getByRole("button", { name: "選ぶ: 共有オフィス" }).click();
      const existing = page.getByTestId("install-existing-apps");
      const first = existing.getByRole("group", { name: personal.displayName.ja });
      await expect(first.getByRole("link")).toHaveCount(1);
      await expect(first.getByRole("link")).toHaveAttribute("href", "/apps/" + personal.capsuleId);
      const second = existing.getByRole("group", { name: team.displayName.ja });
      await expect(second.getByRole("link", { name: "開く: 会議ノート" })).toHaveAttribute("href", "https://team.example.test/");
      await expect(second.getByRole("link", { name: "アプリを管理: 会議ノート" })).toHaveAttribute("href", "/apps/" + team.capsuleId);
      await expect(page.getByTestId("install-separate-toggle")).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
      expect(requests).toEqual(["?projection=home"]);
      expect(f.mutations).toEqual([]);
      expect(f.errors).toEqual([]);
    });

    test("Store shares Home screens, crosses an empty page and stops at the installed app", async ({ page }) => {
      const id = "cap_repository_office";
      const f = await fixture(page, [app(id, "office-personal")]);
      const requests: string[] = [];
      await page.route(url => url.pathname === "/api/v1/apps" && !isInstalledProjection(url), async route => {
        const url = new URL(route.request().url());
        requests.push(url.search);
        if (url.search === "?projection=home") {
          return route.fulfill({ json: { projection: "home", apps: [], nextCursor: "second" } });
        }
        if (url.search === "?cursor=second&projection=home") {
          return route.fulfill({ json: { projection: "home", apps: [{
            capsuleId: id, name: "office-personal", role: "owner", applied: true, state: "installed",
            screens: [{ interfaceId: "if_office_web", url: "https://office.example.test/", title: "共有オフィス" }],
          }], nextCursor: "unrelated" } });
        }
        return route.fulfill({ status: 503, json: { error: "unexpected_list" } });
      });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(card.locator("a.tcs-open-btn")).toHaveAttribute("href", "https://office.example.test/");
      await card.getByRole("heading").getByRole("button").click();
      const installed = page.getByTestId("install-existing-apps");
      await expect(installed.locator('a[href="https://office.example.test/"]').first()).toBeVisible();
      await page.goBack();
      await expect(card.locator("a.tcs-open-btn")).toHaveAttribute("href", "https://office.example.test/");
      expect(requests).toEqual(["?projection=home", "?cursor=second&projection=home"]);
      expect(f.mutations).toEqual([]);
      expect(f.errors).toEqual([]);
    });

    test("a changed launcher projection mid-page keeps Store on the app management route", async ({ page }) => {
      const id = "cap_repository_office";
      const f = await fixture(page, [app(id, "office-personal")]);
      const requests: string[] = [];
      await page.route(url => url.pathname === "/api/v1/apps" && !isInstalledProjection(url), route => {
        const url = new URL(route.request().url());
        requests.push(url.search);
        if (!url.searchParams.has("cursor")) {
          return route.fulfill({ json: { projection: "home", apps: [], nextCursor: "second" } });
        }
        return route.fulfill({ json: { apps: [{
          capsuleId: id, role: "member", state: "installed",
          screens: [{ interfaceId: "if_office_web", url: "https://mismatched.example.test/" }],
        }] } });
      });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect.poll(() => requests).toEqual(["?projection=home", "?cursor=second&projection=home"]);
      await expect(card.getByRole("link", { name: "管理: 共有オフィス" })).toHaveAttribute("href", "/apps/" + id);
      await card.getByRole("heading").getByRole("button").click();
      await expect(page.getByTestId("install-existing-apps")).toBeVisible();
      await expect(page.locator('a[href^="https://mismatched.example.test/"]')).toHaveCount(0);
      expect(requests).toHaveLength(2);
      expect(f.mutations).toEqual([]);
    });

    test("one Store card detail button opens through a delayed chunk and starts once after explicit confirmation", async ({ page }) => {
      const f = await fixture(page, []);
      await page.route(`https://store.example.test/tcs/v2/listings/${listing.id}`,
        (route) => route.fulfill({ json: listing }));
      const chunkRequested = Promise.withResolvers<void>();
      const releaseChunk = Promise.withResolvers<void>();
      let chunkReads = 0;
      let sheetReads = 0;
      page.on("request", (request) => {
        if (/\/assets\/InstallSheet-.*\.js$/u.test(request.url())) sheetReads++;
      });
      await page.route("**/assets/AppInstallPage-*.js", async (route) => {
        chunkReads += 1;
        chunkRequested.resolve();
        await releaseChunk.promise;
        await route.continue();
      });

      await page.goto("/new");
      const detail = page.locator('[data-tcs-listing-id="example/installed-app"] .tcs-card-open');
      await expect(detail).toHaveAccessibleName("共有オフィス");
      expect(chunkReads).toBe(0);
      expect(f.mutations).toEqual([]);

      expect(sheetReads).toBe(0);
      await detail.click();
      try {
        await chunkRequested.promise;
        await expect(page.getByTestId("pending-store-app").getByRole("status")).toBeVisible();
        // Browsing a card no longer preloads the execution UI. Only an
        // explicit interaction on the app page needs that code.
        expect(sheetReads).toBe(0);
        expect(f.mutations).toEqual([]);
      } finally {
        releaseChunk.resolve();
      }

      const start = page.getByTestId("install-start");
      const confirm = start.getByRole("button", { name: "インストール", exact: true });
      await expect(confirm).toBeEnabled();
      expect(f.mutations).toEqual([]);
      await confirm.dblclick();
      await expect.poll(() => f.mutations.filter((entry) => entry === "POST /api/v1/install-plans").length).toBe(1);
      await expect.poll(() => sheetReads).toBe(1);
      await expect(page).toHaveURL((url) => url.searchParams.has("installPlan"));
      expect(chunkReads).toBe(1);
      expect(f.mutations.filter((entry) => entry === "POST /api/v1/install-plans")).toHaveLength(1);
      expect(f.errors).toEqual([]);
    });

    test("Back restores the Store after an offline detail click without rearming it", async ({ page, context }) => {
      const f = await fixture(page, []);
      await page.route("https://store.example.test/tcs/v2/listings/" + listing.id,
        (route) => route.fulfill({ json: listing }));
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      const detail = card.locator(".tcs-card-open");
      await expect(detail).toHaveAccessibleName("共有オフィス");
      const root = await page.locator("main").elementHandle();
      const scripts: string[] = [];
      page.on("request", (request) => {
        if (/\/assets\/AppInstallPage-.*\.js$/u.test(request.url())) scripts.push(request.url());
      });
      await context.setOffline(true);
      try {
        await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
        await detail.click();
        await expect(page.getByRole("alert")).toContainText("オフライン");
        await expect(page).toHaveURL(/\/new\?.*tcsListing=/u);
        expect(scripts).toEqual([]);
        expect(f.mutations).toEqual([]);
      } finally {
        await context.setOffline(false);
      }

      await page.goBack();
      await expect(page).toHaveURL(/\/new$/u);
      await expect(detail).toHaveAccessibleName("共有オフィス");
      await expect(page.getByRole("alert")).toHaveCount(0);
      await page.goForward();
      await expect(page.getByTestId("install-start").getByRole("button", { name: "インストール", exact: true })).toBeEnabled();
      expect(await root!.evaluate(node => node.isConnected)).toBe(true);
      expect(f.mutations).toEqual([]);
    });

    test("leaving before the delayed detail page loads does not carry an install action forward", async ({ page }) => {
      const f = await fixture(page, []);
      await page.route(`https://store.example.test/tcs/v2/listings/${listing.id}`,
        (route) => route.fulfill({ json: listing }));
      const chunkRequested = Promise.withResolvers<void>();
      const releaseChunk = Promise.withResolvers<void>();
      await page.route("**/assets/AppInstallPage-*.js", async (route) => {
        chunkRequested.resolve();
        await releaseChunk.promise;
        // Back can cancel the original request; the forward navigation must
        // still be able to load the same chunk without reviving its click.
        await route.continue().catch(() => {});
      });

      await page.goto("/");
      await page.getByRole("link", { name: "ストア", exact: true }).click();
      await expect(page).toHaveURL(/\/new$/u);
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await card.locator(".tcs-card-open").click();
      await chunkRequested.promise;
      expect(f.mutations).toEqual([]);

      // The pending page has its own entry. Back must return to this Store
      // rather than skipping it or carrying the one-shot click into Forward.
      try {
        await expect(page).toHaveURL(/\/new\?/u);
        await expect(page.getByTestId("pending-store-app")).toContainText("共有オフィス");
        await page.goBack();
        await expect(page).toHaveURL(/\/new$/u);
        await expect(card).toBeVisible();
        expect(f.mutations).toEqual([]);
      } finally {
        releaseChunk.resolve();
      }
      await page.goForward();
      await expect(page).toHaveURL(/\/new\?/u);
      await expect(page.getByTestId("install-start")).toBeVisible();
      expect(new URL(page.url()).searchParams.has("installPlan")).toBe(false);
      expect(f.mutations).toEqual([]);
      expect(f.errors).toEqual([]);
    });

    for (const detail of ["repointed", "removed"] as const) {
      test(`keeps the shared Git source and installed destination when Store detail is ${detail}`, async ({ page }) => {
        const h = await fixture(page, [app("cap_repository_office", "office-personal")]);
        await page.route("https://store.example.test/tcs/v2/listings/example/installed-app", (route) =>
          detail === "removed"
            ? route.fulfill({ status: 404, json: { error: "not_found" } })
            : route.fulfill({ json: {
              ...listing,
              name: { ja: "別のアプリ", en: "Different app" },
              source: { git: "https://github.com/example/another-repository.git" },
            } })
        );
        await page.route("https://store.example.test/tcs/v1/listings/**", (route) =>
          route.fulfill({ status: 404, json: { error: "not_found" } })
        );
        const shared = `/new?${new URLSearchParams({
          tcsBase: "https://store.example.test", tcsListing: listing.id,
          git: `${repository}.git`, path: modulePath, name: "another-office",
        })}`;
        if (detail === "removed") {
          await page.goto("/new");
          await page.getByRole("button", { name: "共有オフィス", exact: true }).click();
        } else {
          await page.goto(shared);
        }
        await expect(page.getByRole("alert")).toHaveText("このアプリをストアから取得できませんでした。");
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("another-office");
        await expect(page.getByTestId("install-provenance")).toContainText("github.com/example/repository-office");
        const open = page.getByTestId("install-existing-apps").getByRole("link").first();
        await expect(open).toHaveAttribute("href", "/apps/cap_repository_office");
        await expect(page.getByTestId("install-provenance")).toBeVisible();
        await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toHaveCount(0);
        expect(h.mutations).toEqual([]);
        await open.click();
        await expect(page).toHaveURL(/\/apps\/cap_repository_office$/u);
        await expect.poll(() => h.reads.includes("/api/v1/capsules/cap_repository_office/app")).toBe(true);
        expect(h.mutations).toEqual([]);

        await page.goto(shared);
        await page.getByTestId("install-separate-toggle").click();
        await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toBeEnabled();
        const version = page.getByTestId("install-source-fields");
        await version.locator(":scope > summary").click();
        await version.getByRole("button", { name: "開発版", exact: true }).click();
        await expect(version.getByRole("textbox")).toHaveValue("HEAD");
        await page.getByRole("button", { name: "もう1つインストール", exact: true }).click();
        await expect.poll(() => h.attempts.latest()?.source.url).toBe(`${repository}.git`);
        expect(h.attempts.latest()?.source.ref).toBe("HEAD");
        expect(h.attempts.latest()?.options.modulePath).toBe(modulePath);
        expect(h.mutations.filter((entry) => entry === "POST /api/v1/install-plans")).toHaveLength(1);
        expect(h.mutations.some((entry) => /\/(?:apply|approve)$/u.test(entry))).toBe(false);
        expect(h.errors).toEqual([]);
      });
    }

    test("does not resume a saved attempt for a different shared Git source", async ({ page }) => {
      const h = await fixture(page, []);
      const shared = `/new?${new URLSearchParams({
        tcsBase: "https://store.example.test", tcsListing: listing.id,
        git: `${repository}.git`, path: modulePath, name: "another-office",
      })}`;
      await page.goto(shared);
      await page.getByRole("button", { name: "インストール", exact: true }).click();
      await expect(page).toHaveURL((url) => url.searchParams.has("installPlan"));
      const saved = page.url();
      const attemptId = new URL(saved).searchParams.get("installPlan")!;
      await page.route(`**/api/v1/install-plans/${attemptId}`, (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const reply = h.attempts.handle({ method: "GET", path: `/api/v1/install-plans/${attemptId}` })!;
        return route.fulfill({ json: {
          ...reply.json,
          installPlan: { ...reply.json.installPlan, source: {
            ...reply.json.installPlan.source, url: "https://github.com/example/another-repository.git",
          } },
        } });
      });
      await page.goto(saved);
      await expect(page.getByTestId("install-source-mismatch")).toBeVisible();
      const before = [...h.mutations];
      await expect(page.getByTestId("install-configuration")).toHaveCount(0);
      await expect(page.getByTestId("install-provenance")).toContainText("github.com/example/repository-office");
      await page.getByTestId("install-source-mismatch").getByRole("link").click();
      await expect(page).toHaveURL((url) => !url.searchParams.has("installPlan") && url.searchParams.get("git") === `${repository}.git`);
      await expect(page.getByRole("button", { name: "インストール", exact: true })).toBeEnabled();
      expect(h.mutations).toEqual(before);
      expect(h.mutations.some((entry) => /\/(?:apply|approve)$/u.test(entry))).toBe(false);
      expect(h.errors).toEqual([]);
    });

    test("one Store card button opens read-only detail until explicit Install", async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      const h = await fixture(page, []);
      const storeEvents: string[] = [];
      page.on("request", request => {
        if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/events")) {
          storeEvents.push(String(request.postDataJSON()?.event));
        }
      });
      await page.route(`https://store.example.test/tcs/v2/listings/${listing.id}`,
        (route) => route.fulfill({ json: listing }));
      await page.goto("/new");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      const title = card.locator(".tcs-card-open");
      await expect(title).toHaveAccessibleName("共有オフィス");
      await expect(card.getByRole("button")).toHaveCount(1);
      await title.click();
      const installBtn = page.getByRole("button", { name: "インストール", exact: true });
      await expect(installBtn).toBeEnabled();
      const detailUrl = page.url();
      expect(h.mutations).toEqual([]);
      await expect.poll(() => storeEvents).toEqual(["view"]);

      await page.goBack();
      await expect(title).toBeFocused();
      await expect(card.getByRole("button")).toHaveCount(1);
      await title.click();
      await expect(page).toHaveURL(detailUrl);
      expect(h.attempts.log.creates).toHaveLength(0);
      await expect(installBtn).toBeEnabled();
      await installBtn.click();
      await expect(page).toHaveURL((url) => Boolean(url.searchParams.get("installPlan")));
      await expect.poll(() => storeEvents.filter(event => event === "install_start")).toHaveLength(1);
      expect(storeEvents.filter(event => event === "view")).toHaveLength(2);
      expect(h.attempts.log.creates).toHaveLength(1);

      // Reopening the detail URL directly creates nothing (read-only).
      await page.goto(detailUrl);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("共有オフィス");
      await expect(installBtn).toBeEnabled();
      await page.goto("/new");
      await expect(page.locator('[data-tcs-listing-id="example/installed-app"] .tcs-card-open')).toHaveAccessibleName("共有オフィス");
      await expect(page.getByRole("button", { name: "状況を見る: 共有オフィス", exact: true })).toHaveCount(0);
      expect(h.attempts.log.creates).toHaveLength(1);
      expect(h.errors).toEqual([]);
    });

    test("an in-development app can be browsed on mobile without starting installation", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 720 });
      const h = await fixture(page, []);
      const preview = { ...listing, badges: ["in_development"] };
      await page.route(url => url.origin === "https://store.example.test" &&
        ["/tcs/v2/listings", "/tcs/v2/listings/" + listing.id].includes(url.pathname), (route) => route.fulfill({
          json: new URL(route.request().url()).pathname === "/tcs/v2/listings" ? { items: [preview] } : preview,
        }));
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      const title = card.getByRole("button", { name: "共有オフィス", exact: true });
      await expect(card.getByTestId("tcs-in-development")).toHaveText("開発中");
      await expect(card.locator(".tcs-card-open")).toHaveAccessibleName("共有オフィス");
      await expect(card.locator(".tcs-card-actions button")).toHaveCount(0);
      await title.press("Enter");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("共有オフィス");
      await expect(page.getByTestId("install-in-development")).toHaveText("開発中");
      await expect(page.getByRole("button", { name: "インストール", exact: true })).toBeDisabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

      await page.goBack();
      await expect(title).toBeFocused();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("the card detail remains available when the Store cannot verify its listing", async ({ page }) => {
      const h = await fixture(page, []);
      await page.route(`https://store.example.test/tcs/v2/listings/${listing.id}`,
        (route) => route.fulfill({ status: 503, json: {} }));
      await page.goto("/new");
      await page.locator('[data-tcs-listing-id="example/installed-app"] .tcs-card-open').click();
      await expect(page.getByRole("button", { name: "ストアの詳細を再読み込み" })).toBeVisible();
      await expect(page.getByRole("button", { name: "インストール", exact: true })).toBeEnabled();
      expect(h.mutations).toEqual([]);
    });

    test("a direct Store link opens a known app without flashing Git or a second install", async ({ page }) => {
      const h = await fixture(page, [app("cap_repository_office", "office-personal")]);
      const initialInventory = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route(isInstalledProjection, async route => {
        initialInventory.resolve();
        await release.promise;
        await route.fallback();
      });
      const base = "https://store.example.test";
      await page.route(`${base}/tcs/v2/listings/${listing.id}`, route => route.fulfill({
        json: { ...listing, publisher: { displayName: "Example Team", handle: "example" } },
      }));
      const source = new URLSearchParams({ git: repository, path: modulePath, name: "shared-office" });
      const store = new URLSearchParams({ tcsBase: base, tcsListing: listing.id });
      const back = page.getByRole("link", { name: "ストアに戻る", exact: true });
      try {
        await page.goto(`/install?${source}#${store}`, { waitUntil: "domcontentloaded" });
        await initialInventory.promise;
        await expect(back).toHaveAttribute("href", "/new");
        await expect(page.getByTestId("install-activity-pending")).toBeVisible();
        await expect(page.getByTestId("install-source-fields")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "インストール", exact: true })).toHaveCount(0);
      } finally {
        release.resolve();
      }
      await expect(page.getByTestId("install-existing-apps").getByRole("link")).toBeVisible();
      await expect(page.getByText("Example Team", { exact: true })).toHaveCount(1);
      await expect(page.getByTestId("install-app-header")).toContainText("github.com");
      await expect(page.getByText(listing.description.ja, { exact: true })).toBeVisible();
      await expect(page.getByTestId("install-separate-toggle")).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByTestId("install-source-fields")).toHaveCount(0);
      expect(h.reads.some(path => path.endsWith("/runner-preference"))).toBe(false);
      await capture(page, "store-direct-existing");
      await back.click();
      await expect(page).toHaveURL(url => url.pathname === "/new" && !url.search && !url.hash);
      await expect(page.locator('[data-tcs-listing-id="example/installed-app"]')).toBeVisible();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("shows one installed app in Store and incoming Git links before starting another", async ({ page }) => {
      const h = await fixture(page, [app("cap_repository_office", "office-personal")]);
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(card).toBeVisible();
      await capture(page, "store-installed-one");
      expect(h.reads).not.toContain("/api/v1/capsules/cap_repository_office");
      await card.locator(".tcs-card-open").click();
      const installed = page.getByTestId("install-existing-apps");
      await expect(installed.getByText("インストール済み", { exact: true })).toHaveCount(0);
      await expect(page.locator(".iv-app-badge")).toHaveCount(0);
      await expect(installed.getByRole("link", { name: "アプリを管理: 共有オフィス", exact: true })).toBeVisible();
      await expect(page.getByTestId("install-separate-toggle")).toHaveClass(/tg-btn-ghost/u);
      await expect(installed.getByRole("link")).toHaveCount(1);
      await expect(installed.getByRole("link", { name: /^開く/ })).toHaveCount(0);
      expect(h.reads).not.toContain("/api/v1/capsules/cap_repository_office");
      expect(h.reads.some((path) => path.startsWith("/api/v1/capsule-configs/"))).toBe(false);
      const separate = page.getByTestId("install-separate-toggle");
      await expect(separate).toHaveText("同じアプリをもう1つ");
      await expect(separate).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toHaveCount(0);
      await expect(page.getByText(hint, { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("install-source-fields")).toHaveCount(0);
      expect(h.reads.some(path => path.endsWith("/runner-preference"))).toBe(false);
      await capture(page, "new-installed-one-closed");
      await separate.click();
      await expect.poll(() => h.reads.filter(path => path.endsWith("/runner-preference")).length).toBe(1);
      await expect(separate).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toBeEnabled();
      await expect(page.getByText(hint, { exact: true })).toBeVisible();
      await expect(page.getByTestId("install-source-fields")).toBeVisible();
      await page.getByTestId("install-source-fields").locator("summary").click();
      await page.locator("#install-source-ref").fill("v2.0.0");
      await expect(separate).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByTestId("install-source-fields")).toBeVisible();
      expect(h.mutations).toEqual([]);
      await installed.getByRole("link", { name: "アプリを管理: 共有オフィス", exact: true }).click();
      await expect(page).toHaveURL(/\/apps\/cap_repository_office$/u);
      expect(h.mutations).toEqual([]);

      // A different ref still names the same app; opening this URL creates nothing.
      const query = new URLSearchParams({ git: `${repository}.git`, path: modulePath, ref: "v2.0.0", name: "another-office" });
      await page.goto(`/new?${query}`);
      await expect(page.getByTestId("install-existing-apps").getByText("インストール済み", { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("install-separate-toggle")).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toHaveCount(0);
      await page.getByTestId("install-separate-toggle").click();
      await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toBeEnabled();
      await expect(page.getByText(hint, { exact: true })).toBeVisible();
      await capture(page, "new-installed-one");
      expect(h.mutations).toEqual([]);
      await page.getByRole("button", { name: "もう1つインストール", exact: true }).click();
      await expect.poll(() => h.mutations.filter((entry) => entry === "POST /api/v1/install-plans").length).toBe(1);
      expect(h.errors).toEqual([]);
    });

    test("an installed app opens despite a missing execution destination until a separate install is requested", async ({ page }) => {
      const id = "cap_repository_office";
      const h = await fixture(page, [app(id, "office-personal")]);
      await page.route(url => url.pathname === "/api/v1/install-plans/runner-preference", route =>
        route.fulfill({ json: { runnerProfileIds: [], runnerPreference: { revision: 1, runnerProfileId: null } } }));
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home",
        route => route.fulfill({ json: { projection: "home", apps: [{
          capsuleId: id, role: "owner", state: "installed",
          screens: [{ interfaceId: "if_office_web", url: "https://office.example.test/" }],
        }] } }));
      await page.goto("/new");
      await page.locator('[data-tcs-listing-id="example/installed-app"] .tcs-card-open').click();
      const existing = page.getByTestId("install-existing-apps");
      await expect(existing.getByRole("link", { name: "開く: 共有オフィス" }))
        .toHaveAttribute("href", "https://office.example.test/");
      await expect(existing.getByRole("link", { name: "アプリを管理: 共有オフィス" }))
        .toHaveAttribute("href", "/apps/" + id);
      await expect(page.getByTestId("runner-settings-required")).toHaveCount(0);
      await expect(page.getByTestId("install-execution-blocked")).toHaveCount(0);
      await expect(page.locator("#install-start-form")).toHaveCount(0);
      await expect(page.getByTestId("install-source-fields")).toHaveCount(0);
      await page.getByTestId("install-separate-toggle").click();
      await expect(page.getByTestId("runner-settings-required")).toBeVisible();
      await page.getByTestId("install-separate-toggle").click();
      await expect(page.getByTestId("runner-settings-required")).toHaveCount(0);
      await expect(existing.getByRole("link", { name: "開く: 共有オフィス" })).toBeVisible();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("a separate-install choice does not carry to another Store listing", async ({ page }) => {
      const h = await fixture(page, [app("cap_repository_office", "office-personal")]);
      const other = {
        ...listing, id: "example/other-app", suggestedName: "other-app",
        name: { ja: "別のアプリ", en: "Other app" },
        source: { git: "https://github.com/example/other-app", path: "." },
      };
      await page.route(url => url.origin === "https://store.example.test" && url.pathname === "/tcs/v2/listings",
        route => route.fulfill({ json: { items: [listing, other] } }));
      await page.route(url => url.origin === "https://store.example.test" &&
        url.pathname === "/tcs/v2/listings/example/other-app", route => route.fulfill({ json: other }));
      await page.goto("/new");
      await page.locator('[data-tcs-listing-id="example/installed-app"] .tcs-card-open').click();
      await page.getByTestId("install-separate-toggle").click();
      await expect(page.getByTestId("install-separate-toggle")).toHaveAttribute("aria-expanded", "true");
      await page.locator(".iv-back-link").click();
      await page.locator('[data-tcs-listing-id="example/other-app"] .tcs-card-open').click();
      await expect(page.getByRole("heading", { name: "別のアプリ" })).toBeVisible();
      await expect(page.getByTestId("install-separate-toggle")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "インストール", exact: true })).toBeEnabled();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("shows two distinct installed apps and excludes a different module", async ({ page }) => {
      const h = await fixture(page, [
        { ...app("cap_repository_office", "office-personal"), displayName: listing.name },
        { ...app("cap_imported_state", "office-team"), displayName: listing.name },
      ], true, { updateAvailableFor: "cap_imported_state" });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(card.getByRole("heading", { name: "共有オフィス" })).toBeVisible();
      await capture(page, "store-installed-two");
      await expect(card.getByRole("link")).toHaveCount(0);
      await card.getByRole("button", { name: "選ぶ: 共有オフィス" }).click();
      const existing = page.getByTestId("install-existing-apps");
      await expect(existing.getByText("2件インストール済み", { exact: true })).toBeVisible();
      await expect(existing.getByRole("group", { name: "office-personal", exact: true })).toBeVisible();
      await expect(existing.getByRole("link", { name: "開く: office-personal", exact: true })).toHaveCount(0);
      await expect(existing.getByRole("link", { name: "アプリを管理: office-personal", exact: true })).toHaveAttribute("href", "/apps/cap_repository_office");
      await expect(existing.getByRole("group", { name: "office-team", exact: true })).toBeVisible();
      await expect(existing.getByRole("link", { name: "開く: office-team", exact: true })).toHaveCount(0);
      await expect(existing.getByRole("link", { name: "アプリを管理: office-team", exact: true })).toHaveAttribute("href", "/apps/cap_imported_state");
      const update = existing.getByRole("link", { name: "更新: office-team", exact: true });
      await expect(update).toHaveAttribute("href", "/apps/cap_imported_state#version");
      await capture(page, "new-installed-two");
      await update.click();
      await expect(page).toHaveURL(/\/apps\/cap_imported_state#version$/u);
      expect(h.mutations).toEqual([]);
      const query = new URLSearchParams({ git: repository, path: "deploy/other", ref: "main", name: "other-module" });
      await page.goto(`/new?${query}`);
      await expect(page.getByTestId("install-existing-apps")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "インストール", exact: true })).toBeEnabled();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("shows each saved install beside the existing app on a narrow Store detail", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 720 });
      const h = await fixture(page, [app("cap_existing_office", "shared-office-existing")]);
      const installingId = "gip_0000000000000071";
      const reviewId = "gip_0000000000000072";
      const otherModuleId = "gip_0000000000000073";
      const otherActorId = "gip_0000000000000074";
      const staleId = "gip_0000000000000075";
      const planReads: string[] = [];
      await page.addInitScript(({ ownKey, otherKey, ids, otherActorId: foreignId }) => {
        const at = Date.now() - 1_000;
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(ownKey, JSON.stringify(ids.map((attemptId) => ({ attemptId, at }))));
        localStorage.setItem(otherKey, JSON.stringify([{ attemptId: foreignId, at }]));
      }, {
        ownKey: activityKey(),
        otherKey: activityKey("sub_other_actor", "sub_other_actor"),
        ids: [installingId, reviewId, otherModuleId, staleId],
        otherActorId,
      });
      await page.route(url => /^\/api\/v1\/install-plans\/gip_[a-f0-9]{16}$/u.test(url.pathname), (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        if (route.request().method() !== "GET") return route.fallback();
        planReads.push(id);
        if (id === installingId) return route.fulfill({ json: savedInstallStatus(id, "Team Notes", "installing") });
        if (id === reviewId) return route.fulfill({ json: savedInstallStatus(id, "Personal Notes", "review") });
        if (id === otherModuleId) return route.fulfill({ json: savedInstallStatus(id, "Other Module", "installing", "deploy/other") });
        // The installed projection has already confirmed cap_existing_office.
        if (id === staleId) return route.fulfill({ json: savedInstallStatus(id, "Existing Office", "installing") });
        if (id === otherActorId) return route.fulfill({ json: savedInstallStatus(id, "Other Person", "installing") });
        return route.fulfill({ status: 404, json: { error: "not_found" } });
      });

      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(card).toContainText("2件中1件が要確認");
      await card.getByRole("button", { name: "選ぶ: 共有オフィス", exact: true }).click();
      const activities = page.getByTestId("install-saved-activity");
      await expect(activities).toBeVisible();
      const links = activities.getByRole("link");
      await expect(links).toHaveCount(2);
      const installing = links.filter({ hasText: "Team Notes" });
      await expect(installing).toContainText("インストール中");
      await expect.poll(() => installing.evaluate((link) => {
        const url = new URL((link as HTMLAnchorElement).href);
        return { pathname: url.pathname, attempts: url.searchParams.getAll("installPlan") };
      })).toEqual({ pathname: "/new", attempts: [installingId] });
      const review = links.filter({ hasText: "Personal Notes" });
      await expect(review).toContainText("確認が必要です");
      await expect.poll(() => review.evaluate((link) => {
        const url = new URL((link as HTMLAnchorElement).href);
        return { pathname: url.pathname, attempts: url.searchParams.getAll("installPlan") };
      })).toEqual({ pathname: "/new", attempts: [reviewId] });
      await expect(activities).not.toContainText("Existing Office");
      await expect(activities).not.toContainText("Other Module");
      await expect(activities).not.toContainText("Other Person");

      const existing = page.getByTestId("install-existing-apps");
      await expect(existing.getByRole("link", { name: "アプリを管理: shared-office-existing", exact: true }))
        .toHaveAttribute("href", "/apps/cap_existing_office");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
      await expect.poll(() => [...new Set(planReads)].sort()).toEqual([installingId, otherModuleId, reviewId, staleId].sort());
      expect(planReads).not.toContain(otherActorId);
      expect(h.mutations.filter((entry) => /install-plans|\/apply(?:$|\/)/u.test(entry))).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("Store keeps first visible Spotlight cards while installed inventory resolves", async ({ page }) => {
      const h = await fixture(page, [app("cap_repository_office", "office-personal")]);
      const catalog = [
        { ...listing, badges: ["featured"], category: "productivity" },
        ...["social", "developer", "tools", "starter", "education"].map((category, index) => ({
          ...listing,
          id: `example/choice-${index}`,
          source: { git: `https://github.com/example/choice-${index}`, path: modulePath },
          suggestedName: `choice-${index}`,
          name: { ja: `選択肢${index}`, en: `Choice ${index}` },
          category,
          ...(index === 0 ? { badges: ["featured"] } : {}),
        })),
      ];
      await page.route((url) => url.origin === "https://store.example.test" &&
        url.pathname === "/tcs/v2/listings", route => route.fulfill({ json: { items: catalog } }));
      let releaseInventory!: () => void;
      const inventoryGate = new Promise<void>((resolve) => { releaseInventory = resolve; });
      await page.route(isInstalledProjection, async route => {
        await inventoryGate;
        return route.fallback();
      });
      await page.goto("/new");
      const spotlight = page.getByTestId("tcs-spotlight");
      const ids = () => spotlight.locator("[data-tcs-listing-id]").evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-tcs-listing-id")));
      await expect(spotlight).toBeVisible();
      const first = await ids();
      expect(first).toEqual(["example/installed-app", "example/choice-0"]);
      releaseInventory();
      await expect(page.getByTestId("store-installed-inventory-status")).toHaveCount(0);
      await expect(spotlight.locator('[data-tcs-listing-id="example/installed-app"]'))
        .toContainText("共有オフィス");
      await expect.poll(ids).toEqual(first);
      await expect(spotlight.locator('[data-tcs-listing-id="example/installed-app"] .tcs-card-actions'))
        .toContainText(/開く|管理/u);
      // An explicit sort change starts a new placement with the now-known inventory.
      await page.locator(".tcs-display-options").click();
      await page.getByLabel("並び順").selectOption("updated");
      await expect(spotlight).toHaveCount(0);
      await page.getByLabel("並び順").selectOption("recommended");
      await expect(spotlight).toBeVisible();
      await expect(spotlight.locator('[data-tcs-listing-id="example/installed-app"]')).toHaveCount(0);
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("Store renders deduplicated algorithmic spotlight and flat category shelves with singleton consolidation, opens installed apps directly, and shows real app detail metadata", async ({ page }) => {
      const h = await fixture(page, [app("cap_repository_office", "office-personal")]);
      const officeListing = {
        ...listing,
        category: "productivity",
        badges: ["featured", "official"],
        publisher: { handle: "takos", displayName: "Takos" },
      };
      const notesListing = {
        ...listing,
        id: "example/team-notes",
        category: "productivity",
        publisher: { handle: "takos", displayName: "Takos" },
        source: { git: "https://github.com/example/team-notes" },
        suggestedName: "team-notes",
        name: { ja: "チームノート", en: "Team Notes" },
        description: { ja: "共同編集できる軽量ドキュメントアプリ。", en: "Lightweight collaborative notes app." },
      };
      const devToolListing = {
        ...listing,
        id: "example/dev-tool",
        category: "developer",
        publisher: { handle: "takos", displayName: "Takos" },
        source: { git: "https://github.com/example/dev-tool" },
        suggestedName: "dev-tool",
        name: { ja: "開発ツール", en: "Dev Tool" },
        description: { ja: "ルートモジュールの開発アプリ。", en: "Root-module developer app." },
      };
      const apiStubListing = {
        ...listing,
        id: "example/api-workbench",
        category: "developer",
        publisher: { handle: "takos", displayName: "Takos" },
        source: { git: "https://github.com/example/api-workbench" },
        suggestedName: "api-workbench",
        name: { ja: "APIワークベンチ", en: "API Workbench" },
        description: { ja: "ブラウザからAPIを試せる開発ユーティリティ。", en: "Browser utility for testing APIs." },
      };
      // Singleton categories (`social` x1, `starter` x1). `yuru-community` is featured & uninstalled -> enters algorithmic Spotlight.
      const communityListing = {
        ...listing,
        id: "example/yuru-community",
        category: "social",
        badges: ["featured"],
        publisher: { handle: "yuru", displayName: "Yuru Team" },
        source: { git: "https://github.com/example/yuru-community" },
        suggestedName: "yuru-community",
        name: { ja: "ゆるコミュニティ", en: "Yuru Community" },
        description: { ja: "仲間とつながるオープンなコミュニティアプリ。", en: "An open community app for friends and groups." },
      };
      const starterListing = {
        ...listing,
        id: "example/starter-site",
        category: "starter",
        publisher: { handle: "takos", displayName: "Takos" },
        source: { git: "https://github.com/example/starter-site" },
        suggestedName: "starter-site",
        name: { ja: "スターターサイト", en: "Starter Site" },
        description: { ja: "最小構成のサンプルスターター。", en: "Minimal starter site template." },
      };
      const allListings = [
        officeListing,
        notesListing,
        devToolListing,
        apiStubListing,
        communityListing,
        starterListing,
      ];
      const requestedSorts: (string | null)[] = [];
      const recordedEvents: { path: string; body: unknown }[] = [];
      await page.route(
        (url) => url.origin === "https://store.example.test" && url.pathname.startsWith("/tcs/v2/listings"),
        (route) => {
          const url = new URL(route.request().url());
          const pathname = url.pathname;
          if (pathname === "/tcs/v2/listings") {
            requestedSorts.push(url.searchParams.get("sort"));
            return route.fulfill({ json: { items: allListings } });
          }
          if (pathname.endsWith("/events") && route.request().method() === "POST") {
            recordedEvents.push({ path: pathname, body: route.request().postDataJSON() });
            return route.fulfill({ status: 204 });
          }
          if (pathname.endsWith("/reviews")) return route.fulfill({ json: { items: [] } });
          const matched = allListings.find((item) => pathname === `/tcs/v2/listings/${item.id}`);
          return route.fulfill({ json: matched ?? officeListing });
        },
      );
      await page.route((url) => url.pathname === "/api/v1/apps", (route) => {
        if (new URL(route.request().url()).searchParams.get("projection") === INSTALLED_APP_PROJECTION) return route.fallback();
        return route.fulfill({ json: { apps: [{
          capsuleId: "cap_repository_office",
          name: "office-personal",
          role: "owner",
          ownerDisplayName: "Portable E2E",
          state: "installed",
          primaryAction: "open",
          screens: [{ interfaceId: "if_office_web", url: "https://office.example.test/", title: "共有オフィス" }],
        }] } });
      });
      await page.goto("/new");
      // Default discovery requests `sort=recommended`.
      await expect.poll(() => requestedSorts[0]).toBe("recommended");
      // Top category chip filter bar and old gradient Featured Spotlight are absent.
      await expect(page.getByTestId("store-category-chips")).toHaveCount(0);
      await expect(page.locator(".tcs-filters")).toHaveCount(0);
      await expect(page.getByTestId("tcs-featured")).toHaveCount(0);
      await expect(page.getByTestId("tcs-featured-card")).toHaveCount(0);
      // Algorithmic Spotlight (`注目`) selects top 2 distinct-category uninstalled apps
      // (demoting installed `共有オフィス` even though it carries featured+official badges!).
      const spotlight = page.getByTestId("tcs-spotlight");
      await expect(spotlight).toBeVisible();
      await expect(spotlight.locator(".tcs-shelf-heading")).toHaveText("注目");
      await expect(spotlight.locator("[data-tcs-listing-id]")).toHaveCount(2);
      await expect(spotlight.locator('[data-tcs-listing-id="example/installed-app"]')).toHaveCount(0);
      await expect(spotlight.locator('[data-tcs-listing-id="example/yuru-community"]')).toHaveCount(1);
      await expect(spotlight.locator('[data-tcs-listing-id="example/team-notes"]')).toHaveCount(1);
      await expect(spotlight.locator('[data-tcs-listing-id="example/yuru-community"] .tcs-card-cat')).toHaveText("コミュニティ");
      await expect(spotlight.locator('[data-tcs-listing-id="example/team-notes"] .tcs-card-cat')).toHaveText("仕事・文書");

      // Remaining 4 items consolidate cleanly into `開発` (2) + `その他` (2: installed office + starter).
      const shelves = page.getByTestId("tcs-shelf");
      await expect(shelves).toHaveCount(2);
      await expect(shelves.locator(".tcs-shelf-heading")).toHaveText([
        "開発",
        "その他",
      ]);
      // Strict deduplication: every listing appears EXACTLY ONCE across Spotlight + all shelves!
      await expect(page.locator("[data-tcs-listing-id]")).toHaveCount(allListings.length);
      for (const item of allListings) {
        await expect(page.locator(`[data-tcs-listing-id="${item.id}"]`)).toHaveCount(1);
      }
      // Consolidated `その他` cards show subtle inline category labels; named `開発` omits them;
      // single-store cards do not spam repetitive publisher bylines.
      const otherShelf = page.locator('[data-tcs-shelf-category="other"]');
      await expect(otherShelf.locator('[data-tcs-listing-id="example/installed-app"] .tcs-card-cat')).toHaveText("仕事・文書");
      await expect(otherShelf.locator('[data-tcs-listing-id="example/starter-site"] .tcs-card-cat')).toHaveText("スターター");
      await expect(page.locator('[data-tcs-shelf-category="developer"] .tcs-card-cat')).toHaveCount(0);
      await expect(page.locator(".tcs-card-by")).toHaveCount(0);

      const officeCard = page.locator('[data-tcs-listing-id="example/installed-app"]');
      const devCard = page.locator('[data-tcs-listing-id="example/dev-tool"]');
      // Installed app's primary CTA is 開く pointing directly at its launch URL!
      const openLink = officeCard.getByRole("link", { name: "開く: 共有オフィス" });
      await expect(openLink).toHaveAttribute("href", "https://office.example.test/");
      await expect(openLink).toHaveAttribute("target", "_blank");
      await expect(officeCard.locator(".tcs-card-actions").getByText("管理")).toHaveCount(0);
      // Root-module listing shows direct インストール (never 詳細を見る or 入手)!
      await expect(devCard.locator(".tcs-card-open")).toHaveAccessibleName("開発ツール");
      await expect(devCard.locator(".tcs-card-actions button")).toHaveCount(0);
      await expect(devCard.getByText(/詳細を見る|入手/u)).toHaveCount(0);
      await capture(page, "store-calm-catalog");

      // Switching Sort to `更新順` hides Spotlight and renders all 3 pure category shelves.
      await page.locator(".tcs-display-options").click();
      await page.getByLabel("並び順").selectOption("updated");
      await expect(spotlight).toHaveCount(0);
      await expect(shelves).toHaveCount(3);
      await expect(shelves.locator(".tcs-shelf-heading")).toHaveText([
        "仕事・文書",
        "開発",
        "その他",
      ]);
      await expect(page.locator("[data-tcs-listing-id]")).toHaveCount(allListings.length);
      await page.getByLabel("並び順").selectOption("recommended");
      await page.locator(".tcs-display-options").click();
      await expect(spotlight).toBeVisible();

      // Searching hides Spotlight and shelf headings, showing flat rows.
      const search = page.getByRole("searchbox", { name: "アプリを検索…" });
      await search.fill("開発ツール");
      await expect(page.getByTestId("tcs-search-results-bar")).toBeVisible();
      await expect(spotlight).toHaveCount(0);
      await expect(devCard).toBeVisible();
      await expect(officeCard).toHaveCount(0);
      await search.fill("");
      await expect(spotlight).toBeVisible();
      await expect(shelves).toHaveCount(2);
      // Verify 5 widths fit with zero horizontal overflow on calm flat spotlight + shelves.
      for (const width of [320, 375, 414, 768, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
          `Store flat shelves must not overflow at ${width}px`,
        ).toBeLessThanOrEqual(1);
      }
      // Opening a Spotlight card fires best-effort `view` telemetry, shows real detail metadata,
      // and restores focus back to that Spotlight card on return.
      await page.locator('[data-tcs-listing-id="example/yuru-community"]').getByRole("button", { name: "ゆるコミュニティ", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("ゆるコミュニティ");
      await expect.poll(() => recordedEvents).toContainEqual({
        path: "/tcs/v2/listings/example/yuru-community/events",
        body: { event: "view" },
      });
      const metaStrip = page.getByTestId("install-app-meta-strip");
      await expect(metaStrip).toBeVisible();
      await expect(metaStrip).toContainText("コミュニティ");
      await expect(metaStrip).toContainText("Yuru Team");
      await expect(metaStrip).toContainText("github.com");
      await capture(page, "store-calm-detail");
      await page.getByRole("link", { name: "ストアに戻る" }).click();
      await expect(
        page.locator('[data-tcs-listing-id="example/yuru-community"] .tcs-card-open'),
      ).toBeFocused();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("Store falls back seamlessly to sort=updated when an older TCS server rejects sort=recommended", async ({ page }) => {
      const h = await fixture(page, []);
      const sorts: (string | null)[] = [];
      await page.route("https://store.example.test/tcs/v2/listings**", (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/tcs/v2/listings") {
          const sort = url.searchParams.get("sort");
          sorts.push(sort);
          if (sort === "recommended") {
            return route.fulfill({ status: 400, json: { error: "invalid_argument" } });
          }
          return route.fulfill({ json: { items: [listing] } });
        }
        return route.fulfill({ json: listing });
      });
      await page.goto("/new");
      await expect(page.locator('[data-tcs-listing-id="example/installed-app"]')).toBeVisible();
      expect(sorts).toEqual(["recommended", "updated"]);
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("shows the incomplete installed status on the detail page", async ({ page }) => {
      const knownButDifferent = {
        ...app("cap_other_module", "other-app"),
        installedFrom: { url: "https://github.com/example/other-repository.git", path: "." },
      };
      const h = await fixture(page, [knownButDifferent], false);
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await card.locator(".tcs-card-open").click();
      await expect(page.getByText("インストール済みのアプリを確認できませんでした。", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "別のアプリとしてインストール", exact: true })).toBeEnabled();
      await expect(page.getByText(hint, { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "再試行", exact: true })).toBeEnabled();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("keeps known app links and shows incomplete status in details", async ({ page }) => {
      const h = await fixture(page, [app("cap_repository_office", "office-personal")], false, { legacy: true });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await card.locator(".tcs-card-open").click();
      const installed = page.getByTestId("install-existing-apps");
      await expect(installed.getByRole("link", { name: "アプリを管理: 共有オフィス", exact: true })).toHaveAttribute("href", "/apps/cap_repository_office");
      await expect(page.getByText("インストール済みのアプリを確認できませんでした。", { exact: true })).toBeVisible();
      expect(h.reads).toContain("/api/v1/workspaces/ws_alpha/installed-apps");
      expect(h.errors).toEqual([]);
    });

    test("waits for installed identity and offers retry after a failed read", async ({ page }) => {
      const h = await fixture(page, [app("cap_repository_office", "office-personal")]);
      let releaseRead!: () => void;
      const read = new Promise<void>((resolve) => { releaseRead = resolve; });
      let failed = false;
      await page.route(isInstalledProjection, async (route) => {
        await read;
        if (!failed) {
          failed = true;
          return route.fulfill({ status: 503, json: { error: { code: "feature_unavailable" } } });
        }
        return route.fallback();
      });
      const query = new URLSearchParams({ git: `${repository}.git`, path: modulePath, ref: "main" });
      await page.goto(`/new?${query}`);
      await expect(page.getByRole("button", { name: "インストール", exact: true })).toBeDisabled();
      expect(h.mutations).toEqual([]);
      releaseRead();
      await expect(page.getByText("インストール済みのアプリを確認できませんでした。", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "インストール", exact: true })).toBeDisabled();
      expect(h.reads.some((path) => path.endsWith("/installed-apps"))).toBe(false);
      expect(h.mutations).toEqual([]);
      await page.getByRole("button", { name: "再試行", exact: true }).click();
      await expect(page.getByTestId("install-existing-apps")).toBeVisible();
      await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toHaveCount(0);
      await page.getByTestId("install-separate-toggle").click();
      await expect(page.getByRole("button", { name: "もう1つインストール", exact: true })).toBeEnabled();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("shows the Store before installed identity and checks it before starting an install", async ({ page }) => {
      const h = await fixture(page, []);
      let releaseRead!: () => void;
      const read = new Promise<void>((resolve) => { releaseRead = resolve; });
      await page.route(isInstalledProjection, async (route) => {
        await read;
        return route.fallback();
      });
      await page.goto("/new");
      const card = page.locator('[data-tcs-listing-id="example/installed-app"]');
      await expect(page.getByTestId("store-inventory-check")).toHaveText("インストール状況を確認中…");
      await expect(page.getByTestId("store-installed-inventory-status")).toHaveCount(0);
      await expect(card.locator(".tcs-card-open")).toHaveAccessibleName("共有オフィス");
      await expect(card.locator(".tcs-card-actions button")).toHaveCount(0);
      await card.getByRole("heading", { name: "共有オフィス" }).getByRole("button").click();
      const install = page.getByRole("button", { name: "インストール", exact: true });
      await expect(install).toBeDisabled();
      expect(h.mutations).toEqual([]);
      releaseRead();
      await expect(install).toBeEnabled();
      expect(h.errors).toEqual([]);
    });

    test("shows a fast store before another responds and keeps both on return", async ({ page }) => {
      const h = await fixture(page, []);
      await page.addInitScript(() => {
        localStorage.setItem("tcs.stores", JSON.stringify(["https://store.example.test", "https://slow-store.example.test"]));
      });
      let releaseSlow!: () => void;
      const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
      const catalogReads: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/tcs/v2/listings") catalogReads.push(url.hostname);
      });
      await page.route("https://slow-store.example.test/tcs/v2/listings**", async (route) => {
        await slow;
        return route.fulfill({ json: { items: [{
          ...listing,
          id: "example/remote-app",
          name: { ja: "別のアプリ", en: "Another app" },
          source: { git: "https://github.com/example/remote" },
        }] } });
      });
      await page.goto("/new");
      const fast = page.locator('[data-tcs-listing-id="example/installed-app"]');
      const late = page.locator('[data-tcs-listing-id="example/remote-app"]');
      await expect(fast).toBeVisible();
      await expect(late).toHaveCount(0);
      releaseSlow();
      await expect(late).toBeVisible();
      await fast.getByRole("heading", { name: "共有オフィス" }).getByRole("button").click();
      await expect(page.getByRole("heading", { name: "共有オフィス", level: 1 })).toBeVisible();
      await page.goBack();
      await expect(fast).toBeVisible();
      await expect(late).toBeVisible();
      expect(catalogReads.sort()).toEqual(["slow-store.example.test", "store.example.test"]);
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("returns to the selected Store result with search, source filter, sort, and focus", async ({ page }) => {
      const h = await fixture(page, []);
      const otherStore = "https://other-store.example.test";
      const other = {
        ...listing,
        id: "example/travel-app",
        name: { ja: "旅アプリ", en: "Travel app" },
        source: { git: "https://github.com/example/travel-app", path: modulePath },
      };
      await page.addInitScript((stores) => localStorage.setItem("tcs.stores", JSON.stringify(stores)),
        ["https://store.example.test", otherStore]);
      await page.route(`${otherStore}/tcs/v2/listings**`, (route) => route.fulfill({
        json: new URL(route.request().url()).pathname === "/tcs/v2/listings" ? { items: [other] } : other,
      }));
      await page.goto("/new");
      const search = page.getByRole("searchbox", { name: "アプリを検索…" });
      const options = page.locator(".tcs-display-options");
      await options.click();
      await page.getByLabel("並び順").selectOption("created");
      await page.getByLabel("表示ストア").selectOption(otherStore);
      await search.fill("旅");
      const selected = page.locator('[data-tcs-listing-id="example/travel-app"]').getByRole("button", { name: "旅アプリ", exact: true });
      await expect(selected).toBeVisible();
      await expect(page.locator('[data-tcs-listing-id="example/installed-app"]')).toHaveCount(0);

      await selected.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "旅アプリ" })).toBeVisible();
      await page.goBack();
      await expect(search).toHaveValue("旅");
      await expect(selected).toBeFocused();
      await options.click();
      await expect(page.getByLabel("並び順")).toHaveValue("created");
      await expect(page.getByLabel("表示ストア")).toHaveValue(otherStore);

      await page.keyboard.press("Escape");
      await selected.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("link", { name: "ストアに戻る" }).click();
      await expect(selected).toBeFocused();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    test("a person can start app install without creating or selecting a workspace", async ({ page }) => {
      const h = await fixture(page, []);
      await page.addInitScript(() => localStorage.removeItem("takosumi.currentWorkspaceId"));
      await page.route("**/api/v1/workspaces", (route) => route.fulfill({ status: 404, json: { error: "not_found" } }));
      const query = new URLSearchParams({ git: repository, path: modulePath, ref: PORTABLE_SOURCE_COMMIT });
      await page.goto(`/new?${query}`);
      const install = page.getByRole("button", { name: "インストール", exact: true });
      await expect(install).toBeEnabled();
      await install.click();
      await expect.poll(() => h.mutations).toContain("POST /api/v1/install-plans");
      expect(h.mutations).not.toContain("POST /api/v1/workspaces");
      expect(h.reads.some((path) => path.startsWith("/api/v1/workspaces/") && path !== "/api/v1/workspaces" )).toBe(false);
      expect(h.errors).toEqual([]);
    });

    test("uses the legacy install route only when apps are unavailable and a workspace is selected", async ({ page }) => {
      const h = await fixture(page, [], true, { legacy: true });
      await page.addInitScript(() => localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha"));
      await page.route("**/api/v1/install-plans", (route) => route.fulfill({ status: 404, json: { error: "not_found" } }));
      const query = new URLSearchParams({ git: repository, path: modulePath, ref: "main" });
      await page.goto(`/new?${query}`);
      await page.getByRole("button", { name: "インストール", exact: true }).click();
      await expect.poll(() => h.mutations).toContain("POST /api/v1/workspaces/ws_alpha/install-plans");
      expect(h.reads).toContain("/api/v1/apps");
      expect(h.mutations.filter((entry) => /^POST \/api\/v1\/(?:workspaces\/[^/]+\/)?install-plans$/u.test(entry)))
        .toEqual(["POST /api/v1/workspaces/ws_alpha/install-plans"]);
      expect(h.mutations.some((entry) => /\/apply(?:$|\/)/u.test(entry))).toBe(false);
      expect(h.errors).toEqual([]);
    });

    test("app install roundtrip preserves handoff_nonce, hides raw return_uri, and offers 1-tap connect to an existing app", async ({ page }) => {
      const h = await fixture(page, [app("cap_repository_office", "office-personal")]);
      await page.route((url) => url.pathname === "/api/v1/apps", (route) => {
        if (new URL(route.request().url()).searchParams.get("projection") === INSTALLED_APP_PROJECTION) return route.fallback();
        return route.fulfill({ json: { apps: [{
          capsuleId: "cap_repository_office",
          name: "office-personal",
          role: "owner",
          ownerDisplayName: "Portable E2E",
          state: "installed",
          primaryAction: "open",
          screens: [{ interfaceId: "if_office_web", url: "https://office.example.test/home", title: "共有オフィス" }],
        }] } });
      });
      const nonce = "nonce_e2e_roundtrip_0123456789";
      const query = new URLSearchParams({
        git: `${repository}.git`,
        path: modulePath,
        product: "yurucommu",
        return_uri: "yurucommu://connect",
        handoff_nonce: nonce,
      });
      await page.goto(`/install?${query}`);
      await expect(page).toHaveURL((url) =>
        url.pathname === "/new" && url.searchParams.get("handoff_nonce") === nonce
      );
      const notice = page.getByTestId("install-handoff-notice");
      await expect(notice).toBeVisible();
      await expect(notice).toContainText("準備が終わったら Yurucommu に戻って接続します。");
      await expect(notice).not.toContainText("yurucommu://connect");

      const connectExisting = page.getByTestId("install-existing-connect");
      await expect(connectExisting).toBeVisible();
      await expect(connectExisting).toContainText("既存のアプリに接続して Yurucommu に戻る");
      await expect(connectExisting).toHaveAttribute(
        "href",
        `yurucommu://connect?host_url=https%3A%2F%2Foffice.example.test&product=yurucommu&capsule_id=cap_repository_office&handoff_nonce=${nonce}`,
      );
      await expect(page.getByRole("button", { name: "新しく作成する", exact: true })).toHaveCount(0);
      await page.getByTestId("install-separate-toggle").click();
      await expect(page.getByRole("button", { name: "新しく作成する", exact: true })).toBeEnabled();
      expect(h.mutations).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    for (const failure of [{ status: 403, code: "forbidden" }, { status: 404, code: "not_found" }]) {
      test(`does not use the legacy install route after a business ${failure.status} response`, async ({ page }) => {
        const h = await fixture(page, []);
        await page.addInitScript(() => localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha"));
        await page.route("**/api/v1/install-plans", (route) => route.fulfill({ status: failure.status, json: { error: { code: failure.code, message: "Requested install is unavailable." } } }));
        const query = new URLSearchParams({ git: repository, path: modulePath, ref: "main" });
        await page.goto(`/new?${query}`);
        await page.getByRole("button", { name: "インストール", exact: true }).click();
        await expect.poll(() => h.mutations.filter((entry) => entry.includes("install-plans"))).toEqual([
          "POST /api/v1/install-plans",
        ]);
        expect(h.errors).toEqual([]);
      });
    }
  });
}
