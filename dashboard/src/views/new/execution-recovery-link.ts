import { standaloneBillingUrl } from "../../lib/billing-return-url.ts";

export type ExecutionRecoveryLink = {
  readonly href: string;
  readonly label: "installStore.setupPaymentMethod" | "installStore.reviewPlanBilling" |
    "installStore.runnerSettings" | "nav.connections";
};

/** Only a current operator review may offer payment. Never use a repository or error URL. */
export function executionRecoveryLink(
  reason: string, operator: boolean, readOnly: boolean, accountOrigin?: string,
): ExecutionRecoveryLink | undefined {
  switch (reason) {
    case "payment_method_required":
    case "payment_required":
    case "spending_limit_reached": {
      if (!operator || readOnly) return undefined;
      const href = standaloneBillingUrl(accountOrigin,
        reason === "payment_method_required" ? "payment-method" : "account");
      if (!href) return undefined;
      return { href, label: reason === "payment_method_required"
        ? "installStore.setupPaymentMethod" : "installStore.reviewPlanBilling" };
    }
    case "connection_required":
    case "connection_unverified":
    case "connection_host_mismatch":
    case "connection_expired":
    case "connection_ambiguous":
      return { href: "/connections", label: "nav.connections" };
    case "billing_permission_required":
    case "review_changed":
      return undefined;
    default:
      return { href: "/account#runner-settings", label: "installStore.runnerSettings" };
  }
}
