import type { ListRunnerRegistrationsResponse } from "takosumi-contract";
import type { InstallRunnerSettings } from "../../lib/control-api-install-profiles.ts";

/** A synchronized choice must not silently replace the browser's explicit Runner. */
export function runnerSelectionMatches(id: string, settings: InstallRunnerSettings | undefined): boolean {
  return Boolean(id && settings?.preference?.revision &&
    settings.preference.runnerProfileId === id &&
    settings.profiles.some(item => item.id === id));
}

export type InstallExecutionDecision =
  | { readonly kind: "customer"; readonly id: string; readonly revision: number; readonly label: string;
      readonly approvalRequired: boolean }
  | { readonly kind: "operator"; readonly id: string; readonly revision: number; readonly label: string;
      readonly priceReviewId: string; readonly totalInstallMaximumMicros?: 200_000 }
  | { readonly kind: "blocked"; readonly reason: string };

/** A profile, payer and revision must all come from one current server read. */
export function installExecutionDecision(id: string, settings: InstallRunnerSettings | undefined): InstallExecutionDecision {
  if (!runnerSelectionMatches(id, settings)) return { kind: "blocked", reason: "selection_changed" };
  const profile = settings!.profiles.find((item) => item.id === id)!;
  const revision = settings!.preference!.revision;
  const label = profile.connectionName ?? profile.id;
  if (profile.operatorCompute) {
    const review = settings!.executionReviews?.[id];
    if (!review || review.status !== "ready") {
      return { kind: "blocked", reason: review?.status ?? "unavailable" };
    }
    return { kind: "operator", id, revision, label, priceReviewId: review.priceReviewId,
      ...(review.totalInstallMaximumMicros === 200_000 ? { totalInstallMaximumMicros: 200_000 } : {}) };
  }
  if (!profile.connectionName) return { kind: "blocked", reason: "unavailable" };
  if (settings!.customerApprovalRequiredProfileIds?.includes(id) === true &&
    settings!.customerExecutionRegistration !== undefined &&
    (!settings!.customerExecutionRegistration ||
      settings!.customerExecutionRegistration.runnerProfileId !== id ||
      settings!.customerExecutionRegistration.runnerPreferenceRevision !== revision)) {
    return { kind: "blocked", reason: "unavailable" };
  }
  return { kind: "customer", id, revision, label,
    approvalRequired: settings!.customerApprovalRequiredProfileIds?.includes(id) === true };
}

/** A current server returns the exact registration without accepting its cost.
 * Only an older server can require the existing same-scope catalog read. */
export async function currentCustomerRunnerConsent(
  profileId: string,
  settings: InstallRunnerSettings,
  scope: { readonly isCurrent?: () => boolean; readonly signal?: AbortSignal } = {},
): Promise<(NonNullable<ReturnType<typeof customerRunnerConsent>> & { readonly runnerPreferenceRevision: number }) | undefined> {
  const decision = installExecutionDecision(profileId, settings);
  if (decision.kind !== "customer" || !decision.approvalRequired) return undefined;
  if (settings.customerExecutionRegistration !== undefined) {
    const registration = settings.customerExecutionRegistration;
    if (!registration || registration.runnerProfileId !== profileId ||
      registration.runnerPreferenceRevision !== decision.revision) return undefined;
    return { ...registration, acceptedCustomerComputeCost: true };
  }
  const { readRunnerRegistrations } = await import("../../lib/control-api-runner-registrations.ts");
  const catalog = await readRunnerRegistrations(settings.registrationWorkspaceId, scope);
  const consent = customerRunnerConsent(profileId, settings.registrationWorkspaceId, catalog);
  return consent ? { ...consent, runnerPreferenceRevision: decision.revision } : undefined;
}

/** The browser only echoes a current, exact registration. The server rechecks it before work. */
export function customerRunnerConsent(
  profileId: string,
  workspaceId: string | undefined,
  catalog: ListRunnerRegistrationsResponse,
): {
  readonly runnerProfileId: string;
  readonly registrationId: string;
  readonly registrationRevision: number;
  readonly connectionId: string;
  readonly connectionRevision: `sha256:${string}`;
  readonly acceptedCustomerComputeCost: true;
} | undefined {
  const registrations = catalog.registrations.filter((item) => item.profileId === profileId &&
    item.workspaceId === workspaceId && item.status === "active");
  if (registrations.length !== 1) return undefined;
  const registration = registrations[0]!;
  const options = catalog.options.filter((item) => item.hostOptionId === registration.hostOptionId &&
    item.connectionId === registration.connectionId && item.standardImageDigest === registration.imageDigest &&
    item.costOwner === "customer");
  if (options.length !== 1) return undefined;
  return {
    runnerProfileId: profileId,
    registrationId: registration.id,
    registrationRevision: registration.revision,
    connectionId: registration.connectionId,
    connectionRevision: options[0]!.expectedConnectionRevision,
    acceptedCustomerComputeCost: true,
  };
}

export function executionReviewProblemKey(reason: string) {
  switch (reason) {
    case "connection_required": return "installStore.executionConnectionRequired";
    case "connection_expired": return "installStore.executionConnectionExpired";
    case "connection_unverified": return "installStore.executionConnectionUnverified";
    case "connection_ambiguous": return "installStore.executionConnectionAmbiguous";
    case "connection_host_mismatch": return "installStore.executionConnectionHostMismatch";
    case "payment_required": return "installStore.executionPaymentRequired";
    case "payment_method_required": return "installStore.executionPaymentMethodRequired";
    case "billing_permission_required": return "installStore.executionBillingPermissionRequired";
    case "spending_limit_reached": return "installStore.executionSpendingLimitReached";
    case "selection_changed": return "installStore.executionSelectionChanged";
    case "review_changed": return "installStore.executionReviewChanged";
    default: return "installStore.executionUnavailable";
  }
}

// Presentation only. Never infer a specific host, eligibility or a charge
// from a module path, publisher text or the last segment of a provider name.
export function installDestination(providers: readonly string[]): "cloudflare" | "host" | undefined {
  if (!providers.length) return undefined;
  const sources = providers.map((source) => source.replace(/^registry\.(?:opentofu\.org|terraform\.io)\//u, ""));
  if (sources.every((source) => source === "cloudflare/cloudflare")) return "cloudflare";
  if (sources.every((source) => source === "takos-inc/edge" || source === "takos-inc/takoform")) return "host";
  return undefined;
}
