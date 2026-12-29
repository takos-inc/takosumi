import { executionRecoveryTarget } from "../../lib/execution-recovery-target.ts";

export type ExecutionRecoveryLink = {
  readonly href: string;
  readonly label: "installStore.setupPaymentMethod" | "installStore.reviewPlanBilling" |
    "installStore.runnerSettings" | "nav.connections";
};

const labels = {
  "payment-method": "installStore.setupPaymentMethod",
  account: "installStore.reviewPlanBilling",
  runner: "installStore.runnerSettings",
  connections: "nav.connections",
} as const;

/** Explicit account/compute payment refusals; a generic failed Plan is not enough. */
export function officialInstallBillingRefusal(code: string | undefined): boolean {
  return code === "payment_required" || code === "runner_payment_method_required" ||
    code === "runner_spending_limit_reached" ||
    code === "plan_billing_subscription_required" ||
    code === "plan_billing_monthly_spending_limit" ||
    code === "plan_billing_payment_method_required" ||
    code === "plan_billing_payment_required";
}

export function executionRecoveryLink(
  reason: string, operator: boolean, readOnly: boolean, accountOrigin?: string,
): ExecutionRecoveryLink | undefined {
  const target = executionRecoveryTarget(reason, operator, readOnly, accountOrigin);
  return target && { href: target.href, label: labels[target.destination] };
}
