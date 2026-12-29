import { locale } from "../i18n/index.ts";
import type { ConnectionUsageBudget, UsageEvent } from "./control-api.ts";

// A page may contain dozens of quantities and amounts. There are only
// a few formats per language, so reuse them as the list grows.
const numberFormats = new Map<string, Intl.NumberFormat>();
function numberFormat(kind: "quantity" | "smallQuantity" | "usd" | "usdMicros") {
  const lang = locale();
  const key = lang + "/" + kind;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(lang === "ja" ? "ja-JP" : "en-US", kind === "quantity"
      ? { maximumFractionDigits: 3 }
      : kind === "smallQuantity" ? { maximumSignificantDigits: 3 }
      : { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: kind === "usd" ? 2 : 6 });
    numberFormats.set(key, format);
  }
  return format;
}

export function formatBillingNumber(value: number): string {
  if (!Number.isFinite(value)) return "-";
  // Preserve a nonzero metered quantity even below the usual display precision.
  return numberFormat(value !== 0 && Math.abs(value) < 0.001 ? "smallQuantity" : "quantity").format(value);
}

export function formatUsdMicros(value: number): string {
  if (!Number.isFinite(value)) return "-";
  return numberFormat(value % 10_000 === 0 ? "usd" : "usdMicros").format(value / 1_000_000);
}

/**
 * The provider usage contract carries decimal strings. Localize the sign,
 * grouping and currency on the integer part and preserve the supplied digits.
 * Converting the entire string to Number can lose even the integer balance.
 */
export function formatUsageAmount(rawAmount: string | undefined, asset?: string): string {
  const raw = rawAmount?.trim();
  // The provider summary accepts signed plain decimals up to 40 characters.
  if (!raw || raw.length > 40 || !/^-?\d+(?:\.\d+)?$/u.test(raw)) return "-";
  const [whole, fraction = ""] = raw.split(".");
  const units = BigInt(whole!);
  const significant = fraction.replace(/0+$/u, "");
  // Distinguish a negative fraction from an exact, unsigned zero.
  const signed = units === 0n && significant && raw.startsWith("-") ? -0 : units;
  const code = asset?.trim().toUpperCase();
  const currency = code && /^[A-Z]{3}$/u.test(code) ? code : undefined;
  const digits = significant.padEnd(currency && currency !== "JPY" ? 2 : 0, "0");
  const places = digits ? 1 : 0;
  const format = currency === "USD" ? numberFormat("usd") : new Intl.NumberFormat(
    locale() === "ja" ? "ja-JP" : "en-US",
    {
      ...(currency ? { style: "currency", currency } : {}),
      minimumFractionDigits: places,
      maximumFractionDigits: places,
    },
  );
  const amount = format.formatToParts(signed)
    .map(part => part.type === "fraction" ? digits : part.value)
    .join("");
  return code && !currency ? amount + " " + code : amount;
}

/** Computes a bounded 0..100 utilization percentage for a budget when limit > 0. */
export function budgetUsagePercent(budget: ConnectionUsageBudget): number | undefined {
  const limit = budget.limit !== undefined ? Number(budget.limit) : NaN;
  if (!Number.isFinite(limit) || limit <= 0) return undefined;
  // Monthly estimates and the allowance can cover different periods. Draw
  // the utilization of the allowance from the available balance when given.
  if (budget.spent !== undefined && !budget.spentIsEstimate && budget.remaining === undefined) {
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
