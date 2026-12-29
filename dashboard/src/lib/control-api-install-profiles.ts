import type { ListOpenGitInstallPlansResponse } from "takosumi-contract";
import { BASE, isMissingControlRoute, legacyWorkspaceFor404 } from "./control-api-core.ts";
import { controlFetch, type RequestOpts } from "./control-transport.ts";

type Preference = NonNullable<ListOpenGitInstallPlansResponse["runnerPreference"]>;
type ExecutionReview = NonNullable<ListOpenGitInstallPlansResponse["runnerExecutionReviews"]>[string];
type CustomerRegistration = NonNullable<ListOpenGitInstallPlansResponse["customerExecutionRegistration"]>;
type Scope = Pick<RequestOpts, "isCurrent" | "signal">;
const profileId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;

function checkedPreference(value: Preference | undefined): Preference {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
    (value.runnerProfileId !== null && (typeof value.runnerProfileId !== "string" ||
      !profileId.test(value.runnerProfileId) || !value.revision))) {
    throw new Error("Invalid Runner preference");
  }
  return value;
}

export interface InstallRunnerSettings {
  /** The namespace selected by the authenticated settings read. */
  readonly registrationWorkspaceId?: string;
  readonly profiles: readonly {
    id: string;
    connectionName?: string;
    operatorCompute?: true;
    image?: NonNullable<ListOpenGitInstallPlansResponse["runnerImages"]>[string];
  }[];
  readonly defaultRunnerAvailable?: boolean;
  readonly executionReviews?: Readonly<Record<string, ExecutionReview>>;
  /** Trusted IDs whose customer-funded compute requires a fresh registration consent. */
  readonly customerApprovalRequiredProfileIds?: readonly string[];
  /** undefined: older server; null: the current server refused this selection. */
  readonly customerExecutionRegistration?: CustomerRegistration | null;
  readonly preference?: Preference;
  readonly save?: (id: string | null, expectedRevision: number, scope: Scope) => Promise<Preference>;
}

/** Resolve the settings endpoint once. A save cannot switch to another namespace. */
export async function readInstallRunnerSettings(
  workspaceId: string | undefined,
  scope: Scope = {},
  selection: "all" | "current" | "account-summary" = "all",
): Promise<InstallRunnerSettings> {
  const query = selection === "all" ? "" : "?selection=current";
  // The preference route itself identifies the current namespace. A cold
  // Store visit must not wait for the unrelated account-wide app list first.
  // Only an explicit missing-route response may select legacy Workspace paths.
  let legacyId: string | undefined;
  let body: Partial<ListOpenGitInstallPlansResponse>;
  try {
    body = await controlFetch<Partial<ListOpenGitInstallPlansResponse>>(
      `${BASE}/install-plans/runner-preference${query}`, {
        ...scope, cache: "no-store", reuseRecentSharedAuthProbe: selection !== "all",
      },
    );
  } catch (error) {
    // A collapsed account row has not resolved a Workspace. It must not
    // infer the current destination from the first legacy membership.
    if (selection === "account-summary" || !isMissingControlRoute(error)) throw error;
    legacyId = await legacyWorkspaceFor404(workspaceId, scope);
    if (!legacyId) return { profiles: [], executionReviews: {} };
    body = await controlFetch<Partial<ListOpenGitInstallPlansResponse>>(
      `${BASE}/workspaces/${encodeURIComponent(legacyId)}/install-plans/runner-preference${query}`,
      { ...scope, cache: "no-store" },
    );
  }
  const prefix = legacyId ? `${BASE}/workspaces/${encodeURIComponent(legacyId)}` : BASE;
  const ids = Array.isArray(body.runnerProfileIds) ? body.runnerProfileIds : [];
  const operator = new Set(body.operatorRunnerProfileIds);
  const customerApprovalRequiredProfileIds = Array.isArray(body.customerApprovalRequiredProfileIds)
    ? [...new Set(body.customerApprovalRequiredProfileIds.filter((value): value is string =>
      typeof value === "string" && profileId.test(value) && ids.includes(value) && !operator.has(value)))]
    : [];
  const reviews: Record<string, ExecutionReview> = {};
  const reviewStatuses = new Set(["unavailable", "connection_required", "connection_expired",
    "connection_unverified", "connection_ambiguous", "connection_host_mismatch", "payment_required",
    "payment_method_required", "billing_permission_required", "spending_limit_reached"]);
  for (const [id, value] of Object.entries(body.runnerExecutionReviews ?? {})) {
    if (!profileId.test(id) || !operator.has(id) || !value || typeof value !== "object") continue;
    if (value.status === "ready") {
      if (typeof value.priceReviewId !== "string" || !value.priceReviewId ||
        value.priceReviewId.length > 256 || /[\s\0]/u.test(value.priceReviewId)) continue;
      if (value.totalInstallMaximumMicros !== undefined && value.totalInstallMaximumMicros !== 200_000) continue;
      reviews[id] = { status: "ready", priceReviewId: value.priceReviewId,
        ...(value.totalInstallMaximumMicros === 200_000 ? { totalInstallMaximumMicros: 200_000 } : {}) };
    } else if (reviewStatuses.has(value.status)) {
      reviews[id] = { status: value.status } as ExecutionReview;
    }
  }
  const profiles = [...new Set(ids.filter((id): id is string =>
    typeof id === "string" && profileId.test(id)
  ))].map((id) => {
    const name = body.runnerConnectionNames?.[id];
    const image = body.runnerImages && Object.hasOwn(body.runnerImages, id) ? body.runnerImages[id] : undefined;
    if (image !== undefined && (!image || !profileId.test(image.standardProfileId) ||
        !/^sha256:[a-f0-9]{64}$/.test(image.digest) || !/^[a-zA-Z0-9][a-zA-Z0-9 ._+-]{0,63}$/.test(image.label))) {
      throw new Error("Invalid Runner image");
    }
    return { id, ...(typeof name === "string" && name.trim() ? { connectionName: name.trim().slice(0, 128) } : {}),
      ...(operator.has(id) ? { operatorCompute: true as const } : {}), ...(image ? { image } : {}) };
  });
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  profiles.forEach(({ id, image, connectionName }) => {
    if (!image) return;
    const standard = byId.get(image.standardProfileId);
    if (!connectionName || standard?.connectionName !== connectionName || standard.image?.standardProfileId !== standard.id ||
        operator.has(id) !== operator.has(standard.id) ||
        (id === standard.id) !== (image.digest === standard.image.digest)) throw new Error("Invalid Runner image group");
  });
  const availability = body.defaultRunnerAvailable;
  if (availability !== undefined && typeof availability !== "boolean") throw new Error("Invalid Runner availability");
  const preference = body.runnerPreference === undefined ? undefined : checkedPreference(body.runnerPreference);
  const registration = body.customerExecutionRegistration;
  if (registration !== undefined && registration !== null &&
    (typeof registration !== "object" ||
      Object.keys(registration).sort().join() !==
        "connectionId,connectionRevision,registrationId,registrationRevision,runnerPreferenceRevision,runnerProfileId" ||
      typeof registration.runnerProfileId !== "string" || !profileId.test(registration.runnerProfileId) ||
      typeof registration.registrationId !== "string" || !profileId.test(registration.registrationId) ||
      typeof registration.connectionId !== "string" || !profileId.test(registration.connectionId) ||
      typeof registration.connectionRevision !== "string" || !digest.test(registration.connectionRevision) ||
      !Number.isSafeInteger(registration.registrationRevision) || registration.registrationRevision < 1 ||
      !Number.isSafeInteger(registration.runnerPreferenceRevision) || registration.runnerPreferenceRevision < 1 ||
      !customerApprovalRequiredProfileIds.includes(registration.runnerProfileId) ||
      preference?.runnerProfileId !== registration.runnerProfileId ||
      preference.revision !== registration.runnerPreferenceRevision)) {
    throw new Error("Invalid Runner registration");
  }
  const currentRegistration = registration == null ? registration : {
    runnerProfileId: registration.runnerProfileId,
    runnerPreferenceRevision: registration.runnerPreferenceRevision,
    registrationId: registration.registrationId,
    registrationRevision: registration.registrationRevision,
    connectionId: registration.connectionId,
    connectionRevision: registration.connectionRevision,
  } satisfies CustomerRegistration;
  const catalog = availability === undefined
    ? { profiles, executionReviews: reviews, customerApprovalRequiredProfileIds, registrationWorkspaceId: legacyId,
      ...(registration !== undefined ? { customerExecutionRegistration: currentRegistration } : {}) }
    : { profiles, executionReviews: reviews, customerApprovalRequiredProfileIds,
      registrationWorkspaceId: legacyId, defaultRunnerAvailable: availability,
      ...(registration !== undefined ? { customerExecutionRegistration: currentRegistration } : {}) };
  if (preference === undefined) return catalog;
  return {
    ...catalog,
    preference,
    async save(runnerProfileId, expectedRevision, requestScope) {
      const result = await controlFetch<{ runnerPreference: Preference }>(
        `${prefix}/install-plans/runner-preference`, {
          ...requestScope, method: "PUT", body: { runnerProfileId, expectedRevision },
        },
      );
      const saved = checkedPreference(result.runnerPreference);
      if (saved.revision !== expectedRevision + 1 || saved.runnerProfileId !== runnerProfileId) {
        throw new Error("Runner preference was not confirmed");
      }
      return saved;
    },
  };
}
