import { standaloneBillingUrl } from "./billing-return-url.ts";

export type ExecutionRecoveryTarget = {
  readonly href: string;
  readonly destination: "payment-method" | "account" | "runner" | "connections";
};

/** Only a current operator review may offer payment. Never use a repository or error URL. */
export function executionRecoveryTarget(
  reason: string, operator: boolean, readOnly: boolean, accountOrigin?: string,
): ExecutionRecoveryTarget | undefined {
  switch (reason) {
    case "payment_method_required":
    case "payment_required":
    case "spending_limit_reached": {
      if (!operator || readOnly) return undefined;
      const href = standaloneBillingUrl(accountOrigin,
        reason === "payment_method_required" ? "payment-method" : "account");
      if (!href) return undefined;
      return { href, destination: reason === "payment_method_required" ? "payment-method" : "account" };
    }
    case "connection_required":
    case "connection_unverified":
    case "connection_host_mismatch":
    case "connection_expired":
    case "connection_ambiguous":
      return { href: "/connections", destination: "connections" };
    case "billing_permission_required":
    case "review_changed":
      return undefined;
    default:
      return { href: "/account#runner-settings", destination: "runner" };
  }
}
