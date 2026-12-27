import { expect, type Page, test } from "@playwright/test";
import {
  createTakosumiProductCapabilities,
  createTakosumiWellKnownDocument,
  TAKOSUMI_SHARED_DASHBOARD_SESSION_CAPABILITY,
  TAKOSUMI_SHARED_DASHBOARD_SESSION_PATH,
  TAKOSUMI_SHARED_DASHBOARD_SESSION_PROOF_HEADER,
} from "takosumi-contract";
import type { DashboardE2EMode } from "./traffic-policy.ts";

async function returnToRunTab(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const state of ["hidden", "visible"] as const) {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });
}

export function registerRunDetailCases(mode: DashboardE2EMode) {
  test.describe("App-owned Run details", () => {
    test.skip(mode !== "portable", "isolated app Run fixture only");

    for (const [language, handoff] of [["ja", false], ["en", false], ["ja", true], ["en", true]] as const) {
      test(`a blocked Plan shows localized cost reasons and clears them when access ends (${language})${handoff ? " with an app handoff" : ""}`, async ({ page }) => {
        await page.addInitScript((value) => localStorage.setItem("tg_lang", value), language);
        const id = "run_blocked_cost";
        const capsuleId = "cap_repository_office";
        const runPath = `/api/v1/runs/${id}`;
        const writes: string[] = [];
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (request.method() !== "GET" && path.startsWith("/api/v1/")) writes.push(path);
        });
        let denied = false;
        const run = {
          id, capsuleId, workspaceId: "ws_alpha", type: "plan", status: "succeeded",
          policyStatus: "pass", summary: { add: 1, change: 0, destroy: 0 },
          planDigest: `sha256:${"a".repeat(64)}`, baseStateGeneration: 0,
          createdBy: "portable-e2e", createdAt: "2026-12-15T00:00:00.000Z",
        };
        await page.route(`**${runPath}`, (route) => route.fulfill(denied
          ? { status: 403, json: { error: "fixture_read_unavailable" } }
          : { json: { run } }));
        await page.route(`**${runPath}/logs`, (route) => route.fulfill({ json: { diagnostics: [], auditEvents: [] } }));
        await page.route((url) => url.pathname === `/api/v1/capsules/${capsuleId}/runs`, (route) =>
          route.fulfill({ json: { runs: [] } }));
        const reasons = [
          "monthly_spending_limit", "insufficient_funds", "payment_delinquent",
          "payment_required", "wallet_unavailable", "wallet_renewal_required",
        ];
        await page.route(`**${runPath}/cost`, (route) => route.fulfill({ json: { cost: {
          runId: id, billingMode: "showback", ratingStatus: "unrated", estimatedUsdMicros: 0, blocked: true, reasons,
        } } }));
        const query = new URLSearchParams({
          product: "yurumeet", return_uri: "yurume://connect", handoff_nonce: "nonce_run_review_20261217",
        });
        await page.goto(`/runs/${id}${handoff ? "?" + query : ""}`);
        const ja = language === "ja";
        const message = ja ? "料金が発生する場合があります。" : "Charges may apply.";
        const list = page.locator(".wa-cost-reasons");
        await expect(page.getByText(message, { exact: false })).toBeVisible();
        await expect(list.getByRole("listitem")).toHaveCount(6);
        const text = ja
          ? ["残り上限", "残高が不足", "未払い", "お支払いが必要", "一時的に利用できません", "請求期間の更新"]
          : ["remaining monthly spending limit", "available balance", "remains unpaid", "Payment is required", "temporarily unavailable", "period must be renewed"];
        for (const phrase of text) await expect(list).toContainText(phrase);
        for (const reason of reasons) await expect(list).not.toContainText(reason);
        await expect(page.getByRole("button", { name: ja ? "適用できません" : "Can't apply", exact: true })).toBeDisabled();
        await expect(page.locator(".wa-cost-line")).not.toContainText("$0.00");
        const billing = page.locator(".wa-cost").getByRole("link");
        await expect(billing).toHaveAttribute("href", "/account/billing");
        const reload = page.getByRole("button", { name: ja ? "料金を読み込み直す" : "Reload costs", exact: true });
        if (handoff) {
          await expect(billing).toHaveAttribute("target", "_blank");
          await expect(billing).toHaveAttribute("rel", "noopener noreferrer");
          await expect(billing).toHaveAccessibleDescription(ja ? /別のタブで開きます/u : /This link opens a new tab/u);
          await page.route(`**${runPath}/cost`, (route) =>
            route.fulfill({ status: 503, json: { error: "fixture_unavailable" } }), { times: 1 });
          await reload.click();
          await expect(list).toHaveCount(0);
          await expect(page.getByRole("button", { name: ja ? "適用できません" : "Can't apply", exact: true })).toBeDisabled();
          await reload.click();
          await expect(list.getByRole("listitem")).toHaveCount(6);
        } else {
          await expect(billing).not.toHaveAttribute("target", "_blank");
          await expect(reload).toHaveCount(0);
        }
        denied = true;
        await returnToRunTab(page);
        await expect(page.getByRole("heading", { name: ja ? "この実行を閲覧する権限がありません" : "You don't have access to this run" })).toBeVisible();
        await expect(list).toHaveCount(0);
        await expect(page.getByText(message, { exact: false })).toHaveCount(0);
        expect(writes).toEqual([]);
      });
    }

    test("a running Plan distinguishes pending counts from recorded zero", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const id = "run_plan_pending_counts";
      const runPath = `/api/v1/runs/${id}`;
      const run = {
        id, capsuleId: "cap_repository_office", workspaceId: "ws_alpha", type: "plan",
        status: "running", createdBy: "portable-e2e", createdAt: "2026-11-30T00:00:00.000Z",
      };
      let recorded = false;
      let readStatus = 200;
      const writes: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && path.startsWith("/api/v1/")) writes.push(path);
      });
      await page.route(`**${runPath}`, (route) => {
        if (readStatus !== 200) {
          return route.fulfill({ status: readStatus, json: { error: "fixture_read_unavailable" } });
        }
        return route.fulfill({
          json: { run: recorded ? { ...run, summary: { add: 0, change: 0, destroy: 0 } } : run },
        });
      });
      await page.route(`**${runPath}/logs`, (route) => route.fulfill({ json: { diagnostics: [], auditEvents: [] } }));
      await page.route(`**${runPath}/stream`, (route) => route.fulfill({ contentType: "text/event-stream", body: "" }));
      await page.goto(`/runs/${id}`);
      const counts = page.locator(".wa-change-stat strong");
      const pending = page.getByText("Waiting for change counts.", { exact: true });
      await expect(pending).toBeVisible();
      await expect(counts).toHaveCount(0);

      recorded = true;
      await returnToRunTab(page);
      await expect(counts).toHaveText(["0", "0", "0"]);
      await expect(pending).toHaveCount(0);
      readStatus = 503;
      await returnToRunTab(page);
      await expect(page.getByText(/showing the last loaded state/i)).toBeVisible();
      await expect(counts).toHaveText(["0", "0", "0"]);
      readStatus = 403;
      await returnToRunTab(page);
      await expect(page.getByRole("heading", { name: "You don't have access to this run" })).toBeVisible();
      await expect(counts).toHaveCount(0);
      expect(writes).toEqual([]);
    });

    for (const outcome of ["success", "refused", "interrupted"] as const) test(
      `app history restores a Run beyond 100 older rows with ${outcome} continuation`,
      async ({ page }) => {
        await page.addInitScript(() => {
          localStorage.setItem("tg_lang", "en");
          localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        });
        await page.setViewportSize({ width: 390, height: 844 });
        const capsuleId = "cap_repository_office";
        const capsulePath = `/api/v1/capsules/${capsuleId}`;
        const historyPath = `${capsulePath}/runs`;
        const targetId = "run_history_overflow_target";
        const createdAt = (offset: number) => new Date(Date.UTC(2026, 10, 30, 0, 0, -offset)).toISOString();
        const run = (id: string, at: string) => ({
          id, workspaceId: "ws_alpha", capsuleId, type: "apply", status: "succeeded",
          createdBy: "portable-e2e", createdAt: at,
        });
        const recent = Array.from({ length: 20 }, (_, index) =>
          run(`run_history_overflow_recent_${index}`, createdAt(index)));
        const olderPages = Array.from({ length: 6 }, (_, pageIndex) => Array.from({ length: 20 }, (_, rowIndex) =>
          run(pageIndex === 5 && rowIndex === 0 ? targetId : `run_history_overflow_${pageIndex}_${rowIndex}`,
            createdAt(30 + pageIndex * 20 + rowIndex))));
        const target = olderPages[5]![0]!;
        const cursors: (string | null)[] = [];
        const writes: string[] = [];
        let firstPages = 0;
        const replayStarted = Promise.withResolvers<void>();
        const releaseReplay = Promise.withResolvers<void>();
        page.on("request", (request) => {
          if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/v1/")) {
            writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
          }
        });
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          const path = url.pathname;
          if (path === `${capsulePath}/state-versions`) return route.fulfill({ json: { stateVersions: [] } });
          if (path === historyPath) {
            const cursor = url.searchParams.get("cursor");
            cursors.push(cursor);
            if (cursor === null) {
              firstPages++;
              return route.fulfill({ json: { runs: recent, nextCursor: "history-cursor-1" } });
            }
            const pageIndex = Number(cursor.replace("history-cursor-", "")) - 1;
            if (pageIndex === 5 && firstPages > 1 && outcome === "refused") {
              return route.fulfill({ status: 403, json: { error: "forbidden" } });
            }
            if (pageIndex === 5 && firstPages > 1 && outcome === "interrupted") {
              replayStarted.resolve();
              await releaseReplay.promise;
            }
            return route.fulfill({ json: {
              runs: olderPages[pageIndex] ?? [],
              ...(pageIndex + 1 < olderPages.length ? { nextCursor: `history-cursor-${pageIndex + 2}` } : {}),
            } }).catch(() => {});
          }
          if (path === `/api/v1/runs/${targetId}`) return route.fulfill({ json: { run: target } });
          if (path === `/api/v1/runs/${targetId}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (path === `/api/v1/runs/${targetId}/cost`) return route.fulfill({ json: { cost: {
            runId: targetId, billingMode: "disabled", ratingStatus: "not_applicable", estimatedUsdMicros: 0,
            blocked: false, reasons: [],
          } } });
          if (path === `/api/v1/runs/${targetId}/stream`) return route.fulfill({ contentType: "text/event-stream", body: "" });
          return route.fallback();
        });

        await page.goto(`/apps/${capsuleId}#history`, { waitUntil: "domcontentloaded" });
        const section = page.getByTestId("app-history");
        const rows = section.getByTestId("app-history-list").getByRole("listitem");
        await expect(rows).toHaveCount(20);
        for (let pageIndex = 0; pageIndex < olderPages.length; pageIndex += 1) {
          await section.getByRole("button", { name: "Show more", exact: true }).click();
          await expect(rows).toHaveCount(20 * (pageIndex + 2));
        }
        const targetLink = section.locator(`a[href="/runs/${targetId}?from=app-history"]`);
        await targetLink.scrollIntoViewIfNeeded();
        const targetTop = await targetLink.evaluate((link) => link.getBoundingClientRect().top);
        await targetLink.locator("strong").click();
        await expect(page).toHaveURL(new RegExp(`/runs/${targetId}\\?from=app-history$`, "u"));
        const backToHistory = page.getByRole("link", { name: "Back to app history", exact: true });
        await expect(backToHistory).toBeVisible();
        await backToHistory.click();
        await expect(page).toHaveURL(new RegExp(`/apps/${capsuleId}#history$`, "u"));

        if (outcome === "success") {
          await expect(targetLink).toBeFocused();
          await expect(rows).toHaveCount(140);
          await expect.poll(() => targetLink.evaluate((link, before) =>
            Math.abs(link.getBoundingClientRect().top - before), targetTop)).toBeLessThanOrEqual(2);
          expect(cursors).toEqual([
            null, "history-cursor-1", "history-cursor-2", "history-cursor-3", "history-cursor-4", "history-cursor-5",
            "history-cursor-6", null, "history-cursor-6",
          ]);
        } else if (outcome === "refused") {
          await expect(section.getByRole("alert")).toHaveText("Couldn't load the history.");
          await expect(rows).toHaveCount(0);
        } else {
          await replayStarted.promise;
          await page.getByTestId("app-section-back").click();
          await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "overview");
          releaseReplay.resolve();
          await expect(page.getByTestId("app-history")).toBeHidden();
        }
        expect(writes).toEqual([]);
      },
    );

    test("group member wording and exact return survive navigation, then a denied refresh retires the group", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const groupId = "rg_member_return_fixture";
      const capsuleId = "cap_group_return_fixture";
      const createdAt = "2026-11-30T00:00:00.000Z";
      const plan = {
        id: "plan_group_return_fixture", runGroupId: groupId, workspaceId: "ws_alpha", capsuleId,
        type: "plan", status: "succeeded", policyStatus: "pass", createdBy: "portable-e2e", createdAt,
      };
      const apply = {
        ...plan, id: "apply_group_return_fixture", type: "apply", planRunId: plan.id,
      };
      let groupStatus = 200;
      let holdGroupRead: Promise<void> | undefined;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/v1/")) {
          writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
        }
      });
      await page.route(`**/api/v1/run-groups/${groupId}`, async (route) => {
        await holdGroupRead;
        return route.fulfill(groupStatus === 200
          ? { json: { runGroup: { id: groupId, workspaceId: "ws_alpha", type: "workspace_update", status: "succeeded" }, runs: [plan, apply] } }
          : { status: groupStatus, json: { error: { code: groupStatus === 403 ? "app_access_denied" : "unavailable" } } });
      });
      await page.route("**/api/v1/workspaces/ws_alpha/capsules**", (route) => route.fulfill({ json: {
        capsules: [{ id: capsuleId, workspaceId: "ws_alpha", name: "Group app", status: "active" }],
      } }));
      await page.route(`**/api/v1/runs/${apply.id}`, (route) => route.fulfill({ json: { run: apply } }));
      await page.route(`**/api/v1/runs/${apply.id}/logs`, (route) => route.fulfill({ json: { diagnostics: [], auditEvents: [] } }));
      await page.route(`**/api/v1/capsules/${capsuleId}`, (route) => route.fulfill({ json: { capsule: {
        id: capsuleId, workspaceId: "ws_alpha", name: "Group app", slug: "group-app",
        installConfigId: "cfg_group_return_fixture", status: "active", environment: "production", currentStateGeneration: 1,
        createdAt, updatedAt: createdAt,
      } } }));

      await page.goto(`/run-groups/${groupId}`);
      const rows = page.locator(".wa-run-group-row");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0).locator(".wa-run-group-review")).toHaveText("Review change");
      await expect(rows.nth(1).locator(".wa-run-group-review")).toHaveText("View status");
      await rows.nth(1).locator(".wa-run-group-review").click();
      await expect(page).toHaveURL((url) => url.pathname === `/runs/${apply.id}` &&
        url.searchParams.get("from") === "run-group" && url.searchParams.get("group") === groupId);
      const back = page.getByRole("link", { name: "Back to app updates", exact: true });
      await expect(back).toHaveAttribute("href", `/run-groups/${groupId}`);
      await back.click();
      await expect(rows).toHaveCount(2);

      groupStatus = 403;
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(rows).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Group app" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
      // A definitive refusal retires this group and offers a fresh Home
      // navigation. The previous group cannot retry in place.
      await expect(page.getByRole("heading", { name: "You don't have access to this run", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
      const freshHome = page.locator('a[rel~="external"][href="/"]').filter({ hasText: "Back to Home" });
      await expect(freshHome).toBeVisible();

      // Opening the same route afresh permits one new access check.
      // No member or link reappears while that check is outstanding.
      await page.reload();
      await expect(page.getByRole("heading", { name: "You don't have access to this run", exact: true })).toBeVisible();
      const retryInitial = page.getByRole("button", { name: "Retry", exact: true });
      await expect(retryInitial).toBeVisible();
      await expect(rows).toHaveCount(0);
      const initialRead = Promise.withResolvers<void>();
      holdGroupRead = initialRead.promise;
      groupStatus = 200;
      try {
        await retryInitial.click();
        await expect(rows).toHaveCount(0);
        await expect(page.getByRole("link", { name: "Group app" })).toHaveCount(0);
      } finally {
        initialRead.resolve();
      }
      await expect(rows).toHaveCount(2);
      holdGroupRead = undefined;
      groupStatus = 503;
      await page.reload();
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
      await expect(rows).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Group app" })).toHaveCount(0);
      let releaseRead!: () => void;
      holdGroupRead = new Promise<void>((resolve) => { releaseRead = resolve; });
      groupStatus = 200;
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(rows).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Group app" })).toHaveCount(0);
      releaseRead();
      await expect(rows).toHaveCount(2);
      expect(writes).toEqual([]);
    });

    for (const projection of ["healthy", "unavailable", "held", "denied", "maintenance"] as const) {
      test(`completed Run to Home refreshes the session (notification projection: ${projection})`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const start = Date.parse("2026-11-30T00:00:00Z");
        await page.clock.setFixedTime(start);
        const now = new Date(start).toISOString();
        const id = "apply_home_session_fixture";
        const capsuleId = "cap_home_session_fixture";
        const runPath = `/api/v1/runs/${id}`;
        const extensions = [TAKOSUMI_SHARED_DASHBOARD_SESSION_CAPABILITY];
        const session = { subject: "portable-e2e" };
        const sessionArrived = Promise.withResolvers<void>();
        const feedArrived = Promise.withResolvers<void>();
        const releaseFeed = Promise.withResolvers<void>();
        const initialReads: string[] = [];
        const reads: string[] = [];
        const writes: string[] = [];
        let returning = false;
        await page.route(url => url.pathname === "/.well-known/takosumi", route => route.fulfill({
          json: createTakosumiWellKnownDocument({ extensions, origin: new URL(route.request().url()).origin }),
        }));
        await page.route(`**${TAKOSUMI_SHARED_DASHBOARD_SESSION_PATH}`, route => {
          (returning ? reads : initialReads).push("session");
          if (returning) sessionArrived.resolve();
          const headers = { [TAKOSUMI_SHARED_DASHBOARD_SESSION_PROOF_HEADER]: "1" };
          if (returning && projection === "denied") {
            return route.fulfill({ status: 401, headers, json: { error: "unauthorized" } });
          }
          if (returning && projection === "maintenance") {
            return route.fulfill({ status: 503, headers, json: { error: "schema_maintenance" } });
          }
          return route.fulfill({ headers, json: { session } });
        });
        await page.route("**/auth/oidc/session", route => route.fulfill({ json: { authenticated: true } }));
        await page.route("**/api/v1/**", async route => {
          const request = route.request();
          const url = new URL(request.url());
          const headers = { "x-takosumi-shared-auth-read": "1" };
          if (request.method() !== "GET") writes.push(url.pathname);
          if (url.pathname === "/api/v1/dashboard/bootstrap") {
            const withNotifications = url.searchParams.get("includeNotifications") === "true";
            (returning ? reads : initialReads).push(withNotifications ? "notifications" : "session");
            if (withNotifications) {
              feedArrived.resolve();
              if (projection === "held") await releaseFeed.promise;
              if (projection === "unavailable") {
                return route.fulfill({ status: 503, headers, json: { error: "feed_unavailable" } });
              }
              return route.fulfill({ headers, json: { session, notifications: [{
                workspaceHandle: "fixture", event: {
                  id: "run_failure_fixture", workspaceId: "ws_alpha", action: "run.failed",
                  targetType: "run", targetId: id, metadata: { capsuleId }, createdAt: now,
                },
              }] } });
            }
            if (returning) {
              sessionArrived.resolve();
              if (projection === "denied") {
                return route.fulfill({ status: 401, headers, json: { error: "unauthorized" } });
              }
              if (projection === "maintenance") {
                return route.fulfill({ status: 503, headers, json: { error: "schema_maintenance" } });
              }
            }
            return route.fulfill({ headers, json: { session } });
          }
          const responses: Record<string, unknown> = {
            "/api/v1/apps": { apps: [] },
            "/api/v1/ownership-transfers": { ownershipTransfers: [] },
            "/api/v1/capabilities": createTakosumiProductCapabilities({ extensions, origin: url.origin }),
            [runPath]: { run: {
              id, capsuleId, workspaceId: "ws_alpha", type: "apply", status: "succeeded",
              baseStateGeneration: 0, createdBy: session.subject, createdAt: now,
            } },
            [`${runPath}/logs`]: { diagnostics: [], auditEvents: [] },
            [`/api/v1/capsules/${capsuleId}`]: { capsule: {
              id: capsuleId, workspaceId: "ws_alpha", slug: "session-fixture", name: "Session fixture",
              status: "active", currentStateGeneration: 1, createdAt: now, updatedAt: now,
            } },
          };
          if (url.pathname in responses) return route.fulfill({ headers, json: responses[url.pathname] });
          return route.fallback();
        });
        await page.goto(`/runs/${id}`, { waitUntil: "domcontentloaded" });
        await expect(page.getByRole("heading", { name: "Apply Succeeded", exact: true })).toBeVisible();
        expect(initialReads).toEqual(["session"]);
        await page.clock.setFixedTime(start + 31_000);
        returning = true;
        try {
          if (projection === "held") {
            await page.getByRole("button", { name: "User menu" }).click();
            await feedArrived.promise;
            await expect(page.getByRole("link", { name: "Notifications", exact: true })).toBeVisible();
            expect(reads).toEqual(["notifications"]);
          }
          await page.getByRole("link", { name: "Home", exact: true }).click();
          await sessionArrived.promise;
          if (projection === "denied") {
            await expect(page).toHaveURL(/\/sign-in(?:\?|$)/u);
          } else if (projection === "maintenance") {
            await expect(page.getByRole("heading", { name: "Dashboard is temporarily unavailable" })).toBeVisible();
          } else {
            await expect(page.getByTestId("home-apps")).toBeVisible();
          }
          expect(reads).toEqual(projection === "held" ? ["notifications", "session"] : ["session"]);

          if (projection === "healthy" || projection === "unavailable") {
            const feedResponse = page.waitForResponse((response) =>
              new URL(response.url()).pathname === "/api/v1/dashboard/bootstrap" &&
              new URL(response.url()).searchParams.get("includeNotifications") === "true"
            );
            const trigger = page.getByRole("button", { name: "User menu" });
            await trigger.click();
            await feedArrived.promise;
            expect((await feedResponse).status()).toBe(projection === "healthy" ? 200 : 503);
            const notifications = page.getByRole("link", {
              name: projection === "healthy" ? "Notifications (1 needing attention)" : "Notifications",
              exact: true,
            });
            await expect(notifications).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(trigger).toBeFocused();
            await trigger.click();
            await expect(notifications).toBeVisible();
            // A settled snapshot is reused; a failed read remains retryable.
            expect(reads).toEqual(projection === "healthy"
              ? ["session", "notifications"]
              : ["session", "notifications", "notifications"]);
            await expect(page.getByTestId("home-apps")).toBeVisible();
          }
          expect(writes).toEqual([]);
        } finally {
          releaseFeed.resolve();
        }
      });
    }

    const pendingHomeCases = [
      {
        operation: "retry", status: "failed", button: "Review changes again", pendingButton: "Review changes again",
        title: "a Run retry does not submit a Plan while primary Home navigation is pending",
      },
      {
        operation: "apply", status: "succeeded", button: "Allow and apply", pendingButton: "Applying…",
        title: "a Run apply does not send a write while primary Home navigation is pending",
      },
      {
        operation: "apply", status: "succeeded", button: "Allow and apply", pendingButton: "Applying…", sent: true,
        title: "an accepted Apply does not override pending Home navigation",
      },
      {
        operation: "approve", status: "waiting_approval", button: "Approve this change", pendingButton: "Approving…",
        title: "a Run approval does not send a write while primary Home navigation is pending",
      },
      {
        operation: "cancel", status: "queued", button: "Cancel this run", pendingButton: "Cancel this run",
        title: "a Run cancellation does not send a write while primary Home navigation is pending",
      },
      {
        operation: "abandon", status: "failed", button: "Start over with the latest source", pendingButton: "Start over with the latest source",
        title: "starting an install over does not abandon its draft while primary Home navigation is pending",
      },
      {
        operation: "abandon", status: "failed", button: "Start over with the latest source", pendingButton: "Start over with the latest source", sent: true,
        title: "an acknowledged install abandonment does not override pending Home navigation",
      },
    ] as const;
    for (const scenario of pendingHomeCases) {
      test(scenario.title, async ({ page }) => {
        const retry = scenario.operation === "retry";
        const holdWriteResponse = "sent" in scenario;
        const startOver = scenario.operation === "abandon";
        const approve = scenario.operation === "approve";
        const cancel = scenario.operation === "cancel";
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const runId = "plan_pending_home_action";
        const capsuleId = "cap_pending_home_retry";
        const workspaceId = "ws_alpha";
        const reportId = "compat_pending_home_retry";
        const capsulePath = `/api/v1/capsules/${capsuleId}`;
        const runPath = `/api/v1/runs/${runId}`;
        const writePath = retry || startOver ? `${capsulePath}/${retry ? "plan" : "abandon"}` : `${runPath}/${scenario.operation}`;
        const health = "/auth/oidc/session";
        const now = "2026-11-29T00:00:00Z";
        const sourceId = "src_pending_home";
        const configId = "cfg_pending_home_retry";
        const capability = { extensions: [TAKOSUMI_SHARED_DASHBOARD_SESSION_CAPABILITY] };
        const session = { subject: "portable-e2e" };
        const run = {
          id: runId, capsuleId, workspaceId, type: "plan", status: scenario.status, baseStateGeneration: 0,
          sourceSnapshotId: "snap_pending_home_retry", compatibilityReportId: reportId,
          createdBy: session.subject, createdAt: now,
          ...(scenario.status === "failed" ? { errorCode: "plan_failed" } : {
            policyStatus: "pass", summary: { add: 1, change: 0, destroy: 0 },
            planDigest: `sha256:${"a".repeat(64)}`,
          }),
        };
        const replacement = retry
          ? { ...run, id: "plan_new_review", status: "queued" }
          : approve || cancel ? { ...run, status: approve ? "succeeded" : "cancelled" }
            : { ...run, id: "apply_pending_home_action", type: "apply", status: "queued", planRunId: runId };
        const capsule = {
          id: capsuleId, workspaceId, name: "Pending Home retry fixture", slug: "pending-home-retry",
          installConfigId: configId, status: scenario.status === "failed" ? "error" : "active", environment: "integration",
          currentStateGeneration: 0, compatibilityReportId: reportId, createdAt: now, updatedAt: now,
          ...(startOver ? { sourceId } : {}),
        };
        const writePreflight = Promise.withResolvers<void>();
        const releaseWritePreflight = Promise.withResolvers<void>();
        const homeChunk = Promise.withResolvers<void>();
        const releaseHomeChunk = Promise.withResolvers<void>();
        const writeDispatched = Promise.withResolvers<"sent">();
        const releaseApplyResponse = Promise.withResolvers<void>();
        const writes: string[] = [];
        let actionClicked = false;
        let readyForWritePreflight = !retry;
        let heldPreflight = false;
        await page.route(url => url.pathname === "/.well-known/takosumi", (route) => route.fulfill({
          json: createTakosumiWellKnownDocument({ ...capability, origin: new URL(route.request().url()).origin }),
        }));
        await page.route(`**${TAKOSUMI_SHARED_DASHBOARD_SESSION_PATH}`, (route) => route.fulfill({
          headers: { [TAKOSUMI_SHARED_DASHBOARD_SESSION_PROOF_HEADER]: "1" },
          json: { session },
        }));
        await page.route(`**${health}`, async (route) => {
          if (holdWriteResponse || !actionClicked || !readyForWritePreflight || heldPreflight) {
            return route.fulfill({ json: { authenticated: true } });
          }
          heldPreflight = true;
          writePreflight.resolve();
          await releaseWritePreflight.promise;
          return route.fulfill({ headers: { "x-fixture-write-preflight": "1" }, json: { authenticated: true } });
        });
        await page.route("**/assets/AppListView-*.js", async (route) => {
          homeChunk.resolve();
          await releaseHomeChunk.promise;
          await route.fallback();
        });
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          const path = url.pathname;
          const marker = "x-takosumi-shared-auth-read";
          const headers: Record<string, string> = request.headers()[marker] === "1" ? { [marker]: "1" } : {};
          if (request.method() !== "GET") {
            writes.push(`${request.method()} ${path}`);
            if (request.method() === "POST" && path === writePath) {
              writeDispatched.resolve("sent");
              if (holdWriteResponse) await releaseApplyResponse.promise;
              if (startOver) return route.fulfill({
                status: 202, json: { abandoned: true, capsule: { ...capsule, status: "destroyed" } },
              });
              return route.fulfill({ status: approve || cancel ? 200 : 201, json: { run: replacement } });
            }
            return route.fulfill({ status: 405, json: { error: "method_not_allowed" } });
          }
          if (path === "/api/v1/capabilities") return route.fulfill({
            json: createTakosumiProductCapabilities({ ...capability, origin: url.origin }),
          });
          if (path === "/api/v1/dashboard/bootstrap") return route.fulfill({
            headers, json: { session, notifications: [], workspaces: [] },
          });
          if (path === "/api/v1/apps") return route.fulfill({ headers, json: { apps: [] } });
          if (path === "/api/v1/ownership-transfers") return route.fulfill({ headers, json: { ownershipTransfers: [] } });
          if (path === runPath) return route.fulfill({ headers, json: { run } });
          if (path === `${runPath}/stream`) return route.fulfill({ contentType: "text/event-stream", body: "" });
          if (path === `/api/v1/runs/${runId}/logs`) {
            return route.fulfill({ headers, json: { diagnostics: [], auditEvents: [] } });
          }
          if (path === `/api/v1/runs/${runId}/cost`) return route.fulfill({ headers, json: { cost: {
            runId, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [],
          } } });
          if (path === `${capsulePath}/runs`) return route.fulfill({ headers, json: { runs: [] } });
          if (startOver && path === `/api/v1/sources/${sourceId}`) return route.fulfill({ headers, json: { source: {
            id: sourceId, workspaceId, name: capsule.name, url: "https://github.com/example/restart-unapplied.git",
            defaultRef: "main", defaultPath: ".", status: "active", autoSync: false, createdAt: now, updatedAt: now,
          } } });
          if (startOver && path === `/api/v1/capsule-configs/${configId}`) {
            return route.fulfill({ headers, json: { installConfig: { id: configId, modulePath: "deploy/cloudflare" } } });
          }
          if (path === capsulePath) {
            if (actionClicked) readyForWritePreflight = true;
            return route.fulfill({ headers, json: { capsule } });
          }
          return route.fallback();
        });
        try {
          await page.goto(`/runs/${runId}`);
          const button = page.getByRole("button", { name: scenario.button, exact: true });
          const pendingButton = page.getByRole("button", { name: scenario.pendingButton, exact: true });
          await expect(button).toBeEnabled();
          await page.evaluate(() => { document.documentElement.dataset.runFixture = "original"; });
          if (cancel || startOver) {
            await button.click();
            const confirmation = page.getByRole("dialog").getByRole("button", {
              name: cancel ? "Cancel run" : scenario.button, exact: true,
            });
            await expect(confirmation).toBeEnabled();
            actionClicked = true;
            await confirmation.click();
          } else {
            actionClicked = true;
            await button.click();
          }
          await (holdWriteResponse ? writeDispatched.promise : writePreflight.promise);
          await expect(pendingButton).toBeDisabled();

          await page.locator(".sidebar-nav").getByRole("link", { name: "Home", exact: true }).click();
          await homeChunk.promise;
          await expect(page.locator("main#main.routing")).toBeAttached();
          await expect(pendingButton).toBeVisible();
          await expect(page.locator("html")).toHaveAttribute("data-run-fixture", "original");

          const expectedWrites = holdWriteResponse ? [`POST ${writePath}`] : [];
          if (holdWriteResponse) {
            releaseApplyResponse.resolve();
            if (startOver) {
              await expect(button).toBeEnabled();
            } else {
              await expect(page.locator(".av-run-summary")).toContainText("Applying started.");
              await expect(button).toHaveCount(0);
            }
          } else {
            const response = page.waitForResponse((reply) =>
              new URL(reply.url()).pathname === health && reply.headers()["x-fixture-write-preflight"] === "1");
            releaseWritePreflight.resolve();
            const settled = await response;
            expect(settled.status()).toBe(200);
            expect(await settled.finished()).toBeNull();
            const outcome = await Promise.race([writeDispatched.promise, expect(button).toBeEnabled().then(() => "retired")]);
            expect({ outcome, writes }).toEqual({ outcome: "retired", writes: [] });
          }

          releaseHomeChunk.resolve();
          await page.waitForURL((url) => url.pathname === "/");
          await expect(page.locator("main#main.routing")).toHaveCount(0);
          await expect(page.locator("html")).toHaveAttribute("data-run-fixture", "original");
          expect(writes).toEqual(expectedWrites);
        } finally {
          releaseApplyResponse.resolve();
          releaseWritePreflight.resolve();
          releaseHomeChunk.resolve();
        }
      });
    }

    for (const unavailable of [403, 404] as const) {
      test(`returning to a completed Run retires its view on HTTP ${unavailable}`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const id = "plan_run_readback_fixture";
        const capsuleId = "cap_run_readback_fixture";
        const appName = "Run access fixture";
        const runPath = `/api/v1/runs/${id}`;
        const createdAt = "2026-11-25T00:00:00Z";
        let readStatus: number = 200;
        let logs = 0;
        let streams = 0;
        const runReads: number[] = [];
        const writes: string[] = [];
        await page.route("**/api/v1/**", (route) => {
          const request = route.request();
          const { pathname } = new URL(request.url());
          if (request.method() !== "GET") writes.push(pathname);
          if (pathname === runPath) {
            runReads.push(readStatus);
            if (readStatus !== 200) return route.fulfill({
              status: readStatus,
              json: { error: readStatus === 403 ? "forbidden" : readStatus === 404 ? "not_found" : "unavailable" },
            });
            return route.fulfill({ json: { run: {
              id, capsuleId, workspaceId: "ws_alpha", type: "plan", status: "failed",
              createdBy: "portable-e2e", createdAt, errorCode: "plan_failed",
            } } });
          }
          if (pathname === `${runPath}/logs`) {
            logs += 1;
            return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          }
          if (pathname === `${runPath}/stream`) streams += 1;
          if (pathname === `/api/v1/capsules/${capsuleId}`) return route.fulfill({ json: { capsule: {
            id: capsuleId, workspaceId: "ws_alpha", name: appName, slug: "run-access-fixture",
            installConfigId: "cfg_run_readback", status: "active", environment: "production",
            currentStateGeneration: 1, currentStateVersionId: "sv_run_readback", createdAt, updatedAt: createdAt,
          } } });
          return route.fallback();
        });
        await page.goto(`/runs/${id}`);
        const app = page.getByText(appName, { exact: true });
        const backToApp = page.getByRole("link", { name: "Back to the app", exact: true });
        await expect(app).toBeVisible();
        await expect(backToApp).toBeVisible();
        await expect.poll(() => logs).toBe(1);

        readStatus = 503;
        await returnToRunTab(page);
        await expect(page.getByText(/showing the last loaded state/i)).toBeVisible();
        await expect(app).toBeVisible();

        // A read retry keeps the app and cannot submit a second Run.
        const retry = page.getByRole("alert").filter({ hasText: /showing the last loaded state/i })
          .getByRole("button", { name: "Retry", exact: true });
        readStatus = 200;
        await retry.click();
        await expect(page.getByText(/showing the last loaded state/i)).toHaveCount(0);
        await expect(app).toBeVisible();
        await expect.poll(() => runReads).toEqual([200, 503, 200]);

        readStatus = unavailable;
        await returnToRunTab(page);
        await expect(page.getByRole("heading", {
          name: unavailable === 403 ? "You don't have access to this run" : "This run was not found",
        })).toBeVisible();
        await expect(app).toHaveCount(0);
        await expect(backToApp).toHaveCount(0);
        const backToHome = page.getByRole("link", { name: "Back to Home", exact: true });
        await expect(backToHome).toHaveCount(1);
        expect(runReads).toEqual([200, 503, 200, unavailable]);
        await expect(retry).toHaveCount(0);
        expect({ logs, streams, writes }).toEqual({ logs: 1, streams: 0, writes: [] });

        if (unavailable === 403) {
          const homeDocument = page.waitForRequest(request =>
            request.isNavigationRequest() && request.resourceType() === "document" &&
            new URL(request.url()).pathname === "/");
          await backToHome.click();
          expect((await homeDocument).method()).toBe("GET");
          await page.waitForURL(url => url.pathname === "/", { waitUntil: "domcontentloaded" });
          expect(writes).toEqual([]);
        }
      });
    }

    for (const read of ["run", "logs", "cost", "capsule"] as const) {
      test(`a retired ${read} read cannot sign the visitor out of another Run`, async ({ page }) => {
        const first = "plan_retired_read";
        const next = "plan_replacement_read";
        const firstCapsule = "cap_run_read_scope";
        const replacementCapsule = read === "capsule" ? "cap_run_replacement_scope" : firstCapsule;
        const firstPath = `/api/v1/runs/${first}`;
        const heldPath = read === "capsule"
          ? `/api/v1/capsules/${firstCapsule}`
          : read === "run" ? firstPath : `${firstPath}/${read}`;
        const nextPath = `/api/v1/runs/${next}`;
        await page.addInitScript((path) => {
          localStorage.setItem("tg_lang", "en");
          const fetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const response = await fetch(...args);
            if (response.status === 401 && new URL(response.url).pathname === path) {
              // Hold the received response before the caller processes it.
              // Holding the network route instead can lose the response when
              // the departing view aborts its request.
              const signal = args[1]?.signal ?? (args[0] instanceof Request ? args[0].signal : undefined);
              const released = new Promise<void>((resolve) => {
                window.addEventListener("release-retired-run-response", () => resolve(), { once: true });
              });
              document.documentElement.dataset.retiredRunReadBuffered = "true";
              await released;
              document.documentElement.dataset.retiredRunReadAborted = String(signal?.aborted);
              requestAnimationFrame(() => requestAnimationFrame(() => {
                document.documentElement.dataset.retiredRunReadSettled = "true";
              }));
            }
            return response;
          };
        }, heldPath);
        const release = () => page.evaluate(() => { window.dispatchEvent(new Event("release-retired-run-response")); });
        let requested = false;
        const writes: string[] = [];
        await page.route("**/api/v1/**", async (route) => {
          const { pathname } = new URL(route.request().url());
          if (route.request().method() !== "GET") writes.push(pathname);
          if (pathname === heldPath) {
            requested = true;
            return route.fulfill({ status: 401, json: { error: "invalid_token" } });
          }
          if (pathname === firstPath || pathname === nextPath) {
            const awaitingDeployApproval = read === "cost" && pathname === firstPath;
            return route.fulfill({ json: { run: {
              id: pathname === firstPath ? first : next, capsuleId: pathname === firstPath ? firstCapsule : replacementCapsule,
              workspaceId: "ws_alpha",
              type: "plan",
              ...(awaitingDeployApproval
                ? { status: "succeeded", policyStatus: "pass" }
                : { status: "failed", errorCode: "plan_failed" }),
              createdBy: "portable-e2e",
              createdAt: "2026-11-25T00:00:00Z",
            } } });
          }
          if (read === "capsule" && pathname === `/api/v1/capsules/${replacementCapsule}`) {
            return route.fulfill({ json: { capsule: {
              id: replacementCapsule, workspaceId: "ws_alpha", name: "replacement-technical-name", slug: "replacement",
              displayName: { en: "Replacement Store app", ja: "新しい掲載アプリ" }, installConfigId: "cfg_replacement",
              environment: "production", status: "active", currentStateGeneration: 1,
              createdAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z",
            } } });
          }
          if (pathname.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
          if (pathname.endsWith("/logs")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          return route.fallback();
        });
        try {
          await page.goto(`/runs/${first}`);
          await expect.poll(() => requested).toBe(true);
          await page.waitForFunction(() => document.documentElement.dataset.retiredRunReadBuffered === "true");
          if (read === "logs") {
            await expect(page.getByRole("heading", { name: /^Review changes/ })).toBeVisible();
          }
          const replacement = page.waitForResponse((response) => new URL(response.url()).pathname === nextPath);
          await page.evaluate((id) => {
            history.pushState(history.state, "", `/runs/${id}`);
            window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
          }, next);
          expect((await replacement).status()).toBe(200);
          const settled = Promise.race([
            page.waitForRequest((request) => request.isNavigationRequest() && new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
            page.waitForFunction(() => document.documentElement.dataset.retiredRunReadSettled === "true").then(() => "stayed"),
          ]);
          await release();
          expect(await settled).toBe("stayed");
          await expect(page.locator("html")).toHaveAttribute("data-retired-run-read-aborted", "true");
          await expect(page).toHaveURL((url) => url.pathname === `/runs/${next}`);
          if (read === "capsule") {
            await expect(page.getByText("Replacement Store app", { exact: true })).toBeVisible();
          }
          expect(writes).toEqual([]);
        } finally {
          if (!page.isClosed()) await release();
        }
      });
    }

    for (const kind of ["version", "rollback", "initial"] as const) {
      test(kind === "version"
        ? "a failed version Run opens the app's version screen without starting a new Plan"
        : `a lost ${kind} retry response returns to the original review from Run details`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const capsuleId = "cap_revision_retry";
        const capsulePath = `/api/v1/capsules/${capsuleId}`;
        const stateVersionId = "state_rollback_target";
        const initial = kind === "initial";
        const compatibilityReportId = "caprep_initial_retry";
        const requestPath = kind === "rollback"
          ? `/api/v1/state-versions/${stateVersionId}/rollback-plan`
          : capsulePath + (initial ? "/retry-initial-plan" : "/revision-plans");
        const expectedRequest = initial ? { compatibilityReportId } : kind === "version" ? { ref: "v2.0.0" } : null;
        const original = {
          id: "plan_original_version_retry", capsuleId, workspaceId: "ws_alpha",
          type: "plan", status: "succeeded", origin: initial ? undefined :
            kind === "rollback" ? { kind: "rollback", stateVersionId } : { kind: "revision", ref: "v2.0.0" },
          baseStateGeneration: initial ? 0 : 1, createdBy: "portable-e2e", createdAt: "2026-11-18T00:00:00Z",
          ...(initial ? { compatibilityReportId, sourceSnapshotId: "snap_initial_retry" } : {}),
        };
        const failed = { ...original, id: "apply_failed_version_retry", type: "apply", status: "failed",
          origin: undefined, planRunId: original.id, errorCode: "apply_failed" };
        const review = { ...original, id: "plan_prepared_version_retry", policyStatus: "pass",
          planDigest: `sha256:${"a".repeat(64)}`, summary: { add: 0, change: 1, destroy: 0 } };
        const attempts: { key: string | undefined; request: unknown }[] = [];
        const writes: string[] = [];
        let originalReads = 0;
        let originalMatches = kind !== "rollback";
        await page.route("**/api/v1/**", (route) => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          if (request.method() !== "GET") writes.push(`${request.method()} ${path}`);
          if (path === requestPath && request.method() === "POST") {
            const key = request.headers()["idempotency-key"];
            attempts.push({ key, request: request.postDataJSON() });
            if (attempts.length === 1) return route.abort("failed");
            if (!key || key !== attempts[0]?.key) return route.fulfill({ status: 409, json: {
              error: { code: "failed_precondition", message: "Another version change is being prepared." },
            } });
            if (kind !== "version") return route.fulfill({ status: 201, json: { run: review } });
            return route.fulfill({ json: {
              revisionPlan: { id: "grp_original_version_retry", capsuleId, revision: { targetRef: "v2.0.0" },
                phase: "reviewable", generation: 1, planRunId: review.id },
              nextAction: "review_run", links: { self: "/api/v1/revision-plans/grp_original_version_retry" },
            } });
          }
          if (path === capsulePath) return route.fulfill({ json: { capsule: {
            id: capsuleId, workspaceId: "ws_alpha", name: "Revision retry fixture",
            slug: "revision-retry-fixture", installConfigId: "config_revision_retry",
            status: initial ? "error" : "active", environment: "production", currentStateGeneration: initial ? 0 : 1,
            ...(initial ? { compatibilityReportId } : { currentStateVersionId: "state_revision_retry" }),
            createdAt: failed.createdAt, updatedAt: failed.createdAt,
          } } });
          if (path === capsulePath + "/runs") return route.fulfill({ json: { runs: [] } });
          if (path === `/api/v1/runs/${original.id}`) {
            originalReads += 1;
            const run = originalMatches ? original : { ...original, capsuleId: "cap_other",
              origin: { kind: "rollback", stateVersionId: "state_other" } };
            return route.fulfill({ json: { run } });
          }
          const current = [failed, review].find(run => path === `/api/v1/runs/${run.id}` || path.startsWith(`/api/v1/runs/${run.id}/`));
          if (current && path.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
          if (current && path.endsWith("/logs")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (current && path.endsWith("/cost")) return route.fulfill({ json: { cost: {
            runId: current.id, billingMode: "disabled", ratingStatus: "not_applicable",
            estimatedUsdMicros: 0, blocked: false, reasons: [],
          } } });
          if (current) return route.fulfill({ json: { run: current } });
          return route.fallback();
        });
        await page.goto(`/runs/${failed.id}`);
        const retry = page.getByRole("button", { name: "Review changes again", exact: true });
        if (!originalMatches) {
          await retry.click();
          await expect.poll(() => originalReads).toBe(1);
          await expect(retry).toBeEnabled();
          expect(writes).toEqual([]);
          await expect(page.getByText("The source identity or exact version changed. Review the current app again.", { exact: true })).toBeVisible();
          originalMatches = true;
        }
        if (kind === "version") {
          await retry.click();
          await expect.poll(() => originalReads).toBeGreaterThanOrEqual(1);
          await expect(page).toHaveURL(new RegExp(`/apps/${capsuleId}#version$`));
          expect(attempts).toEqual([]);
          expect(writes).toEqual([]);
          return;
        }
        await retry.click();
        await expect.poll(() => attempts.length).toBe(1);
        await expect(retry).toBeEnabled();
        if (initial) {
          await page.reload();
          await expect(retry).toBeEnabled();
          expect(writes).toEqual([`POST ${requestPath}`]);
        }
        await retry.click();
        await expect(page).toHaveURL(new RegExp(`/runs/${review.id}$`));
        expect(attempts[0]?.key).toBeTruthy();
        expect(attempts).toEqual([
          { key: attempts[0]?.key, request: expectedRequest },
          { key: attempts[0]?.key, request: expectedRequest },
        ]);
        expect(writes).toEqual([`POST ${requestPath}`, `POST ${requestPath}`]);
      });
    }

    const startOverCases = {
      retire: "leaving a failed install Run retires its start-over confirmation",
      acknowledged: "an active start-over confirmation abandons only the reviewed unfinished install",
      stalledBody: "start over reads the original app when the abandonment success body stalls",
      wrongApp: "start over stays on the failed Run when abandonment readback identifies another workspace",
      missingAcknowledgement: "start over requires an explicit retry when no abandonment acknowledgement arrives",
    } as const;
    for (const [scenario, title] of Object.entries(startOverCases)) {
      test(title, async ({ page }) => {
        await page.addInitScript(() => {
          localStorage.setItem("tg_lang", "en");
          const send = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const response = await send(...args);
            if (response.headers.has("x-fixture-stalled-abandonment-body")) {
              Object.defineProperty(response, "json", {
                value: () => {
                  document.documentElement.dataset.abandonmentBodyStalled = "true";
                  return new Promise(() => {});
                },
              });
            }
            return response;
          };
        });
        const capsuleId = "cap_restart_unapplied";
        const sourceId = "src_restart_unapplied";
        const configId = "cfg_restart_unapplied";
        const git = "https://github.com/example/restart-unapplied.git";
        const createdAt = "2026-11-23T00:00:00Z";
        const abandonedPath = `/api/v1/capsules/${capsuleId}/abandon`;
        const failed = { id: "plan_restart_unapplied", capsuleId, workspaceId: "ws_alpha", type: "plan",
          status: "failed", baseStateGeneration: 0, createdBy: "portable-e2e", createdAt };
        const next = { ...failed, id: "plan_restart_replacement", capsuleId: "cap_restart_replacement", status: "succeeded" };
        const capsule = { id: capsuleId, workspaceId: failed.workspaceId, name: "Unfinished install", slug: "unfinished-install",
          environment: "production", installConfigId: configId, sourceId, status: "error", currentStateGeneration: 0,
          createdAt, updatedAt: createdAt };
        const stalledBody = scenario === "stalledBody" || scenario === "wrongApp";
        const writes: string[] = [];
        const readback: string[] = [];
        let closed = false;
        const acknowledgement = Promise.withResolvers<void>();
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          if (request.method() !== "GET") writes.push(`${request.method()} ${path}`);
          if (path === abandonedPath) {
            const projection = { ...capsule, status: "destroyed" };
            if (closed) return route.fulfill({ json: { alreadyDeleted: true, capsule: projection } });
            closed = true;
            if (scenario === "missingAcknowledgement") {
              await acknowledgement.promise;
              return route.abort("failed").catch(() => {});
            }
            return route.fulfill({ status: 202, json: { abandoned: true, capsule: projection },
              ...(stalledBody ? { headers: { "x-fixture-stalled-abandonment-body": "1" } } : {}) });
          }
          if (path === `/api/v1/capsules/${capsuleId}`) {
            if (closed) readback.push(path);
            return route.fulfill({ json: { capsule: closed ? {
              ...capsule, status: "destroyed",
              workspaceId: scenario === "wrongApp" ? "ws_other" : capsule.workspaceId,
            } : capsule } });
          }
          if (path === `/api/v1/capsules/${next.capsuleId}`) return route.fulfill({ json: { capsule: { ...capsule, id: next.capsuleId, name: "Replacement app" } } });
          if (path === `/api/v1/sources/${sourceId}`) {
            if (closed) return route.fulfill({ status: 404, json: { error: "not_found" } });
            return route.fulfill({ json: { source: {
              id: sourceId, workspaceId: failed.workspaceId, name: capsule.name, url: git, defaultRef: "main",
              defaultPath: ".", status: "active", autoSync: false, createdAt, updatedAt: createdAt,
            } } });
          }
          if (path === `/api/v1/capsule-configs/${configId}`) return route.fulfill({ json: { installConfig: { id: configId, modulePath: "deploy/cloudflare" } } });
          if (path.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
          if (path.endsWith("/logs")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (path.endsWith("/runs")) return route.fulfill({ json: { runs: [] } });
          const run = [failed, next].find(({ id }) => path === `/api/v1/runs/${id}`);
          if (run) return route.fulfill({ json: { run } });
          return route.fallback();
        });
        await page.goto(`/runs/${failed.id}`, { waitUntil: "domcontentloaded" });
        const caption = "Start over with the latest source";
        const startOver = page.getByRole("button", { name: caption, exact: true });
        await expect(startOver).toBeEnabled();
        await startOver.click();
        const dialog = page.getByRole("dialog", { name: `${caption}?`, exact: true });
        await expect(dialog).toContainText("Unfinished install");
        expect(writes).toEqual([]);

        if (scenario === "retire") {
          await page.evaluate((path) => {
            history.pushState(history.state, "", path);
            window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
          }, `/runs/${next.id}`);
          await expect(page).toHaveURL(new RegExp(`/runs/${next.id}$`, "u"));
          await expect(dialog).toHaveCount(0);
          expect(writes).toEqual([]);
        } else {
          const timed = stalledBody || scenario === "missingAcknowledgement";
          if (timed) await page.clock.install();
          await dialog.getByRole("button", { name: caption, exact: true }).click();
          if (timed) {
            try {
              await expect.poll(() => writes).toEqual([`POST ${abandonedPath}`]);
              if (stalledBody) {
                await expect(page.locator("html")).toHaveAttribute("data-abandonment-body-stalled", "true");
              }
              await page.clock.fastForward(30_001);
              if (scenario === "wrongApp") {
                await expect(startOver).toBeEnabled({ timeout: 2_000 });
                await expect(page).toHaveURL(new RegExp(`/runs/${failed.id}$`, "u"));
                expect(writes).toEqual([`POST ${abandonedPath}`]);
                expect(readback).toEqual([`/api/v1/capsules/${capsuleId}`]);
                return;
              }
              if (scenario === "missingAcknowledgement") {
                await expect(startOver).toBeEnabled({ timeout: 2_000 });
                await expect(page).toHaveURL(new RegExp(`/runs/${failed.id}$`, "u"));
                expect(readback).toEqual([]);
                expect(writes).toEqual([`POST ${abandonedPath}`]);
                await startOver.click();
                await dialog.getByRole("button", { name: caption, exact: true }).click();
              }
            } finally {
              acknowledgement.resolve();
            }
          }
          await expect(page).toHaveURL((url) => url.pathname === "/new" && url.searchParams.get("git") === git &&
            url.searchParams.get("path") === "deploy/cloudflare" && !url.searchParams.has("ref"), { timeout: timed ? 2_000 : 10_000 });
          expect(writes).toEqual(scenario === "missingAcknowledgement"
            ? [`POST ${abandonedPath}`, `POST ${abandonedPath}`]
            : [`POST ${abandonedPath}`]);
          if (scenario === "stalledBody") expect(readback).toEqual([`/api/v1/capsules/${capsuleId}`]);
        }
      });
    }

    test("an indeterminate Destroy Apply explains the unknown outcome without offering another review", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const capsuleId = "cap_unknown_destroy";
      const now = "2026-11-18T00:00:00Z";
      const base = {
        workspaceId: "ws_alpha", capsuleId, type: "destroy_apply", status: "failed",
        planRunId: "plan_unknown_destroy", createdBy: "portable-e2e", createdAt: now,
      } as const;
      const unknown = { ...base, id: "destroy_unknown_result", errorCode: "runner_mutation_indeterminate" };
      const known = { ...base, id: "destroy_known_failure", errorCode: "apply_failed" };
      const writes: string[] = [];
      const reads: string[] = [];
      await page.route("**/api/v1/**", (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET") {
          writes.push(`${request.method()} ${path}`);
          return route.fulfill({ status: 503, json: { error: "unexpected_mutation" } });
        }
        const current = [unknown, known].find((run) => path === `/api/v1/runs/${run.id}` || path.startsWith(`/api/v1/runs/${run.id}/`));
        if (current && path.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (current && path.endsWith("/logs")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        if (current && path.endsWith("/cost")) return route.fulfill({ json: { cost: {
          runId: current.id, billingMode: "disabled", ratingStatus: "not_applicable",
          estimatedUsdMicros: 0, blocked: false, reasons: [],
        } } });
        if (current) { reads.push(current.id); return route.fulfill({ json: { run: current } }); }
        if (path === `/api/v1/capsules/${capsuleId}`) return route.fulfill({ json: { capsule: {
          id: capsuleId, workspaceId: "ws_alpha", name: "Unknown Destroy app", environment: "production",
          status: "error", currentStateGeneration: 1, currentStateVersionId: "state_unknown_destroy",
          createdAt: now, updatedAt: now,
        } } });
        if (path === `/api/v1/capsules/${capsuleId}/runs`) return route.fulfill({ json: { runs: [] } });
        return route.fallback();
      });

      await page.goto(`/runs/${unknown.id}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator(".av-run-summary")).toContainText("The operation's outcome is unknown.");
      await expect(page.locator(".av-run-summary")).toContainText("Ask an operator to check it before running it again.");
      await expect(page.getByRole("button", { name: "Review changes again", exact: true })).toHaveCount(0);
      expect(reads).toContain(unknown.id);
      expect(writes).toEqual([]);

      // A terminal failure with a known outcome still offers ordinary review.
      await page.goto(`/runs/${known.id}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator(".av-run-summary")).toContainText("Some changes may already be in place. Check the logs and cloud resources before retrying.");
      await expect(page.getByRole("button", { name: "Review changes again", exact: true })).toBeVisible();
      expect(reads).toContain(known.id);
      expect(writes).toEqual([]);
    });

    test("a cancel confirmation stays with its displayed Run", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
      const a = "run_confirm_a", b = "run_confirm_b";
      const model = (id: string) => ({ id, workspaceId: "ws_alpha", capsuleId: `cap_${id}`,
        type: "apply", status: "queued", createdBy: "portable-e2e", createdAt: "2026-11-18T00:00:00Z" });
      const rows: Record<string, ReturnType<typeof model>> = { [a]: model(a), [b]: model(b) };
      const mutations: string[] = [];
      const reads: Record<string, number> = {};
      await page.route("**/api/v1/**", (route) => {
        const request = route.request(); const path = new URL(request.url()).pathname;
        const id = path.split("/")[4] ?? ""; const row = rows[id];
        if (request.method() !== "GET") mutations.push(`${request.method()} ${path}`);
        if (row && path.endsWith("/cancel") && request.method() === "POST") {
          row.status = "cancelled";
          return route.fulfill({ json: { run: row } });
        }
        if (row && path === `/api/v1/runs/${id}` && request.method() === "GET") { reads[id] = (reads[id] ?? 0) + 1; return route.fulfill({ json: { run: row } }); }
        // A non-200 SSE response leaves the fallback poll in charge.
        if (row && path.endsWith("/stream")) return route.fulfill({ status: 503, json: { error: "stream_unavailable" } });
        if (row && path.endsWith("/logs")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        if (row && path.endsWith("/cost")) return route.fulfill({ json: { cost: { runId: id, billingMode: "disabled", ratingStatus: "not_applicable", estimatedUsdMicros: 0, blocked: false, reasons: [] } } });
        if (path.startsWith("/api/v1/capsules/cap_run_confirm_")) {
          if (path.endsWith("/runs")) return route.fulfill({ json: { runs: [] } });
          return route.fulfill({ json: { capsule: { id: path.split("/")[4], workspaceId: "ws_alpha", name: "Confirmation fixture", status: "active", environment: "production", currentStateGeneration: 1, createdAt: rows[a]!.createdAt, updatedAt: rows[a]!.createdAt } } });
        }
        return route.fallback();
      });
      await page.goto(`/runs/${a}`);
      await page.getByRole("button", { name: "Cancel this run", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading", { name: "Cancel this run?", exact: true })).toBeVisible();
      // Same router instance, ordinary history transition; route navigation dismisses the stale confirmation.
      const navigateTo = async (id: string) => {
        const before = reads[id] ?? 0;
        await page.evaluate((target) => { history.pushState(null, "", `/runs/${target}`); window.dispatchEvent(new PopStateEvent("popstate")); }, id);
        await expect.poll(() => reads[id] ?? 0).toBeGreaterThan(before);
      };
      await navigateTo(b);
      const target = b;
      // Navigating to another Run closes the old confirmation without cancelling either Run.
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Back to the app", exact: true }))
        .toHaveAttribute("href", `/apps/cap_${target}`);
      const beforePoll = reads[target] ?? 0;
      // Use the current Run's existing fallback read as the settled UI witness.
      await Promise.all([
        page.waitForResponse(
          (response) => response.status() === 200 && response.request().method() === "GET" &&
            new URL(response.url()).pathname === `/api/v1/runs/${target}`,
          { timeout: 10_000 },
        ),
        page.clock.runFor(3_000),
      ]);
      expect(reads[target]).toBe(beforePoll + 1);
      expect(mutations).toEqual([]);
      expect(rows[a]!.status).toBe("queued");
      expect(rows[target]!.status).toBe("queued");
      // A fresh confirmation on this exact target remains a normal one-call action.
      await page.getByRole("button", { name: "Cancel this run", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Cancel run", exact: true }).click();
      await expect.poll(() => rows[target]!.status).toBe("cancelled");
      await expect(page.getByRole("button", { name: "Cancel this run", exact: true })).toHaveCount(0);
      expect(mutations).toEqual([`POST /api/v1/runs/${target}/cancel`]);
    });

    for (const scenario of ["committed", "deadline", "uncommitted", "foreign-read", "retired-401"] as const) {
      test(`Run cancellation reconciles only its original screen (${scenario})`, async ({ page }) => {
        const id = "apply_cancel_witness";
        const nextId = "apply_cancel_replacement";
        const path = `/api/v1/runs/${id}`;
        const cancelPath = `${path}/cancel`;
        await page.addInitScript(({ cancelPath, path }) => {
          localStorage.setItem("tg_lang", "en");
          const fetch = window.fetch.bind(window);
          let requested = false;
          window.fetch = async (...args) => {
            const [input, init] = args;
            if (input === cancelPath && init?.method === "POST") requested = true;
            if (requested && input === path && init?.method === "GET" && init.cache === "no-store") {
              document.documentElement.dataset.cancelReadback = "true";
            }
            const response = await fetch(...args);
            if (response.status === 401 && new URL(response.url).pathname === cancelPath) {
              requestAnimationFrame(() => requestAnimationFrame(() => {
                document.documentElement.dataset.retiredCancelSettled = "true";
              }));
            }
            return response;
          };
        }, { cancelPath, path });
        if (scenario !== "retired-401") {
          await page.clock.install();
          await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
        }
        const createdAt = "2026-11-18T00:00:00Z";
        const run = {
          id, workspaceId: "ws_alpha", capsuleId: "cap_cancel_witness", type: "apply",
          status: "queued", createdBy: "portable-e2e", createdAt,
        };
        const successor = { ...run, id: nextId, capsuleId: "cap_cancel_replacement", status: "failed" };
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let dispatched = false;
        let reads = 0;
        const writes: string[] = [];
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const pathname = new URL(request.url()).pathname;
          if (request.method() !== "GET") writes.push(`${request.method()} ${pathname}`);
          if (pathname === cancelPath && request.method() === "POST") {
            dispatched = true;
            if (scenario === "retired-401") {
              await held;
              return route.fulfill({ status: 401, json: { error: "invalid_token" } });
            }
            if (scenario === "deadline") {
              await held;
              return route.fulfill({ json: { run: { ...run, status: "cancelled" } } });
            }
            return route.abort("failed");
          }
          if (pathname === path) {
            reads += 1;
            const observed = dispatched && scenario === "foreign-read"
              ? { ...run, capsuleId: "cap_unrelated", status: "cancelled" }
              : dispatched && (scenario === "committed" || scenario === "deadline") ? { ...run, status: "cancelled" } : run;
            return route.fulfill({ json: { run: observed } });
          }
          if (pathname === `/api/v1/runs/${nextId}`) return route.fulfill({ json: { run: successor } });
          if (pathname.endsWith("/stream")) return route.fulfill({ status: 503, json: { error: "stream_unavailable" } });
          if (pathname.endsWith("/logs")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (pathname.endsWith("/cost")) return route.fulfill({ json: { cost: {
            runId: pathname.split("/")[4], billingMode: "disabled", ratingStatus: "not_applicable",
            estimatedUsdMicros: 0, blocked: false, reasons: [],
          } } });
          if (pathname.startsWith("/api/v1/capsules/cap_cancel_")) {
            if (pathname.endsWith("/runs")) return route.fulfill({ json: { runs: [] } });
            return route.fulfill({ json: { capsule: {
              id: pathname.split("/")[4], workspaceId: "ws_alpha", name: "Cancellation fixture",
              status: "active", environment: "production", currentStateGeneration: 1, createdAt, updatedAt: createdAt,
            } } });
          }
          return route.fallback();
        });

        try {
          await page.goto(`/runs/${id}`, { waitUntil: "domcontentloaded" });
          const action = page.getByRole("button", { name: "Cancel this run", exact: true });
          const summary = page.locator(".av-run-summary");
          const failure = page.getByRole("alert").filter({ hasText: "Something went wrong." });
          await action.click();
          const readsBefore = reads;
          await page.getByRole("dialog").getByRole("button", { name: "Cancel run", exact: true }).click();
          if (scenario === "retired-401") {
            await expect.poll(() => dispatched).toBe(true);
            await page.evaluate((target) => {
              history.pushState(null, "", `/runs/${target}`);
              window.dispatchEvent(new PopStateEvent("popstate"));
            }, nextId);
            const replacement = page.getByRole("link", { name: "Back to the app", exact: true });
            await expect(replacement).toHaveAttribute("href", `/apps/${successor.capsuleId}`);
            const completed = Promise.race([
              page.waitForRequest((request) => request.isNavigationRequest() &&
                new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
              page.waitForFunction(() => document.documentElement.dataset.retiredCancelSettled === "true").then(() => "stayed"),
            ]);
            release();
            expect(await completed).toBe("stayed");
            await expect(replacement).toHaveAttribute("href", `/apps/${successor.capsuleId}`);
          } else {
            if (scenario === "deadline") {
              await expect.poll(() => dispatched).toBe(true);
              expect(await page.locator("html").getAttribute("data-cancel-readback")).toBeNull();
              await page.clock.fastForward(30_000);
              await expect(page.locator("html")).toHaveAttribute("data-cancel-readback", "true");
            }
            if (scenario === "committed" || scenario === "deadline") {
              await expect(summary).toContainText("This run was cancelled.");
              await expect(action).toHaveCount(0);
              await expect(failure).toHaveCount(0);
            } else {
              await expect(failure).toBeVisible();
              await expect(summary).not.toContainText("This run was cancelled.");
              await expect(action).toBeEnabled();
            }
            if (scenario !== "deadline") expect(reads).toBe(readsBefore + 1);
          }
          expect(writes).toEqual([`POST ${cancelPath}`]);
        } finally {
          release();
        }
      });
    }

    test("a destructive approval stays with its displayed Run", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const a = "run_confirm_destroy_a", b = "run_confirm_destroy_b";
      const retired = "run_confirm_restore_retired";
      const model = (id: string, type = "destroy_plan") => ({ id, workspaceId: "ws_alpha", capsuleId: `cap_${id}`, type,
        status: "waiting_approval", createdBy: "portable-e2e", createdAt: "2026-11-18T00:00:00Z" });
      const rows: Record<string, ReturnType<typeof model>> = { [a]: model(a), [b]: model(b), [retired]: model(retired, "restore") };
      const mutations: string[] = [];
      const reads: Record<string, number> = {};
      await page.route("**/api/v1/**", (route) => {
        const request = route.request(); const path = new URL(request.url()).pathname;
        const id = path.split("/")[4] ?? ""; const row = rows[id];
        if (row && path.endsWith("/approve") && request.method() === "POST") {
          mutations.push(`POST /api/v1/runs/${id}/approve`); row.status = "succeeded";
          return route.fulfill({ json: { run: row } });
        }
        if (row && path === `/api/v1/runs/${id}`) { reads[id] = (reads[id] ?? 0) + 1; return route.fulfill({ json: { run: row } }); }
        if (row && path.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (row && path.endsWith("/logs")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        if (row && path.endsWith("/cost")) return route.fulfill({ json: { cost: { runId: id, billingMode: "disabled", ratingStatus: "not_applicable", estimatedUsdMicros: 0, blocked: false, reasons: [] } } });
        if (path.startsWith("/api/v1/capsules/cap_run_confirm_")) {
          if (path.endsWith("/runs")) return route.fulfill({ json: { runs: [] } });
          return route.fulfill({ json: { capsule: { id: path.split("/")[4], workspaceId: "ws_alpha", name: "Confirmation fixture", status: "active", environment: "production", currentStateGeneration: 1, createdAt: rows[a]!.createdAt, updatedAt: rows[a]!.createdAt } } });
        }
        return route.fallback();
      });
      const navigateTo = async (id: string) => {
        const before = reads[id] ?? 0;
        await page.evaluate((target) => { history.pushState(null, "", `/runs/${target}`); window.dispatchEvent(new PopStateEvent("popstate")); }, id);
        await expect.poll(() => reads[id] ?? 0).toBeGreaterThan(before);
      };
      const approve = () => page.getByRole("button", { name: "Approve this change", exact: true });
      const dialog = page.getByRole("dialog");
      await page.goto(`/runs/${a}`);
      await approve().click();
      await expect(dialog.getByRole("heading", { name: "Run this deletion?", exact: true })).toBeVisible();
      await navigateTo(b);
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Back to the app", exact: true }))
        .toHaveAttribute("href", `/apps/cap_${b}`);
      expect(mutations).toEqual([]);
      expect(rows[a]!.status).toBe("waiting_approval");
      expect(rows[b]!.status).toBe("waiting_approval");
      await approve().click();
      await dialog.getByRole("button", { name: "Approve this change", exact: true }).click();
      await expect.poll(() => rows[b]!.status).toBe("succeeded");
      await expect(approve()).toHaveCount(0);
      expect(mutations).toEqual([`POST /api/v1/runs/${b}/approve`]);

      await navigateTo(retired);
      await expect(page.getByText("Approval has ended for this legacy restore request.", { exact: true })).toBeVisible();
      await expect(approve()).toHaveCount(0);
      await expect(dialog).toHaveCount(0);
      expect(rows[retired]!.status).toBe("waiting_approval");
      expect(mutations).toEqual([`POST /api/v1/runs/${b}/approve`]);
    });

    test("a stalled approval reads back the saved Plan at its deadline", async ({ page }) => {
      const id = "plan_stalled_approval";
      const capsuleId = "cap_stalled_approval";
      const path = `/api/v1/runs/${id}`;
      const run = { id, capsuleId, workspaceId: "ws_alpha", type: "plan", status: "waiting_approval",
        policyStatus: "pass", planDigest: "sha256:reviewed", baseStateGeneration: 1,
        summary: { add: 0, change: 1, destroy: 0 }, createdBy: "portable-e2e", createdAt: "2026-11-27T00:00:00Z" };
      await page.addInitScript((runPath) => {
        localStorage.setItem("tg_lang", "en");
        const fetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          if (input === runPath && init?.method === "GET" && init.cache === "no-store") {
            document.documentElement.dataset.approvalReadback = "true";
          }
          return fetch(input, init);
        };
      }, path);
      await page.clock.install();
      const writes: string[] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const { pathname } = new URL(request.url());
        if (request.method() !== "GET") writes.push(pathname);
        if (pathname === `${path}/approve`) {
          run.status = "succeeded";
          await held;
          return route.fulfill({ json: { run } });
        }
        if (pathname === path) return route.fulfill({ json: { run } });
        if (pathname === `${path}/stream`) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (pathname === `${path}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        if (pathname === `/api/v1/capsules/${capsuleId}/runs`) return route.fulfill({ json: { runs: [] } });
        return route.fallback();
      });
      try {
        await page.goto(`/runs/${id}`);
        const approve = page.getByRole("button", { name: "Approve this change", exact: true });
        await approve.click();
        await expect.poll(() => writes).toEqual([`${path}/approve`]);
        expect(await page.locator("html").getAttribute("data-approval-readback")).toBeNull();
        await page.clock.fastForward(30_000);
        await expect(page.locator("html")).toHaveAttribute("data-approval-readback", "true");
        await expect(approve).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Allow and apply", exact: true })).toBeEnabled();
        expect(writes).toEqual([`${path}/approve`]);
      } finally {
        release();
      }
    });

    for (const consumed of [false, true]) test(`an acknowledged approval can retry a stalled Apply history (${consumed ? "used" : "unused"})`, async ({ page }) => {
      const id = "plan_approval_history";
      const capsuleId = "cap_approval_history";
      const path = `/api/v1/runs/${id}`;
      const historyPath = `/api/v1/capsules/${capsuleId}/runs`;
      const run = { id, capsuleId, workspaceId: "ws_alpha", type: "plan", status: "waiting_approval",
        policyStatus: "pass", planDigest: "sha256:reviewed", baseStateGeneration: 1, requiresApproval: true,
        summary: { add: 0, change: 1, destroy: 0 }, createdBy: "portable-e2e", createdAt: "2026-11-27T00:00:00Z" };
      const apply = { ...run, id: "apply_approval_history", type: "apply", status: "succeeded", planRunId: id };
      await page.addInitScript((applyHistoryPath) => {
        localStorage.setItem("tg_lang", "en");
        const fetch = window.fetch.bind(window);
        let held = false;
        window.fetch = async (input, options) => {
          const response = await fetch(input, options);
          const url = new URL(response.url);
          if (!held && url.pathname === applyHistoryPath && url.searchParams.get("cursor") === "older") {
            held = true;
            // Even after abort, this decoder can deliver the old empty page.
            response.json = () => new Promise((resolve) => {
              document.documentElement.dataset.applyHistoryBody = "held";
              window.addEventListener("release-apply-history", () => {
                document.documentElement.dataset.applyHistoryBody = "released";
                resolve({ runs: [] });
              }, { once: true });
            });
          }
          return response;
        };
      }, historyPath);
      await page.clock.install();
      let retried = false;
      const reads: (string | null)[] = [];
      const writes: string[] = [];
      await page.route("**/api/v1/**", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const { pathname } = url;
        if (request.method() !== "GET") {
          writes.push(pathname);
          if (pathname !== `${path}/approve`) return route.fulfill({ status: 503 });
          run.status = "succeeded";
          return route.fulfill({ json: { run } });
        }
        if (pathname === path) return route.fulfill({ json: { run } });
        if (pathname === `${path}/stream`) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (pathname === `${path}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        if (pathname === `${path}/cost`) return route.fulfill({ json: { cost: {
          runId: id, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [],
        } } });
        if (pathname === historyPath) {
          expect(url.searchParams.get("planRunId")).toBe(id);
          expect(url.searchParams.getAll("type")).toEqual(["apply"]);
          const cursor = url.searchParams.get("cursor");
          reads.push(cursor);
          return route.fulfill({ json: cursor === null ? { runs: [], nextCursor: "older" }
            : { runs: retried && consumed ? [apply] : [] } });
        }
        return route.fallback();
      });
      await page.goto(`/runs/${id}`);
      await page.getByRole("button", { name: "Approve this change", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-apply-history-body", "held");
      const deploy = page.getByRole("button", { name: "Run destructive changes anyway", exact: true });
      const summary = page.locator(".av-run-summary");
      await expect(deploy).toHaveCount(0);
      await page.clock.fastForward(30_001);
      await expect(summary).toContainText("We couldn't check whether this change can still be applied.");
      await expect(deploy).toHaveCount(0);
      expect(reads).toEqual([null, "older"]);
      retried = true;
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      const consumedRun = page.getByRole("link", { name: "View execution", exact: true });
      if (consumed) await expect(consumedRun).toHaveAttribute("href", `/runs/${apply.id}`);
      else await expect(deploy).toBeEnabled();
      await page.evaluate(() => window.dispatchEvent(new Event("release-apply-history")));
      await expect(page.locator("html")).toHaveAttribute("data-apply-history-body", "released");
      if (consumed) {
        await expect(consumedRun).toHaveAttribute("href", `/runs/${apply.id}`);
        await expect(deploy).toHaveCount(0);
      } else {
        await expect(deploy).toBeEnabled();
      }
      expect(reads).toEqual([null, "older", null, "older"]);
      expect(writes).toEqual([`${path}/approve`]);
    });

    for (const recoveryCase of ["transport", "read-interrupted", "read-refused", "server-error", "wrong-ack", "post-retired-401", "pending", "stale"] as const) {
    test(recoveryCase === "read-refused"
      ? "an individual Run refusal keeps a lost Apply unconfirmed without another mutation"
      : recoveryCase === "read-interrupted"
      ? "an accepted Apply opens its Run after both recovery reads are interrupted"
      : recoveryCase === "server-error"
      ? "an Apply gateway error recovers the exact existing Run with one POST"
      : recoveryCase === "wrong-ack"
      ? "an Apply acknowledgement for another review is reconciled against the original Plan"
      : recoveryCase === "post-retired-401"
      ? "a late Apply 401 cannot redirect the replacement Run page"
      : recoveryCase === "pending"
      ? "a pending Apply recovery enables Retry at its deadline"
      : recoveryCase === "stale"
      ? "a stale Run review retires Apply after refusal and after reload"
      : "lost Apply responses recover only the exact existing app Run without another mutation", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      if (recoveryCase === "pending") await page.clock.install();
      if (recoveryCase === "post-retired-401") {
        await page.addInitScript(() => {
          const fetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const response = await fetch(...args);
            if (response.status === 401 && new URL(response.url).pathname.endsWith("/plan_apply_post-retired-401/apply")) {
              // Observe the browser after the fetch continuation and any
              // synchronous sign-in redirect from its 401 handler.
              requestAnimationFrame(() => requestAnimationFrame(() => {
                document.documentElement.dataset.retiredApplySettled = "true";
              }));
            }
            return response;
          };
        });
      }
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      for (const outcome of recoveryCase !== "transport" ? [recoveryCase] : ["accepted", "absent", "ambiguous", "foreign", "wrong-kind", "wrong-plan", "incomplete", "retired", "rejected", "normal"] as const) {
        const capsuleId = `cap_apply_${outcome}`;
        const planId = `plan_apply_${outcome}`;
        const applyId = outcome === "accepted" ? "apply/accepted?result#opaque" : `apply_${outcome}`;
        const applyPathId = encodeURIComponent(applyId);
        const replacementId = `replacement_${outcome}`;
        const unrelatedId = `unrelated_${outcome}`;
        const reviewedState = "state_before_concurrent_apply";
        let currentStateVersionId = reviewedState;
        let planStatus: "succeeded" | "waiting_approval" = "succeeded";
        let linkedApply = false;
        let holdCurrentState = false;
        let releaseCurrentState: (() => void) | undefined;
        const plan = {
          id: planId, workspaceId: "ws_alpha", capsuleId,
          type: "plan", status: "succeeded", policyStatus: "pass",
          summary: { add: 1, change: 0, destroy: 0 },
          createdBy: "portable-e2e", createdAt: "2026-11-17T00:00:00Z",
          planDigest: `sha256:${"a".repeat(64)}`, baseStateGeneration: 1,
          ...(outcome === "stale" ? { applyExpected: {
            planId, capsuleId, currentStateVersionId: reviewedState, runnerId: "opentofu-default",
            sourceDigest: "sha256:source", variablesDigest: "sha256:variables", policyDecisionDigest: "sha256:policy",
            planDigest: `sha256:${"a".repeat(64)}`, planArtifactDigest: "sha256:artifact",
          } } : {}),
        };
        const apply = { ...plan, id: applyId, type: "apply", status: "running", planRunId: planId };
        const mutations: string[] = [];
        const historyAfterApply: string[] = [];
        let acceptedEffects = 0;
        let attempts = 0;
        let replacementReads = 0;
        let replacementHistoryReads = 0;
        let applyReads = 0;
        let unrelatedReads = 0;
        const held: { release?: () => Promise<void> } = {};
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          const path = url.pathname;
          if (request.method() !== "GET") mutations.push(`${request.method()} ${path}`);
          if (path === `/api/v1/runs/${planId}/apply` && request.method() === "POST") {
            attempts += 1;
            if (outcome === "rejected") return route.fulfill({ status: 409, json: { error: "conflict" } });
            if (outcome === "stale") return route.fulfill({ status: 409, json: { error: {
              code: "failed_precondition", details: { reason: "state_generation_mismatch" },
            } } });
            if (outcome !== "absent" && acceptedEffects === 0) acceptedEffects += 1;
            if (outcome === "normal") return route.fulfill({ status: 201, json: { run: apply } });
            if (outcome === "post-retired-401") {
              await new Promise<void>((resolve) => {
                held.release = async () => {
                  await route.fulfill({ status: 401, json: { error: "invalid_token" } });
                  resolve();
                };
              });
              return;
            }
            if (outcome === "server-error") return route.fulfill({ status: 503, json: { error: "gateway_unavailable" } });
            if (outcome === "wrong-ack") return route.fulfill({
              status: 201, json: { run: { ...apply, id: unrelatedId, planRunId: "another_plan" } },
            });
            if (outcome === "pending") {
              // Freeze before the failed response can start the recovery timer.
              await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
            }
            return route.abort("failed");
          }
          if (path === `/api/v1/runs/${unrelatedId}`) {
            unrelatedReads += 1;
            return route.fulfill({ json: { run: { ...apply, id: unrelatedId, planRunId: "another_plan" } } });
          }
          if (path === `/api/v1/runs/${replacementId}`) {
            replacementReads += 1;
            return route.fulfill({ json: { run: { ...plan, id: replacementId } } });
          }
          if (path === `/api/v1/runs/${planId}` || path === `/api/v1/runs/${applyPathId}`) {
            if (path === `/api/v1/runs/${applyPathId}`) {
              applyReads += 1;
              if (outcome === "read-interrupted" && applyReads === 1) return route.abort("failed");
              if (outcome === "read-refused") return route.fulfill({ status: 403, json: { error: "forbidden" } });
            }
            return route.fulfill({ json: { run: path.endsWith(`/${planId}`) ? { ...plan, status: planStatus } : apply } });
          }
          if (path === `/api/v1/runs/${planId}/stream` || path === `/api/v1/runs/${applyPathId}/stream` || path === `/api/v1/runs/${replacementId}/stream`) {
            return route.fulfill({ contentType: "text/event-stream", body: "" });
          }
          if (path === `/api/v1/runs/${planId}/logs` || path === `/api/v1/runs/${applyPathId}/logs` || path === `/api/v1/runs/${replacementId}/logs`) {
            return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          }
          if (path === `/api/v1/runs/${planId}/cost` || path === `/api/v1/runs/${applyPathId}/cost` || path === `/api/v1/runs/${replacementId}/cost`) {
            return route.fulfill({ json: { cost: {
              runId: path.includes(`/${planId}/`) ? planId : applyId,
              billingMode: "disabled", estimatedUsdMicros: 0,
              ratingStatus: "not_applicable", blocked: false, reasons: [],
            } } });
          }
          if (path === `/api/v1/capsules/${capsuleId}`) {
            const delayed = holdCurrentState;
            if (delayed) {
              await new Promise<void>((resolve) => { releaseCurrentState = resolve; });
            }
            return route.fulfill({ json: { capsule: {
              id: capsuleId, workspaceId: "ws_alpha", name: "Apply recovery app", environment: "production",
              status: "active", currentStateGeneration: 1, createdAt: plan.createdAt, updatedAt: plan.createdAt,
              ...(outcome === "stale" ? { slug: "apply-recovery", installConfigId: "cfg_apply_recovery", currentStateVersionId } : {}),
            } } }).catch((error: unknown) => { if (!delayed) throw error; });
          }
          if (path === `/api/v1/capsules/${capsuleId}/runs`) {
            if (outcome === "stale") {
              if (attempts > 0 && currentStateVersionId === reviewedState) historyAfterApply.push(url.search);
              return route.fulfill({ json: { runs: linkedApply ? [apply] : [] } });
            }
            const reviewId = url.searchParams.get("planRunId");
            if (reviewId === replacementId) {
              replacementHistoryReads += 1;
              return route.fulfill({ json: { runs: [] } });
            }
            if (attempts === 0 || url.searchParams.get("type") !== "apply") return route.fulfill({ json: { runs: [] } });
            expect(reviewId).toBe(planId);
            historyAfterApply.push(url.search);
            if (outcome === "read-interrupted" && historyAfterApply.length === 1) {
              return route.fulfill({ status: 503, json: { error: "gateway_unavailable" } });
            }
            if (outcome === "pending" || outcome === "retired") {
              await new Promise<void>((resolve) => {
                held.release = async () => {
                  await route.fulfill({ json: { runs: [apply] } }).catch(() => {});
                  resolve();
                };
              });
              return;
            }
            if (outcome === "accepted" && !url.searchParams.has("cursor")) {
              return route.fulfill({ json: {
                runs: Array.from({ length: 100 }, (_, index) => ({ ...apply, id: `older_${index}`, planRunId: "another_plan" })),
                nextCursor: "older",
              } });
            }
            const rows = outcome === "absent" ? []
              : outcome === "ambiguous" ? [apply, { ...apply, id: "other_apply" }]
              : outcome === "foreign" ? [{ ...apply, workspaceId: "ws_other" }]
              : outcome === "wrong-kind" ? [{ ...apply, type: "destroy_apply" }]
              : outcome === "wrong-plan" ? [{ ...apply, planRunId: "another_plan" }]
              : [apply];
            return route.fulfill({ json: { runs: rows, ...(outcome === "incomplete" ? { nextCursor: "more" } : {}) } });
          }
          return route.continue();
        });
        await page.goto(`/runs/${planId}`, { waitUntil: "domcontentloaded" });
        const allow = page.getByRole("button", { name: "Allow and apply", exact: true });
        await expect(allow).toBeEnabled();
        if (recoveryCase === "transport") await allow.press("Enter");
        else await allow.click();
        if (outcome === "stale") {
          await expect(page.getByRole("alert").filter({ hasText: "Another change was applied first. Review again before applying." })).toBeVisible();
          await expect(allow).toHaveCount(0);
          await expect(page.getByRole("link", { name: "Back to the app", exact: true })).toHaveAttribute("href", `/apps/${capsuleId}`);
          expect(historyAfterApply).toEqual([]);
          expect(mutations).toEqual([`POST /api/v1/runs/${planId}/apply`]);
          currentStateVersionId = "state_after_concurrent_apply";
          holdCurrentState = true;
          await page.reload({ waitUntil: "domcontentloaded" });
          const summary = page.locator(".av-run-summary");
          await expect.poll(() => typeof releaseCurrentState).toBe("function");
          try {
            await expect(allow).toHaveCount(0);
          } finally {
            holdCurrentState = false;
            releaseCurrentState?.();
          }
          await expect(summary).toContainText("Another change was applied first. Review again before applying.");
          await expect(allow).toHaveCount(0);
          expect(mutations).toEqual([`POST /api/v1/runs/${planId}/apply`]);
          // An explicitly linked Apply stays the historical result even after the app moves on.
          linkedApply = true;
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(summary).toContainText("This review has already been used.");
          await expect(allow).toHaveCount(0);

          linkedApply = false;
          planStatus = "waiting_approval";
          const approve = page.getByRole("button", { name: "Approve this change", exact: true });
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(summary).toContainText("Another change was applied first. Review again before applying.");
          await expect(approve).toHaveCount(0);
          currentStateVersionId = reviewedState;
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(approve).toBeEnabled();
          expect(mutations).toEqual([`POST /api/v1/runs/${planId}/apply`]);

          const reviewReadTimeoutMs = 5_000;
          await page.clock.install();
          await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
          await page.addInitScript((reviewTimeout) => {
            const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
            // Playwright's clock does not advance Chromium's native abort timeout.
            AbortSignal.timeout = (delay) => {
              if (delay !== reviewTimeout) return nativeTimeout(delay);
              const controller = new AbortController();
              setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), delay);
              return controller.signal;
            };
          }, reviewReadTimeoutMs);
          planStatus = "succeeded";
          holdCurrentState = true;
          releaseCurrentState = undefined;
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect.poll(() => typeof releaseCurrentState).toBe("function");
          try {
            await page.clock.runFor(reviewReadTimeoutMs - 1);
            await expect(summary).toContainText("Checking it is ready to apply…");
            await expect(allow).toHaveCount(0);
            await page.clock.runFor(1);
            await expect(summary).toContainText("We couldn't check whether this change can still be applied.");
            await expect(allow).toHaveCount(0);
          } finally {
            holdCurrentState = false;
            releaseCurrentState?.();
          }
          await page.clock.resume();
          await page.getByRole("button", { name: "Retry", exact: true }).click();
          await expect(allow).toBeEnabled();
          expect(mutations).toEqual([`POST /api/v1/runs/${planId}/apply`]);
          await page.unroute("**/api/v1/**");
          continue;
        }
        if (outcome === "post-retired-401") {
          await expect.poll(() => held.release !== undefined).toBe(true);
          await page.evaluate((id) => {
            history.pushState(null, "", `/runs/${id}`);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }, replacementId);
          await expect.poll(() => replacementHistoryReads).toBe(1);
          const settled = Promise.race([
            page.waitForRequest(request => request.isNavigationRequest() && new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
            page.waitForFunction(() => document.documentElement.dataset.retiredApplySettled === "true").then(() => "stayed"),
          ]);
          await held.release?.();
          expect(await settled).toBe("stayed");
          await expect(page).toHaveURL(new RegExp(`/runs/${replacementId}$`, "u"));
          expect(historyAfterApply).toEqual([]);
          expect(mutations).toEqual([`POST /api/v1/runs/${planId}/apply`]);
          await page.unroute("**/api/v1/**");
          continue;
        }
        if (outcome === "normal" || outcome === "rejected") {
          await expect.poll(() => attempts).toBe(1);
          if (outcome === "normal") {
            await expect(page).toHaveURL(new URL(`/runs/${applyPathId}`, page.url()).href);
            await expect.poll(() => applyReads).toBeGreaterThan(0);
            await expect(page.locator(".av-run-summary")).toBeVisible();
          } else await expect(allow).toBeEnabled();
          expect(historyAfterApply).toEqual([]);
        } else {
          await expect.poll(() => attempts).toBe(1);
          const pages = outcome === "accepted" || outcome === "incomplete" || outcome === "read-interrupted" ? 2 : 1;
          await expect.poll(() => historyAfterApply.length).toBe(pages);
          if (outcome === "accepted" || outcome === "server-error" || outcome === "wrong-ack" || outcome === "read-interrupted") {
            await expect(page).toHaveURL(new URL(`/runs/${applyPathId}`, page.url()).href);
            await expect.poll(() => applyReads).toBeGreaterThan(outcome === "read-interrupted" ? 1 : 0);
            await expect(page.locator(".av-run-summary")).toBeVisible();
            expect(historyAfterApply).toEqual(outcome === "accepted"
              ? [
                `?limit=100&type=apply&planRunId=${planId}`,
                `?limit=100&cursor=older&type=apply&planRunId=${planId}`,
              ]
              : Array.from({ length: pages }, () => `?limit=100&type=apply&planRunId=${planId}`));
          } else if (outcome === "retired") {
            await page.evaluate((id) => {
              history.pushState(null, "", `/runs/${id}`);
              window.dispatchEvent(new PopStateEvent("popstate"));
            }, replacementId);
            await expect.poll(() => replacementReads).toBe(1);
            await expect.poll(() => replacementHistoryReads).toBe(1);
            await held.release?.();
            await expect(page).toHaveURL(new RegExp(`/runs/${replacementId}$`, "u"));
            await expect(page.getByRole("alert").filter({ hasText: "We couldn't confirm the result." })).toHaveCount(0);
            expect(historyAfterApply).toHaveLength(1);
          } else {
            await expect(page).toHaveURL(new RegExp(`/runs/${planId}$`, "u"));
            await expect(page.getByRole("alert").filter({ hasText: "We couldn't confirm the result." })).toBeVisible();
            await expect(allow).toHaveCount(0);
            const retry = page.getByRole("button", { name: "Retry", exact: true });
            if (outcome === "pending") {
              await page.clock.runFor(4_999);
              await expect(retry).toBeDisabled();
              await page.clock.runFor(1);
            }
            await expect(retry).toBeEnabled();
            if (outcome === "read-refused") expect(applyReads).toBe(1);
            if (outcome === "pending") await held.release?.();
            if (outcome === "absent") {
              await retry.click();
              await expect.poll(() => historyAfterApply.length).toBe(2);
              await expect(retry).toBeEnabled();
              await expect(allow).toHaveCount(0);
            }
          }
        }
        expect(acceptedEffects).toBe(outcome === "absent" || outcome === "rejected" ? 0 : 1);
        expect(unrelatedReads).toBe(0);
        expect(mutations).toEqual([`POST /api/v1/runs/${planId}/apply`]);
        await page.unroute("**/api/v1/**");
      }
      expect(errors).toEqual([]);
    });

    }

    for (const { initial, planType, applyStatus } of [
      { initial: "consumed", planType: "plan", applyStatus: "succeeded" },
      { initial: "consumed", planType: "plan", applyStatus: "failed" },
      { initial: "incomplete", planType: "plan", applyStatus: "failed" },
      { initial: "unavailable", planType: "plan", applyStatus: "failed" },
      { initial: "ambiguous", planType: "plan", applyStatus: "failed" },
      { initial: "consumed", planType: "destroy_plan", applyStatus: "succeeded" },
      { initial: "consumed", planType: "destroy_plan", applyStatus: "failed" },
    ] as const) {
    test(`a shared app's consumed approval is found beyond 200 newer Runs (${planType}, ${applyStatus}, ${initial})`, async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const history: string[] = [];
      const legacyReads: string[] = [];
      const mutations: string[] = [];
      const applyReads: string[] = [];
      let recovered = initial === "consumed" || initial === "ambiguous";
      const capsuleId = "cap_shared_run";
      const planId = "plan_shared_run";
      const freshPlanId = "plan_shared_run_unexecuted";
      const applyType = planType === "destroy_plan" ? "destroy_apply" : "apply";
      const plan = {
        id: planId, workspaceId: "ws_alpha", capsuleId,
        type: planType, status: "succeeded", policyStatus: "pass",
        createdBy: "member", createdAt: "2026-11-04T00:00:00Z",
        planDigest: `sha256:${"a".repeat(64)}`, baseStateGeneration: 1,
        summary: { add: planType === "plan" ? 1 : 0, change: 0, destroy: planType === "destroy_plan" ? 1 : 0 },
      };
      const freshPlan = { ...plan, id: freshPlanId, createdAt: "2026-11-05T00:00:00Z" };
      const consumedBy = { ...plan, id: "apply_shared_run", type: applyType, status: applyStatus, planRunId: planId };
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (request.method() !== "GET") {
          mutations.push(`${request.method()} ${path}`);
          return route.fulfill({ status: 503, json: { error: "unexpected_mutation" } });
        }
        const displayed = [plan, freshPlan, consumedBy].find((run) =>
          path === `/api/v1/runs/${run.id}` || path.startsWith(`/api/v1/runs/${run.id}/`));
        if (displayed && path.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (displayed && path.endsWith("/logs")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        if (displayed && path.endsWith("/cost")) return route.fulfill({ json: { cost: {
          runId: displayed.id, billingMode: "disabled", estimatedUsdMicros: 0,
          ratingStatus: "not_applicable", blocked: false, reasons: [],
        } } });
        if (displayed) {
          if (path === `/api/v1/runs/${consumedBy.id}`) applyReads.push(path);
          return route.fulfill({ json: { run: displayed } });
        }
        if (path === `/api/v1/capsules/${capsuleId}`) return route.fulfill({ json: { capsule: {
          id: capsuleId, workspaceId: "ws_alpha", name: "Shared Run App", environment: "production",
          status: "active", currentStateGeneration: 1, createdAt: plan.createdAt, updatedAt: plan.createdAt,
        } } });
        if (path === `/api/v1/capsules/${capsuleId}/runs`) {
          history.push(url.search);
          const linkedPlanId = url.searchParams.get("planRunId");
          if (linkedPlanId !== null) {
            expect([planId, freshPlanId]).toContain(linkedPlanId);
            expect(url.searchParams.getAll("type")).toEqual([applyType]);
            if (!recovered) {
              if (initial === "incomplete") return route.fulfill({ json: { runs: [], nextCursor: "older" } });
              return route.fulfill({ status: 503, json: { error: "unavailable" } });
            }
            const runs = linkedPlanId !== planId ? [] : initial === "ambiguous"
              ? [consumedBy, { ...consumedBy, id: "apply_another_shared_run" }]
              : [consumedBy];
            return route.fulfill({ json: { runs } });
          }
          // The old bounded history reader cannot reach the consuming Apply:
          // both first pages contain only newer, unrelated Runs.
          const cursor = url.searchParams.get("cursor");
          if (cursor === "consumed") return route.fulfill({ json: { runs: [consumedBy] } });
          return route.fulfill({
            json: {
              runs: Array.from({ length: 100 }, (_, index) => ({
                ...consumedBy, id: `other_${cursor ?? "first"}_${index}`, planRunId: "plan_other",
                createdAt: "2026-11-06T00:00:00Z",
              })), nextCursor: cursor === "older" ? "consumed" : "older",
            },
          });
        }
        if (path.startsWith("/api/v1/workspaces/")) {
          legacyReads.push(path);
          return route.fulfill({ status: 403, json: { error: "forbidden" } });
        }
        return route.continue();
      });
      await page.goto(`/runs/${planId}`, { waitUntil: "domcontentloaded" });
      if (!recovered) {
        await expect(page.locator(".av-run-summary")).toContainText("We couldn't check whether this change can still be applied.");
        await expect(page.getByRole("button", { name: "Allow and apply", exact: true })).toHaveCount(0);
        recovered = true;
        await page.getByRole("button", { name: "Retry", exact: true }).click();
      }
      await expect(page.locator(".av-run-summary")).toContainText("This review has already been used.");
      expect(history.length).toBeGreaterThan(0);
      for (const query of history) {
        const params = new URLSearchParams(query);
        expect(params.get("planRunId")).toBe(planId);
        expect(params.getAll("type")).toEqual([applyType]);
      }
      expect(legacyReads).toEqual([]);
      await expect(page.getByRole("button", { name: "Allow and apply", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Run destructive changes anyway", exact: true })).toHaveCount(0);
      expect(mutations).toEqual([]);
      const viewExecution = page.getByRole("link", { name: "View execution", exact: true });
      const historyHint = page.getByText("Check the app's history for the result.", { exact: true });
      if (initial === "ambiguous") {
        await expect(viewExecution).toHaveCount(0);
        await expect(historyHint).toBeVisible();
      } else {
        const applyPath = `/runs/${consumedBy.id}`;
        await expect(viewExecution).toHaveAttribute("href", applyPath);
        await expect(historyHint).toHaveCount(0);
        expect(applyReads).toEqual([]);
        if (initial === "consumed") {
          await viewExecution.click();
          await expect(page).toHaveURL(new RegExp(`${applyPath}$`));
          await expect.poll(() => applyReads).toEqual([`/api/v1${applyPath}`]);
          await expect(viewExecution).toHaveCount(0);
        }
      }
      if (planType === "plan" && initial === "consumed") {
        const beforeFresh = history.length;
        await page.goto(`/runs/${freshPlanId}`, { waitUntil: "domcontentloaded" });
        await expect(page.getByRole("button", { name: "Allow and apply", exact: true })).toBeEnabled();
        await expect(viewExecution).toHaveCount(0);
        expect(history.length).toBeGreaterThan(beforeFresh);
        for (const query of history.slice(beforeFresh)) {
          const params = new URLSearchParams(query);
          expect(params.get("planRunId")).toBe(freshPlanId);
          expect(params.getAll("type")).toEqual([applyType]);
        }
        expect(mutations).toEqual([]);
      }
      expect(mutations).toEqual([]);
      expect(errors).toEqual([]);
    });
    }

    for (const [scenario, title] of [
      ["apply", "a completed shared Apply keeps authorized Open without redundant session or cost reads"],
      ["apply_receipt", "a committed Apply opens with one exact version read and no history scan"],
      ["apply_phone_delay", "a delayed phone card leaves the completed Apply and reference info usable and still"],
      ["apply_phone_error", "a failed phone module keeps the completed Apply open with a phone recovery link"],
      ["apply_screen_recovery", "a completed Apply reloads its screen after a stalled read and a 503"],
      ["apply_without_open", "a completed shared Apply without Open offers one app return"],
      ["superseded_apply", "a historical Apply stops waiting for activation after a newer state"],
      ["removed_apply", "a historical Apply offers app management after removal"],
      ["unavailable_apply", "a historical Apply withholds Open until current app state is read"],
      ["destroy_apply", "a completed shared Destroy offers one app return without Open"],
      ["plan", "a completed shared Plan retains a fresh approval history read"],
      ["plan_cost_recovery", "a reviewed Plan recovers its cost read without bypassing the cost decision"],
      ["waiting_approval", "a shared Plan awaiting approval retries current state before withholding stale approval"],
      ["approval_read_failed", "a guarded Plan recovers an unavailable state read before approval"],
      ["apply_read_failed", "a guarded Plan recovers an unavailable state read before Apply"],
    ] as const) {
      test(title, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const capsuleId = "cap_partial_run";
        const guardedWaiting = scenario === "waiting_approval";
        const waiting = guardedWaiting || scenario === "approval_read_failed";
        const reviewReadFailed = scenario === "approval_read_failed" || scenario === "apply_read_failed";
        const phoneCase = scenario === "apply_phone_delay" || scenario === "apply_phone_error";
        const receipt = scenario === "apply_receipt" || phoneCase;
        const releasePhone = Promise.withResolvers<void>();
        let phoneRequests = 0;
        if (phoneCase || scenario === "apply_without_open" || scenario === "superseded_apply") {
          await page.route(/\/assets\/AppPhoneSection-[^/]+\.js$/, async (route) => {
            phoneRequests++;
            if (scenario === "apply_phone_delay") await releasePhone.promise;
            if (scenario === "apply_phone_error") return route.fulfill({ status: 503, body: "" });
            return route.continue();
          });
        }
        const removed = scenario === "removed_apply";
        const unavailable = scenario === "unavailable_apply";
        const historical = scenario === "superseded_apply" || removed || unavailable;
        const screenRecovery = scenario === "apply_screen_recovery";
        const planCostRecovery = scenario === "plan_cost_recovery";
        const costHeld = planCostRecovery;
        const runType = waiting || reviewReadFailed || planCostRecovery ? "plan"
          : historical || screenRecovery || receipt || scenario === "apply_without_open" ? "apply" : scenario;
        let capsuleUnavailable = unavailable;
        let reviewRead: "unavailable" | "wrong_workspace" | "current" = "unavailable";
        if (historical) await page.clock.install();
        if (screenRecovery || costHeld) {
          const currentTime = new Date();
          await page.clock.install({ time: currentTime });
          await page.clock.pauseAt(new Date(currentTime.getTime() + 1_000));
        }
        const rawName = "app-11111111-1111-4111-8111-111111111111";
        const displayName = scenario === "apply" || receipt
          ? { en: "takosumi", ja: "takosumi" }
          : scenario === "plan" ? { en: "Listed Service", ja: "掲載アプリ" } : undefined;
        const runId = `${scenario}_partial_run`;
        const planTimings = {
          preClaimPreparationMs: 2, claimMs: 3, resolveRunEnvironmentMs: 8,
          providerBindingResolutionMs: 1, credentialMintMs: 0, brokerBindingResolutionMs: 0,
          brokerPrePolicyMs: 0, brokerRuntimeInputsMs: 0, vaultMintMs: 0,
          credentialValidationMs: 0.25, postMintPolicyAuditMs: 0, dispatchPreparationMs: 3,
          renewalOutsideRunnerMs: 6, runnerPlanMs: 81,
        };
        const planTimingDiagnostic = {
          severity: "info", code: "core_plan_elapsed_timings", message: "core Plan elapsed timings (ms)",
        };
        const unexpectedCredential = "synthetic-private-field-value";
        const diagnostics = scenario === "plan" ? [
          { ...planTimingDiagnostic, detail: JSON.stringify(planTimings) },
          { ...planTimingDiagnostic, detail: JSON.stringify({ ...planTimings, credentialMintMs: unexpectedCredential }) },
          { ...planTimingDiagnostic, detail: JSON.stringify({ ...planTimings, credentialPrivateValue: unexpectedCredential }) },
        ] : [];
        const stateId = "sv_partial_run";
        const historyPath = `/api/v1/capsules/${capsuleId}/state-versions`;
        const exactVersionPath = `/api/v1/state-versions/${stateId}`;
        const now = "2026-11-14T00:00:00Z";
        const launchUrl = "https://screens.example.test/authorized";
        const launcherReads: string[] = [];
        const releaseScreenRead = Promise.withResolvers<void>();
        const releaseCostRead = Promise.withResolvers<void>();
        let costReads = 0;
        let cancelledCostReads = 0;
        const legacyReads: string[] = [];
        const mutations: string[] = [];
        const health = "/auth/oidc/session";
        const marker = "x-takosumi-shared-auth-read";
        const finishHealth = Promise.withResolvers<void>();
        let healthReads = 0;
        let guardedCapsule = false;
        let cancelledScreenReads = 0;
        const requests: { path: string; guarded: boolean }[] = [];
        page.on("requestfailed", (request) => {
          const path = new URL(request.url()).pathname;
          if (path === "/api/v1/ui-surfaces") cancelledScreenReads++;
          if (path === `/api/v1/runs/${runId}/cost`) cancelledCostReads++;
        });
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (path === health || path === TAKOSUMI_SHARED_DASHBOARD_SESSION_PATH || path.startsWith("/api/v1/")) {
            requests.push({ path, guarded: request.headers()[marker] === "1" });
          }
        });
        const capability = { extensions: [TAKOSUMI_SHARED_DASHBOARD_SESSION_CAPABILITY] };
        await page.route(url => url.pathname === "/.well-known/takosumi", (route) => route.fulfill({
          json: createTakosumiWellKnownDocument({ ...capability, origin: new URL(route.request().url()).origin }),
        }));
        await page.route(`**${TAKOSUMI_SHARED_DASHBOARD_SESSION_PATH}`, (route) => route.fulfill({
          headers: { [TAKOSUMI_SHARED_DASHBOARD_SESSION_PROOF_HEADER]: "1" },
          json: { session: { subject: "portable-e2e" } },
        }));
        await page.route(`**${health}`, async (route) => {
          healthReads++;
          if (guardedWaiting && healthReads === 1) {
            return route.fulfill({ status: 503, json: { error: { code: "oidc_unavailable" } } });
          }
          if (guardedWaiting) await finishHealth.promise;
          return route.fulfill({ json: { authenticated: true } });
        });
        let partial = true;
        let finishedAt: string | undefined;
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          const path = url.pathname;
          const headers: Record<string, string> = request.headers()[marker] === "1" ? { [marker]: "1" } : {};
          if (request.method() !== "GET") mutations.push(`${request.method()} ${path}`);
          if (path === "/api/v1/capabilities") return route.fulfill({
            json: createTakosumiProductCapabilities({ ...capability, origin: url.origin }),
          });
          if (path === "/api/v1/apps") return route.fulfill({ headers, json: { apps: [] } });
          if (path === "/api/v1/ownership-transfers") return route.fulfill({ headers, json: { ownershipTransfers: [] } });
          if (path === "/api/v1/dashboard/bootstrap") return route.fulfill({
            headers, json: { session: { subject: "portable-e2e" }, notifications: [], workspaces: [] },
          });
          if (path === `/api/v1/runs/${runId}`) return route.fulfill({ headers, json: { run: {
            id: runId, workspaceId: "ws_alpha", capsuleId, type: runType, status: waiting ? "waiting_approval" : "succeeded",
            ...(runType === "plan" ? { policyStatus: "pass", summary: { add: 1, change: 0, destroy: 0 } } : {}),
            ...(receipt ? { planRunId: "plan_partial_run", executionEvidence: {
              action: "apply", outcome: "committed", runId, planRunId: "plan_partial_run",
              commit: { stateVersionId: stateId },
            } } : {}),
            ...(guardedWaiting || reviewReadFailed ? { applyExpected: {
              planId: runId, capsuleId, currentStateVersionId: guardedWaiting ? "sv_before_another_apply" : stateId,
              runnerId: "opentofu-default", sourceDigest: "sha256:source", variablesDigest: "sha256:variables",
              policyDecisionDigest: "sha256:policy", planDigest: "sha256:plan", planArtifactDigest: "sha256:artifact",
            } } : {}),
            createdBy: "portable-e2e", createdAt: now, finishedAt,
          } } });
          if (path === `/api/v1/runs/${runId}/stream`) return route.fulfill({ contentType: "text/event-stream", body: "" });
          if (path === `/api/v1/runs/${runId}/logs`) return route.fulfill({ headers, json: { diagnostics, auditEvents: [] } });
          if (path === `/api/v1/runs/${runId}/cost`) {
            const first = ++costReads === 1;
            if (costHeld && first) await releaseCostRead.promise;
            return route.fulfill({ headers, json: { cost: {
              runId, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable",
              blocked: planCostRecovery && !first, reasons: [],
            } } });
          }
          if (path === `/api/v1/capsules/${capsuleId}`) {
            if (capsuleUnavailable || (reviewReadFailed && reviewRead === "unavailable")) {
              return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
            }
            if (guardedWaiting && request.headers()[marker] === "1") {
              guardedCapsule = true;
              return route.fulfill({ status: 503, json: { error: "authentication_unavailable" } });
            }
            return route.fulfill({ headers, json: { capsule: {
              id: capsuleId, workspaceId: reviewRead === "wrong_workspace" ? "ws_other" : "ws_alpha",
              name: rawName, slug: "partial-run-app", installConfigId: "cfg_partial_run", environment: "production",
              ...(displayName ? { displayName } : {}),
              status: removed || runType === "destroy_apply" ? "destroyed" : "active",
              currentStateGeneration: waiting || historical ? 2 : 1,
              currentStateVersionId: removed ? null : historical ? "sv_newer_partial_run" : stateId,
              createdAt: now, updatedAt: now,
            } } });
          }
          const stateVersion = {
            id: stateId, workspaceId: "ws_alpha", capsuleId, environment: "production", generation: 1,
            createdByRunId: runId, createdAt: now,
          };
          if (path === exactVersionPath) return route.fulfill({ headers, json: { stateVersion } });
          if (path === historyPath) return route.fulfill({ headers, json: { stateVersions: [stateVersion] } });
          if (path === `/api/v1/capsules/${capsuleId}/activity`) return route.fulfill({ headers, json: { events: [{
            id: "act_partial_run", workspaceId: "ws_alpha",
            action: scenario === "superseded_apply" ? "release_activation.pending" : "release_activation.succeeded", targetType: "Capsule",
            targetId: capsuleId, runId, metadata: { applyRunId: runId, stateVersionId: stateId, capsuleId }, createdAt: now,
          }] } });
          if (path === `/api/v1/capsules/${capsuleId}/runs`) {
            expect(runType).toBe("plan");
            expect(url.searchParams.get("planRunId")).toBe(runId);
            expect(url.searchParams.getAll("type")).toEqual(["apply"]);
            return route.fulfill({ headers, json: { runs: [] } });
          }
          if (path === "/api/v1/ui-surfaces") {
            const heldScreen = screenRecovery && launcherReads.length === 0;
            launcherReads.push(url.search);
            expect(url.searchParams.get("capsuleId")).toBe(capsuleId);
            if (scenario === "apply_without_open") return route.fulfill({ headers, json: { interfaces: [] } });
            if (heldScreen) await releaseScreenRead.promise;
            if (screenRecovery && launcherReads.length === 2) {
              return route.fulfill({ status: 503, headers, json: { error: "fixture_screen_unavailable" } });
            }
            return route.fulfill({ headers, json: { interfaces: [{
              apiVersion: "takosumi.dev/v1alpha1", kind: "Interface",
              metadata: { id: "if_partial_run", workspaceId: "ws_alpha", name: "app.launcher", ownerRef: { kind: "Capsule", id: capsuleId }, generation: 1 },
              spec: {
                type: "interface.ui.surface", version: "1", document: { launcher: true },
                inputs: { url: { source: "capsule_output", capsuleId, outputName: "url" } }, access: { visibility: "workspace" },
              },
              status: { phase: "Resolved", observedGeneration: 1, resolvedRevision: 1, resolvedInputs: {
                url: heldScreen ? "https://screens.example.test/expired" : launchUrl,
              } },
            }], ...(partial && !screenRecovery ? { incomplete: true } : {}) } });
          }
          if (path.includes("/workspaces/") && path.endsWith("/ui-surfaces")) {
            legacyReads.push(path);
            return route.fulfill({ status: 403, json: { error: "forbidden" } });
          }
          return route.continue();
        });
        const backToApp = page.getByRole("link", { name: "Back to the app", exact: true });
        const surfacesResponse = scenario === "apply_without_open"
          ? page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/ui-surfaces")
            .then((response) => response.finished())
          : undefined;
        await page.goto(`/runs/${runId}`, { waitUntil: "domcontentloaded" });
        if (reviewReadFailed) {
          const action = page.getByRole("button", { name: waiting ? "Approve this change" : "Allow and apply", exact: true });
          const notice = page.getByText("We couldn't check whether this change can still be applied. Try again.", { exact: true });
          const retry = page.getByRole("button", { name: "Retry", exact: true });
          const capsulePath = `/api/v1/capsules/${capsuleId}`;
          await expect(notice).toBeVisible();
          await expect(action).toHaveCount(0);
          reviewRead = "wrong_workspace";
          await retry.click();
          await expect.poll(() => requests.filter(({ path }) => path === capsulePath).length).toBe(2);
          await expect(notice).toBeVisible();
          await expect(action).toHaveCount(0);
          reviewRead = "current";
          await retry.click();
          await expect(action).toBeEnabled();
          await expect(notice).toHaveCount(0);
          expect(mutations).toEqual([]);
          expect(errors).toEqual([]);
          return;
        }
        if (guardedWaiting) {
          const approval = page.getByRole("button", { name: "Approve this change", exact: true });
          const capsulePath = `/api/v1/capsules/${capsuleId}`;
          try {
            await expect.poll(() => healthReads > 0 || guardedCapsule).toBe(true);
            expect(guardedCapsule).toBe(false);
            await expect.poll(() => healthReads).toBe(2);
            await expect(page.getByText("Checking it is ready to apply…", { exact: true })).toBeVisible();
            await expect(approval).toHaveCount(0);
            expect(requests.filter(({ path }) => path === capsulePath)).toEqual([]);
            finishHealth.resolve();
            await expect(page.getByText("Another change was applied first. Review again before applying.", { exact: true })).toBeVisible();
            await expect(page.getByText(rawName, { exact: true })).toBeVisible();
            await expect(approval).toHaveCount(0);
            expect(requests.filter(({ path }) => path === capsulePath)).toEqual([{ path: capsulePath, guarded: false }]);
            expect(healthReads).toBe(2);
            expect(mutations).toEqual([]);
            expect(errors).toEqual([]);
          } finally {
            finishHealth.resolve();
          }
          return;
        }
        if (costHeld) {
          try {
            await expect.poll(() => costReads).toBe(1);
            await expect(backToApp).toHaveAttribute("href", `/apps/${capsuleId}`, { timeout: 2_500 });
            if (planCostRecovery) {
              const apply = page.getByRole("button", { name: "Allow and apply", exact: true });
              await expect(page.getByText("Checking costs…", { exact: true })).toBeVisible();
              await expect(apply).toBeDisabled();
              await page.clock.fastForward(30_100);
              await expect.poll(() => cancelledCostReads).toBe(1);
              releaseCostRead.resolve();
              await expect(page.getByText("Could not load costs. Check pricing with the connected cloud.", { exact: true })).toBeVisible();
              await expect(apply).toBeEnabled();
              const reloadCost = page.getByRole("button", { name: "Reload costs", exact: true });
              await reloadCost.click();
              await expect(page.getByText("This app can't run this action.", { exact: true })).toBeVisible();
              await expect(page.getByRole("button", { name: "Can't apply", exact: true })).toBeDisabled();
              expect(costReads).toBe(2);
            } else {
              await expect(page.getByText("Applied.", { exact: true })).toBeVisible();
            }
            expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}`)).toHaveLength(1);
            expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}/stream`)).toHaveLength(0);
            expect(mutations).toEqual([]);
            expect(errors).toEqual([]);
          } finally {
            releaseCostRead.resolve();
          }
          return;
        }
        if (runType === "plan") {
          await expect(page.getByRole("button", { name: "Allow and apply", exact: true })).toBeVisible();
          await expect.poll(() => costReads).toBe(1);
          await expect(page.getByText("Listed Service", { exact: true })).toBeVisible();
          await expect(page.getByText(rawName, { exact: true })).toHaveCount(0);
          await expect(backToApp).toHaveAttribute("href", `/apps/${capsuleId}`);
          const detailList = page.locator(".wa-diags");
          await page.getByTestId("run-diagnostics-disclosure").locator("summary").click();
          const details = detailList.locator("pre");
          await expect(details).toHaveCount(3);
          await expect(details.nth(0)).toHaveText(JSON.stringify(planTimings));
          for (const index of [1, 2]) {
            await expect(details.nth(index)).toContainText("[REDACTED]");
            await expect(details.nth(index)).not.toContainText(unexpectedCredential);
          }
          expect(requests.filter(({ path }) => path === TAKOSUMI_SHARED_DASHBOARD_SESSION_PATH)).toHaveLength(1);
          expect(requests.filter(({ path }) => path === health)).toHaveLength(1);
          expect(requests.filter(({ path }) => path === `/api/v1/capsules/${capsuleId}/runs`)).toEqual([
            { path: `/api/v1/capsules/${capsuleId}/runs`, guarded: false },
          ]);
          expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}/logs`)).toHaveLength(1);
          expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}/stream` || path === "/api/v1/ui-surfaces")).toEqual([]);
          expect(mutations).toEqual([]);
          expect(errors).toEqual([]);
          return;
        }
        const open = page.getByRole("link", { name: "Open app", exact: true });
        const reload = page.getByRole("button", { name: "Reload screens", exact: true });
        if (historical) {
          const readinessPaths = new Set([
            `/api/v1/capsules/${capsuleId}/state-versions`,
            `/api/v1/capsules/${capsuleId}/activity`,
          ]);
          if (unavailable) {
            await expect(page.getByText("The app's readiness couldn't be checked.", { exact: true })).toBeVisible();
            await expect(backToApp).toHaveAttribute("href", `/apps/${capsuleId}`);
            await expect(open).toHaveCount(0);
            expect(launcherReads).toEqual([]);
            capsuleUnavailable = false;
            await page.clock.runFor(3_100);
          }
          await expect(page.getByText("Applied.", { exact: true })).toBeVisible();
          await expect(page.getByText("The app's state changed after this run.", { exact: true })).toBeVisible();
          await expect(backToApp).toHaveAttribute("href", `/apps/${capsuleId}`);
          // The committed version is immutable. Retrying a failed app read
          // may refresh Activity, but must not repeat the history scan.
          const initialReadCount = unavailable ? 3 : 2;
          await expect.poll(() => requests.filter(({ path }) => readinessPaths.has(path)).length).toBe(initialReadCount);
          expect(requests.filter(({ path }) => path === historyPath)).toHaveLength(1);
          await page.clock.runFor(6_100);
          expect(requests.filter(({ path }) => readinessPaths.has(path))).toHaveLength(initialReadCount);
          await expect(open).toHaveCount(0);
          await expect(reload).toHaveCount(0);
          expect(launcherReads).toEqual([]);
          expect(phoneRequests).toBe(0);
          await backToApp.click();
          await expect(page).toHaveURL((url) => url.pathname === `/apps/${capsuleId}`);
          expect(mutations).toEqual([]);
          expect(errors).toEqual([]);
          return;
        }
        if (scenario === "apply_without_open" || scenario === "destroy_apply") {
          await expect(page.getByText(runType === "apply" ? "Applied." : "Deletion complete.", { exact: true })).toBeVisible();
          if (surfacesResponse) expect(await surfacesResponse).toBeNull();
          expect(phoneRequests).toBe(0);
          expect(launcherReads).toEqual(runType === "apply" ? [`?capsuleId=${capsuleId}`] : []);
          await expect(open).toHaveCount(0);
          await expect(reload).toHaveCount(0);
          await expect(backToApp).toHaveCount(1);
          await expect(backToApp).toHaveAttribute("href", `/apps/${capsuleId}`);
          expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}/cost`)).toEqual([]);
          await backToApp.click();
          await expect(page).toHaveURL((url) => url.pathname === `/apps/${capsuleId}`);
          expect(mutations).toEqual([]);
          expect(errors).toEqual([]);
          return;
        }
        if (phoneCase) {
          const reference = page.getByText("Reference info", { exact: true });
          const referenceTop = () => reference.evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
          let before: number;
          try {
            await expect.poll(() => phoneRequests).toBe(1);
            await expect(open).toHaveAttribute("href", launchUrl);
            await expect(backToApp).toHaveAttribute("href", `/apps/${capsuleId}`);
            await expect(reference).toBeVisible();
            await expect(page.getByTestId("app-phone-qr")).toHaveCount(0);
            before = await referenceTop();
          } finally {
            releasePhone.resolve();
          }
          if (scenario === "apply_phone_delay") {
            await expect(page.getByTestId("app-phone-url")).toHaveText(launchUrl);
            await expect(page.getByTestId("app-phone-qr")).toBeVisible();
            expect(Math.abs(await referenceTop() - before)).toBeLessThan(1);
          } else {
            const retry = page.getByRole("link", { name: "Use on your phone", exact: true });
            await expect(retry).toHaveAttribute("href", `/apps/${capsuleId}#phone`);
            await expect(retry).toHaveAttribute("rel", "external");
          }
          await expect(open).toHaveAttribute("href", launchUrl);
          await expect(backToApp).toHaveCount(1);
          expect(launcherReads).toEqual([`?capsuleId=${capsuleId}`]);
          expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}/logs`)).toHaveLength(1);
          expect(mutations).toEqual([]);
          expect(errors).toEqual([]);
          return;
        }
        const warning = page.getByRole("alert").filter({ hasText: "Couldn't read its screens." });
        if (screenRecovery) {
          try {
            await expect(backToApp).toHaveAttribute("href", `/apps/${capsuleId}`);
            await expect.poll(() => launcherReads.length).toBe(1);
            await expect(open).toHaveCount(0);
            await expect(warning).toHaveCount(0);
            await page.clock.fastForward(30_100);
            await expect(warning).toBeVisible({ timeout: 2_500 });
            await expect.poll(() => cancelledScreenReads).toBe(1);
            releaseScreenRead.resolve();
            const failed = page.waitForResponse((response) =>
              new URL(response.url()).pathname === "/api/v1/ui-surfaces" && response.status() === 503);
            await reload.click();
            await (await failed).finished();
            await expect(warning).toBeVisible();
            await expect(open).toHaveCount(0);
            await reload.click();
            await expect(open).toHaveAttribute("href", launchUrl);
            await expect(warning).toHaveCount(0);
            expect(launcherReads).toEqual(Array(3).fill(`?capsuleId=${capsuleId}`));
            expect(legacyReads).toEqual([]);
            expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}`)).toHaveLength(1);
            expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}/stream`)).toHaveLength(0);
            expect(mutations).toEqual([]);
            expect(errors).toEqual([]);
          } finally {
            releaseScreenRead.resolve();
          }
          return;
        }
        await expect(open).toHaveAttribute("href", launchUrl);
        await expect(warning).toBeVisible();
        await expect(page.getByText("takosumi", { exact: true })).toBeVisible();
        await expect(page.getByText(rawName, { exact: true })).toHaveCount(0);
        await expect(backToApp).toHaveCount(1);
        await expect(backToApp).toHaveAttribute("href", `/apps/${capsuleId}`);
        expect(requests.filter(({ path }) => path === TAKOSUMI_SHARED_DASHBOARD_SESSION_PATH)).toHaveLength(1);
        expect(requests.filter(({ path }) => path === health), JSON.stringify(requests)).toHaveLength(0);
        const normalRunReads = [
          `/api/v1/runs/${runId}`, `/api/v1/runs/${runId}/logs`,
          `/api/v1/capsules/${capsuleId}`, receipt ? exactVersionPath : historyPath,
          `/api/v1/capsules/${capsuleId}/activity`, "/api/v1/ui-surfaces",
        ];
        expect(requests.filter(({ path }) => path === (receipt ? historyPath : exactVersionPath))).toHaveLength(0);
        for (const path of normalRunReads) {
          expect(requests.filter((read) => read.path === path)).toEqual([{ path, guarded: true }]);
        }
        expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}/cost`)).toEqual([]);
        expect(requests.filter(({ path }) => path.startsWith("/api/v1/capsule-configs/") || path === `/api/v1/capsules/${capsuleId}/app`)).toEqual([]);
        expect(requests.filter(({ path }) => path === `/api/v1/runs/${runId}/stream`)).toEqual([]);
        partial = false;
        await reload.click();
        await expect.poll(() => launcherReads.length).toBe(2);
        await expect(warning).toHaveCount(0);
        await expect(open).toHaveAttribute("href", launchUrl);
        await expect(backToApp).toHaveCount(1);
        expect(requests.filter(({ path }) => path === health)).toHaveLength(1);
        expect(requests.filter(({ path }) => path === "/api/v1/ui-surfaces").map((read) => read.guarded)).toEqual([true, false]);
        expect(launcherReads).toEqual([`?capsuleId=${capsuleId}`, `?capsuleId=${capsuleId}`]);
        await page.getByText("Reference info", { exact: true }).click();
        const finished = page.locator("dt").filter({ hasText: /^Finished$/ }).locator("+ dd");
        await expect(finished).toHaveText("-");
        finishedAt = "2026-11-14T00:01:00Z";
        const beforeReturn = requests.length;
        const runPath = `/api/v1/runs/${runId}`;
        await returnToRunTab(page);
        await expect(finished).not.toHaveText("-");
        await expect(open).toHaveAttribute("href", launchUrl);
        expect(requests.slice(beforeReturn).filter(({ path }) => path.startsWith("/api/v1/"))
          // Returning to any protected route first verifies the active account.
          .map(({ path }) => path)).toEqual(["/api/v1/dashboard/bootstrap", runPath]);
        expect(legacyReads).toEqual([]);
        expect(mutations).toEqual([]);
        expect(errors).toEqual([]);
      });
    }
  });
}
