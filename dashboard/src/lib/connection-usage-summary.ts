/**
 * Pure one-line usage headline helpers for collapsed Connection rows.
 * Kept separate from `ConnectionUsageBlock.tsx` so cold `/connections` renders
 * inline summary pills without eagerly downloading the full usage readout UI.
 */
import type {
  ConnectionUsageBudget,
  ConnectionUsageSummary,
} from "./control-api-connections.ts";
import { formatBillingNumber, formatUsageAmount } from "./billing-format.ts";
import { t } from "../i18n/index.ts";

export function budgetHeadline(budget: ConnectionUsageBudget): string {
  if (budget.remaining !== undefined && budget.limit !== undefined) {
    return t("conn.usage.remainingOf", {
      remaining: formatUsageAmount(budget.remaining, budget.asset),
      limit: formatUsageAmount(budget.limit, budget.asset),
    });
  }
  if (budget.remaining !== undefined) {
    return t("conn.usage.remaining", {
      amount: formatUsageAmount(budget.remaining, budget.asset),
    });
  }
  if (budget.spent !== undefined) {
    return t(budget.spentIsEstimate === true ? "conn.usage.monthlyEstimatedSpend" : "conn.usage.spent", {
      amount: formatUsageAmount(budget.spent, budget.asset),
    });
  }
  if (budget.limit !== undefined) {
    return t("conn.usage.limit", { amount: formatUsageAmount(budget.limit, budget.asset) });
  }
  if (budget.activeAllowances !== undefined) {
    return t("conn.usage.allowances", { count: formatBillingNumber(budget.activeAllowances) });
  }
  return t("conn.usage.noValues");
}

function collapsedRemainingAmount(raw: string | undefined, asset: string): string {
  if (asset.trim().toUpperCase() !== "USD") return formatUsageAmount(raw, asset);
  const value = raw?.trim();
  if (!value || value.length > 40 || !/^-?\d+(?:\.\d+)?$/u.test(value)) {
    return formatUsageAmount(raw, asset);
  }
  if (value.startsWith("-")) return formatUsageAmount(value, asset);
  const [whole = "0", fraction = ""] = value.split(".");
  const cents = fraction.slice(0, 2).padEnd(2, "0");
  const hasNonzeroValue = /[1-9]/u.test(fraction);
  if (/^0+$/u.test(whole) && cents === "00" && hasNonzeroValue) {
    return t("conn.usage.lessThan", { amount: formatUsageAmount("0.01", asset) });
  }
  return formatUsageAmount(`${whole}.${cents}`, asset);
}

function collapsedBudgetHeadline(budget: ConnectionUsageBudget): string {
  if (budget.remaining !== undefined && budget.limit !== undefined) {
    return t("conn.usage.remainingOf", {
      remaining: collapsedRemainingAmount(budget.remaining, budget.asset),
      limit: formatUsageAmount(budget.limit, budget.asset),
    });
  }
  if (budget.remaining !== undefined) {
    return t("conn.usage.remaining", {
      amount: collapsedRemainingAmount(budget.remaining, budget.asset),
    });
  }
  return budgetHeadline(budget);
}

/** Allowances reported by a connection can cover only a subset of an account's charges. */
export function isConnectionAllowance(budget: ConnectionUsageBudget): boolean {
  return budget.activeAllowances !== undefined || budget.held !== undefined;
}

/** Concise one-line headline suitable for a collapsed connection summary row. */
export function connectionUsageInlineSummary(
  usage: ConnectionUsageSummary | undefined,
): string | undefined {
  if (!usage || usage.status !== "available") return undefined;
  const budget = usage.budgets?.[0];
  if (budget && (budget.remaining !== undefined || budget.spent !== undefined)) {
    const balance = collapsedBudgetHeadline(budget);
    return isConnectionAllowance(budget)
      ? t("conn.usage.allowanceInline", { balance })
      : balance;
  }
  const quota = usage.quotas?.[0];
  if (quota) {
    const unit = quota.unit ? ` ${quota.unit}` : "";
    return `${formatBillingNumber(quota.used)} / ${formatBillingNumber(quota.limit)}${unit}`;
  }
  return undefined;
}
