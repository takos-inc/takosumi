import type { GitInstallCustomerExecutionConsent } from "takosumi-contract";
import type { ControlPlaneOperations } from "../control-operations.ts";

const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const revision = /^sha256:[a-f0-9]{64}$/u;

export type CustomerRunnerScope = { readonly workspaceId?: string };
export type CustomerRunnerAdmission =
  | { readonly kind: "unmetered" }
  | { readonly kind: "required"; readonly registrationId: string;
      readonly registrationRevision: number; readonly connectionId: string;
      readonly connectionRevision: `sha256:${string}`; readonly destinationLabel: string };

export class CustomerRunnerAdmissionUnavailable extends Error {
  constructor() { super("The registered customer execution destination is unavailable."); }
}

export function parseCustomerExecutionConsent(value: unknown): GitInstallCustomerExecutionConsent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => ![
    "runnerProfileId", "runnerPreferenceRevision", "registrationId", "registrationRevision",
    "connectionId", "connectionRevision", "acceptedCustomerComputeCost",
  ].includes(key)) || typeof row.runnerProfileId !== "string" || !id.test(row.runnerProfileId) ||
    (row.runnerPreferenceRevision !== undefined && (typeof row.runnerPreferenceRevision !== "number" ||
      !Number.isSafeInteger(row.runnerPreferenceRevision) || row.runnerPreferenceRevision < 0)) ||
    typeof row.registrationId !== "string" || !id.test(row.registrationId) ||
    typeof row.registrationRevision !== "number" || !Number.isSafeInteger(row.registrationRevision) ||
    row.registrationRevision < 1 || typeof row.connectionId !== "string" || !id.test(row.connectionId) ||
    typeof row.connectionRevision !== "string" || !revision.test(row.connectionRevision) ||
    row.acceptedCustomerComputeCost !== true) return undefined;
  return {
    runnerProfileId: row.runnerProfileId,
    ...(row.runnerPreferenceRevision !== undefined
      ? { runnerPreferenceRevision: row.runnerPreferenceRevision as number } : {}),
    registrationId: row.registrationId,
    registrationRevision: row.registrationRevision,
    connectionId: row.connectionId,
    connectionRevision: row.connectionRevision as `sha256:${string}`,
    acceptedCustomerComputeCost: true,
  };
}

/** Host classification is authority; registration labels or names are never used. */
export async function currentCustomerRunnerAdmission(
  operations: ControlPlaneOperations, actorAccountId: string,
  scope: CustomerRunnerScope, runnerProfileId: string,
): Promise<CustomerRunnerAdmission> {
  if (!operations.customerRunnerApprovalRequired) {
    if (operations.runnerRegistrations) throw new CustomerRunnerAdmissionUnavailable();
    return { kind: "unmetered" };
  }
  let required: boolean;
  try { required = await operations.customerRunnerApprovalRequired(runnerProfileId); }
  catch { throw new CustomerRunnerAdmissionUnavailable(); }
  if (!required) return { kind: "unmetered" };
  if (!operations.runnerRegistrations) throw new CustomerRunnerAdmissionUnavailable();
  try {
    const catalog = await operations.runnerRegistrations.list(actorAccountId, scope.workspaceId);
    const matches = catalog.registrations.filter((entry) => entry.profileId === runnerProfileId &&
      entry.status === "active" && entry.workspaceId === scope.workspaceId);
    if (matches.length !== 1) throw new CustomerRunnerAdmissionUnavailable();
    const registration = matches[0]!;
    const option = catalog.options.find((entry) => entry.hostOptionId === registration.hostOptionId &&
      entry.connectionId === registration.connectionId && entry.costOwner === "customer");
    if (!option || !revision.test(option.expectedConnectionRevision) ||
      !Number.isSafeInteger(registration.revision) || registration.revision < 1) {
      throw new CustomerRunnerAdmissionUnavailable();
    }
    return { kind: "required", registrationId: registration.id,
      registrationRevision: registration.revision, connectionId: registration.connectionId,
      connectionRevision: option.expectedConnectionRevision,
      destinationLabel: registration.destinationLabel };
  } catch { throw new CustomerRunnerAdmissionUnavailable(); }
}

export function customerConsentMatches(
  consent: GitInstallCustomerExecutionConsent | undefined,
  admission: CustomerRunnerAdmission,
  runnerProfileId: string,
  preferenceRevision?: number,
): boolean {
  if (admission.kind !== "required") return consent === undefined;
  return consent?.runnerProfileId === runnerProfileId &&
    consent.runnerPreferenceRevision === preferenceRevision &&
    consent.registrationId === admission.registrationId &&
    consent.registrationRevision === admission.registrationRevision &&
    consent.connectionId === admission.connectionId &&
    consent.connectionRevision === admission.connectionRevision &&
    consent.acceptedCustomerComputeCost === true;
}
