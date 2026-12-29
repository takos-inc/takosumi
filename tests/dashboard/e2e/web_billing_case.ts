import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createTakosumiWellKnownDocument } from "../../../contract/capabilities.ts";

const ACCOUNT = "https://accounts.example.test";
const review = "opaque_review";

function plan(overrides: Record<string, unknown> = {}) {
  return {
    checkoutOrigin: "https://checkout.stripe.com", sandbox: true, state: "unstarted", baseMicros: 2_000_000,
    thresholdMicros: 10_000_000, cardMinimumMicros: 2_000_000,
    maximumMicros: null, basePaidMicros: 0, usage: "0", reserved: "0",
    projected: "0", periodEnd: "2027-01-01T00:00:00.000Z",
    active: { management: false, runtime: false },
    available: ["management", "runtime"], hasPaymentMethod: true,
    canRegisterPayment: false, cancelReviews: {}, ...overrides,
  };
}

async function discovery(page: Page) {
  await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
  await page.route(url => url.pathname === "/.well-known/takosumi", route => route.fulfill({
    json: createTakosumiWellKnownDocument({
      origin: new URL(route.request().url()).origin,
      extensions: ["takosumi.standalone-account.v1", "takosumi.web-billing.v1"],
      endpoints: { "takosumi.standalone-account.v1": ACCOUNT },
    }, true),
  }));
}

export function registerWebBillingCase(mode: string): void {
  test.describe("First-party Web billing", () => {
    test.skip(mode !== "portable", "controlled browser fixture; no live payment");

    test("quote, approve and scoped cancellation stay on usage and re-read Account", async ({ page }) => {
      await discovery(page);
      const commands: Record<string, unknown>[] = [];
      let current = plan();
      let reads = 0;
      let waitingForReceipt = false;
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", async route => {
        const request = route.request();
        expect(request.headers()["x-takosumi-billing"]).toBe("1");
        expect(new URL(request.url()).search).toBe("");
        if (request.method() === "GET") {
          reads++;
          if (waitingForReceipt) {
            waitingForReceipt = false;
            return route.fulfill({ json: { kind: "state", plan: plan({
              state: "pending", maximumMicros: 12_000_000, available: [],
            }) } });
          }
          return route.fulfill({ json: { kind: "state", plan: current } });
        }
        const command = request.postDataJSON() as Record<string, unknown>;
        commands.push(command);
        if (command.kind === "quote") return route.fulfill({ json: {
          kind: "quote", quote: {
            orderId: "opaque_order", review, expiresAt: "2027-01-01T00:00:00.000Z",
            services: ["management"], maximumMicros: 12_000_000,
            baseMicros: 2_000_000, thresholdMicros: 10_000_000,
            cardMinimumMicros: 2_000_000, basePaid: false, priceVersion: "p1",
            rates: [{ service: "management", label: "実行時間", unit: "1 分あたり", amount: "0.032" },
              { service: "management", label: "税", unit: "契約額", amount: "0.2" }],
          },
        } });
        if (command.kind === "approve") {
          waitingForReceipt = true;
          current = plan({ state: "current", maximumMicros: 12_000_000,
            basePaidMicros: 2_000_000, usage: "0.032", reserved: "0.03798725", projected: "2.06998725",
            active: { management: true, runtime: false },
            available: ["runtime"], cancelReviews: { management: "opaque_cancel" },
            breakdown: { management: "0.032", runtime: "0", paidUsage: "0",
              payments: [{ kind: "activation", status: "paid", amount: "2", date: "2026-12-29T00:00:00.000Z" }] } });
          return route.fulfill({ json: { kind: "accepted", action: "approve" } });
        }
        if (command.kind === "cancel") {
          current = plan({ state: "stopped", maximumMicros: 12_000_000, available: ["management", "runtime"] });
          return route.fulfill({ json: { kind: "accepted", action: "cancel" } });
        }
        return route.fulfill({ status: 400, json: { code: "invalid_command" } });
      });
      await page.goto("/account/usage?intent=management");
      const panel = page.getByTestId("web-billing");
      await expect(panel).toBeVisible();
      await expect(panel.getByRole("checkbox", { name: "実行" })).toBeChecked();
      await expect(panel.getByRole("checkbox", { name: "アプリの稼働" })).not.toBeChecked();
      const shotsDir = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
      if (shotsDir) {
        mkdirSync(shotsDir, { recursive: true });
        await page.screenshot({ path: join(shotsDir, "web-billing-desktop.png"), fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({ path: join(shotsDir, "web-billing-narrow.png"), fullPage: true });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        await page.evaluate(() => { localStorage.setItem("tg_theme", "light"); document.documentElement.dataset.theme = "light"; });
        await page.screenshot({ path: join(shotsDir, "web-billing-narrow-light.png"), fullPage: true });
        await page.evaluate(() => { localStorage.setItem("tg_theme", "dark"); document.documentElement.dataset.theme = "dark"; });
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      expect(commands).toHaveLength(0);
      await panel.getByLabel("月間の合計上限（USD）").fill("12.00");
      await panel.getByRole("button", { name: "料金を確認" }).click();
      await expect(panel.getByText("従量料金の内訳（2項目）")).toBeVisible();
      await expect(panel.getByText("実行時間")).toBeVisible();
      await expect(panel.getByText("税")).toBeVisible();
      if (shotsDir) {
        await page.screenshot({ path: join(shotsDir, "web-billing-quote-desktop.png"), fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({ path: join(shotsDir, "web-billing-quote-narrow.png"), fullPage: true });
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      expect(commands[0]?.services).toEqual(["management"]);
      expect(commands[0]?.maximumMicros).toBe(12_000_000);
      await panel.getByRole("button", { name: "この内容で契約" }).click();
      await expect(panel.locator(".web-billing-status")).toHaveAttribute("data-status", "current");
      await expect(panel.getByText("$2.03", { exact: true })).toBeVisible();
      await expect(panel.getByText("$2.06998725", { exact: true })).toHaveCount(0);
      await panel.getByText("明細と支払い履歴").click();
      await expect(panel.getByText("$0.03798725", { exact: false })).toBeVisible();
      await expect(panel.getByText("$2.032", { exact: true })).toBeVisible();
      await expect(panel.getByText("実行の利用額")).toBeVisible();
      await expect(panel.getByText("契約開始")).toBeVisible();
      if (shotsDir) {
        await page.screenshot({ path: join(shotsDir, "web-billing-active-desktop.png"), fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({ path: join(shotsDir, "web-billing-active-narrow.png"), fullPage: true });
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      expect(commands[1]).toMatchObject({ kind: "approve", orderId: "opaque_order", review });
      const connected = page.getByRole("button", { name: "接続先ごとの利用状況" });
      await expect(connected).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator("#connected-cloud-usage")).toHaveCount(0);
      await connected.click();
      await expect(page.locator("#connected-cloud-usage")).toHaveCount(1);
      await connected.click();
      await expect(connected).toHaveAttribute("aria-expanded", "false");
      await panel.getByText("契約内容と解約").click();
      await panel.getByRole("button", { name: "実行を解約" }).click();
      await expect(panel.getByText("新しいインストールや更新には、別の実行先が必要です。", { exact: false })).toBeVisible();
      expect(commands).toHaveLength(2);
      await panel.getByRole("button", { name: "解約を確定" }).click();
      await expect(panel.locator(".web-billing-status")).toHaveAttribute("data-status", "stopped");
      expect(commands[2]).toMatchObject({ kind: "cancel", service: "management", review: "opaque_cancel" });
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(new URL(page.url()).pathname).toBe("/account/usage");
    });

    test("card setup keeps the selected service and cap through Stripe return without approving", async ({ page }) => {
      await discovery(page);
      const commands: Record<string, unknown>[] = [];
      let hasPaymentMethod = false;
      let stateReads = 0;
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() === "GET") {
          stateReads++;
          return route.fulfill({
            json: { kind: "state", plan: plan({ hasPaymentMethod, canRegisterPayment: !hasPaymentMethod,
              previewRates: [{ service: "runtime", label: "Worker · リクエスト（税込）", unit: "100万回", amount: "0.5" }] }) },
          });
        }
        const command = route.request().postDataJSON() as Record<string, unknown>;
        commands.push(command);
        if (command.kind === "payment") return route.fulfill({
          json: { kind: "payment", url: "https://checkout.stripe.com/g/pay/cs_test_fixture#return" },
        });
        if (command.kind === "payment-confirm") {
          hasPaymentMethod = true;
          return route.fulfill({ json: { kind: "accepted", action: "payment-confirm" } });
        }
        if (command.kind === "quote") return route.fulfill({ json: {
          kind: "quote", quote: {
            orderId: "new_order", review, expiresAt: "2027-01-01T00:00:00.000Z",
            services: ["runtime"], maximumMicros: 24_000_000,
            baseMicros: 2_000_000, thresholdMicros: 10_000_000,
            cardMinimumMicros: 2_000_000, basePaid: false, priceVersion: "p1",
            rates: [{ service: "runtime", label: "Worker · リクエスト（税込）", unit: "100万回", amount: "0.5" }],
          },
        } });
        return route.fulfill({ status: 400, json: { code: "invalid_command" } });
      });
      await page.goto("/account/usage?intent=runtime");
      await page.evaluate(() => {
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
        sessionStorage.setItem("takosumi.installBillingReturn.v1", JSON.stringify({
          subject: "sub_portable_e2e", accountId: "sub_portable_e2e", workspaceId: "ws_alpha",
          path: "/new?git=https%3A%2F%2Fgithub.com%2Fexample%2Ffixture.git",
          until: Date.now() + 20 * 60_000,
        }));
      });
      await page.reload();
      const origin = new URL(page.url()).origin;
      await page.route("https://checkout.stripe.com/**", route => route.fulfill({
        contentType: "text/html",
        body: `<a href="${origin}/account/usage?payment=cancelled">Cancel</a><a href="${origin}/account/usage?payment=complete">Complete</a>`,
      }));
      const panel = page.getByTestId("web-billing");
      await expect(panel.getByRole("checkbox", { name: "アプリの稼働" })).toBeChecked();
      await expect(panel.getByRole("link", { name: "インストールに戻る" })).toBeVisible();
      await panel.getByText("従量料金の内訳（1項目）").click();
      await expect(panel.getByText("100万回")).toBeVisible();
      expect(commands).toHaveLength(0);
      await panel.getByText("従量料金の内訳（1項目）").click();
      await panel.getByLabel("月間の合計上限（USD）").fill("1.00");
      await expect(panel.getByRole("button", { name: "支払い方法を登録" })).toBeDisabled();
      await panel.getByLabel("月間の合計上限（USD）").fill("24.00");
      await expect(panel.getByRole("button", { name: "料金を確認" })).toHaveCount(0);
      const cardShotsDir = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
      if (cardShotsDir) {
        mkdirSync(cardShotsDir, { recursive: true });
        await page.screenshot({ path: join(cardShotsDir, "web-billing-card-desktop.png"), fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({ path: join(cardShotsDir, "web-billing-card-narrow.png"), fullPage: true });
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      await panel.getByRole("button", { name: "支払い方法を登録" }).click();
      await expect(page).toHaveURL(/^https:\/\/checkout\.stripe\.com\/g\/pay\//u);
      await page.getByRole("link", { name: "Cancel" }).click();
      await expect(panel.getByRole("checkbox", { name: "アプリの稼働" })).toBeChecked();
      await expect(panel.getByLabel("月間の合計上限（USD）")).toHaveValue("24.00");
      await expect(panel.getByRole("link", { name: "インストールに戻る" })).toBeVisible();
      expect(commands.map(command => command.kind)).toEqual(["payment"]);
      await panel.getByRole("button", { name: "支払い方法を登録" }).click();
      const beforeReturn = stateReads;
      await page.getByRole("link", { name: "Complete" }).click();
      await expect(panel.getByRole("heading", { name: "契約前の確認" })).toBeVisible();
      await expect(panel.getByRole("button", { name: "この内容で契約" })).toBeEnabled();
      await expect(panel.getByText("$24.00")).toBeVisible();
      await expect(panel.getByRole("button", { name: "料金を確認" })).toHaveCount(0);
      await expect(panel.getByRole("link", { name: "インストールに戻る" })).toBeVisible();
      await panel.getByRole("button", { name: "選び直す" }).click();
      await expect(panel.getByRole("checkbox", { name: "アプリの稼働" })).toBeChecked();
      await expect(panel.getByLabel("月間の合計上限（USD）")).toHaveValue("24.00");
      await expect(panel.getByRole("button", { name: "支払い方法を登録" })).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "料金を確認" })).toBeVisible();
      await expect(panel.getByRole("link", { name: "インストールに戻る" })).toBeVisible();
      expect(commands.map(command => command.kind)).toEqual(["payment", "payment", "payment-confirm", "quote"]);
      expect(commands[2]?.requestId).toBe(commands[1]?.requestId);
      expect(commands[3]).toMatchObject({ maximumMicros: 24_000_000, services: ["runtime"] });
      expect(commands[3]?.requestId).not.toBe(commands[2]?.requestId);
      expect(stateReads - beforeReturn).toBe(1);
      expect(new URL(page.url()).searchParams.has("payment")).toBe(false);
    });

    test("returning to changed terms never creates a quote for a different cap or service", async ({ page }) => {
      await discovery(page);
      const commands: string[] = [];
      let registered = false;
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() === "GET") return route.fulfill({ json: {
          kind: "state", plan: plan({ hasPaymentMethod: registered, canRegisterPayment: !registered,
            maximumMicros: registered ? 12_000_000 : null }),
        } });
        const command = route.request().postDataJSON();
        commands.push(command.kind);
        if (command.kind === "payment-confirm") {
          registered = true;
          return route.fulfill({ json: { kind: "accepted", action: "payment-confirm" } });
        }
        return route.fulfill({ status: 409, json: { code: "conflict" } });
      });
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      await expect(panel.getByRole("button", { name: "支払い方法を登録" })).toBeVisible();
      await page.evaluate(() => sessionStorage.setItem("takosumi.web-billing.payment.v1", JSON.stringify({
        subject: "sub_portable_e2e", expiresAt: Date.now() + 15 * 60_000, intent: "runtime",
        requestId: crypto.randomUUID(), quoteRequestId: crypto.randomUUID(), selected: ["runtime"], maximum: "24.00",
      })));
      await page.goto("/account/usage?payment=complete");
      await expect(panel.getByRole("button", { name: "料金を確認" })).toBeVisible();
      await expect(panel.getByText(/現在の月間上限.*12\.00/u)).toBeVisible();
      await expect(panel.getByRole("heading", { name: "契約前の確認" })).toHaveCount(0);
      await page.reload();
      await expect(panel.getByRole("button", { name: "料金を確認" })).toBeVisible();
      expect(commands).toEqual(["payment-confirm"]);
    });

    test("missing integration preserves standalone account link; mobile has no purchase", async ({ page }) => {
      await discovery(page);
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route =>
        route.fulfill({ status: 404, json: { code: "not_found" } }));
      await page.goto("/account/usage");
      await expect(page.getByTestId("web-billing")).toHaveCount(0);
      await expect(page.getByRole("region", { name: "クラウドの契約と明細" })).toBeVisible();
      await page.addInitScript(() => Object.defineProperty(navigator, "userAgentData", {
        configurable: true, value: { mobile: true, platform: "Android" },
      }));
      await page.reload();
      await expect(page.getByTestId("web-billing")).toHaveCount(0);
      await expect(page.getByRole("region", { name: "クラウドの契約と明細" })).toHaveCount(0);
    });
  });
}
