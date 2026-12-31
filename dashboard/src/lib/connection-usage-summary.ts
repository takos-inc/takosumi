/**
 * Pure formatting and classification helpers for expanded connection usage.
 * Keep provider-reported balances precise; do not derive them from a cap.
 */
import type { ConnectionUsageBudget } from "./control-api-connections.ts";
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

/** Allowances reported by a connection can cover only a subset of an account's charges. */
export function isConnectionAllowance(budget: ConnectionUsageBudget): boolean {
  return budget.activeAllowances !== undefined || budget.held !== undefined;
}
