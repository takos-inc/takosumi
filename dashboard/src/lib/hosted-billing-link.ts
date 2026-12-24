import type { PlatformContribution } from "./platform-contributions.ts";

const billingPath = "/api/v1/billing";
const accountPath = "/api/v1/billing/account";

export function isHostedBillingLink(contribution: PlatformContribution): boolean {
  return contribution.id === "hosted-workspace-billing" &&
    contribution.slot === "workspace.billing" &&
    (contribution.href === billingPath || contribution.href === accountPath) &&
    contribution.presentation === "link";
}

export function billingContributionHref(
  contribution: PlatformContribution,
  workspaceId: string,
  embedded: boolean,
  language?: string,
): string {
  const query = new URLSearchParams({ workspaceId });
  if (embedded) query.set("embed", "1");
  // Only the original Hosted view accepts a language parameter. The Account
  // gateway checks the entire query and rejects undeclared parameters.
  if (!embedded && language && contribution.href === billingPath && isHostedBillingLink(contribution)) {
    query.set("lang", language);
  }
  return `${contribution.href}?${query.toString()}`;
}
