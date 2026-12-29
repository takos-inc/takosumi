import { expect, test } from "bun:test";
import { managementInventory } from "../../../../../dashboard/src/views/account/lib/management-inventory.ts";
import { billingReadOnly } from "../../../../../dashboard/src/views/account/lib/billing-display.ts";
import { runQuotaDisplayRows } from "../../../../../dashboard/src/views/account/lib/run-quota.ts";
import { jaAccount } from "../../../../../dashboard/src/i18n/account/ja.ts";
import { enAccount } from "../../../../../dashboard/src/i18n/account/en.ts";
import { jaUsage } from "../../../../../dashboard/src/i18n/usage/ja.ts";
import { enUsage } from "../../../../../dashboard/src/i18n/usage/en.ts";

test("mobile settings show usage without a purchase surface, including desktop-mode iPads", () => {
  expect(billingReadOnly({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" })).toBe(false);
  for (const device of [
    { userAgent: "iPhone" }, { userAgent: "Android" },
    { userAgent: "Macintosh", maxTouchPoints: 5 },
    { userAgent: "browser", userAgentData: { mobile: true } },
    { userAgent: "browser", userAgentData: { platform: "Android" } },
    { userAgent: "" },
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
    expect(account["account.runner.workspaceOnlyHint"]).toBeTruthy();
    expect(usage["billing.management.price"]).toContain("Takoserver");
    expect([...Object.values(account), ...Object.values(usage)].join(" ")).not.toMatch(
      /(?:公式|自前|運営側の|official|managed|your own)\s*Runner/iu,
    );
  }
});
