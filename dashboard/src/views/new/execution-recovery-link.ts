import { executionRecoveryTarget } from "../../lib/execution-recovery-target.ts";

export type ExecutionRecoveryLink = {
  readonly href: string;
  readonly label: "installStore.setupPaymentMethod" | "installStore.reviewPlanBilling" |
    "installStore.runnerSettings" | "installStore.openConnections";
};

const labels = {
  "payment-method": "installStore.setupPaymentMethod",
  account: "installStore.reviewPlanBilling",
  runner: "installStore.runnerSettings",
  connections: "installStore.openConnections",
} as const;

export function executionRecoveryLink(
  reason: string, operator: boolean, readOnly: boolean, accountOrigin?: string,
): ExecutionRecoveryLink | undefined {
  const target = executionRecoveryTarget(reason, operator, readOnly, accountOrigin);
  return target && { href: target.href, label: labels[target.destination] };
}
