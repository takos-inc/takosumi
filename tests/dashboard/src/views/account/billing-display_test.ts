import { expect, test } from "bun:test";
import { createTakosumiWellKnownDocument } from "../../../../../contract/capabilities.ts";
import { initializeTakosumiRuntimeCapabilities } from "../../../../../dashboard/src/lib/runtime-capabilities.ts";
import { managementInventory } from "../../../../../dashboard/src/views/account/lib/management-inventory.ts";
import { billingReadOnly } from "../../../../../dashboard/src/views/account/lib/billing-display.ts";
import { runQuotaDisplayRows } from "../../../../../dashboard/src/views/account/lib/run-quota.ts";
import { jaAccount } from "../../../../../dashboard/src/i18n/account/ja.ts";
import { enAccount } from "../../../../../dashboard/src/i18n/account/en.ts";
import { jaUsage } from "../../../../../dashboard/src/i18n/usage/ja.ts";
import { enUsage } from "../../../../../dashboard/src/i18n/usage/en.ts";

test("unknown mobile settings stay read-only, including desktop-mode iPads", () => {
  expect(billingReadOnly({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" })).toBe(false);
  for (const device of [
    { userAgent: "iPhone" }, { userAgent: "Android" },
    { userAgent: "Macintosh", maxTouchPoints: 5 },
    { userAgent: "browser", userAgentData: { mobile: true } },
    { userAgent: "browser", userAgentData: { platform: "Android" } },
    { userAgent: "" },
  ]) expect(billingReadOnly(device)).toBe(true);
});

test("ordinary phone browsers need the personal Web integration, and embedded clients never show checkout", async () => {
  const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  const chrome = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
  const hints = { platform: "Android", mobile: true };
  expect(billingReadOnly({ userAgent: safari })).toBe(true);
  expect(billingReadOnly({ userAgent: chrome, userAgentData: hints })).toBe(true);
  const read: typeof fetch = async () => Response.json(createTakosumiWellKnownDocument({
    origin: "https://app.example.test",
    extensions: ["takosumi.standalone-account.v1", "takosumi.web-billing.v1"],
    endpoints: { "takosumi.standalone-account.v1": "https://account.example.test" },
  }, true));
  await initializeTakosumiRuntimeCapabilities(read, "https://app.example.test");

  expect(billingReadOnly({ userAgent: safari })).toBe(false);
  expect(billingReadOnly({ userAgent: safari.replace("Version/18.1", "CriOS/140.0.7339.45") })).toBe(false);
  expect(billingReadOnly({ userAgent: chrome, userAgentData: hints })).toBe(false);
  expect(billingReadOnly({ userAgent: "Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0" })).toBe(false);
  for (const device of [
    { userAgent: safari, userAgentData: hints },
    { userAgent: safari.replace("Version/18.1 ", "").replace(" Safari/604.1", "") },
    { userAgent: safari + " WebView" },
    { userAgent: "Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36", userAgentData: hints },
    { userAgent: chrome.replace("Chrome/", "Version/4.0 Chrome/") },
    { userAgent: chrome, userAgentData: { ...hints, brands: [{ brand: "Android WebView" }] } },
    { userAgent: chrome + " WebView" },
    { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/18.1 Safari/605.1.15", maxTouchPoints: 5 },
    { userAgent: "Mozilla/5.0 (X11; Linux x86_64) WebView" },
    { userAgent: "Android" },
  ]) expect(billingReadOnly(device)).toBe(true);
});

test("management counts and safety limits do not infer rolling limits or missing inventory", () => {
  expect(managementInventory(undefined)).toEqual([]);
  const quota = {
    active: 1, maxConcurrent: 2, usedToday: 55, usedMonth: 555,
    resources: { capsules: 3, sources: 0, connections: 2, maxConnections: 4 },
  };
  expect(managementInventory(quota).map(row => [row.label, row.count])).toEqual([
    ["billing.quota.apps", 3], ["billing.quota.sources", 0],
  ]);
  expect(runQuotaDisplayRows(quota, "usage").map(row => row.key)).toEqual(["active", "connections"]);
  expect(managementInventory({ ...quota, resources: { ...quota.resources, capsules: -1, sources: NaN } })).toEqual([]);
  for (const copy of [jaUsage, enUsage]) {
    expect(copy["billing.management.price"]).toContain("$2");
    expect(copy["billing.management.free"]).toContain("State");
    expect(copy["billing.management.storageUnavailable"]).not.toMatch(/[0-9]/u);
  }
});

test("settings distinguish execution destinations without inventing separate Runner products", () => {
  for (const [account, usage] of [[jaAccount, jaUsage], [enAccount, enUsage]] as const) {
    const choices = account["account.runner.destinations"];
    for (const value of ["Takoserver", "Docker", "Runner"]) expect(choices).toContain(value);
    expect(account["account.runner.connection"]).toContain("{name}");
    expect(account["account.runner.costs"]).toContain("$2");
    expect(account["account.runner.scope"]).toMatch(/new|新しい/u);
    expect(account["account.runner.inactiveConnection"]).toMatch(/not be retried|再試行しません/u);
    expect(account["account.runner.acceptExternalCost"]).toContain(account === jaAccount ? "費用" : "costs");
    expect(account["account.runner.freeManagement"]).not.toContain("$2");
    expect(account["account.runner.otherCosts"]).not.toContain("$2");
    expect(account["account.runner.personalUnavailable"]).not.toContain("$2");
    for (const key of ["account.runner.personalUnavailable", "account.runner.noApprovedOptions"] as const) {
      expect(account[key]).toMatch(account === jaAccount ? /接続だけでは実行先になりません/u : /does not by itself provide an execution destination/u);
      expect(account[key]).toMatch(account === jaAccount ? /配備先/u : /host an app/u);
    }
    expect(account["account.runner.deploymentConnections"]).toMatch(account === jaAccount ? /配備先/u : /hosting/u);
    expect(account["account.runner.workspaceOnlyHint"]).toBeTruthy();
    expect(usage["billing.management.price"]).toContain("Takoserver");
    expect([...Object.values(account), ...Object.values(usage)].join(" ")).not.toMatch(
      /(?:公式|自前|運営側の|official|managed|your own)\s*Runner/iu,
    );
  }
});
