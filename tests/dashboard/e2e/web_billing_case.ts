import { expect, test, type Page, type Route } from "@playwright/test";
import { portableBillingPlan as plan, portableUsageResponse } from "./fixture-data.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createTakosumiWellKnownDocument } from "../../../contract/capabilities.ts";

const ACCOUNT = "https://accounts.example.test";
const review = "opaque_review";

// Width alone never changes checkout visibility. Model the Web browser and
// the app screen separately, with the account / checkout endpoints stubbed.
const iphoneBrowser = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const androidBrowser = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
async function phone(page: Page, userAgent: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(agent => {
    const android = agent.includes("Android");
    Object.defineProperties(navigator, {
      userAgent: { configurable: true, value: agent },
      maxTouchPoints: { configurable: true, value: 5 },
      userAgentData: { configurable: true, value: android ? { platform: "Android", mobile: true } : undefined },
    });
  }, userAgent);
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

const TAKOS = "w-00000000000000a1.apps.example.test";
const CHAT = "w-00000000000000b2.apps.example.test";
const FILES = "w-00000000000000c3.apps.example.test";
const UNKNOWN = "w-00000000000000d4.apps.example.test";
const appRow = (id: string, name: { ja: string; en: string }, hostname: string) => ({
  capsuleId: `cap_${id}`, name: id, displayName: name, role: "owner", ownerDisplayName: "Owner",
  state: "installed", primaryAction: "open",
  screens: [{ interfaceId: `if_${id}`, name: id, url: `https://${hostname}/start` }],
});
const KNOWN_APPS = { json: { apps: [
  appRow("takos", { ja: "Takos", en: "Takos" }, TAKOS),
  appRow("chat", { ja: "ゆるこみゅ", en: "Yurucommu" }, CHAT),
  appRow("files", { ja: "ファイル", en: "Files" }, FILES),
] } };

/** An agreement that is paid again, and the apps that still wait for a resume. */
async function stoppedApps(page: Page, hostnames: string[], names: Parameters<Route["fulfill"]>[0] | Promise<Parameters<Route["fulfill"]>[0]> = KNOWN_APPS, facts: { dataKeptDays?: number } = {}) {
  await discovery(page);
  const host = {
    listed: hostnames, reads: 0, nameReads: 0, resumes: [] as { review: string; handoff: string }[], open: 0, most: 0,
    /** Accept, unless a case answers in another way. */
    answer: async (_hostname: string): Promise<Parameters<Route["fulfill"]>[0] | void> => {},
  };
  await page.route(url => url.pathname === "/api/v1/apps" && !url.searchParams.has("projection"), async route => {
    host.nameReads++;
    await route.fulfill(await names);
  });
  // An empty history reads no names, so every name read is for the resume list.
  await page.route(url => url.pathname === "/api/v1/usage", route =>
    route.fulfill({ json: { ...portableUsageResponse(), usageEvents: [] } }));
  await page.route(url => url.pathname === "/__takosumi/platform/web-billing", async route => {
    if (route.request().method() === "GET") {
      host.reads++;
      return route.fulfill({ json: { kind: "state", plan: plan({
        state: "current", maximumMicros: 12_000_000, basePaidMicros: 2_000_000,
        active: { management: true, runtime: true }, available: [],
        usage: "0.1", reserved: "0", projected: "2.1",
        cancelReviews: { runtime: "opaque_end" }, ...facts,
      }) } });
    }
    const { kind, ...command } = route.request().postDataJSON();
    if (kind === "resume-options") return route.fulfill({ json: {
      kind, handoff: host.listed.length ? "handoff_once" : null,
      items: host.listed.map(hostname => ({
        name: hostname.replaceAll(/w-(\w+)\.apps\.example\.test/gu, "app-$1"), hostname, resources: 4,
        review: `review_${hostname.slice(2, 18)}`,
      })),
    } });
    if (kind !== "resume") return route.fulfill({ status: 400, json: { code: "invalid_command" } });
    host.resumes.push(command);
    host.most = Math.max(host.most, ++host.open);
    const hostname = host.listed.find(item => command.review === `review_${item.slice(2, 18)}`)!;
    const answer = await host.answer(hostname);
    if (!answer) host.listed = host.listed.filter(item => item !== hostname);
    host.open--;
    await route.fulfill(answer ?? { json: { kind: "accepted", action: "resume" } });
  });
  await page.goto("/account/usage");
  const panel = page.getByTestId("web-billing");
  const group = (name = "再開できるアプリ") => panel.getByRole("group", { name });
  return { host, panel, group };
}

/** All services ended. The agreement and its card remain, and the Host pays the
 * next one with that card until a reviewed change puts another one in its place. */
async function endedAgreement(page: Page, facts: Record<string, unknown> = {}) {
  await discovery(page);
  const host = {
    calls: [] as Record<string, unknown>[], usable: false, facts,
    /** Answer as the Host does, unless a case answers in another way. */
    answer: (_kind: string): Parameters<Route["fulfill"]>[0] | "lost" | void => {},
  };
  await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { kind: "state", plan: plan({
      state: "stopped", maximumMicros: 12_000_000, basePaidMicros: 2_000_000, usage: "0.4", projected: "2.4",
      canRegisterPayment: true, hasPaymentMethod: host.usable, ...host.facts,
    }) } });
    const command = route.request().postDataJSON();
    host.calls.push(command);
    const answer = host.answer(command.kind);
    if (answer && answer !== "lost") return route.fulfill(answer);
    if (command.kind === "payment-apply") host.usable = true;
    if (answer === "lost") return route.abort("failed");
    switch (command.kind) {
      case "payment": return route.fulfill({ json: {
        kind: "payment", url: "https://checkout.stripe.com/g/pay/cs_test_fixture#return",
      } });
      // The new card is registered, and the agreement still has the old one.
      case "payment-confirm": case "payment-apply":
        return route.fulfill({ json: { kind: "accepted", action: command.kind } });
      case "payment-review": return route.fulfill({ json: { kind: command.kind, review, charge: null } });
      case "quote": return route.fulfill({ json: { kind: "quote", quote: {
        orderId: "next_order", review, expiresAt: "2027-02-01T00:00:00.000Z",
        services: command.services, maximumMicros: command.maximumMicros,
        baseMicros: 2_000_000, thresholdMicros: 10_000_000, cardMinimumMicros: 2_000_000, basePaid: true, priceVersion: "p1",
        rates: command.services.map((service: string) => ({ service, label: "料金", unit: "1回", amount: "0.5" })),
      } } });
      default: return route.fulfill({ status: 400, json: { code: "invalid_command" } });
    }
  });
  await page.route("https://checkout.stripe.com/**", route => {
    const back = `${new URL(route.request().headers().referer!).origin}/account/usage?payment=`;
    return route.fulfill({ contentType: "text/html",
      body: `<a href="${back}cancelled">Cancel</a><a href="${back}complete">Complete</a>` });
  });
  const panel = page.getByTestId("web-billing");
  return {
    host, panel, kinds: () => host.calls.map(call => call.kind),
    button: (name: string) => panel.getByRole("button", { name, exact: true }),
    hosting: panel.getByRole("checkbox", { name: "アプリの稼働" }),
    execution: panel.getByRole("checkbox", { name: "実行" }),
  };
}

/** Both widths and themes. The pictures are optional, the fit is not. */
async function fits(page: Page, name: string) {
  const size = page.viewportSize()!;
  const dir = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    if (!dir) continue;
    mkdirSync(dir, { recursive: true });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await page.screenshot({ path: join(dir, `${name}-${width}-${theme}.png`), fullPage: true });
    }
  }
  await page.setViewportSize(size);
}

export function registerWebBillingCase(mode: string): void {
  test.describe("First-party Web billing", () => {
    test.skip(mode !== "portable", "controlled browser fixture; no live payment");

    test("a billing refresh locks the old offer and cancellation until the updated state arrives", async ({ page }) => {
      await discovery(page);
      const commands: string[] = [];
      let reads = 0;
      let release!: () => void;
      const next = new Promise<void>(resolve => { release = resolve; });
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", async route => {
        if (route.request().method() !== "GET") {
          commands.push(route.request().postDataJSON().kind);
          return route.fulfill({ status: 409 });
        }
        if (++reads > 1) await next;
        return route.fulfill({ json: { kind: "state", plan: plan({
          state: "current", maximumMicros: reads === 1 ? 12_000_000 : 24_000_000,
          basePaidMicros: 2_000_000, active: { management: true, runtime: false },
          available: ["runtime"], cancelReviews: reads === 1 ? { management: "old_cancel" } : {},
        }) } });
      });
      await page.goto("/account/usage?intent=runtime");
      const panel = page.getByTestId("web-billing");
      const quote = panel.getByRole("button", { name: "料金を確認" });
      const cancel = panel.getByRole("button", { name: "実行を解約" });
      await panel.getByText("支払い方法・契約・解約").click();
      await expect(quote).toBeEnabled();
      await expect(cancel).toBeEnabled();
      try {
        await panel.getByRole("button", { name: "最新の状態を確認" }).click();
        await expect.poll(() => reads).toBe(2);
        expect(await quote.isDisabled()).toBe(true);
        expect(await cancel.isDisabled()).toBe(true);
        expect(await panel.getByRole("checkbox").isDisabled()).toBe(true);
      } finally { release(); }
      await expect(quote).toBeEnabled();
      await expect(panel.locator(".web-billing-cap-current")).toContainText("$24.00");
      await expect(cancel).toHaveCount(0);
      expect(commands).toEqual([]);
    });

    test("returning to pending billing resumes a bounded status read without another purchase", async ({ page }) => {
      await discovery(page);
      const start = Date.now();
      await page.clock.install({ time: start - 60_000 });
      await page.clock.pauseAt(start);
      let reads = 0;
      const commands: string[] = [];
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() !== "GET") {
          commands.push(route.request().postDataJSON().kind);
          return route.fulfill({ status: 409 });
        }
        return route.fulfill({ json: { kind: "state", plan: plan({
          state: ++reads === 1 ? "pending" : "current", maximumMicros: 12_000_000, available: [],
        }) } });
      });
      await page.goto("/account/usage");
      const status = page.getByTestId("web-billing").locator(".web-billing-status");
      await expect(status).toHaveAttribute("data-status", "pending");
      const hidden = (value: boolean) => page.evaluate(hidden => {
        Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
        document.dispatchEvent(new Event("visibilitychange"));
      }, value);
      await hidden(true);
      await page.clock.fastForward(20_000);
      expect(reads).toBe(1);
      await hidden(false);
      await hidden(false);
      await page.clock.runFor(1_100);
      await expect(status).toHaveAttribute("data-status", "current");
      await page.clock.fastForward(30_000);
      expect(reads).toBe(2);
      expect(commands).toEqual([]);
    });

    test("a denied billing limit change keeps the real reason after reading the unchanged limit", async ({ page }) => {
      await discovery(page);
      const commands: string[] = [];
      let reads = 0;
      const current = plan({
        state: "current", maximumMicros: 12_000_000, basePaidMicros: 2_000_000,
        active: { management: true, runtime: false }, available: ["runtime"],
        capChange: { minimumMicros: 2_000_000, maximumMicros: null },
      });
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() === "GET") {
          reads++;
          return route.fulfill({ json: { kind: "state", plan: current } });
        }
        const command = route.request().postDataJSON();
        commands.push(command.kind);
        if (command.kind === "cap-review") return route.fulfill({ json: {
          ...command, previousMaximumMicros: current.maximumMicros, periodEnd: current.periodEnd, review,
        } });
        return route.fulfill({ status: 403, json: { code: "forbidden" } });
      });
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      await panel.getByRole("button", { name: "月間上限を変更" }).click();
      const editor = panel.getByTestId("web-billing-cap-editor");
      await editor.getByLabel("新しい月間上限（USD）").fill("24");
      await editor.getByRole("button", { name: "変更内容を確認" }).click();
      await editor.getByRole("button", { name: "上限を変更", exact: true }).click();
      await expect.poll(() => reads).toBe(2);
      await expect(editor.getByRole("button", { name: "上限を変更", exact: true })).toHaveCount(0);
      await expect(panel.getByRole("alert")).toContainText("この契約を操作する権限がありません");
      await expect(panel.locator(".web-billing-cap-current")).toContainText("$12.00");
      expect(commands).toEqual(["cap-review", "cap-apply"]);
    });

    test("quote, approve and scoped cancellation stay on usage and re-read Account", async ({ page }) => {
      await discovery(page);
      const commands: Record<string, unknown>[] = [];
      let current = plan();
      let reads = 0;
      let waitingForReceipt = false;
      let allowReceipt!: () => void;
      const confirmation = new Promise<void>(resolve => { allowReceipt = resolve; });
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", async route => {
        const request = route.request();
        expect(request.headers()["x-takosumi-billing"]).toBe("1");
        expect(new URL(request.url()).search).toBe("");
        if (request.method() === "GET") {
          reads++;
          if (waitingForReceipt) {
            await confirmation;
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
      await expect(panel.getByRole("heading", { name: "契約前の確認" })).toBeFocused();
      await expect(panel.getByText("基本料の支払いが完了すると利用できます。")).toBeVisible();
      await expect(panel.getByText("解約するまで毎月自動更新されます。")).toBeVisible();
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
      try {
        await expect.poll(() => reads).toBeGreaterThan(1);
        await expect(panel.getByRole("button", { name: "手続き中…" })).toBeDisabled();
        await expect(panel.getByRole("heading", { name: "契約前の確認" })).toBeVisible();
        await expect(panel.getByRole("checkbox")).toHaveCount(0);
        expect(commands.map(item => item.kind)).toEqual(["quote", "approve"]);
      } finally { allowReceipt(); }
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
      await panel.getByText("支払い方法・契約・解約").click();
      await panel.getByRole("button", { name: "実行を解約" }).click();
      await expect(panel.getByText("新しいインストールや更新には、別の実行先が必要です。", { exact: false })).toBeVisible();
      expect(commands).toHaveLength(2);
      await panel.getByRole("button", { name: "解約を確定" }).click();
      await expect(panel.locator(".web-billing-status")).toHaveAttribute("data-status", "stopped");
      expect(commands[2]).toMatchObject({ kind: "cancel", service: "management", review: "opaque_cancel" });
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(new URL(page.url()).pathname).toBe("/account/usage");
    });

    test("the card form stays locked until navigation and becomes usable on return", async ({ page }) => {
      await discovery(page);
      const requests: string[] = [];
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() === "GET") return route.fulfill({ json: {
          kind: "state", plan: plan({ hasPaymentMethod: false, canRegisterPayment: true }),
        } });
        const input = route.request().postDataJSON();
        expect(input.kind).toBe("payment");
        requests.push(input.requestId);
        return route.fulfill({ json: { kind: "payment", url: "https://checkout.stripe.com/g/pay/cs_test_fixture" } });
      });
      await page.route("https://checkout.stripe.com/**", route =>
        route.fulfill({ contentType: "text/html", body: '<p>Test checkout</p>' }));
      await page.goto("/account/usage?intent=runtime");
      const panel = page.getByTestId("web-billing");
      await panel.getByLabel("月間の合計上限（USD）").fill("12");
      const start = panel.getByRole("button", { name: "支払い方法を登録" });
      await start.evaluate(button => {
        window.addEventListener("pagehide", () => {
          const setup = JSON.parse(sessionStorage.getItem("takosumi.web-billing.payment.v1")!);
          sessionStorage.setItem("test.handoff", JSON.stringify({
            locked: (button as HTMLButtonElement).disabled, id: setup.requestId,
          }));
        }, { once: true });
        // Two taps queued together may only register one card handoff.
        (button as HTMLButtonElement).click();
        (button as HTMLButtonElement).click();
      });
      await expect(page.getByText("Test checkout")).toBeVisible();
      await page.goBack();
      const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem("test.handoff")!));
      expect(saved.locked).toBe(true);
      expect(requests).toEqual([saved.id]);
      await expect(panel.getByRole("button", { name: "支払い方法を登録" })).toBeEnabled();
    });

    test("card setup keeps the selected service and cap through Stripe return without approving", async ({ page }) => {
      await checkCardReturn(page);
    });

    test("iPhone browser returns to the same order after cancel or completion", async ({ page }) => {
      await phone(page, iphoneBrowser);
      await checkCardReturn(page, true);
    });

    async function checkCardReturn(page: Page, narrow = false) {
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
      await expect(panel.getByRole("button", { name: "インストールに戻る", exact: true })).toBeVisible();
      await panel.getByText("従量料金の内訳（1項目）").click();
      await expect(panel.getByText("100万回")).toBeVisible();
      expect(commands).toHaveLength(0);
      await panel.getByText("従量料金の内訳（1項目）").click();
      await panel.getByLabel("月間の合計上限（USD）").fill("1.00");
      await expect(panel.getByLabel("月間の合計上限（USD）")).toHaveAttribute("aria-invalid", "true");
      await expect(panel.getByText("基本料を含めて $2.00 以上", { exact: false })).toBeVisible();
      await expect(panel.getByRole("button", { name: "支払い方法を登録" })).toBeDisabled();
      await panel.getByLabel("月間の合計上限（USD）").fill("24.00");
      await expect(panel.getByRole("button", { name: "料金を確認" })).toHaveCount(0);
      const cardShotsDir = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
      if (cardShotsDir && !narrow) {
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
      await expect(panel.getByRole("button", { name: "インストールに戻る", exact: true })).toBeVisible();
      expect(commands.map(command => command.kind)).toEqual(["payment"]);
      await panel.getByRole("button", { name: "支払い方法を登録" }).click();
      const beforeReturn = stateReads;
      await page.getByRole("link", { name: "Complete" }).click();
      await expect(panel.getByRole("heading", { name: "契約前の確認" })).toBeVisible();
      await expect(panel.getByRole("button", { name: "この内容で契約" })).toBeEnabled();
      await expect(panel.getByText("$24.00")).toBeVisible();
      await expect(panel.getByRole("button", { name: "料金を確認" })).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "インストールに戻る", exact: true })).toBeVisible();
      await panel.getByRole("button", { name: "選び直す" }).click();
      await expect(panel.getByRole("checkbox", { name: "アプリの稼働" })).toBeChecked();
      await expect(panel.getByLabel("月間の合計上限（USD）")).toHaveValue("24.00");
      await expect(panel.getByRole("button", { name: "支払い方法を登録" })).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "料金を確認" })).toBeVisible();
      await expect(panel.getByRole("button", { name: "インストールに戻る", exact: true })).toBeVisible();
      expect(commands.map(command => command.kind)).toEqual(["payment", "payment", "payment-confirm", "quote"]);
      expect(commands[2]?.requestId).toBe(commands[1]?.requestId);
      expect(commands[3]).toMatchObject({ maximumMicros: 24_000_000, services: ["runtime"] });
      expect(commands[3]?.requestId).not.toBe(commands[2]?.requestId);
      expect(stateReads - beforeReturn).toBe(1);
      expect(new URL(page.url()).searchParams.has("payment")).toBe(false);
    }

    test("checkout can return to the original space after a different selection, with a fresh access check", async ({ page }) => {
      await discovery(page);
      const commands: string[] = [];
      const lookups: string[] = [];
      let allowed = false;
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        const request = route.request();
        if (request.method() === "GET") return route.fulfill({ json: { kind: "state", plan: plan() } });
        commands.push(request.postDataJSON().kind);
        return route.fulfill({ status: 400 });
      });
      await page.route(url => url.pathname.endsWith("/workspaces/ws_alpha"), route => {
        lookups.push(route.request().method());
        return allowed
          ? route.fulfill({ json: { workspace: { id: "ws_alpha", displayName: "Alpha" } } })
          : route.fulfill({ status: 403, json: { code: "forbidden" } });
      });
      await page.goto("/account/usage");
      await expect(page.getByTestId("web-billing").getByRole("button", { name: "料金を確認" })).toBeVisible();
      await page.evaluate(() => {
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_other");
        sessionStorage.setItem("takosumi.installBillingReturn.v1", JSON.stringify({
          subject: "sub_portable_e2e", accountId: "sub_portable_e2e", workspaceId: "ws_alpha",
          path: "/new?git=https%3A%2F%2Fgithub.com%2Fexample%2Ffixture.git&path=deploy%2Fapp",
          until: Date.now() + 20 * 60_000,
        }));
      });
      await page.goto("/account/usage?payment=cancelled");
      const panel = page.getByTestId("web-billing");
      const back = panel.getByRole("button", { name: "元のスペースでインストールに戻る" });
      await expect(back).toBeVisible();
      expect(lookups).toEqual([]);
      await back.click();
      await expect(panel.getByRole("alert")).toContainText("元のスペース");
      await expect(page).toHaveURL(/\/account\/usage$/u);
      expect(await page.evaluate(() => localStorage.getItem("takosumi.currentWorkspaceId"))).not.toBe("ws_alpha");
      // The account shell can also clear the stored selection while the user is away.
      await page.evaluate(() => localStorage.removeItem("takosumi.currentWorkspaceId"));
      await page.reload();
      const resume = panel.getByRole("button", { name: "インストールに戻る", exact: true });
      await resume.click();
      await expect(panel.getByRole("alert")).toContainText("元のスペース");
      await expect(page).toHaveURL(/\/account\/usage$/u);
      expect(lookups).toEqual(["GET", "GET"]);
      allowed = true;
      await resume.click();
      await expect(page).toHaveURL(/\/new\?git=.*fixture\.git&path=deploy%2Fapp$/u);
      expect(await page.evaluate(() => sessionStorage.getItem("takosumi.installBillingReturn.v1"))).toBeNull();
      expect(lookups.slice(0, 3)).toEqual(["GET", "GET", "GET"]);
      expect(commands).toEqual([]);
    });

    test("a draft belonging to another billing account cannot confirm a card on return", async ({ page }) => {
      await discovery(page);
      const commands: string[] = [];
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        const request = route.request();
        if (request.method() === "GET") return route.fulfill({ json: { kind: "state",
          plan: plan({ hasPaymentMethod: false, canRegisterPayment: true }) } });
        commands.push(request.postDataJSON().kind);
        return route.fulfill({ status: 409 });
      });
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      await expect(panel.getByRole("button", { name: "支払い方法を登録" })).toBeVisible();
      await page.evaluate(() => sessionStorage.setItem("takosumi.web-billing.payment.v1", JSON.stringify({
        subject: "sub_portable_e2e", accountId: "another-account", expiresAt: Date.now() + 12 * 60_000,
        requestId: crypto.randomUUID(), quoteRequestId: crypto.randomUUID(), selected: ["runtime"], maximum: "24.00",
      })));
      await page.goto("/account/usage?payment=complete");
      await expect(panel.getByRole("button", { name: "支払い方法を登録" })).toBeVisible();
      await expect(panel.getByLabel("月間の合計上限（USD）")).not.toHaveValue("24.00");
      await expect(panel.getByRole("button", { name: "カード登録を確認" })).toHaveCount(0);
      expect(commands).toEqual([]);
    });

    test("hosting limits are checked before opening payment and follow the selected service", async ({ page }) => {
      await discovery(page);
      const commands: string[] = [];
      let current: Record<string, unknown> = plan({
        hasPaymentMethod: false, canRegisterPayment: true,
        runtimeCap: { minimumMicros: 3_000_000, maximumMicros: 1_002_000_000 },
      });
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        const request = route.request();
        if (request.method() === "GET") return route.fulfill({ json: { kind: "state", plan: current } });
        commands.push(request.postDataJSON().kind);
        return route.fulfill({ status: 400 });
      });
      await page.goto("/account/usage?intent=both");
      const panel = page.getByTestId("web-billing");
      const cap = panel.getByLabel("月間の合計上限（USD）");
      const register = panel.getByRole("button", { name: "支払い方法を登録" });
      const range = panel.getByText("基本料込みで $3.00〜$1,002.00", { exact: false });
      for (const amount of ["2", "2.99", "1002.01", "1e3"]) {
        await cap.fill(amount);
        await expect(register).toBeDisabled();
        await expect(cap).toHaveAttribute("aria-invalid", "true");
        await expect(range).toBeVisible();
      }
      for (const amount of ["3", "1002.00"]) {
        await cap.fill(amount);
        await expect(register).toBeEnabled();
        await expect(cap).toHaveAttribute("aria-invalid", "false");
      }
      await cap.fill("2.99");
      await panel.getByRole("checkbox", { name: "アプリの稼働" }).uncheck();
      await expect(register).toBeEnabled();
      await cap.fill("2");
      await expect(panel.getByText("従量分は使えません。", { exact: false })).toBeVisible();
      current = { ...current, hasPaymentMethod: true, maximumMicros: 2_990_000,
        active: { management: true, runtime: false }, available: ["runtime"], state: "current" };
      await page.reload();
      await expect(panel.getByRole("button", { name: "料金を確認" })).toBeDisabled();
      await expect(panel.getByRole("alert")).toContainText("今の上限では追加できません。");
      await expect(panel.getByRole("link", { name: "接続を管理" })).toHaveAttribute("href", "/connections");
      expect(commands).toHaveLength(0);
    });

    test("zero usage headroom stays explicit at final review", async ({ page }) => {
      await discovery(page);
      const commands: string[] = [];
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        const request = route.request();
        if (request.method() === "GET") return route.fulfill({ json: { kind: "state", plan: plan() } });
        commands.push(request.postDataJSON().kind);
        return route.fulfill({ json: { kind: "quote", quote: {
          orderId: "empty_cap", review, expiresAt: "2030-01-01T00:00:00.000Z",
          services: ["management"], maximumMicros: 2_000_000, baseMicros: 2_000_000,
          thresholdMicros: 10_000_000, cardMinimumMicros: 500_000, basePaid: false, priceVersion: "p1",
          rates: [{ service: "management", label: "実行時間", unit: "1 分", amount: "0.01" }],
        } } });
      });
      await page.goto("/account/usage?intent=management");
      const panel = page.getByTestId("web-billing");
      await panel.getByLabel("月間の合計上限（USD）").fill("2");
      await panel.getByRole("button", { name: "料金を確認" }).click();
      const group = panel.getByRole("group", { name: "契約前の確認" });
      await expect(group.getByText("従量分は使えません。", { exact: false })).toBeVisible();
      await group.getByRole("button", { name: "選び直す" }).click();
      await expect(panel.getByLabel("月間の合計上限（USD）")).toHaveValue("2");
      expect(commands).toEqual(["quote"]);
    });

    test("an execution-only customer can change the limit before adding hosting without buying automatically", async ({ page }) => {
      await discovery(page);
      await phone(page, iphoneBrowser);
      const calls: Record<string, unknown>[] = [];
      let maximumMicros = 2_000_000;
      const periodEnd = "2027-02-01T00:00:00.000Z";
      let reads = 0;
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", async route => {
        const request = route.request();
        if (request.method() === "GET") {
          reads++;
          return route.fulfill({ json: { kind: "state", plan: plan({
            state: "current", maximumMicros, periodEnd, basePaidMicros: 2_000_000, projected: "2",
            active: { management: true, runtime: false }, available: ["runtime"], canRegisterPayment: true,
            cancelReviews: { management: "cancel_execution" }, capChange: { minimumMicros: 2_000_000, maximumMicros: null },
            runtimeCap: { minimumMicros: 3_000_000, maximumMicros: 1_002_000_000 },
          }) } });
        }
        const command = request.postDataJSON();
        calls.push(command);
        if (command.kind === "cap-review") return route.fulfill({ json: {
          ...command, previousMaximumMicros: maximumMicros, periodEnd, review: "grant_cap_once",
        } });
        if (command.kind === "cap-apply" && command.review === "grant_cap_once") {
          maximumMicros = command.maximumMicros;
          // The provider already applied it. Force a read-back, never a second write.
          return route.abort("failed");
        }
        return route.fulfill({ status: 409 });
      });
      await page.goto("/account/usage?intent=runtime");
      const panel = page.getByTestId("web-billing");
      const change = panel.getByRole("button", { name: "月間上限を変更", exact: true });
      await expect(panel.getByRole("button", { name: "料金を確認" })).toBeDisabled();
      await expect(panel.getByRole("link", { name: "接続先を開く" })).toHaveCount(0);
      await change.click();
      const editor = panel.getByTestId("web-billing-cap-editor");
      const amount = editor.getByLabel("新しい月間上限（USD）");
      const review = editor.getByRole("button", { name: "変更内容を確認" });
      await expect(amount).toHaveValue("2");
      await expect(review).toBeDisabled();
      await expect(panel.getByText("支払い方法・契約・解約")).toHaveCount(0);
      for (const invalid of ["2.99", "1e3", "1002.01", "3.999"]) {
        await amount.fill(invalid);
        await expect(review).toBeDisabled();
      }
      await amount.fill("12");
      await expect(review).toBeEnabled();
      await editor.getByRole("button", { name: "やめる" }).click();
      expect(calls).toEqual([]);
      await change.click();
      await amount.fill("12");
      await review.click();
      await expect(editor.getByText("$12.00", { exact: true })).toBeVisible();
      await expect(editor.getByText("今期の利用額")).toBeVisible();
      await expect(editor.getByText("別途確保中")).toBeVisible();
      await expect(editor.getByText("上限の変更だけで課金や実行は始まりません。", { exact: false })).toBeVisible();
      expect(calls).toEqual([{ kind: "cap-review", maximumMicros: 12_000_000 }]);
      const shots = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, "web-limit-390.png") });
      }
      await page.setViewportSize({ width: 320, height: 680 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await editor.getByRole("button", { name: "上限を変更", exact: true }).click();
      await expect(panel.getByText("月間上限を変更しました。")).toBeVisible();
      await expect(editor).toHaveCount(0);
      await expect(panel.getByRole("checkbox", { name: "アプリの稼働" })).toBeChecked();
      await expect(panel.getByRole("button", { name: "料金を確認" })).toBeEnabled();
      await expect(panel.getByText("$12.00", { exact: true })).toBeVisible();
      expect(reads).toBe(2);
      expect(calls).toEqual([
        { kind: "cap-review", maximumMicros: 12_000_000 },
        { kind: "cap-apply", maximumMicros: 12_000_000, review: "grant_cap_once" },
      ]);
    });

    test("a stale monthly limit review cannot change a different contract or leave the view stuck", async ({ page }) => {
      await discovery(page);
      const calls: string[] = [];
      let hosting = false;
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", async route => {
        const request = route.request();
        if (request.method() === "GET") return route.fulfill({ json: { kind: "state", plan: plan({
          state: "current", maximumMicros: 12_000_000, basePaidMicros: 2_000_000,
          active: { management: true, runtime: hosting }, available: hosting ? [] : ["runtime"],
          usage: "0.10000001", reserved: "0.3", projected: "2.40000001",
          ...(hosting ? {} : { capChange: { minimumMicros: 2_410_000, maximumMicros: null } }),
        }) } });
        const command = request.postDataJSON();
        calls.push(command.kind);
        if (command.kind === "resume-options")
          return route.fulfill({ json: { kind: "resume-options", handoff: null, items: [] } });
        hosting = true;
        return route.fulfill({ json: {
          kind: "cap-review", maximumMicros: 2_410_000, previousMaximumMicros: 12_000_000,
          periodEnd: "2027-02-01T00:00:00.000Z", review: "wrong_period",
        } });
      });
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      const change = panel.getByRole("button", { name: "月間上限を変更" });
      await change.click();
      const editor = panel.getByTestId("web-billing-cap-editor");
      const input = editor.getByLabel("新しい月間上限（USD）");
      await input.fill("2.40");
      await expect(editor.getByRole("button", { name: "変更内容を確認" })).toBeDisabled();
      await input.fill("2.41");
      await editor.getByRole("button", { name: "変更内容を確認" }).click();
      await expect(panel.getByText("状態が変わりました。", { exact: false })).toBeVisible();
      await expect(editor).toHaveCount(0);
      await expect(change).toHaveCount(0);
      await expect(panel.getByText("支払い方法・契約・解約")).toBeVisible();
      await expect.poll(() => calls).toEqual(["cap-review", "resume-options"]);
    });

    for (const [lang, words] of [["ja", {
      hint: "上限に達すると、稼働中のアプリの新しい書込みなどが止まります。アプリを動かしたまま、上限を上げられます。",
      change: "月間上限を変更", input: "新しい月間上限（USD）", range: "$13.00〜$1,002.00 の範囲で設定できます。",
      only: "アプリの稼働中は、上限を下げられません。", review: "変更内容を確認", apply: "上限を変更",
      effect: "今期から毎月適用します。変更するだけでは請求されません。上限で止まったアプリは自動で再開します。",
      done: "月間上限を上げました。上限で止まったアプリは自動で再開します。",
    }], ["en", {
      hint: "At the limit, running apps can no longer save new data and may stop. You can raise the limit while they run.",
      change: "Change monthly limit", input: "New monthly limit (USD)", range: "Choose an amount from $13.00 to $1,002.00.",
      only: "You cannot lower the limit while apps are running.", review: "Review change", apply: "Change limit",
      effect: "This limit applies now and in future months. The change itself costs nothing. Apps that stopped at the limit start again automatically.",
      done: "Monthly limit raised. Apps that stopped at the limit start again automatically.",
    }]] as const) test(`a customer raises the monthly limit while the apps run (${lang})`, async ({ page }) => {
      await discovery(page);
      await page.addInitScript(value => localStorage.setItem("tg_lang", value), lang);
      await phone(page, iphoneBrowser);
      const calls: Record<string, unknown>[] = [];
      let maximumMicros = 12_000_000;
      const periodEnd = "2027-02-01T00:00:00.000Z";
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", async route => {
        const request = route.request();
        if (request.method() === "GET") return route.fulfill({ json: { kind: "state", plan: plan({
          state: "current", maximumMicros, periodEnd, basePaidMicros: 2_000_000,
          active: { management: true, runtime: true }, available: [], usage: "9.99", reserved: "0", projected: "11.99",
          cancelReviews: { management: "end_execution", runtime: "end_hosting" },
          capChange: { minimumMicros: maximumMicros + 1_000_000, maximumMicros: 1_002_000_000 },
        }) } });
        const command = request.postDataJSON();
        if (command.kind === "resume-options")
          return route.fulfill({ json: { kind: "resume-options", handoff: null, items: [] } });
        calls.push(command);
        if (command.kind === "cap-review") return route.fulfill({ json: {
          ...command, previousMaximumMicros: maximumMicros, periodEnd, review: "raise_once",
        } });
        maximumMicros = command.maximumMicros;
        return route.fulfill({ json: { kind: "accepted", action: "cap-apply" } });
      });
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      const hint = panel.getByTestId("web-billing-near-cap");
      await expect(hint).toHaveText(words.hint);
      await panel.getByRole("button", { name: words.change, exact: true }).click();
      const editor = panel.getByTestId("web-billing-cap-editor");
      await expect(editor).toContainText(words.range);
      await expect(editor).toContainText(words.only);
      const amount = editor.getByLabel(words.input);
      const review = editor.getByRole("button", { name: words.review });
      for (const invalid of ["11", "12", "12.99", "1002.01"]) {
        await amount.fill(invalid);
        await expect(review).toBeDisabled();
      }
      await amount.fill("20");
      await review.click();
      await expect(editor.getByText("$12.00", { exact: true })).toBeVisible();
      await expect(editor.getByText("$20.00", { exact: true })).toBeVisible();
      await expect(editor.getByText(words.effect, { exact: true })).toBeVisible();
      const shots = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, `web-limit-raise-${lang}-390.png`) });
      }
      await page.setViewportSize({ width: 320, height: 680 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await editor.getByRole("button", { name: words.apply, exact: true }).click();
      await expect(panel.getByText(words.done, { exact: true })).toBeVisible();
      await expect(editor).toHaveCount(0);
      await expect(hint).toHaveCount(0);
      await expect(panel.locator(".web-billing-cap-current")).toContainText("$20.00");
      expect(calls).toEqual([
        { kind: "cap-review", maximumMicros: 20_000_000 },
        { kind: "cap-apply", maximumMicros: 20_000_000, review: "raise_once" },
      ]);
    });

    test("a running app near its monthly limit says what stops, also while a payment is open", async ({ page }) => {
      await discovery(page);
      let projected = "9.5";
      let runtime = true;
      let state: "current" | "pending" | "failed" = "current";
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route =>
        route.request().method() === "GET"
          ? route.fulfill({ json: { kind: "state", plan: plan({
            state, maximumMicros: 12_000_000, basePaidMicros: 2_000_000,
            active: { management: true, runtime }, available: runtime ? [] : ["runtime"],
            usage: (Number(projected) - 2).toFixed(1), reserved: "0", projected,
          }) } })
          : route.fulfill({ json: { kind: "resume-options", handoff: null, items: [] } }));
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      const hint = panel.getByTestId("web-billing-near-cap");
      await expect(panel).toContainText("上限まであと $2.50");
      await expect(hint).toHaveCount(0);
      projected = "11.5";
      await page.reload();
      await expect(hint).toHaveText("上限に達すると、稼働中のアプリの新しい書込みなどが止まります。");
      for (state of ["pending", "failed"] as const) {
        await page.reload();
        await expect(hint).toHaveText("支払いが終わると、月間上限を上げられます。");
      }
      state = "current";
      // Without running apps the limit has its own edit button.
      runtime = false;
      await page.reload();
      await expect(panel).toContainText("上限まであと $0.50");
      await expect(hint).toHaveCount(0);
    });

    test("resuming an app says that it started, and says so when it failed", async ({ page }) => {
      await page.clock.install();
      const { host, panel, group } = await stoppedApps(page, [UNKNOWN]);
      const started = panel.getByRole("status").filter({ hasText: `${UNKNOWN} を再開しています。` });
      const failed = panel.getByRole("alert").filter({ hasText: `${UNKNOWN} を再開できませんでした。` });
      const start = () => group().getByRole("button", { name: "再開", exact: true }).click();
      await start();
      await expect(started).toBeVisible();
      await expect(group()).toHaveCount(0);
      // The Host puts an app back in the list only after its start failed.
      host.listed = [UNKNOWN];
      await page.clock.runFor(8_500);
      await expect(failed).toBeVisible();
      await expect(started).toHaveCount(0);
      await start();
      await expect(failed).toHaveCount(0);
      await expect(started).toBeVisible();
      await page.clock.runFor(60_000);
      await expect(started).toBeVisible();
      await expect(failed).toHaveCount(0);
      expect(host.resumes).toHaveLength(2);
    });

    test("stopped apps have their names, and the chosen ones resume one after the other", async ({ page }) => {
      await page.clock.install();
      const { host, panel, group } = await stoppedApps(page, [`${TAKOS}, ${CHAT}`, FILES, UNKNOWN]);
      const rows = group().locator("label");
      await expect(rows.nth(0).locator("strong")).toHaveText("Takos、ゆるこみゅ");
      await expect(rows.nth(0).locator("small")).toHaveText(`${TAKOS}, ${CHAT}`);
      await expect(rows.nth(1).locator("strong")).toHaveText("ファイル");
      await expect(rows.nth(1).locator("small")).toHaveText(FILES);
      // Takosumi does not know this one. Its address stands alone, once.
      expect(await rows.nth(2).innerText()).toBe(UNKNOWN);
      await expect(group()).not.toContainText("資源");
      const boxes = group().getByRole("checkbox");
      await expect(boxes).toHaveCount(3);
      for (const box of await boxes.all()) await expect(box).toBeChecked();
      const all = group().getByRole("button", { name: "4個のアプリを再開", exact: true });
      await expect(all).toBeEnabled();
      const shots = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
      const shoot = async (name: string) => {
        if (!shots) return;
        mkdirSync(shots, { recursive: true });
        for (const width of [1280, 360]) for (const theme of ["light", "dark"]) {
          await page.setViewportSize({ width, height: 1300 });
          await page.evaluate(value => {
            document.documentElement.dataset.theme = value;
            document.documentElement.style.colorScheme = value;
          }, theme);
          await panel.screenshot({ path: join(shots, `resume-${name}-${width}-${theme}.png`) });
        }
        await page.setViewportSize({ width: 1280, height: 900 });
      };
      await shoot("all");
      await boxes.nth(0).uncheck();
      await expect(group().getByRole("button", { name: "2個のアプリを再開", exact: true })).toBeEnabled();
      await boxes.nth(1).uncheck();
      await expect(group().getByRole("button", { name: "再開", exact: true })).toBeEnabled();
      await boxes.nth(2).uncheck();
      await expect(group().getByRole("button", { name: "再開", exact: true })).toBeDisabled();
      await boxes.nth(0).check();
      await expect(group().getByRole("button", { name: "2個のアプリを再開", exact: true })).toBeEnabled();
      await boxes.nth(2).check();

      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      host.answer = () => held;
      await group().getByRole("button", { name: "3個のアプリを再開", exact: true }).click();
      await expect(group().getByRole("button", { name: "手続き中…", exact: true })).toBeDisabled();
      await expect(boxes.nth(1)).toBeDisabled();
      await expect.poll(() => host.resumes.length).toBe(1);
      expect(host.reads).toBe(1);
      release();
      const started = panel.getByRole("status").filter({ hasText: "再開しています" });
      await expect(started).toHaveText(`Takos、ゆるこみゅ、${UNKNOWN} を再開しています。1分ほどで開けるようになります。`);
      await expect(started.locator("..")).toBeFocused();
      await expect(panel.getByRole("alert")).toHaveCount(0);
      expect(host.resumes).toEqual([TAKOS, UNKNOWN].map(item => ({ review: `review_${item.slice(2, 18)}`, handoff: "handoff_once" })));
      expect(host.most).toBe(1);
      expect(host.reads).toBe(2);
      // The app that was left out stays left out.
      await expect(boxes).toHaveCount(1);
      await expect(boxes).not.toBeChecked();
      await boxes.focus();
      host.listed = [UNKNOWN, FILES];
      await page.clock.runFor(8_500);
      await expect(panel.getByRole("alert")).toHaveText(`${UNKNOWN} を再開できませんでした。もう一度お試しください。`);
      await expect(started).toHaveText("Takos、ゆるこみゅ を再開しています。1分ほどで開けるようになります。");
      await shoot("result");
      // A new list neither drops the choice nor the focus of its row.
      await expect(rows.filter({ hasText: "ファイル" }).getByRole("checkbox")).toBeFocused();
      await expect(rows.filter({ hasText: "ファイル" }).getByRole("checkbox")).not.toBeChecked();
      await expect(rows.filter({ hasText: UNKNOWN }).getByRole("checkbox")).toBeChecked();
      expect(host.nameReads).toBe(1);
    });

    test("one refused app does not stop the others, and a lost answer is no refusal (en)", async ({ page }) => {
      const { host, panel, group } = await stoppedApps(page, [TAKOS, CHAT, FILES]);
      await page.evaluate(() => localStorage.setItem("tg_lang", "en"));
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.reload();
      const list = group("Apps available to resume");
      host.answer = async hostname => {
        if (hostname === CHAT) return { status: 409, json: { code: "changed" } };
        if (hostname !== FILES) return;
        // The Host moved this app, and its answer did not arrive.
        host.listed = host.listed.filter(item => item !== FILES);
        return { status: 503, json: { code: "unavailable" } };
      };
      await page.setViewportSize({ width: 320, height: 680 });
      await expect(list.locator("strong")).toHaveText(["Takos", "Yurucommu", "Files"]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      const reads = host.reads;
      await list.getByRole("button", { name: "Resume 3 apps", exact: true }).click();
      await expect(panel.getByRole("status").filter({ hasText: "Resuming" })).toHaveText("Resuming Takos and Files. This takes about a minute.");
      await expect(panel.getByRole("alert")).toHaveText("Yurucommu could not be resumed. Please try again.");
      expect(host.resumes).toHaveLength(3);
      expect(host.reads).toBe(reads + 1);
      await expect(list.getByRole("checkbox")).toBeChecked();
      await expect(list.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
    });

    test("the resume list does not wait for the names and works without them", async ({ page }) => {
      let answer!: (value: { status: number; json: unknown }) => void;
      const { host, panel, group } = await stoppedApps(page, [`${TAKOS}, ${CHAT} +3`, FILES],
        new Promise(resolve => { answer = resolve; }));
      await expect.poll(() => host.nameReads).toBe(1);
      const check = async () => {
        expect(await group().locator("label").allInnerTexts()).toEqual([`${TAKOS}、${CHAT} +3`, FILES]);
        await expect(group().getByRole("button", { name: "6個のアプリを再開", exact: true })).toBeEnabled();
      };
      await check();
      const failed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/apps");
      answer({ status: 503, json: { error: { code: "unavailable" } } });
      await (await failed).finished();
      await check();
      await group().getByRole("checkbox").first().uncheck();
      await group().getByRole("button", { name: "再開", exact: true }).click();
      await expect(panel.getByRole("status").filter({ hasText: `${FILES} を再開しています。` })).toBeVisible();
      expect(host.resumes).toHaveLength(1);
    });

    for (const dataKeptDays of [45, undefined]) {
      test(`before the end of hosting the customer reads what happens to the data (${dataKeptDays ?? "no end"})`, async ({ page }) => {
        const { panel } = await stoppedApps(page, [], KNOWN_APPS, { dataKeptDays });
        await panel.getByText("支払い方法・契約・解約").click();
        await panel.getByRole("button", { name: "アプリの稼働を解約" }).click();
        await expect(panel.getByText("再開するには、契約し直してアプリを選んでください。", { exact: false })).toBeVisible();
        await expect(panel.getByText("日間残ります", { exact: false })).toHaveText(
          dataKeptDays ? ["保存したデータは、少なくとも45日間残ります。その後は削除され、元に戻せません。"] : []);
      });
    }

    test("no app is resumed after the customer signs out", async ({ page }) => {
      const { host, group } = await stoppedApps(page, [TAKOS, CHAT, FILES]);
      let signedOut = false;
      await page.route(url => url.pathname === "/api/v1/account/session/me", route => {
        if (route.request().method() !== "DELETE") return route.fallback();
        signedOut = true;
        return route.fulfill({ status: 204 });
      });
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      host.answer = () => held;
      await group().getByRole("button", { name: "3個のアプリを再開", exact: true }).click();
      await expect.poll(() => host.resumes.length).toBe(1);
      const answered = page.waitForResponse(response => response.request().postData()?.includes('"resume"') === true);
      await page.getByRole("button", { name: "ユーザーメニュー" }).click();
      await page.getByRole("button", { name: "サインアウト", exact: true }).click();
      await expect(page).toHaveURL(url => url.pathname === "/sign-in");
      expect(signedOut).toBe(true);
      release();
      await answered;
      await page.waitForTimeout(500);
      expect(host.resumes).toHaveLength(1);
    });

    test("iPhone Safari shows the quoted renewal, all rates and the shared base fee before accepting", async ({ page }) => {
      await phone(page, iphoneBrowser);
      await discovery(page);
      const commands: string[] = [];
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() === "GET") return route.fulfill({ json: {
          kind: "state", plan: plan({
            state: "current", active: { management: true, runtime: false }, available: ["runtime"],
            cancelReviews: { management: "cancel" }, maximumMicros: 12_000_000, basePaidMicros: 2_000_000,
            usage: "3.25", reserved: "0.1", projected: "5.35",
          }),
        } });
        const command = route.request().postDataJSON();
        commands.push(command.kind);
        if (command.kind === "resume-options") return route.fulfill({ json: { kind: "resume-options", handoff: null, items: [] } });
        if (command.kind !== "quote") return route.fulfill({ status: 400 });
        return route.fulfill({ json: {
          kind: "quote", quote: {
            orderId: "add_hosting", review, expiresAt: "2030-01-01T00:00:00.000Z",
            services: ["runtime"], maximumMicros: 12_000_000, baseMicros: 2_000_000,
            thresholdMicros: 8_000_000, cardMinimumMicros: 500_000, basePaid: true, priceVersion: "p2",
            rates: Array.from({ length: 25 }, (_, i) => ({
              service: "runtime", label: `保存と読み取り・項目 ${i + 1}`, unit: "100万回", amount: "0.00123456",
            })),
          },
        } });
      });
      await page.goto("/account/usage?intent=runtime");
      const panel = page.getByTestId("web-billing");
      await panel.getByRole("button", { name: "料金を確認" }).click();
      const group = panel.getByRole("group", { name: "契約前の確認" });
      await expect(group.getByText("追加の基本料は $0.00", { exact: false })).toBeVisible();
      await expect(group.getByText("今期の利用額 $5.25　別途確保中 $0.10")).toBeVisible();
      await expect(group.getByText("解約するまで毎月自動更新されます。")).toBeVisible();
      await expect(group.getByText("従量分は $8.00 ごと", { exact: false })).toBeVisible();
      await expect(panel.getByText("従量分は $10.00 ごと", { exact: false })).toHaveCount(0);
      await expect(group.getByText("残額が $0.50 未満", { exact: false })).toBeVisible();
      await expect(panel.getByText("支払い方法・契約・解約")).toHaveCount(0);
      const list = group.getByRole("region", { name: "従量料金の内訳（25項目）" });
      await expect(list.locator("dt")).toHaveCount(25);
      await expect(list.getByText("$0.00123456", { exact: true })).toHaveCount(25);
      const button = group.getByRole("button", { name: "この内容で契約" });
      await expect(button).toBeVisible();
      await expect.poll(() => button.evaluate(node => {
        const box = node.getBoundingClientRect();
        return box.top >= 0 && box.bottom < innerHeight &&
          node.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 2));
      })).toBe(true);
      const shots = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, "web-billing-renewal-390.png") });
      }
      await list.focus();
      await page.keyboard.press("End");
      await expect(list.locator("dt").last()).toBeInViewport();
      await page.setViewportSize({ width: 320, height: 650 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await group.getByRole("button", { name: "選び直す" }).click();
      await expect(panel.getByText("支払い方法・契約・解約")).toBeVisible();
      await expect(panel.getByRole("checkbox", { name: "アプリの稼働" })).toBeChecked();
      expect(commands).toEqual(["quote"]);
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
        subject: "sub_portable_e2e", accountId: "sub_portable_e2e", expiresAt: Date.now() + 15 * 60_000, intent: "runtime",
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

    test("active account keeps statements, limits and subscription actions easy to reach on phones", async ({ page }) => {
      await discovery(page);
      let reads = 0;
      const mutations: string[] = [];
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() === "GET") {
          reads++;
          return route.fulfill({ json: { kind: "state", plan: plan({ state: "current", maximumMicros: 12_000_000,
            basePaidMicros: 2_000_000, usage: "0.13198716", reserved: "0.03798725", projected: "2.16997441",
            active: { management: true, runtime: true }, available: [],
            cancelReviews: { management: "execution", runtime: "hosting" },
            breakdown: { management: "0.13", runtime: "0.00198716", paidUsage: "0",
              payments: [{ kind: "activation", status: "paid", amount: "2", date: "2026-12-29T00:00:00.000Z" }] } }) } });
        }
        const command = route.request().postDataJSON();
        if (command.kind === "resume-options") return route.fulfill({ json: { kind: "resume-options", handoff: null, items: [] } });
        mutations.push(command.kind);
        return route.fulfill({ status: 400 });
      });
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      await expect(panel.getByText("$2.13", { exact: true })).toBeVisible();
      await expect(panel.getByText("$12.00", { exact: true })).toBeVisible();
      await expect(panel.locator(".web-billing-meter span")).toHaveAttribute("style", /17\.76%/u);
      await expect(panel.getByText("上限まであと $9.83（確保分を除く）")).toBeVisible();
      await expect(panel.getByText("$0.03798725", { exact: false })).toBeHidden();
      await expect(panel.getByRole("button", { name: "この内容で契約" })).toHaveCount(0);
      await expect(panel.getByText("実行を解約")).toBeHidden();
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        for (const row of ["明細と支払い履歴", "支払い方法・契約・解約"]) {
          const bounds = await panel.getByText(row).boundingBox();
          expect(bounds?.height).toBeGreaterThanOrEqual(44);
          expect((bounds?.y ?? 844) + (bounds?.height ?? 0)).toBeLessThan(770);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        const shotsDir = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
        if (shotsDir) {
          mkdirSync(shotsDir, { recursive: true });
          await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
          await page.screenshot({ path: join(shotsDir, `web-billing-total-${width}.png`) });
        }
      }
      await panel.getByRole("button", { name: "最新の状態を確認" }).click();
      await expect.poll(() => reads).toBe(2);
      await panel.getByText("明細と支払い履歴").focus();
      await page.keyboard.press("Enter");
      await expect(panel.getByText("$2.13198716", { exact: true })).toBeVisible();
      await expect(panel.getByText("$0.03798725", { exact: false })).toBeVisible();
      await panel.getByText("支払い方法・契約・解約").click();
      await expect(panel.getByRole("button", { name: "アプリの稼働を解約" })).toBeVisible();
      expect(mutations).toEqual([]);
    });

    for (const failed of [false, true]) {
      test(`card setup reviews ${failed ? "the exact failed bill" : "future payments"} before changing a subscription`, async ({ page }) => {
        await discovery(page);
        await page.setViewportSize({ width: 390, height: 844 });
        const calls: Record<string, unknown>[] = [];
        let applied = false;
        await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
          if (route.request().method() === "GET") return route.fulfill({ json: {
            kind: "state", plan: plan({ state: failed && !applied ? "failed" : "current",
              maximumMicros: 12_000_000, basePaidMicros: 2_000_000,
              active: { management: true, runtime: false }, available: [],
              canRegisterPayment: true, cancelReviews: { management: review } }),
          } });
          const command = route.request().postDataJSON();
          calls.push(command);
          switch (command.kind) {
            case "payment": return route.fulfill({ json: {
              kind: "payment", url: "https://checkout.stripe.com/g/pay/cs_test_fixture#return",
            } });
            case "payment-confirm": return route.fulfill({ json: { kind: "accepted", action: "payment-confirm" } });
            case "payment-review": return route.fulfill({ json: {
              kind: "payment-review", review, charge: failed ? { kind: "renewal", amount: "4.25" } : null,
            } });
            case "payment-apply":
              applied = true;
              return route.fulfill({ json: { kind: "accepted", action: command.kind } });
            default: return route.fulfill({ status: 400 });
          }
        });
        await page.goto("/account/usage");
        const origin = new URL(page.url()).origin;
        await page.route("https://checkout.stripe.com/**", route => route.fulfill({
          contentType: "text/html",
          body: `<a href="${origin}/account/usage?payment=complete">Complete</a>`,
        }));
        const panel = page.getByTestId("web-billing");
        if (!failed) await panel.getByText("支払い方法・契約・解約").click();
        await panel.getByRole("button", { name: "支払い方法を変更" }).click();
        await page.getByRole("link", { name: "Complete" }).click();
        const action = panel.getByRole("button", { name: failed ? "$4.25 を支払う" : "カードを変更" });
        await expect(action).toBeVisible();
        await expect(panel.getByText(failed ? "契約更新" : "次回の請求から", { exact: false })).toBeVisible();
        await expect(panel.getByRole("button", { name: "実行を解約" })).toHaveCount(0);
        expect(calls.map(c => c.kind)).toEqual(["payment", "payment-confirm", "payment-review"]);
        const setupRequestId = calls[0]!.requestId;
        expect(calls[1]).toEqual({ kind: "payment-confirm", requestId: setupRequestId });
        expect(calls[2]).toEqual({ kind: "payment-review", setupRequestId });
        const shotsDir = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
        if (shotsDir) {
          mkdirSync(shotsDir, { recursive: true });
          await page.screenshot({ path: join(shotsDir, `web-billing-${failed ? "retry" : "change"}.png`) });
        }
        await action.click();
        await expect(action).toHaveCount(0);
        await expect(panel.locator(".web-billing-status")).toHaveAttribute("data-status", "current");
        if (!failed) await expect(panel.getByText("支払い方法を変更しました。")).toBeVisible();
        expect(calls[3]).toEqual({ kind: "payment-apply", setupRequestId, review });
        await page.reload();
        await expect(panel.locator(".web-billing-status")).toHaveAttribute("data-status", "current");
        expect(calls).toHaveLength(4);
      });
    }

    test("a connection loss after setup and a reload both reuse the same registration without charging", async ({ page }) => {
      await discovery(page);
      const setupRequestId = "10000000-0000-4000-8000-000000000001";
      const calls: Record<string, unknown>[] = [];
      let unavailable = true;
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() === "GET") return route.fulfill({ json: {
          kind: "state", plan: plan({ state: "current", basePaidMicros: 2_000_000, maximumMicros: 12_000_000,
            active: { management: true, runtime: false }, available: [], canRegisterPayment: true }),
        } });
        const command = route.request().postDataJSON();
        calls.push(command);
        if (command.kind === "payment-confirm")
          return route.fulfill({ json: { kind: "accepted", action: "payment-confirm" } });
        if (command.kind === "payment-review") {
          if (unavailable) return route.fulfill({ status: 503, json: { code: "unavailable" } });
          return route.fulfill({ json: { kind: "payment-review", charge: null, review } });
        }
        return route.fulfill({ status: 409 });
      });
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      await expect(panel.getByText("$12.00")).toBeVisible();
      await page.evaluate(requestId => sessionStorage.setItem("takosumi.web-billing.payment.v1", JSON.stringify({
        subject: "sub_portable_e2e", accountId: "sub_portable_e2e", expiresAt: Date.now() + 15 * 60_000, change: true, requestId,
      })), setupRequestId);
      await page.goto("/account/usage?payment=complete");
      await expect(panel.getByRole("alert")).toBeVisible();
      const resume = panel.getByRole("button", { name: "カード登録を確認" });
      await expect(resume).toBeEnabled();
      unavailable = false;
      await page.reload();
      await resume.click();
      await expect(panel.getByRole("button", { name: "カードを変更", exact: true })).toBeVisible();
      await page.reload();
      await resume.click();
      await expect(panel.getByRole("button", { name: "カードを変更", exact: true })).toBeVisible();
      await panel.getByRole("button", { name: "戻る", exact: true }).click();
      await expect(resume).toHaveCount(0);
      await page.reload();
      await expect(panel.getByText("$12.00")).toBeVisible();
      await expect(resume).toHaveCount(0);
      expect(calls).toEqual(Array.from({ length: 3 }, () => [
        { kind: "payment-confirm", requestId: setupRequestId }, { kind: "payment-review", setupRequestId },
      ]).flat());
    });

    test("a customer who returns after the old card expired uses a new one and goes on to the prices", async ({ page }) => {
      const { host, panel, kinds, button, hosting, execution } = await endedAgreement(page);
      await page.goto("/account/usage?intent=runtime");
      await expect(hosting).toBeChecked();
      await execution.check();
      await expect(panel.getByText("前のカードは使えません。新しいカードを登録すると続けられます。", { exact: false })).toBeVisible();
      await expect(button("料金を確認")).toHaveCount(0);
      await fits(page, "return-card-unusable");
      await hosting.uncheck();
      await button("支払い方法を登録").click();
      await page.getByRole("link", { name: "Cancel" }).click();
      await expect(execution).toBeChecked();
      await expect(hosting).not.toBeChecked();
      await expect(button("カード登録を確認")).toHaveCount(0);
      expect(kinds()).toEqual(["payment"]);

      await button("支払い方法を登録").click();
      await page.getByRole("link", { name: "Complete" }).click();
      const decision = panel.getByRole("group", { name: "登録したカードに変更しますか？" });
      await expect(decision.getByText("変更時の請求はありません。", { exact: false })).toBeVisible();
      await expect(button("支払い方法を登録")).toHaveCount(0);
      await fits(page, "return-card-review");
      const setupRequestId = host.calls[1]!.requestId;
      expect(host.calls.slice(2)).toEqual([
        { kind: "payment-confirm", requestId: setupRequestId }, { kind: "payment-review", setupRequestId },
      ]);
      await button("カードを変更").click();
      await expect(panel.getByText("支払い方法を変更しました。")).toBeVisible();
      await expect(panel.getByText("前のカードは使えません。", { exact: false })).toHaveCount(0);
      await expect(execution).toBeChecked();
      await expect(hosting).not.toBeChecked();
      await fits(page, "return-card-changed");
      await button("料金を確認").click();
      await expect(panel.getByRole("heading", { name: "契約前の確認" })).toBeVisible();
      await expect(button("この内容で契約")).toBeEnabled();
      expect(host.calls.slice(4)).toMatchObject([
        { kind: "payment-apply", setupRequestId, review },
        { kind: "quote", services: ["management"], maximumMicros: 12_000_000 },
      ]);
    });

    test("an ended agreement with a usable card offers another card, and going back keeps the old one", async ({ page }) => {
      const { host, panel, kinds, button, hosting } = await endedAgreement(page);
      host.usable = true;
      await page.goto("/account/usage?intent=runtime");
      await expect(button("料金を確認")).toBeEnabled();
      await expect(panel.getByText("前のカードは使えません。", { exact: false })).toHaveCount(0);
      await fits(page, "return-card-usable");
      const change = button("支払い方法を変更");
      await change.click();
      await page.getByRole("link", { name: "Complete" }).click();
      await expect(button("カードを変更")).toBeVisible();
      // No price review next to an undecided card: it would use the old one.
      await expect(button("料金を確認")).toHaveCount(0);
      await button("戻る").click();
      await expect(button("料金を確認")).toBeEnabled();
      await expect(hosting).toBeChecked();
      expect(kinds()).toEqual(["payment", "payment-confirm", "payment-review"]);

      await change.click();
      await page.getByRole("link", { name: "Complete" }).click();
      await button("カードを変更").click();
      await expect(panel.getByText("支払い方法を変更しました。")).toBeVisible();
      await expect(hosting).toBeChecked();
      await expect(button("料金を確認")).toBeEnabled();
      expect(kinds().slice(3)).toEqual(["payment", "payment-confirm", "payment-review", "payment-apply"]);
      expect(host.calls[6]!.setupRequestId).toBe(host.calls[3]!.requestId);
      expect(host.calls[3]!.requestId).not.toBe(host.calls[0]!.requestId);
    });

    test("a failed check of the new card says what to do, and a retry reuses the registration", async ({ page }) => {
      const { host, panel, kinds, button, hosting } = await endedAgreement(page);
      await page.goto("/account/usage?intent=runtime");
      const register = button("支払い方法を登録");
      const check = button("カード登録を確認");
      await register.click();
      host.answer = kind => kind === "payment-review" ? { status: 503, json: { code: "unavailable" } } : undefined;
      await page.getByRole("link", { name: "Complete" }).click();
      const alert = panel.getByRole("alert");
      await expect(alert).toHaveText("カードの登録を確認できませんでした。もう一度確認するか、戻って登録し直してください。");
      await expect(register).toHaveCount(0);
      await fits(page, "return-card-failed");
      await page.reload();
      await expect(alert).toHaveCount(0);
      await expect(panel.getByText("カードの変更はまだ終わっていません。")).toBeVisible();
      await fits(page, "return-card-pending");
      host.answer = () => {};
      await check.click();
      await expect(button("カードを変更")).toBeVisible();
      expect(kinds()).toEqual(["payment", "payment-confirm", "payment-review", "payment-confirm", "payment-review"]);
      expect(host.calls[4]!.setupRequestId).toBe(host.calls[0]!.requestId);

      // A registration that the Host no longer accepts gives way to a new one.
      host.answer = kind => kind === "payment-confirm" ? { status: 409, json: { code: "payment_setup_unavailable" } } : undefined;
      await page.reload();
      await check.click();
      await expect(alert).toContainText("戻って登録し直してください。");
      await button("戻る").click();
      await expect(alert).toHaveCount(0);
      await expect(hosting).toBeChecked();
      host.answer = () => {};
      await register.click();
      await page.getByRole("link", { name: "Complete" }).click();
      await button("カードを変更").click();
      await expect(button("料金を確認")).toBeEnabled();
    });

    test("a lost answer to the card change is settled by the new state, without a second change", async ({ page }) => {
      const { host, panel, kinds, button } = await endedAgreement(page);
      await page.goto("/account/usage?intent=management");
      await button("支払い方法を登録").click();
      await page.getByRole("link", { name: "Complete" }).click();
      host.answer = kind => kind === "payment-apply" ? "lost" : undefined;
      await button("カードを変更").click();
      await expect(panel.getByText("支払い方法を変更しました。")).toBeVisible();
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await expect(button("料金を確認")).toBeEnabled();
      await page.reload();
      await expect(button("料金を確認")).toBeVisible();
      await expect(button("カード登録を確認")).toHaveCount(0);
      expect(kinds().filter(kind => kind === "payment-apply")).toHaveLength(1);
    });

    test("a limit below the hosting minimum does not stop a new card, and can change after it", async ({ page }) => {
      const { host, panel, button, hosting } = await endedAgreement(page, {
        maximumMicros: 2_000_000, runtimeCap: { minimumMicros: 3_000_000, maximumMicros: 1_002_000_000 },
      });
      await page.goto("/account/usage?intent=runtime");
      await expect(hosting).toBeChecked();
      await expect(panel.getByText("$3.00〜$1,002.00", { exact: false })).toBeVisible();
      // Another cloud is not the only way on: the limit opens with the card.
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await expect(panel.getByRole("link", { name: "接続先を開く" })).toHaveCount(0);
      await button("支払い方法を登録").click();
      await page.getByRole("link", { name: "Complete" }).click();
      host.facts.capChange = { minimumMicros: 2_410_000, maximumMicros: null };
      await button("カードを変更").click();
      await expect(hosting).toBeChecked();
      await expect(button("料金を確認")).toBeDisabled();
      await panel.locator(".web-billing-order").getByRole("button", { name: "月間上限を変更" }).click();
      await expect(panel.getByTestId("web-billing-cap-editor")).toBeVisible();
    });

    test("the current card may retry one exact decline but never an unresolved payment", async ({ page }) => {
      await discovery(page);
      const calls: Record<string, unknown>[] = [];
      let state = "failed";
      let runtime = false;
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        if (route.request().method() === "GET") return route.fulfill({ json: {
          kind: "state", plan: plan({ state, maximumMicros: 12_000_000, basePaidMicros: 2_000_000,
            active: { management: true, runtime }, available: [], canRegisterPayment: true }),
        } });
        const command = route.request().postDataJSON();
        // With running apps the page also asks which stopped apps can return.
        if (command.kind === "resume-options") return route.fulfill({ json: {
          kind: "resume-options", handoff: null, items: [],
        } });
        calls.push(command);
        if (command.kind === "payment-review") return route.fulfill({ json: {
          kind: "payment-review", review, charge: { kind: "threshold", amount: "10" },
        } });
        state = "pending";
        return route.fulfill({ status: 503, json: { code: "temporarily_unavailable" } });
      });
      await page.goto("/account/usage");
      const panel = page.getByTestId("web-billing");
      const show = panel.getByRole("button", { name: "未払いの金額を確認" });
      const apps = panel.getByText("稼働中のアプリはまだ動きますが、未払いが増えると停止します。", { exact: false });
      await expect(panel.getByText("支払いが済むまで、新しい実行はできません。", { exact: false })).toBeVisible();
      await expect(apps).toHaveCount(0);
      runtime = true;
      await page.reload();
      await expect(apps).toBeVisible();
      runtime = false;
      await page.reload();
      await show.click();
      await panel.getByRole("button", { name: "戻る" }).click();
      expect(calls).toEqual([{ kind: "payment-review", setupRequestId: null }]);
      await show.click();
      await panel.getByRole("button", { name: "$10.00 を支払う" }).click();
      await expect(panel.locator(".web-billing-status")).toHaveAttribute("data-status", "pending");
      expect(calls[2]).toEqual({ kind: "payment-apply", review, setupRequestId: null });
      await expect(show).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "支払い方法を変更" })).toHaveCount(0);
      state = "action-required";
      await page.reload();
      await expect(panel.getByText("カードの承認が完了していません。", { exact: false })).toBeVisible();
      await expect(panel.getByRole("link", { name: "支払いのサポート" })).toHaveAttribute("href", "/support");
      await expect(panel.locator("a[href*='/account/payment-method']")).toHaveCount(0);
      await expect(panel.getByRole("button", { name: /支払い方法を変更|を支払う|未払いの金額を確認/u })).toHaveCount(0);
      expect(calls).toHaveLength(3);
    });

    test("Android browser opens personal billing from the menu without starting a payment", async ({ page }) => {
      await phone(page, androidBrowser);
      await discovery(page);
      const calls: string[] = [];
      await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
        const request = route.request();
        calls.push(request.method() + " " + request.headers()["x-takosumi-billing"]);
        return route.fulfill({ json: { kind: "state", plan: plan({ hasPaymentMethod: false, canRegisterPayment: true }) } });
      });
      await page.goto("/");
      await page.getByRole("button", { name: /ユーザーメニュー|User menu/u }).click();
      const shortcut = page.getByRole("group", { name: /ユーザーメニュー|User menu/u }).getByRole("link", { name: "料金と利用量" });
      await expect(shortcut).toHaveAttribute("href", "/account/usage");
      expect(calls).toEqual([]);
      await shortcut.click();
      await expect(page.getByTestId("web-billing").getByRole("button", { name: "支払い方法を登録" })).toBeVisible();
      await expect(page.getByTestId("web-usage")).toHaveCount(0);
      expect(calls).toEqual(["GET 1"]);
    });

    for (const [platform, agent] of [
      ["Android", "Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36"],
      ["iOS", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WebView"],
    ] as const) {
      test(`${platform} app reads only the statement, even on a payment return`, async ({ page }) => {
        await phone(page, agent);
        await discovery(page);
        const calls: string[] = [];
        await page.route(url => url.pathname === "/__takosumi/platform/web-billing", route => {
          const request = route.request();
          calls.push(request.method() + " " + request.headers()["x-takosumi-billing"]);
          return route.fulfill({ json: { kind: "usage", usage: {
            sandbox: true, state: "current", maximumMicros: 12_000_000,
            basePaidMicros: 2_000_000, usage: "0.13198716", reserved: "0.03798725",
            projected: "2.16997441", periodEnd: "2027-01-01T00:00:00.000Z",
          } } });
        });
        await page.goto("/account/usage?intent=both&payment=complete");
        const usage = page.getByTestId("web-usage");
        await expect(usage.getByText("$2.13", { exact: true })).toBeVisible();
        await expect(usage.getByText("$12.00", { exact: true })).toBeVisible();
        await expect(usage.getByText("上限まであと $9.83")).toBeVisible();
        await expect(usage.getByText("$0.03798725", { exact: false })).toBeVisible();
        await expect(page.getByTestId("web-billing")).toHaveCount(0);
        await expect(page.getByRole("region", { name: "クラウドの契約と明細" })).toHaveCount(0);
        await expect(page.locator('a[href^="https://accounts.example.test"], a[href^="https://checkout.stripe.com"]')).toHaveCount(0);
        await expect(usage.getByRole("button")).toHaveCount(1);
        await usage.getByRole("button", { name: "最新の状態を確認" }).click();
        await expect(usage).toHaveAttribute("aria-busy", "false");
        expect(calls).toEqual(["GET usage", "GET usage"]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        const shots = process.env.TAKOSUMI_WEB_BILLING_SHOTS_DIR;
        if (shots) {
          mkdirSync(shots, { recursive: true });
          await page.screenshot({ path: join(shots, `web-usage-${platform}.png`) });
        }
      });
    }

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
