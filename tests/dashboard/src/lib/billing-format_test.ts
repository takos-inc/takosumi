import { describe, expect, test } from "bun:test";
import {
  budgetUsagePercent,
  formatBillingNumber,
  formatUsageAmount,
  formatUsdMicros,
} from "../../../../dashboard/src/lib/billing-format.ts";
import { ControlApiError } from "../../../../dashboard/src/lib/control-api-error.ts";
import { friendlyError } from "../../../../dashboard/src/lib/error-copy.ts";
import { setLocale, t } from "../../../../dashboard/src/i18n/index.ts";

describe("billing-format defensive NaN guards & usage formatting", () => {
  test("formatUsdMicros and formatBillingNumber never render NaN", () => {
    for (const loc of ["ja", "en"] as const) {
      setLocale(loc);
      expect(formatUsdMicros(Number.NaN)).toBe("-");
      expect(formatUsdMicros(Number.POSITIVE_INFINITY)).toBe("-");
      expect(formatUsdMicros(undefined as unknown as number)).toBe("-");
      expect(formatBillingNumber(Number.NaN)).toBe("-");
      expect(formatBillingNumber(Number.NEGATIVE_INFINITY)).toBe("-");
    }
    setLocale("ja");
  });

  test("formatUsageAmount formats ISO currencies, custom assets, and rejects invalid strings", () => {
    setLocale("en");
    expect(formatUsageAmount("12.5", "USD")).toBe("$12.50");
    expect(formatUsageAmount("500", "JPY")).toBe("¥500");
    expect(formatUsageAmount("25", "CREDITS")).toBe("25 CREDITS");
    expect(formatUsageAmount("not-a-number", "USD")).toBe("-");
    expect(formatUsageAmount(undefined, "USD")).toBe("-");
    setLocale("ja");
  });

  test("budgetUsagePercent calculates bounded utilization from spent or remaining", () => {
    expect(budgetUsagePercent({ asset: "USD", spent: "2.5", limit: "10" })).toBe(25);
    expect(budgetUsagePercent({ asset: "USD", remaining: "3", limit: "10" })).toBe(70);
    expect(budgetUsagePercent({ asset: "USD", spent: "15", limit: "10" })).toBe(100);
    expect(budgetUsagePercent({ asset: "USD", remaining: "5" })).toBeUndefined();
  });

  test("friendlyError surfaces resetsAt timing on quota errors", () => {
    setLocale("ja");
    const futureIso = new Date(Date.now() + 10 * 60_000).toISOString();
    const err = new ControlApiError(429, "run_quota_daily_exceeded", "raw", {
      error: { details: { current: 20, limit: 20, resetsAt: futureIso } },
    });
    const copy = friendlyError(err, t).message;
    expect(copy).toContain("20 / 20");
    expect(copy).toContain("分後");
  });
});
