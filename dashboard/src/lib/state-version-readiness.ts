/**
 * Pure post-apply StateVersion readiness helpers shared between `RunView` and
 * `capsules-ui.ts`. Kept free of runtime imports so `/runs/:id` never pulls
 * `app-identity` (`AppFace`, `app-face`, `capsules-ui`).
 */
import type { ActivityEvent } from "./control-api-core.ts";

export type ReleaseActivationStatus =
  | "not_required"
  | "pending"
  | "succeeded"
  | "failed";

export type StateVersionReadiness =
  | "settling"
  | "activation_pending"
  | "ready"
  | "activation_failed"
  | "unavailable";

interface LaunchableStateVersion {
  readonly id: string;
  readonly capsuleId: string;
  readonly createdByRunId: string;
}

function releaseActivationActionStatus(
  action: string,
): Exclude<ReleaseActivationStatus, "not_required"> | undefined {
  switch (action) {
    case "release_activation.succeeded":
      return "succeeded";
    case "release_activation.failed":
      return "failed";
    case "release_activation.pending":
      return "pending";
    default:
      return undefined;
  }
}

function activityString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function releaseActivationEventMatchesStateVersion(
  event: ActivityEvent,
  stateVersion: LaunchableStateVersion,
  capsuleId?: string,
): boolean {
  if (!releaseActivationActionStatus(event.action)) return false;
  const metadata = event.metadata;
  const applyRunId = activityString(metadata.applyRunId);
  const stateVersionId = activityString(metadata.stateVersionId);
  const eventCapsuleId = activityString(metadata.capsuleId);
  const matchesStateVersionIdentity =
    event.runId === stateVersion.createdByRunId ||
    applyRunId === stateVersion.createdByRunId ||
    stateVersionId === stateVersion.id;
  if (event.runId || applyRunId || stateVersionId) {
    return matchesStateVersionIdentity;
  }
  return (
    (capsuleId !== undefined && eventCapsuleId === capsuleId) ||
    eventCapsuleId === stateVersion.capsuleId
  );
}

function latestReleaseActivationEvent(
  stateVersion: LaunchableStateVersion,
  events: readonly ActivityEvent[],
  capsuleId?: string,
): ActivityEvent | undefined {
  return events
    .filter((event) =>
      releaseActivationEventMatchesStateVersion(event, stateVersion, capsuleId),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
}

export function releaseActivationStatusForStateVersion(
  stateVersion: LaunchableStateVersion | undefined,
  events: readonly ActivityEvent[] = [],
  capsuleId?: string,
): ReleaseActivationStatus {
  if (!stateVersion) return "not_required";
  const event = latestReleaseActivationEvent(stateVersion, events, capsuleId);
  const eventStatus = event
    ? releaseActivationActionStatus(event.action)
    : undefined;
  if (eventStatus) return eventStatus;
  // Lifecycle requirements are service-side configuration. OpenTofu Outputs
  // are ordinary data and must never be used to infer control-plane behavior.
  return "not_required";
}

/**
 * User-facing readiness after OpenTofu apply. A missing StateVersion is still
 * settling, while Capsules with release activation stay non-ready until the
 * matching activity reaches `release_activation.succeeded`.
 */
export function stateVersionReadinessAfterApply(
  stateVersion: LaunchableStateVersion | undefined,
  events: readonly ActivityEvent[] = [],
  capsuleId?: string,
): StateVersionReadiness {
  if (!stateVersion) return "settling";
  switch (
    releaseActivationStatusForStateVersion(stateVersion, events, capsuleId)
  ) {
    case "pending":
      return "activation_pending";
    case "failed":
      return "activation_failed";
    case "not_required":
    case "succeeded":
      return "ready";
  }
}
