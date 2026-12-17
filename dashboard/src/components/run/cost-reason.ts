/** Loaded with CostSummary and its localized run-review messages. */
import { t, type MessageKey } from "../../i18n/index.ts";

const RUN_COST_REASON_KEYS = {
  monthly_spending_limit: "run.cost.monthlyLimit",
  insufficient_funds: "run.cost.insufficientFunds",
  payment_delinquent: "run.cost.paymentDelinquent",
  payment_required: "run.cost.paymentRequired",
  wallet_unavailable: "run.cost.walletUnavailable",
  wallet_renewal_required: "run.cost.walletRenewalRequired",
} as const satisfies Record<string, MessageKey>;

export function formatRunCostReason(reason: string): string {
  const key = Object.hasOwn(RUN_COST_REASON_KEYS, reason)
    ? RUN_COST_REASON_KEYS[reason as keyof typeof RUN_COST_REASON_KEYS]
    : undefined;
  return key ? t(key) : reason;
}
