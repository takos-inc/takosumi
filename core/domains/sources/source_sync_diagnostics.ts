import {
  OpenTofuControllerError,
  OpenTofuRunnerExecutionError,
  OpenTofuRunnerInfrastructureError,
  structuredErrorReason,
} from "../deploy-control/errors.ts";

/** Only trusted pre-dispatch control errors may become billing/setup guidance. */
export const SOURCE_SYNC_GUIDANCE_REASONS = [
  "payment_required",
  "provider_payment_required",
  "allowance_exhausted",
  "host_allowance_exhausted",
  "insufficient_allowance",
  "credit_limit_exceeded",
  "runner_payment_method_required",
  "runner_billing_permission_required",
  "runner_spending_limit_reached",
  "takoserver_connection_required",
  "runner_connection_missing",
  "runner_connection_invalid",
  "runner_connection_unavailable",
  "runner_connection_expired",
  "runner_connection_unverified",
  "runner_connection_ambiguous",
  "runner_connection_host_mismatch",
  "runner_host_unavailable",
  "runner_profile_unavailable",
  "runner_settings_unavailable",
  "runner_capability_missing",
] as const;

export type SourceSyncGuidanceReason = typeof SOURCE_SYNC_GUIDANCE_REASONS[number];
const GUIDANCE = new Set<string>(SOURCE_SYNC_GUIDANCE_REASONS);
const TECHNICAL = new Set([
  "runner_rejected",
  "runner_transport_failed",
  "runner_timeout",
  "run_deadline_exceeded",
  "capacity_exhausted",
  "container_unavailable",
  "substrate_reset",
  "runner_artifact_relay_ambiguous",
  "source_ref_not_found",
  "source_revision_mismatch",
  "credential_service_unavailable",
]);

export function isSourceSyncGuidanceReason(value: unknown): value is SourceSyncGuidanceReason {
  return typeof value === "string" && GUIDANCE.has(value);
}

/** Guest-supplied reasons cannot impersonate a payment or connection refusal. */
export function sourceSyncPublicErrorCode(error: unknown): string {
  const reason = structuredErrorReason(error);
  if (error instanceof OpenTofuControllerError && isSourceSyncGuidanceReason(reason)) return reason;
  // A rejected launch says nothing about Git access. Only the trusted
  // controller can assert this reason before the guest starts.
  if (error instanceof OpenTofuControllerError && reason === "runner_launch_not_admitted") return "runner_rejected";
  if ((error instanceof OpenTofuControllerError ||
    error instanceof OpenTofuRunnerExecutionError ||
    error instanceof OpenTofuRunnerInfrastructureError) && reason && TECHNICAL.has(reason)) return reason;
  return "source_sync_failed";
}

/** Which platform check refused the Run. A guest reply never carries a detail
 * with `runner_rejected`; only the Runner Host adapter and the controller do. */
export function sourceSyncRejectionReason(error: unknown): string | undefined {
  if (error instanceof OpenTofuControllerError &&
    structuredErrorReason(error) === "runner_launch_not_admitted") return "runner_launch_not_admitted";
  return error instanceof OpenTofuRunnerExecutionError && error.reason === "runner_rejected" &&
    /^runner_task_[a-z_]{1,48}$/u.test(error.detail ?? "") ? error.detail : undefined;
}

/** Never persist provider/Host exception text in a public SourceSyncRun. */
export function sourceSyncPublicErrorMessage(code: string, rejection?: string): string {
  if (isSourceSyncGuidanceReason(code)) return "The selected execution destination needs attention before Source sync can continue.";
  if (code === "source_ref_not_found" || code === "source_revision_mismatch") {
    return "The requested Git revision could not be resolved.";
  }
  if (TECHNICAL.has(code)) return `The Runner could not complete Source sync.${rejection ? ` (${rejection})` : ""}`;
  return "Source sync failed before producing a snapshot.";
}
