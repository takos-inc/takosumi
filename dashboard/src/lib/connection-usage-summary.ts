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
    return t("conn.usage.spent", {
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

/** Concise one-line headline suitable for a collapsed connection summary row. */
export function connectionUsageInlineSummary(
  usage: ConnectionUsageSummary | undefined,
): string | undefined {
  if (!usage || usage.status !== "available") return undefined;
  const budget = usage.budgets?.[0];
  if (budget && (budget.remaining !== undefined || budget.spent !== undefined)) {
    return budgetHeadline(budget);
  }
  const quota = usage.quotas?.[0];
  if (quota) {
    const unit = quota.unit ? ` ${quota.unit}` : "";
    return `${formatBillingNumber(quota.used)} / ${formatBillingNumber(quota.limit)}${unit}`;
  }
  return undefined;
}
