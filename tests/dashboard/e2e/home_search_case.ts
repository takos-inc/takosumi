import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { PORTABLE_APPS, portableCapsule, portableCapsuleApp } from "./fixture-data.ts";

function app(id: string, name: string) {
  return { ...PORTABLE_APPS[0], capsuleId: id, name, displayName: name, screens: [] };
}
function heldResponse() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}
function activityKey() {
  return "takosumi.installActivity.v1." + createHash("sha256").update(JSON.stringify([
    "sub_portable_e2e", "sub_portable_e2e", "ws_alpha",
  ])).digest("hex");
}
function initialsFit(label: Element): boolean {
  const text = document.createRange();
  text.selectNodeContents(label);
  const face = label.parentElement!.getBoundingClientRect();
  const ink = text.getBoundingClientRect();
  return text.getClientRects().length === 1 && ink.left >= face.left - 1 && ink.right <= face.right + 1 &&
    ink.top >= face.top - 1 && ink.bottom <= face.bottom + 1;
}

async function openHome(page: Page, viewport = { width: 1440, height: 900 }) {
  await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
  await page.setViewportSize(viewport);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("searchbox", { name: "Search your apps" })).toBeVisible();
  return page.getByTestId("home-apps");
}

async function emptyUnfinishedHistory(page: Page): Promise<void> {
  await page.route(url => url.pathname === "/api/v1/install-plans" &&
    url.searchParams.get("includeFailed") === "1", route =>
    route.fulfill({ json: { includeFailed: true, installPlans: [] } }));
}

export function registerHomeSearchCases(mode: string): void {
  test.describe("Home server search", () => {
    test.skip(mode !== "portable", "synthetic account fixtures; no live account reads");

    test("mixed launcher keeps every installed app in one list on mobile and desktop", async ({ page }) => {
      await page.addInitScript(() => {
        if (!localStorage.getItem("tg_lang")) localStorage.setItem("tg_lang", "en");
      });
      await page.setViewportSize({ width: 375, height: 812 });
      const rows = [
        { ...app("chat", "Yurucommu"), screens: [{ interfaceId: "chat-home", url: "https://apps.example.test/chat" }] },
        { ...app("manage", "Takosumi"), primaryAction: "view_resources" },
        ...Array.from({ length: 4 }, (_, index) => ({
          ...app(`cloud_${index}`, `Cloud ${index + 1}`), state: "needs_attention", primaryAction: "fix_connection",
          applied: true, ...(index === 1 ? { removalIssue: "incomplete" } : {}),
        })),
        { ...app("sign_in", "Old sign-in"), state: "needs_attention", primaryAction: "none", signInIssue: "issuer_changed" },
      ];
      const writes: string[] = [];
      page.on("request", request => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/"))
          writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
      });
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route => {
        const q = new URL(route.request().url()).searchParams.get("q")?.toLowerCase() ?? "";
        return route.fulfill({ json: { projection: "home", apps: rows.filter(row => row.name.toLowerCase().includes(q)),
          ...(q ? { appliedQuery: q } : {}) } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      const tiles = home.getByTestId("home-app");
      await expect(tiles).toHaveCount(7);
      await expect(tiles.first()).toHaveAttribute("data-capsule-id", "chat");
      await expect(tiles.first()).toHaveAttribute("data-app-opens", "true");
      await expect(home.getByTestId("home-other-group")).toHaveCount(0);
      await expect(home.getByTestId("home-background-disclosure")).toHaveCount(0);
      await expect(home.locator('[data-capsule-id="manage"]')).toContainText("Settings and history");
      const unfinished = home.locator('[data-capsule-id="cloud_1"]');
      await expect(unfinished).toContainText("Review unfinished removal");
      await expect(unfinished).not.toContainText("Check cloud connection");
      await expect(unfinished).toHaveAttribute("data-app-opens", "false");
      await expect(unfinished.locator(".av-tile")).toHaveAttribute("href", "/apps/cloud_1#attention");
      await expect(home.locator('[data-capsule-id="cloud_0"]')).toContainText("Check cloud connection");
      await expect(home.locator('[data-capsule-id="sign_in"]')).toContainText("Check sign-in");
      await page.screenshot({ path: test.info().outputPath("home-unified-en-mobile.png"), fullPage: true });
      for (const width of [320, 375, 768, 1440]) {
        await page.setViewportSize({ width, height: 812 });
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await expect(tiles).toHaveCount(7);
        await expect(home.locator('[data-capsule-id="manage"] .av-tile')).toHaveAttribute("href", "/apps/manage");
      }
      await page.screenshot({ path: test.info().outputPath("home-unified-en-desktop.png"), fullPage: true });
      const search = home.getByRole("searchbox", { name: "Search your apps" });
      await search.fill("Cloud");
      await expect(tiles).toHaveCount(4);
      await search.fill("Yurucommu");
      await expect(tiles).toHaveCount(1);
      await search.fill("");
      await expect(tiles).toHaveCount(7);
      await home.getByRole("button", { name: "Manage apps" }).click();
      await expect(tiles).toHaveCount(7);
      await expect(tiles.first().locator(".av-tile")).toHaveAttribute("href", "/apps/chat");
      await home.getByRole("button", { name: "Done" }).click();
      await page.evaluate(() => localStorage.setItem("tg_lang", "ja"));
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(home.getByRole("searchbox", { name: "アプリを検索" })).toBeVisible();
      await expect(tiles).toHaveCount(7);
      await expect(home.locator('[data-capsule-id="manage"]')).toContainText("設定と履歴");
      await expect(unfinished).toContainText("削除の続きを確認");
      await expect(home.locator('[data-capsule-id="cloud_0"]')).toContainText("クラウド接続を確認");
      await page.setViewportSize({ width: 375, height: 812 });
      await expect.poll(() => tiles.evaluateAll(rows => {
        const entries = rows.map(row => row.getBoundingClientRect());
        return entries.every((box, i) => i === 0 || box.top >= entries[i - 1]!.bottom - 1);
      })).toBe(true);
      await expect.poll(() => home.locator(".av-tile-state").evaluateAll(captions =>
        captions.every(el => el.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight) + 1),
      )).toBe(true);
      await page.screenshot({ path: test.info().outputPath("home-unified-ja-mobile.png") });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: test.info().outputPath("home-unified-ja-desktop.png"), fullPage: true });
      expect(writes).toEqual([]);
    });

    test("critical and still-unknown apps remain visible in the same list", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const rows = [
        { ...app("chat", "Yurucommu"), screens: [{ interfaceId: "chat-home", url: "https://apps.example.test/chat" }] },
        { ...app("manage", "Takosumi management"), role: "owner", primaryAction: "view_resources" },
        { ...app("cloud", "Cloud connection"), state: "needs_attention", primaryAction: "fix_connection" },
        { ...app("review", "Needs approval"), state: "needs_attention", primaryAction: "review" },
        { ...app("remove", "Removal action"), state: "needs_attention", primaryAction: "cancel_uninstall" },
        { ...app("installing", "Install in progress"), applied: true, state: "installing", primaryAction: "review" },
        { ...app("unknown", "Unverified app"), primaryAction: "open" },
      ];
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route =>
        route.fulfill({ json: { projection: "home", apps: rows } }));
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      const tiles = home.getByTestId("home-app");
      await expect(tiles).toHaveCount(7);
      for (const id of ["chat", "review", "remove", "installing", "unknown", "manage", "cloud"]) {
        await expect(home.locator(`[data-capsule-id="${id}"]`)).toBeVisible();
      }
      await expect(home.getByTestId("home-other-group")).toHaveCount(0);
    });

    test("all apps remain visible when none is currently openable", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const rows = [
        { ...app("manage", "Takosumi management"), role: "owner", primaryAction: "view_resources" },
        { ...app("cloud", "Cloud connection"), state: "needs_attention", primaryAction: "fix_connection" },
        { ...app("review", "Needs approval"), state: "needs_attention", primaryAction: "review" },
      ];
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route =>
        route.fulfill({ json: { projection: "home", apps: rows } }));
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await expect(home.getByTestId("home-app")).toHaveCount(3);
      await expect(home.getByTestId("home-background-disclosure")).toHaveCount(0);
      await expect(home.locator('[data-capsule-id="manage"]')).toBeVisible();
      await expect(home.locator('[data-capsule-id="cloud"]')).toBeVisible();
      await expect(home.locator('[data-capsule-id="review"]')).toBeVisible();
    });

    test("a verified safe failed update moves into the usable group without losing keyboard focus", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const old = { ...app("cap_repository_office", "Office with failed update"), state: "needs_attention",
        primaryAction: "retry", screens: [{ interfaceId: "office-home", url: "https://apps.example.test/office" }] };
      const healthy = { ...app("healthy", "Healthy app"),
        screens: [{ interfaceId: "healthy-home", url: "https://apps.example.test/healthy" }] };
      let release!: () => void;
      const detailAllowed = new Promise<void>(resolve => { release = resolve; });
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route =>
        route.fulfill({ json: { projection: "home", apps: [old, healthy] } }));
      await page.route(url => url.pathname === "/api/v1/capsules/cap_repository_office/app", async route => {
        await detailAllowed;
        const capsule = portableCapsule("cap_repository_office")!;
        return route.fulfill({ json: { app: {
          ...portableCapsuleApp(capsule), state: "needs_attention", primaryAction: "retry", viewerRole: "owner",
          latestRun: { id: "run-update", type: "apply", status: "failed", createdAt: "2026-12-21T00:00:00Z" },
          problems: [{ code: "run_failed", severity: "error", runType: "apply", runId: "run-update", errorCode: "provider_apply_failed" }],
        } } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      const tile = home.locator('[data-capsule-id="cap_repository_office"] .av-tile');
      await expect(tile).toBeVisible();
      await expect(tile).toHaveAttribute("href", "/apps/cap_repository_office#attention");
      await tile.focus();
      release();
      await expect(home.getByTestId("home-app").first()).toHaveAttribute("data-capsule-id", "healthy");
      await expect(tile).toHaveAttribute("data-open-route", /.+/u);
      await expect(tile).toBeFocused();
      await expect(home.getByTestId("home-other-group")).toHaveCount(0);
    });

    for (const [language, mark] of [["en", "Update failed · Review"], ["ja", "更新失敗・詳細を確認"]] as const) {
      test(`an update that stopped halfway is marked as a failed update, not as a broken app (${language})`, async ({ page }) => {
        await page.addInitScript((value) => localStorage.setItem("tg_lang", value), language);
        const id = "cap_repository_office";
        await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route =>
          route.fulfill({ json: { projection: "home", apps: [
            { ...app(id, "Office"), state: "needs_attention", primaryAction: "retry", screens: [] },
          ] } }));
        await page.route(url => url.pathname === `/api/v1/capsules/${id}/app`, route => {
          const view = portableCapsuleApp(portableCapsule(id)!);
          return route.fulfill({ json: { app: {
            ...view, status: "error", state: "needs_attention", primaryAction: "retry", viewerRole: "owner", screens: [],
            version: { updateAvailable: true, stale: false, autoUpdate: false, lastChangeFailed: true,
              current: { sourceSnapshotId: "snap_1", ref: "v1.0.0", path: ".", commit: "a".repeat(40) } },
            latestRun: { id: "run-update", type: "apply", status: "failed", createdAt: "2026-12-21T00:00:00Z" },
            problems: [{ code: "run_failed", severity: "error", runType: "apply", runId: "run-update", errorCode: "apply_failed" }],
          } } });
        });
        await page.goto("/", { waitUntil: "domcontentloaded" });
        const tile = page.getByTestId("home-apps").locator(`[data-capsule-id="${id}"]`);
        await expect(tile.locator(".av-tile-state")).toHaveText(mark);
        await expect(tile.locator(".av-tile")).toHaveAttribute("href", `/apps/${id}#attention`);
        await page.getByTestId("home-manage-toggle").click();
        await expect(tile.locator(".av-tile-state")).toHaveText(mark);
      });
    }

    test("Home management opens the app overview while status and Uninstall keep their routes", async ({ page }) => {
      const id = "cap_repository_office";
      const row = { ...app(id, "App with failed removal"), role: "owner", state: "needs_attention",
        primaryAction: "retry" };
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home",
        route => route.fulfill({ json: { projection: "home", apps: [row] } }));
      await page.route(url => url.pathname === `/api/v1/capsules/${id}/app`, route => {
        const capsule = portableCapsule(id)!;
        return route.fulfill({ json: { app: {
          ...portableCapsuleApp(capsule), viewerRole: "owner", state: "needs_attention",
          primaryAction: "retry", latestRun: {
            id: "run_failed_removal", type: "destroy_apply", status: "failed", createdAt: "2026-12-21T00:00:00Z",
          },
          problems: [{ code: "run_failed", severity: "error", runType: "destroy_apply", runId: "run_failed_removal" }],
        } } });
      });
      const home = await openHome(page, page.viewportSize() ?? undefined);
      let tile = home.locator(`[data-capsule-id="${id}"]`);
      await expect(tile.locator(".av-tile")).toHaveAttribute("href", `/apps/${id}#attention`);
      await tile.getByTestId("home-app-menu-btn").click();
      const menu = tile.getByRole("menu");
      const manage = menu.getByRole("menuitem", { name: "Manage & settings" });
      const uninstall = menu.getByRole("menuitem", { name: "Uninstall" });
      await expect(manage).toBeFocused();
      await expect(manage).toHaveAttribute("href", `/apps/${id}`);
      await expect(uninstall).toHaveAttribute("href", `/apps/${id}?action=uninstall#danger`);
      await manage.click();
      await expect(page).toHaveURL(url => url.pathname === `/apps/${id}` && !url.hash && !url.search);
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "overview");
      await expect(page.getByTestId("app-management").locator('[data-app-section-link="settings"]')).toBeVisible();

      await page.goto("/");
      await home.getByTestId("home-manage-toggle").click();
      tile = home.locator(`[data-capsule-id="${id}"]`);
      await expect(tile.locator(".av-tile")).toHaveAttribute("href", `/apps/${id}`);
      await tile.locator(".av-tile").click();
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "overview");
      await expect(page.getByTestId("app-management").locator('[data-app-section-link="settings"]')).toBeVisible();

      await page.goto("/");
      tile = home.locator(`[data-capsule-id="${id}"]`);
      await tile.getByTestId("home-app-menu-btn").click();
      await tile.getByRole("menuitem", { name: "Uninstall" }).click();
      await expect(page).toHaveURL(url => url.pathname === `/apps/${id}` &&
        url.search === "?action=uninstall" && url.hash === "#danger");
    });

    test("Manage finds only reverified owner initial installs on request, across account pages", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await emptyUnfinishedHistory(page);
      await page.setViewportSize({ width: 375, height: 812 });
      const reads: string[] = [];
      const details: string[] = [];
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/v1/"))
          writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
      });
      await page.route(url => url.pathname === "/api/v1/apps", (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("projection") === "home") return route.fulfill({ json: {
          projection: "home", apps: [], ...(url.searchParams.has("q") ? { appliedQuery: "" } : {}),
        } });
        reads.push(url.search);
        if (!url.searchParams.has("cursor")) return route.fulfill({ json: { apps: [
          { capsuleId: "draft_owner", name: "Failed paid Plan", role: "owner", applied: false,
            state: "needs_attention", primaryAction: "retry" },
          { capsuleId: "draft_member", name: "Another account", role: "member", applied: false,
            state: "installing", primaryAction: "review" },
          { capsuleId: "draft_downgraded", name: "Role changed", role: "owner", applied: false,
            state: "needs_attention", primaryAction: "retry" },
        ], nextCursor: "second" } });
        return route.fulfill({ json: { apps: [
          { capsuleId: "draft_revoked", name: "Access changed", role: "owner", applied: false,
            state: "installing", primaryAction: "review" },
        ] } });
      });
      await page.route(url => /^\/api\/v1\/capsules\/draft_(?:owner|revoked|member|downgraded)\/app$/u.test(url.pathname), route => {
        const id = new URL(route.request().url()).pathname.split("/")[4]!;
        details.push(id);
        if (id === "draft_revoked") return route.fulfill({ status: 403, json: { error: { code: "forbidden" } } });
        return route.fulfill({ json: { app: { kind: "takosumi.capsule-app@v1", capsuleId: id,
          workspaceId: "ws_alpha", viewerRole: id === "draft_downgraded" ? "member" : "owner", applied: false,
          state: "needs_attention", name: "Failed paid Plan", primaryAction: "retry",
          problems: [], screens: [], version: {}, progress: {}, uninstall: {} } } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await expect(home.getByTestId("home-app")).toHaveCount(0);
      expect(reads).toEqual([]);
      expect(details).toEqual([]);
      await home.getByRole("button", { name: "Find unfinished installations" }).click();
      const recovery = home.getByTestId("home-unfinished-installs");
      await expect(recovery.getByText("Failed paid Plan", { exact: false })).toBeVisible();
      await expect(recovery.getByRole("link", { name: "Details: Failed paid Plan" })).toHaveAttribute("href", "/apps/draft_owner");
      await expect(recovery).not.toContainText("Another account");
      await expect(recovery).not.toContainText("Role changed");
      await expect(recovery).not.toContainText("Access changed");
      expect(reads).toEqual(["", "?cursor=second"]);
      expect(details).toEqual(["draft_owner", "draft_downgraded", "draft_revoked"]);
      expect(writes).toEqual([]);
      await expect(home.getByTestId("home-app")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });

    test("Manage reopens the owner's failed or paused pre-app setup without starting work", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const plan = (id: string, name: string, phase: string, createdBy = "sub_portable_e2e", capsuleId?: string) => ({
        installPlan: { id, createdBy, mode: "attempt", phase, capsule: { name }, ...(capsuleId ? { capsuleId } : {}) },
        userAction: phase === "failed" ? { kind: "retry", restart: true, code: "source_sync_failed" } : { kind: "provide_inputs" },
      });
      const failed = plan("gip_0000000000000001", "Failed Plan", "failed", "sub_portable_e2e", "cap_reserved_not_created");
      const paused = plan("gip_0000000000000002", "Paused Plan", "awaiting_input");
      const transferred = plan("gip_0000000000000003", "Other person", "failed", "another_account");
      const attached = plan("gip_0000000000000004", "Has app", "reviewable", "sub_portable_e2e", "cap_attached");
      const revoked = plan("gip_0000000000000005", "Access removed", "failed");
      const historyReads: string[] = [];
      const exactReads: string[] = [];
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/v1/"))
          writes.push(request.method());
      });
      await page.route(url => url.pathname === "/api/v1/apps", route => route.fulfill({ json: {
        ...(new URL(route.request().url()).searchParams.get("projection") === "home" ? { projection: "home" } : {}), apps: [],
      } }));
      await page.route(url => url.pathname === "/api/v1/install-plans" &&
        url.searchParams.get("includeFailed") === "1", route => {
        const url = new URL(route.request().url());
        historyReads.push(url.search);
        return route.fulfill({ json: url.searchParams.has("cursor")
          ? { includeFailed: true, installPlans: [revoked] }
          : { includeFailed: true, installPlans: [failed, paused, transferred, attached], nextCursor: "next" } });
      });
      await page.route(url => /^\/api\/v1\/install-plans\/gip_/u.test(url.pathname), route => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        exactReads.push(id);
        if (id === "gip_0000000000000005") return route.fulfill({ status: 403, json: { error: { code: "forbidden" } } });
        const result = [failed, paused, transferred, attached].find((entry) => entry.installPlan.id === id);
        return route.fulfill({ json: result ?? { error: { code: "not_found" } }, status: result ? 200 : 404 });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      expect(historyReads).toEqual([]);
      await home.getByRole("button", { name: "Find unfinished installations" }).click();
      const recovery = home.getByTestId("home-unfinished-installs");
      await expect(recovery.getByRole("link", { name: "Review restart: Failed Plan" }))
        .toHaveAttribute("href", "/new?installPlan=gip_0000000000000001");
      await expect(recovery.getByRole("link", { name: "Continue: Paused Plan" }))
        .toHaveAttribute("href", "/new?installPlan=gip_0000000000000002");
      await expect(recovery).toContainText("Failed Plan · Failed");
      await expect(recovery).toContainText("Paused Plan · Paused");
      await expect(recovery).not.toContainText("Other person");
      await expect(recovery).not.toContainText("Has app");
      await expect(recovery).not.toContainText("Access removed");
      expect(historyReads).toEqual(["?open=1&includeFailed=1", "?open=1&includeFailed=1&cursor=next"]);
      expect(exactReads).toEqual(["gip_0000000000000001", "gip_0000000000000002", "gip_0000000000000005"]);
      expect(writes).toEqual([]);
      await expect(home.getByTestId("home-app")).toHaveCount(0);
    });

    test("Manage offers current setups and owner-confirmed invalidated restarts only", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.addInitScript(() => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_current");
      });
      const attempt = (digit: number, workspaceId = "ws_current") => ({
        installPlan: { id: "gip_" + String(digit).repeat(16), mode: "attempt", operation: "install", workspaceId,
          createdBy: "sub_portable_e2e", phase: "awaiting_input",
          capsule: { name: "app-5799245d6a2b4f66a4aac07cdf057762" },
          source: { url: "https://github.com/example/notebook.git", path: "." },
          installModulePath: "examples/opentofu-basic" },
        userAction: { kind: "provide_inputs" },
      });
      const expired = { ...attempt(1), installPlan: { ...attempt(1).installPlan, capsule: { name: "Expired setup" } },
        invalidated: "install_attempt_expired", userAction: { kind: "retry", code: "install_attempt_expired", restart: true } };
      const old = attempt(2);
      const legacy = { ...old, installPlan: { ...old.installPlan, mode: undefined } };
      const valid = attempt(3);
      const changed = attempt(4);
      const hidden = attempt(5);
      const nonactionable = { ...attempt(6), installPlan: { ...attempt(6).installPlan,
        capsule: { name: "No restart action" } }, invalidated: "workspace_management_changed",
        userAction: { kind: "retry", code: "workspace_management_changed", restart: false } };
      const wrongWorkspace = { ...attempt(7, "ws_other"), installPlan: { ...attempt(7, "ws_other").installPlan,
        capsule: { name: "Wrong workspace" } } };
      const changedCurrent = { ...changed, installPlan: { ...changed.installPlan, capsule: { name: "Changed workspace setup" } },
        invalidated: "workspace_management_changed",
        userAction: { kind: "retry", code: "workspace_management_changed", restart: true } };
      const exactReads: string[] = [];
      const writes: string[] = [];
      page.on("request", req => {
        if (req.method() !== "GET" && new URL(req.url()).pathname.startsWith("/api/v1/")) writes.push(req.method());
      });
      await page.route(url => url.pathname === "/api/v1/apps", route => route.fulfill({ json: {
        ...(new URL(route.request().url()).searchParams.get("projection") === "home" ? { projection: "home" } : {}), apps: [],
      } }));
      await page.route(url => url.pathname === "/api/v1/install-plans" && url.searchParams.get("includeFailed") === "1",
        route => route.fulfill({ json: { includeFailed: true,
          installPlans: [expired, legacy, valid, changed, hidden, nonactionable, wrongWorkspace] } }));
      await page.route(url => /^\/api\/v1\/install-plans\/gip_/u.test(url.pathname), route => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        exactReads.push(id);
        if (id === hidden.installPlan.id) return route.fulfill({ status: 404, json: { error: { code: "not_found" } } });
        const item = id === changed.installPlan.id ? changedCurrent : [expired, legacy, valid].find(row => row.installPlan.id === id);
        return route.fulfill({ json: item });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Find unfinished installations" }).click();
      const section = page.getByTestId("home-unfinished-installs");
      await expect(section.getByRole("link", { name: "Continue: notebook example" }))
        .toHaveAttribute("href", "/new?installPlan=" + valid.installPlan.id);
      await expect(section.getByRole("link", { name: "Review restart: Expired setup" }))
        .toHaveAttribute("href", "/new?installPlan=" + expired.installPlan.id);
      await expect(section.getByRole("link", { name: "Review restart: Changed workspace setup" }))
        .toHaveAttribute("href", "/new?installPlan=" + changed.installPlan.id);
      await expect(section).toContainText("Expired setup · Expired");
      await expect(section).toContainText("Changed workspace setup · App management changed");
      await expect(section.getByRole("link")).toHaveCount(3);
      await expect(section).not.toContainText("app-");
      await expect(section).not.toContainText("No restart action");
      await expect(section).not.toContainText("Wrong workspace");
      await expect(section.getByRole("button", { name: "Refresh" })).toBeVisible();
      expect(exactReads.sort()).toEqual([expired, valid, changed, hidden].map(row => row.installPlan.id).sort());
      expect(writes).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    });

    test("Manage keeps checked waiting installs visible when one old failed detail read is temporarily unavailable", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const attempt = (id: string, name: string, phase: string) => ({
        installPlan: { id, createdBy: "sub_portable_e2e", mode: "attempt", operation: "install", phase,
          capsule: { name } },
        userAction: phase === "failed"
          ? { kind: "retry", restart: true, code: "source_sync_failed" }
          : { kind: "provide_inputs" },
      });
      const failed = attempt("gip_0000000000000001", "Old failed setup", "failed");
      const waiting = attempt("gip_0000000000000002", "Prepared Cloudflare Worker", "awaiting_input");
      const exactReads: string[] = [];
      const writes: string[] = [];
      let failedDetailReads = 0;
      let expiredSession = false;
      page.on("request", request => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/v1/")) {
          writes.push(request.method());
        }
      });
      await page.route(url => url.pathname === "/api/v1/apps", route => route.fulfill({ json: {
        ...(new URL(route.request().url()).searchParams.get("projection") === "home" ? { projection: "home" } : {}), apps: [],
      } }));
      await page.route(url => url.pathname === "/api/v1/install-plans" &&
        url.searchParams.get("includeFailed") === "1", route => expiredSession
          ? route.fulfill({ status: 401, json: { error: "unauthorized" } })
          : route.fulfill({ json: { includeFailed: true, installPlans: [failed, waiting] } }));
      await page.route(url => /^\/api\/v1\/install-plans\/gip_/u.test(url.pathname), route => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        exactReads.push(id);
        if (id === failed.installPlan.id && failedDetailReads++ === 0) {
          return route.fulfill({ status: 503, json: { error: { code: "temporary_unavailable" } } });
        }
        const item = id === failed.installPlan.id ? failed : id === waiting.installPlan.id ? waiting : undefined;
        return route.fulfill(item ? { json: item } : { status: 404, json: { error: { code: "not_found" } } });
      });

      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await home.getByRole("button", { name: "Find unfinished installations" }).click();
      const recovery = home.getByTestId("home-unfinished-installs");
      await expect(recovery).toContainText("Some installations couldn't be checked");
      await expect(recovery.getByRole("link", { name: "Continue: Prepared Cloudflare Worker" }))
        .toHaveAttribute("href", "/new?installPlan=" + waiting.installPlan.id);
      await expect(recovery.getByRole("link", { name: "Review restart: Old failed setup" })).toHaveCount(0);
      await expect(recovery.getByRole("button", { name: "Retry" })).toBeVisible();

      await recovery.getByRole("button", { name: "Retry" }).click();
      await expect(recovery.getByRole("link", { name: "Continue: Prepared Cloudflare Worker" }))
        .toHaveAttribute("href", "/new?installPlan=" + waiting.installPlan.id);
      await expect(recovery.getByRole("link", { name: "Review restart: Old failed setup" }))
        .toHaveAttribute("href", "/new?installPlan=" + failed.installPlan.id);
      await expect(recovery.getByText("Some installations couldn't be checked")).toHaveCount(0);
      expect(exactReads.sort()).toEqual([
        failed.installPlan.id, waiting.installPlan.id,
        failed.installPlan.id, waiting.installPlan.id,
      ].sort());
      expect(writes).toEqual([]);

      expiredSession = true;
      await recovery.getByRole("button", { name: "Refresh" }).click();
      await page.waitForURL(url => url.pathname === "/sign-in");
      await expect(recovery.getByText("Prepared Cloudflare Worker")).toHaveCount(0);
    });

    test("Back from a recovery preserves the Home search, refetches and restores only the selected focus", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha"));
      const id = "gip_1234567890abcdef";
      const plan = { installPlan: { id, mode: "attempt", operation: "install", workspaceId: "ws_alpha",
        createdBy: "sub_portable_e2e", phase: "awaiting_input", generation: 1,
        capsule: { name: "Paused setup" }, source: { url: "https://github.com/example/paused.git", path: "." },
        options: { modulePath: "." } }, userAction: { kind: "provide_inputs" }, links: { self: `/api/v1/install-plans/${id}` } };
      const draft = { capsuleId: "draft_paused", name: "Paused setup app", role: "owner", applied: false,
        state: "installing", primaryAction: "review" };
      const appGate = heldResponse();
      const plansGate = heldResponse();
      let appDetailReads = 0;
      let historyReads = 0;
      let exactStatusReads = 0;
      const writes: string[] = [];
      page.on("request", request => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/v1/")) writes.push(request.method());
      });
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        const search = new URL(route.request().url()).searchParams;
        const q = search.get("q") ?? "";
        return route.fulfill({ json: search.get("projection") === "home"
          ? { projection: "home", apps: [app("home_visible", "Needle example")].filter(row => row.name.toLowerCase().includes(q)),
              ...(q ? { appliedQuery: q } : {}) }
          : { apps: [draft] } });
      });
      await page.route(url => url.pathname === "/api/v1/capsules/draft_paused/app", async route => {
        appDetailReads++;
        await appGate.ready;
        return route.fulfill({ json: { app: { kind: "takosumi.capsule-app@v1", capsuleId: "draft_paused",
          workspaceId: "ws_alpha", viewerRole: "owner", applied: false, state: "installing",
          name: "Paused setup app", primaryAction: "review", problems: [], screens: [], version: {}, progress: {}, uninstall: {} } } });
      });
      await page.route(url => url.pathname === "/api/v1/install-plans" && url.searchParams.get("includeFailed") === "1",
        async route => {
          historyReads++;
          await plansGate.ready;
          return route.fulfill({ json: { includeFailed: true, installPlans: [plan] } });
        });
      await page.route(url => url.pathname === `/api/v1/install-plans/${id}`, route => {
        if (new URL(route.request().url()).search === "?summary=0") {
          exactStatusReads++;
          return route.fulfill({ json: plan });
        }
        return route.fulfill({ status: 404, json: { error: { code: "not_found" } } });
      });

      const home = await openHome(page, { width: 390, height: 844 });
      expect(historyReads).toBe(0);
      await home.getByRole("searchbox", { name: "Search your apps" }).fill("needle");
      await home.getByTestId("home-manage-toggle").click();
      await home.getByRole("button", { name: "Find unfinished installations" }).click();
      await expect.poll(() => appDetailReads).toBe(1);
      await expect.poll(() => historyReads).toBe(1);
      appGate.release();
      plansGate.release();

      const recovery = home.getByTestId("home-unfinished-installs");
      const resume = recovery.getByRole("link", { name: "Continue: Paused setup" });
      await expect(resume).toBeVisible();
      await resume.click();
      await expect(page).toHaveURL(new RegExp(`/new\\?installPlan=${id}$`));
      const routeState = await page.evaluate(() => JSON.stringify(history.state));
      expect(routeState).toMatch(/takosumiHomeRecoveryReturnFocus/);
      expect(routeState).not.toContain(id);
      expect(routeState).not.toContain("Paused setup");

      await page.goBack();
      await expect(page).toHaveURL(url => url.pathname === "/" && url.searchParams.get("manage") === "1");
      const restoredHome = page.getByTestId("home-apps");
      await expect(restoredHome.getByRole("searchbox", { name: "Search your apps" })).toHaveValue("needle");
      const restoredRecovery = restoredHome.getByTestId("home-unfinished-installs");
      const restored = restoredRecovery.getByRole("link", { name: "Continue: Paused setup" });
      await expect(restored).toBeVisible();
      await expect(restored).toBeFocused();
      expect(historyReads).toBe(2);
      expect(appDetailReads).toBe(2);
      expect(exactStatusReads).toBe(2);
      expect(writes).toEqual([]);
      const returnedState = await page.evaluate(() => JSON.stringify(history.state));
      expect(returnedState).not.toContain("takosumiHomeRecoveryReturnFocus");
      expect(returnedState).not.toContain(id);
      expect(returnedState).not.toContain("Paused setup");

      const details = restoredRecovery.getByRole("link", { name: "Details: Paused setup app" });
      await details.click();
      await expect(page).toHaveURL(url => url.pathname === "/apps/draft_paused");
      // The app became inaccessible while the owner was away. Do not retain
      // a stale Details link or focus a different app with a similar name.
      await page.route(url => url.pathname === "/api/v1/capsules/draft_paused/app",
        route => route.fulfill({ status: 403, json: { error: { code: "forbidden" } } }));
      await page.goBack();
      await expect(restoredHome.getByRole("searchbox", { name: "Search your apps" })).toHaveValue("needle");
      await expect(restoredRecovery.getByRole("button", { name: "Refresh" })).toBeFocused();
      await expect(details).toHaveCount(0);
      await expect(restored).toBeVisible();
      expect(historyReads).toBe(3);
      expect(exactStatusReads).toBe(3);
      expect(writes).toEqual([]);
    });

    test("Manage refuses an unacknowledged or repeated pre-app history page", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const plan = { installPlan: { id: "gip_0000000000000006", mode: "attempt", createdBy: "sub_portable_e2e", phase: "failed",
        capsule: { name: "Repeated setup" } }, userAction: { kind: "retry", restart: true } };
      let acknowledged = false;
      await page.route(url => url.pathname === "/api/v1/apps", route => route.fulfill({ json: {
        ...(new URL(route.request().url()).searchParams.get("projection") === "home" ? { projection: "home" } : {}), apps: [],
      } }));
      await page.route(url => url.pathname === "/api/v1/install-plans" &&
        url.searchParams.get("includeFailed") === "1", route => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        return route.fulfill({ json: acknowledged
          ? { includeFailed: true, installPlans: [plan], ...(cursor ? {} : { nextCursor: "next" }) }
          : { installPlans: [] } });
      });
      await page.route(url => url.pathname === "/api/v1/install-plans/gip_0000000000000006", route =>
        route.fulfill({ json: plan }));
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await home.getByRole("button", { name: "Find unfinished installations" }).click();
      const recovery = home.getByTestId("home-unfinished-installs");
      await expect(recovery.getByRole("alert")).toBeVisible();
      await expect(recovery.getByRole("link")).toHaveCount(0);
      acknowledged = true;
      await recovery.getByRole("button", { name: "Retry" }).click();
      await expect(recovery.getByRole("alert")).toBeVisible();
      await expect(recovery.getByRole("link")).toHaveCount(0);
    });

    test("Manage refuses a duplicate account page instead of showing a stale recovery link", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const draft = { capsuleId: "draft_duplicate", name: "One attempt", role: "owner", applied: false,
        state: "needs_attention", primaryAction: "retry" };
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("projection") === "home") return route.fulfill({ json: { projection: "home", apps: [] } });
        return route.fulfill({ json: { apps: [draft], ...(!url.searchParams.has("cursor") ? { nextCursor: "second" } : {}) } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await home.getByRole("button", { name: "Find unfinished installations" }).click();
      const recovery = home.getByTestId("home-unfinished-installs");
      await expect(recovery.getByRole("alert")).toContainText(/couldn't load/iu);
      await expect(recovery.getByRole("link", { name: "Manage One attempt" })).toHaveCount(0);
      await expect(home.getByTestId("home-app")).toHaveCount(0);
    });

    test("Manage keeps installed tiles and defers unfinished history until Find is pressed", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await emptyUnfinishedHistory(page);
      let historyReads = 0;
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("projection") === "home") return route.fulfill({ json: {
          projection: "home", apps: [{ ...app("installed_one", "Installed app"),
            role: "owner", applied: true, state: "installed", primaryAction: "open" }],
        } });
        historyReads += 1;
        return route.fulfill({ json: { apps: [] } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await expect(home.getByTestId("home-app")).toHaveCount(1);
      expect(historyReads).toBe(0);
      await home.getByTestId("home-manage-toggle").click();
      expect(historyReads).toBe(0);
      await home.getByTestId("home-unfinished-installs")
        .getByRole("button", { name: "Find unfinished installations" }).click();
      await expect(home.getByTestId("home-unfinished-installs")).toContainText("No unfinished installations need your review.");
      expect(historyReads).toBe(1);
      await expect(home.getByTestId("home-app")).toHaveCount(1);
    });

    test("app reads overlap management download only after opening the app", async ({ page }) => {
      const id = "cap_repository_office";
      const path = "/api/v1/capsules/" + id;
      const reads: string[] = [];
      const writes: string[] = [];
      const view = heldResponse();
      let codePending = false;
      await page.route(url => /^\/assets\/AppManagePage-[\w-]+\.js$/u.test(url.pathname), async route => {
        codePending = true;
        await view.ready;
        await route.continue();
      });
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route =>
        route.fulfill({ json: { projection: "home", apps: [app(id, "Portable Office")] } }));
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        if (pathname === path || pathname === path + "/app") reads.push(pathname);
        if (request.method() !== "GET" && pathname.startsWith("/api/")) writes.push(request.method());
      });
      try {
        const home = await openHome(page);
        const tile = home.locator(".av-tile").first();
        await tile.hover();
        await expect.poll(() => codePending).toBe(true);
        expect(reads).toEqual([]);
        await expect(tile).not.toHaveAttribute("aria-busy", "true");
        await tile.click();
        await expect.poll(() => [...reads].sort()).toEqual([path, path + "/app"]);
        await expect(home).toBeVisible();
        await expect(tile).toHaveAttribute("aria-busy", "true");
        await expect(tile.locator(".tg-spinner")).toBeVisible();
        await expect(home.getByRole("status").filter({ hasText: "Portable Office" })).toHaveCount(1);
        await expect(page.getByTestId("app-management")).toHaveCount(0);
      } finally {
        view.release();
      }
      await expect(page.getByTestId("app-management")).toBeVisible();
      expect([...reads].sort()).toEqual([path, path + "/app"]);
      expect(writes).toEqual([]);
    });


    test("an expired Home session gates app reads and a later access denial removes the app", async ({ page }) => {
      const id = "cap_repository_office";
      const path = "/api/v1/capsules/" + id;
      const verify = heldResponse();
      const reads: string[] = [];
      const writes: string[] = [];
      let hold = false;
      let revoked = false;
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route =>
        route.fulfill({ json: { projection: "home", apps: [app(id, "Portable Office")] } }));
      await page.route(url => url.pathname === "/api/v1/dashboard/bootstrap", async route => {
        if (hold) await verify.ready;
        await route.fallback();
      });
      await page.route(url => url.pathname === path + "/app", route =>
        revoked ? route.fulfill({ status: 403, json: { error: "forbidden" } }) : route.fallback());
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        if (pathname === path || pathname === path + "/app") reads.push(pathname);
        if (request.method() !== "GET" && pathname.startsWith("/api/")) writes.push(request.method());
      });
      const home = await openHome(page);
      const tile = home.locator(".av-tile").first();
      await expect(tile).toBeVisible();
      await page.clock.setFixedTime((await page.evaluate(() => Date.now())) + 31_000);
      hold = true;
      try {
        const pending = page.waitForRequest(req => new URL(req.url()).pathname === "/api/v1/dashboard/bootstrap");
        await tile.click();
        await pending;
        await expect(page.getByTestId("app-management")).toHaveCount(0);
        expect(reads).toEqual([]);
      } finally {
        hold = false;
        verify.release();
      }
      await expect(page.getByTestId("app-management")).toBeVisible();
      expect([...reads].sort()).toEqual([path, path + "/app"]);

      // The user and account stay the same. A later cookie check still has
      // to reauthorize this app, and a refused view cannot remain on screen.
      revoked = true;
      const denied = page.waitForResponse(response =>
        new URL(response.url()).pathname === path + "/app" && response.status() === 403);
      await page.evaluate(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: "takosumi.session-check", newValue: "check" }));
      });
      await denied;
      await expect(page.getByRole("heading", { name: "Couldn't load this app", exact: true })).toBeVisible();
      await expect(page.getByTestId("app-management")).toHaveCount(0);
      expect([...reads].sort()).toEqual([path, path, path + "/app", path + "/app"]);

      revoked = false;
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(page.getByTestId("app-management")).toBeVisible();
      expect([...reads].sort()).toEqual([path, path, path, path + "/app", path + "/app", path + "/app"]);
      expect(writes).toEqual([]);
    });


    test("a signed-out Home session returns to sign-in without reading the selected app", async ({ page }) => {
      const id = "cap_repository_office";
      const reads: string[] = [];
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route =>
        route.fulfill({ json: { projection: "home", apps: [app(id, "Portable Office")] } }));
      const home = await openHome(page);
      const tile = home.locator(".av-tile").first();
      await expect(tile).toBeVisible();
      await page.route("**/api/v1/account/session/me", route => route.fulfill({ json: { session: null } }));
      await page.route("**/sign-in?**", route => route.fulfill({ contentType: "text/html", body: "<title>Sign in</title>" }));
      await page.route(url => url.pathname === "/api/v1/dashboard/bootstrap", route =>
        route.fulfill({ status: 401, json: { error: "unauthenticated" } }));
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith("/api/v1/capsules/")) reads.push(pathname);
      });
      await page.clock.setFixedTime((await page.evaluate(() => Date.now())) + 31_000);
      await tile.click();
      await expect(page).toHaveURL(url =>
        url.pathname === "/sign-in" && url.searchParams.get("return") === "/apps/" + id);
      await expect(page).toHaveTitle("Sign in");
      expect(reads).toEqual([]);
    });

    test("a removed app still takes the Home link back to the same search", async ({ page }) => {
      const id = "cap_repository_office";
      let removed = false;
      const writes: string[] = [];
      page.on("request", request => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.method());
      });
      await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route => {
        const q = new URL(route.request().url()).searchParams.get("q");
        return route.fulfill({ json: {
          projection: "home", apps: removed ? [] : [app(id, "Paper Office")], ...(q ? { appliedQuery: q } : {}),
        } });
      });
      await page.route(url => url.pathname === "/api/v1/capsules/" + id, route => {
        removed = true;
        return route.fulfill({ status: 404, json: { error: "not_found" } });
      });
      const home = await openHome(page);
      const search = home.getByRole("searchbox");
      const applied = page.waitForResponse(r => new URL(r.url()).searchParams.get("q") === "paper");
      await search.fill("Paper");
      await applied;
      await home.locator(".av-tile").click();
      await expect(page.getByRole("heading", { name: "App not found" })).toBeVisible();
      await page.getByRole("link", { name: "Back to Home", exact: true }).click();
      await expect(search).toHaveValue("Paper");
      await expect(home.getByTestId("home-app")).toHaveCount(0);
      await expect(home.locator(".av-search-empty")).toBeVisible();
      expect(writes).toEqual([]);
    });

    test("a direct app section overlaps its code with access checks and shows one loading indicator", async ({ page }) => {
      const gate = heldResponse();
      const contextPath = "/api/v1/capsules/cap_repository_office";
      const writes: string[] = [];
      const sections: string[] = [];
      const historyReads: string[] = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && path.startsWith("/api/")) writes.push(request.method());
        if (path === contextPath + "/runs") historyReads.push(path);
        if (/^\/assets\/App\w+Section-[\w-]+\.js$/u.test(path)) sections.push(path.split("-")[0]!);
      });
      let contextPending = false;
      await page.route(url => url.pathname === contextPath, async route => {
        contextPending = true;
        await gate.ready;
        await route.fulfill({ status: 403, json: { error: "forbidden" } });
      });
      const projection = page.waitForResponse(response =>
        new URL(response.url()).pathname === contextPath + "/app" && response.ok());
      try {
        await page.goto("/apps/cap_repository_office#history", { waitUntil: "domcontentloaded" });
        await projection;
        await expect.poll(() => contextPending).toBe(true);
        await expect.poll(() => sections).toEqual(["/assets/AppHistorySection"]);
        const spinner = page.getByRole("main").locator(".tg-spinner");
        await expect(spinner.locator("svg")).toBeVisible();
        await expect(spinner).toHaveCSS("border-top-width", "0px");
        if (await page.evaluate(() => innerWidth >= 641 && !matchMedia("(pointer: coarse)").matches &&
          CSS.supports("scrollbar-gutter", "stable"))) {
          await expect(page.locator("html")).toHaveCSS("scrollbar-gutter", "stable");
        }
        await expect(page.getByTestId("app-management")).toHaveCount(0);
        await expect(page.getByTestId("app-history")).toHaveCount(0);
        expect(historyReads).toEqual([]);
      } finally {
        gate.release();
      }
      const back = page.getByTestId("app-home-back");
      await expect(back).toBeVisible();
      await expect(page.getByTestId("app-page")).toHaveCount(0);
      await back.click();
      await expect(page.getByTestId("home-apps")).toBeVisible();
      expect(historyReads).toEqual([]);
      expect(writes).toEqual([]);
    });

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

    for (const scenario of ["layout", "search", "composition", "store"] as const) {
      test(`Home while the first app list is pending retains ${scenario}`, async ({ page }) => {
        const held = heldResponse();
        const queries: string[] = [];
        const writes: string[] = [];
        const names = ["コミュニティ", "仕事のメモ", "ゆるみーと", "会議", "旅行", "写真"];
        await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
        await page.setViewportSize({ width: 320, height: 740 });
        page.on("request", (request) => {
          if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) {
            writes.push(request.method());
          }
        });
        await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", async (route) => {
          const q = new URL(route.request().url()).searchParams.get("q") ?? "";
          queries.push(q);
          if (queries.length === 1) await held.ready;
          const items = q || scenario === "layout" ? names.filter(name => name.includes(q)) : [];
          await route.fulfill({ json: {
            projection: "home", apps: items.map((name, i) => app(`cap_early_${i}`, name)),
            ...(q ? { appliedQuery: q } : {}),
          } }).catch(() => {});
        });
        const home = page.getByTestId("home-apps");
        const search = home.getByRole("searchbox");
        const add = home.getByRole("link", { name: "アプリを探す", exact: true });
        const placeholders = home.locator(".av-tile-skel");
        const positions = (selector: string) => home.locator(selector).evaluateAll(nodes => nodes.map(node => {
          const rect = node.getBoundingClientRect();
          return [rect.x, rect.y, rect.width, rect.height].map(Math.round);
        }));
        try {
          await page.goto("/", { waitUntil: "domcontentloaded" });
          await expect.poll(() => queries).toEqual([""]);
          await expect(search).toBeEditable();
          await expect(add).toHaveAttribute("href", "/new");
          await expect(home.getByTestId("home-manage-toggle")).not.toBeVisible();
          await expect(placeholders).toHaveCount(6);
          await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
          const start = await page.evaluate(() => performance.timeOrigin);
          if (scenario === "layout") {
            const pending = await positions(".av-tile-skel");
            const searchBox = await search.boundingBox();
            const addBox = await add.boundingBox();
            held.release();
            await expect(home.getByTestId("home-app")).toHaveCount(6);
            await expect.poll(() => positions(".av-tile-icon")).toEqual(pending);
            expect(await search.boundingBox()).toEqual(searchBox);
            expect(await add.boundingBox()).toEqual(addBox);
            await expect(home.getByTestId("home-manage-toggle")).toBeEnabled();
            const glyphs = await home.locator(".av-tile-mono").all();
            expect(glyphs).toHaveLength(6);
            for (const glyph of glyphs) expect(await glyph.evaluate(initialsFit)).toBe(true);
          } else if (scenario === "store") {
            const box = (await add.boundingBox())!;
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.down();
            held.release();
            await expect(home.locator(".av-start")).toBeVisible();
            expect(await add.boundingBox()).toEqual(box);
            await page.mouse.up();
            await expect(page).toHaveURL(/\/new$/u);
          } else {
            if (scenario === "composition") {
              await search.focus();
              await search.evaluate((field: HTMLInputElement) => {
                field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
                field.value = "しご";
                field.dispatchEvent(new InputEvent("input", { bubbles: true, data: "しご", isComposing: true }));
              });
              held.release();
              await expect(home.locator(".av-start")).toBeVisible();
              await expect(search).toHaveValue("しご");
              await expect(search).toBeFocused();
              await expect(home.locator("h1")).toHaveCount(1);
              await expect(add).toHaveCount(1);
              expect(queries).toEqual([""]);
              await search.evaluate((field: HTMLInputElement) => {
                field.value = "仕事";
                field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "仕事" }));
              });
            } else {
              await search.fill("仕事");
            }
            await expect(home.getByTestId("home-app")).toContainText("仕事のメモ");
            held.release();
            await expect(search).toHaveValue("仕事");
            await expect(search).toBeFocused();
            expect(queries).toEqual(["", "仕事"]);
          }
          expect(await page.evaluate(() => performance.timeOrigin)).toBe(start);
          expect(writes).toEqual([]);
        } finally {
          held.release();
        }
      });
    }

    test("two full-width initials fit the same app in management and the Store at 200% text", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 740 });
      await page.addInitScript(() => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("tcs.stores", JSON.stringify([location.origin]));
      });
      const displayName = { ja: "コミュニティ", en: "Community" };
      await page.route("**/api/v1/capsules/cap_repository_office/app", async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        await route.fulfill({ response, json: { app: { ...data.app, displayName, iconUrl: undefined, screens: [] } } });
      });
      await page.route(url => url.pathname.startsWith("/tcs/"), (route) => {
        if (route.request().method() === "POST") return route.fulfill({ status: 204 });
        return route.fulfill({ json: { items: [{
          id: "example/notes", name: displayName, suggestedName: "notes",
          description: { ja: "説明", en: "Notes" }, source: { git: "https://github.com/example/notes.git", path: "." },
          createdAt: "2026-11-21T00:00:00Z", updatedAt: "2026-11-21T00:00:00Z",
        }] } });
      });
      for (const [path, selector] of [
        ["/apps/cap_repository_office", ".ap-icon > span"],
        ["/new", '[data-tcs-listing-id="example/notes"] .tcs-app-mono'],
      ] as const) {
        await page.goto(path, { waitUntil: "domcontentloaded" });
        await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
        const label = page.locator(selector).first();
        await expect(label).toHaveText("コニ");
        expect(await label.evaluate(initialsFit)).toBe(true);
      }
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

    test("an empty Home ignores an install pointer and keeps Store available", async ({ page }) => {
      const attemptId = "gip_0000000000000000";
      const writes: string[] = [];
      let statusReads = 0;
      await page.clock.install();
      await page.setViewportSize({ width: 320, height: 568 });
      await page.addInitScript((key) => {
        localStorage.setItem("tg_lang", "en");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: "gip_0000000000000000", at: Date.now() }]));
      }, activityKey());
      page.on("request", (request) => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.method());
      });
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        const projection = new URL(route.request().url()).searchParams.get("projection");
        const sharedRead = "x-takosumi-shared-auth-read";
        const headers = route.request().headers()[sharedRead] === "1" ? { [sharedRead]: "1" } : undefined;
        return route.fulfill({ headers, json: { ...(projection === "home" ? { projection: "home" } : {}), apps: [] } });
      });
      await page.route(url => url.pathname === `/api/v1/install-plans/${attemptId}`, route => {
        statusReads++;
        return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      await expect(home.getByRole("heading", { name: "No apps yet" })).toBeVisible();
      const browse = home.getByRole("link", { name: "Find apps", exact: true });
      await expect(browse).toHaveAttribute("href", "/new");
      await expect(home.getByTestId("home-install-activity")).toHaveCount(0);
      await expect(home.getByRole("alert")).toHaveCount(0);
      await page.clock.fastForward(2_000);
      expect(statusReads).toBe(0);
      expect(await home.evaluate(element => element.scrollWidth <= window.innerWidth)).toBe(true);
      expect(writes).toEqual([]);
      await browse.click();
      await expect(page).toHaveURL(/\/new$/u);
    });

    test("a stored install pointer cannot interrupt existing Home apps or search", async ({ page }) => {
      const attemptId = "gip_0000000000000000";
      let statusReads = 0;
      let appReads = 0;
      const writes: string[] = [];
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      await page.setViewportSize({ width: 320, height: 640 });
      await page.addInitScript((key) => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        localStorage.setItem(key, JSON.stringify([{ attemptId: "gip_0000000000000000", at: Date.now() }]));
      }, activityKey());
      page.on("request", (request) => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.method());
      });
      await page.route(url => url.pathname === "/api/v1/apps", route => {
        appReads++;
        const projection = new URL(route.request().url()).searchParams.get("projection");
        const sharedRead = "x-takosumi-shared-auth-read";
        const headers = route.request().headers()[sharedRead] === "1" ? { [sharedRead]: "1" } : undefined;
        const q = new URL(route.request().url()).searchParams.get("q");
        return route.fulfill({ json: {
          ...(projection === "home" ? { projection: "home" } : {}),
          ...(q ? { apps: [], appliedQuery: q } : { apps: [app("existing_home_app", "既存アプリ")] }),
        }, headers });
      });
      await page.route(url => url.pathname === `/api/v1/install-plans/${attemptId}`, route => {
        statusReads++;
        return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const home = page.getByTestId("home-apps");
      const existing = home.getByTestId("home-app");
      await expect(existing).toContainText("既存アプリ");
      await expect(existing.getByRole("link")).toHaveAttribute("href", "/apps/existing_home_app");
      await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      const originalTop = await existing.evaluate(tile => tile.getBoundingClientRect().top);
      const readsBeforePointerNotice = appReads;
      await page.evaluate(key => window.dispatchEvent(new StorageEvent("storage", { key })), activityKey());
      await page.clock.fastForward(2_000);
      expect(statusReads).toBe(0);
      expect(appReads).toBe(readsBeforePointerNotice);
      await expect(home.getByTestId("home-install-activity")).toHaveCount(0);
      await expect(home.getByRole("alert")).toHaveCount(0);
      expect(await existing.evaluate(tile => tile.getBoundingClientRect().top)).toBe(originalTop);
      const query = page.waitForResponse(r => new URL(r.url()).searchParams.get("q") === "pending");
      await home.getByRole("searchbox").fill("pending");
      await page.clock.fastForward(250);
      await query;
      await expect(home.getByTestId("home-app")).toHaveCount(0);
      await expect(home.locator(".av-search-empty")).toBeVisible();
      await expect(home.getByRole("alert")).toHaveCount(0);
      await home.getByRole("button", { name: "すべてのアプリを表示" }).click();
      await expect(existing).toContainText("既存アプリ");
      expect(statusReads).toBe(0);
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

      test("the app Home link returns to the selected search result without moving the icons", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
        const id = "cap_repository_office";
        const writes: string[] = [];
        const documents: string[] = [];
        page.on("request", request => {
          if (request.isNavigationRequest()) documents.push(new URL(request.url()).pathname);
          if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.method());
        });
        await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", route => {
          const q = new URL(route.request().url()).searchParams.get("q");
          return route.fulfill({ json: {
            projection: "home", apps: [app(id, "Bluefin Office"), ...(!q ? [app("example", "Weather")] : [])],
            ...(q ? { appliedQuery: q } : {}),
          } });
        });
        await page.goto("/", { waitUntil: "domcontentloaded" });
        const search = page.locator('input[name="homeSearch"]');
        await search.fill("Bluefin");
        await expect(page.getByTestId("home-app")).toHaveCount(1);
        const tile = page.locator('[data-capsule-id="cap_repository_office"] .av-tile');
        const face = tile.locator(".av-tile-face");
        const toggle = page.getByTestId("home-manage-toggle");
        for (const width of [320, 375]) {
          await page.setViewportSize({ width, height: 812 });
          await expect(face).toBeVisible();
          const geometry = await face.boundingBox();
          expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollbarGutter)).not.toBe("stable");
          await toggle.tap();
          await expect(tile.locator(".av-tile-manage-badge")).toBeVisible();
          expect(await face.boundingBox()).toEqual(geometry);
          if (width === 320) {
            await toggle.tap();
            await expect(toggle).toHaveAttribute("aria-pressed", "false");
          }
        }
        await tile.tap();
        await page.locator('[data-app-section-link="settings"]').tap();
        await page.getByTestId("app-section-back").tap();
        await page.getByTestId("app-home-back").tap();
        await expect(search).toHaveValue("Bluefin");
        await expect(toggle).toHaveAttribute("aria-pressed", "false");
        await expect(tile).toBeFocused();
        await expect(tile).toBeInViewport({ ratio: 1 });
        await expect(page.getByTestId("home-app")).toHaveCount(1);
        expect(await page.evaluate(() => JSON.stringify([location.href, history.state, sessionStorage, localStorage])))
          .not.toContain("Bluefin");
        expect(documents).toEqual(["/"]);
        expect(writes).toEqual([]);
      });

      test("the launcher follows a new viewport width before a delayed animation frame", async ({ page }) => {
        await page.clock.install();
        const apps = Array.from({ length: 50 }, (_, i) => app("cap_width_" + i, "Test " + i));
        const writes: string[] = [];
        page.on("request", request => {
          if (request.method() !== "GET") writes.push(new URL(request.url()).pathname);
        });
        await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home",
          route => route.fulfill({ json: { projection: "home", apps } }));
        const grid = await openHome(page);
        const items = grid.getByTestId("home-app");
        const columns = () => items.evaluateAll(nodes =>
          new Set(nodes.map(node => Math.round(node.getBoundingClientRect().left))).size);
        await expect.poll(columns).toBe(3);
        const tile = items.nth(1).locator(".av-tile");
        await tile.focus();
        const selected = await items.nth(1).getAttribute("data-capsule-id");
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000));
        try {
          await page.setViewportSize({ width: 320, height: 844 });
          await expect.poll(columns).toBe(1);
          expect(await items.count()).toBeLessThan(apps.length);
          await expect(tile).toBeFocused();
          expect(await items.nth(1).getAttribute("data-capsule-id")).toBe(selected);
          await page.setViewportSize({ width: 1440, height: 900 });
          await expect.poll(columns).toBe(3);
        } finally {
          await page.clock.resume();
        }
        await expect(tile).toBeFocused();
        expect(writes).toEqual([]);
      });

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
            return Math.abs(el.clientHeight - 2 * row) < 1 && el.scrollHeight <= el.clientHeight + 1 &&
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
          return rects.length === 2 && rects.every(r => r.left >= 0 && r.right <= innerWidth) && rects[0]!.bottom <= rects[1]!.top;
        })).toBe(true);
        const menu = grid.locator('[data-capsule-id="cap_repository_office"]').getByTestId("home-app-menu-btn");
        await expect(menu).toBeVisible();
        const appBounds = (await tile.boundingBox())!;
        const menuBounds = (await menu.boundingBox())!;
        expect(menuBounds.width).toBeGreaterThanOrEqual(44);
        expect(menuBounds.height).toBeGreaterThanOrEqual(44);
        expect(appBounds.x + appBounds.width).toBeLessThanOrEqual(menuBounds.x + 1);
        await menu.tap();
        await expect(grid.getByRole("menu")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(grid.getByRole("menu")).toHaveCount(0);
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

      for (const returnVia of ["app Home link", "browser Back"] as const) {
        for (const changeSearch of [false, true]) test(
          changeSearch ? `a new Home search cancels old page restoration via ${returnVia}`
            : `searched second-page management return via ${returnVia} keeps its selection`,
          async ({ page }) => {
            const targetId = "cap_repository_office";
            const rows = Array.from({ length: 100 }, (_, i) =>
              app(i === 99 ? targetId : "entry_" + i, "App " + String(i).padStart(3, "0")));
            const reads: string[] = [];
            const writes: string[] = [];
            const restoreEntered = Promise.withResolvers<void>();
            const restoreGate = heldResponse();
            const restoreFinished = Promise.withResolvers<void>();
            page.on("request", request => {
              if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.method());
            });
            await page.route(url => url.pathname === "/api/v1/apps" && url.searchParams.get("projection") === "home", async route => {
              const params = new URL(route.request().url()).searchParams;
              const q = params.get("q") ?? "";
              const cursor = params.get("cursor");
              if (q) reads.push(q + ":" + (cursor ?? "first"));
              if (q === "weather") return route.fulfill({ json: {
                projection: "home", apps: [app("weather_app", "Weather app")], appliedQuery: q,
              } });
              const returning = q === "app" && reads.length >= 3;
              const held = changeSearch && returning && !cursor;
              if (held) {
                restoreEntered.resolve();
                await restoreGate.ready;
              }
              await route.fulfill({ json: {
                projection: "home", apps: cursor ? rows.slice(50) : rows.slice(0, 50),
                ...(!cursor ? { nextCursor: returning ? "fresh" : "next" } : {}),
                ...(q ? { appliedQuery: q } : {}),
              } });
              if (held) restoreFinished.resolve();
            });
            try {
              await page.setViewportSize({ width: 1440, height: 900 });
              await page.goto("/", { waitUntil: "domcontentloaded" });
              const grid = page.getByTestId("home-apps");
              const search = page.getByRole("searchbox", { name: "Search your apps" });
              await search.fill("App");
              const tile = grid.locator('[data-capsule-id="cap_repository_office"] .av-tile');
              // A response can arrive before the virtual grid has measured the
              // first page. Scroll the rendered list until the tile is mounted.
              await expect.poll(async () => {
                await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
                return tile.count();
              }).toBe(1);
              await expect.poll(() => reads).toEqual(["app:first", "app:next"]);
              await tile.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
              const top = await tile.evaluate(el => el.getBoundingClientRect().top);
              await tile.click();
              await expect(page.getByTestId("app-management")).toBeVisible();
              if (returnVia === "app Home link") await page.getByTestId("app-home-back").click();
              else await page.goBack();
              if (changeSearch) {
                await restoreEntered.promise;
                await search.fill("Weather");
                await expect(grid.locator('[data-capsule-id="weather_app"] .av-tile')).toBeVisible();
                restoreGate.release();
                await restoreFinished.promise;
                await expect(search).toHaveValue("Weather");
                await expect(tile).toHaveCount(0);
              } else {
                await expect(tile).toBeFocused();
                await expect(tile).toBeInViewport({ ratio: 1 });
                expect(Math.abs(await tile.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThan(2);
              }
              expect(reads).toEqual(["app:first", "app:next", "app:first", changeSearch ? "weather:first" : "app:fresh"]);
              expect(writes).toEqual([]);
            } finally {
              restoreGate.release();
            }
          },
        );
      }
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
        error: expect.stringContaining("読み込めませんでした。時間をおいて再試行してください。"),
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
