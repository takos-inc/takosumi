import { locale } from "../i18n/index.ts";
import type { ConnectionUsageBudget, UsageEvent } from "./control-api.ts";

export function formatBillingNumber(value: number): string {
  if (!Number.isFinite(value)) return "-";
  return new Intl.NumberFormat(locale() === "ja" ? "ja-JP" : "en-US", {
    maximumFractionDigits: 3,
  }).format(value);
}

export function formatUsdMicros(value: number): string {
  if (!Number.isFinite(value)) return "-";
  return new Intl.NumberFormat(locale() === "ja" ? "ja-JP" : "en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: value % 10_000 === 0 ? 2 : 6,
  }).format(value / 1_000_000);
}

/**
 * Formats a provider-reported decimal usage amount (for example `"12.5"` in
 * `"USD"`). Falls back cleanly to `"-"` for invalid or non-finite input and
 * preserves non-ISO asset units (`"CREDITS"` -> `"12.5 CREDITS"`).
 */
export function formatUsageAmount(
  rawAmount: string | undefined,
  asset?: string,
): string {
  if (!rawAmount) return "-";
  const num = Number(rawAmount);
  if (!Number.isFinite(num)) return "-";
  const lang = locale() === "ja" ? "ja-JP" : "en-US";
  const normalizedAsset = asset?.trim().toUpperCase();
  if (normalizedAsset && /^[A-Z]{3}$/u.test(normalizedAsset)) {
    try {
      const hasFractionalBeyondCents =
        rawAmount.includes(".") &&
        rawAmount.split(".")[1]!.replace(/0+$/u, "").length > 2;
      return new Intl.NumberFormat(lang, {
        style: "currency",
        currency: normalizedAsset,
        minimumFractionDigits: normalizedAsset === "JPY" ? 0 : 2,
        maximumFractionDigits:
          normalizedAsset === "JPY" ? 0 : hasFractionalBeyondCents ? 4 : 2,
      }).format(num);
    } catch {
      // Fall through to plain decimal + asset code when Intl does not recognize the currency.
    }
  }
  const formatted = new Intl.NumberFormat(lang, {
    maximumFractionDigits: 4,
  }).format(num);
  return normalizedAsset ? `${formatted} ${normalizedAsset}` : formatted;
}

/** Computes a bounded 0..100 utilization percentage for a budget when limit > 0. */
export function budgetUsagePercent(budget: ConnectionUsageBudget): number | undefined {
  const limit = budget.limit !== undefined ? Number(budget.limit) : NaN;
  if (!Number.isFinite(limit) || limit <= 0) return undefined;
  if (budget.spent !== undefined) {
    const spent = Number(budget.spent);
    if (Number.isFinite(spent)) {
      return Math.max(0, Math.min(100, Math.round((spent / limit) * 100)));
    }
  }
  if (budget.remaining !== undefined) {
    const remaining = Number(budget.remaining);
    if (Number.isFinite(remaining)) {
      return Math.max(0, Math.min(100, Math.round(((limit - remaining) / limit) * 100)));
    }
  }
  return undefined;
}

export function usageUsdMicros(event: Pick<UsageEvent, "usdMicros">): number {
  return event.usdMicros;
}
