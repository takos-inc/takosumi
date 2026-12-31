/**
 * The dashboard's canonical billing surface.
 *
 * Billing providers return the browser to the dashboard, so these URLs must
 * stay on a route the SPA actually mounts. The workspace id remains a query
 * parameter because the compatibility workspace state retains the active
 * Workspace selection rather than encoding it in the route.
 */
export const WORKSPACE_BILLING_ROUTE = "/account/billing" as const;

export type BillingCheckoutResult = "success" | "cancelled";

export function billingReturnUrl(
  workspaceId: string,
  origin: string,
): URL {
  const url = new URL(WORKSPACE_BILLING_ROUTE, origin);
  url.searchParams.set("workspaceId", workspaceId);
  return url;
}

export function checkoutReturnUrl(
  workspaceId: string,
  result: BillingCheckoutResult,
  origin: string,
): URL {
  const url = billingReturnUrl(workspaceId, origin);
  url.searchParams.set("checkout", result);
  return url;
}

/** Only an exact HTTPS origin from discovery may open the standalone account. */
export function standaloneBillingUrl(
  accountOrigin: string | undefined,
  destination: "payment-method" | "account",
): string | undefined {
  const origin = accountOrigin?.trim().replace(/\/$/u, "");
  if (!origin) return undefined;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin) return undefined;
  } catch { return undefined; }
  return origin + (destination === "payment-method" ? "/account/payment-method" : "/account");
}
