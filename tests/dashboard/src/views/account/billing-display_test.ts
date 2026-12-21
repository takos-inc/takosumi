import { expect, test } from "bun:test";
import { managementInventory } from "../../../../../dashboard/src/views/account/lib/management-inventory.ts";
import { billingReadOnly } from "../../../../../dashboard/src/views/account/lib/billing-display.ts";
import { runQuotaDisplayRows } from "../../../../../dashboard/src/views/account/lib/run-quota.ts";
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
    expect(copy["billing.management.free"]).toContain("Runner");
    expect(copy["billing.management.storageUnavailable"]).not.toMatch(/[0-9]/u);
  }
});
