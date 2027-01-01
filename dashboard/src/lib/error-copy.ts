/**
 * Full friendly-error mapper for the dashboard.
 *
 * Delegates generic HTTP/network/session/offline/dynamic-import classification
 * to `error-copy-core.ts`, and adds control-plane quota, 402 allowance,
 * auto-sync/source-build, uninstall connection-recovery, plan-timeout, and
 * run-error mappings backed by the lazy `errors` i18n slice.
 *
 * If called before the `errors` i18n slice has loaded, translated keys fall
 * back cleanly to `error.generic` (in `home`) so raw i18n keys never leak.
 */
import { ControlApiError } from "./control-api-error.ts";
import {
  friendlyError as coreFriendlyError,
  type FriendlyError,
  type FriendlyErrorTranslate,
} from "./error-copy-core.ts";
import type { MessageKey } from "../i18n/index.ts";

export type { FriendlyError, FriendlyErrorTranslate };

/** Translate a key only if it is present in the active dictionary slice. */
function translateLoaded(
  t: FriendlyErrorTranslate,
  key: MessageKey,
  params?: Record<string, string | number>,
): string | undefined {
  const rendered = t(key, params);
  return rendered === key ? undefined : rendered;
}

/**
 * Stable deploy-control `details.reason` tokens -> localized sentences.
 *
 * The control plane throws these as 4xx with an engineer-facing English
 * message (`state_generation_mismatch: plan run pr_x was created against ...`).
 * `friendlyError` passes 4xx text through by design, but these particular ones
 * are internal prose, so they are translated here instead. Unmapped reasons
 * keep the existing behavior.
 */
const REASON_MESSAGES: Readonly<Record<string, MessageKey>> = {
  // 409 failed_precondition while the operator pauses member/transfer writes.
  app_ownership_mutations_frozen: "controlError.appOwnershipMutationsFrozen",
  destroy_connection_recovery_unproven: "app.uninstall.replacementUnproven",
  runtime_safety_mismatch: "runError.runtimeSafetyMismatch",
  previous_removal_settling: "runError.removalUnconfirmed",
  capsule_runtime_state_present: "runError.runtimeSafetyMismatch",
  state_generation_mismatch: "controlError.stateGenerationMismatch",
  state_version_mismatch: "controlError.stateGenerationMismatch",
  capsule_configuration_identity_conflict: "controlError.compatibilityStale",
  dependency_retired: "controlError.dependencyRetired",
  source_ref_changed: "controlError.sourceChanged",
  source_revision_mismatch: "controlError.sourceRevisionMismatch",
  invalid_source_revision: "controlError.invalidSourceRevision",
  source_snapshot_mismatch: "controlError.sourceChanged",
  source_snapshot_missing: "controlError.sourceChanged",
  compatibility_report_missing: "controlError.compatibilityStale",
  compatibility_report_capsule_mismatch: "controlError.compatibilityStale",
  compatibility_report_current_mismatch: "controlError.compatibilityStale",
  compatibility_report_snapshot_mismatch: "controlError.compatibilityStale",
  compatibility_report_source_mismatch: "controlError.compatibilityStale",
  compatibility_report_not_runnable: "controlError.compatibilityStale",
  compatibility_report_output_metadata_missing:
    "controlError.compatibilityStale",
  runner_infrastructure_error: "controlError.runnerUnavailable",
  runner_infrastructure_retry_exhausted: "controlError.runnerUnavailable",
  runner_capability_missing: "controlError.runnerUnavailable",
  capsule_plan_creation_timeout: "controlError.runnerUnavailable",
  slot_limit_reached: "controlError.slotLimitReached",
  owner_slot_limit_reached: "controlError.slotLimitReached",
  run_quota_concurrency_exceeded: "controlError.runQuotaConcurrency",
  run_quota_daily_exceeded: "controlError.runQuotaDaily",
  run_quota_monthly_exceeded: "controlError.runQuotaMonthly",
  free_quota_capsules_exceeded: "controlError.freeQuotaCapsules",
  free_quota_sources_exceeded: "controlError.freeQuotaSources",
  free_quota_connections_exceeded: "controlError.freeQuotaConnections",
  auto_sync_disabled: "controlError.autoSyncDisabled",
  source_build_disabled: "controlError.sourceBuildDisabled",
  repository_source_build_disabled: "controlError.sourceBuildDisabled",
  payment_required: "runError.allowanceExhausted",
  allowance_exhausted: "runError.allowanceExhausted",
  host_allowance_exhausted: "runError.allowanceExhausted",
  insufficient_allowance: "runError.allowanceExhausted",
  credit_limit_exceeded: "runError.allowanceExhausted",
  capsule_not_found: "controlError.capsuleNotFound",
  install_config_not_found: "controlError.configNotFound",
  // An update that could lock the app's Takosumi accounts out.
  capsule_update_held: "controlError.updateHeld",
  // The check stopped (its runner was lost); the version was not judged.
  revision_compatibility_check_failed: "controlError.revisionCheckFailed",
  // A second version change while one is still being prepared (409).
  revision_in_progress: "controlError.revisionInProgress",
  // A version check whose target is exactly the applied revision.
  revision_already_current: "controlError.revisionAlreadyCurrent",
  revision_release_unverifiable: "controlError.revisionReleaseUnverifiable",
};

const CODE_MESSAGES: Readonly<Record<string, MessageKey>> = {
  app_access_denied: "controlError.appAccessDenied",
  app_execution_review_required: "controlError.executionReviewRequired",
  app_execution_review_changed: "controlError.executionReviewChanged",
  execution_read_only: "common.executionReadOnly",
  app_owner_only: "controlError.appOwnerOnly",
  connection_not_owned_by_app_owner: "controlError.connectionNotOwned",
  ownership_transfer_pending: "controlError.ownershipTransferPending",
  workspace_frozen: "controlError.retiredManagement",
  // A re-point that would leave only a pending link (409); the link is kept.
  interface_link_approval_required: "controlError.interfaceLinkApprovalRequired",
  install_plan_reconcile_timeout: "error.planReconcileTimeout",
  revision_plan_reconcile_timeout: "error.planReconcileTimeout",
  // Raised by the dashboard itself with an English sentence and a 4xx
  // status, which friendlyError would otherwise pass straight to the screen.
  source_sync_required: "controlError.sourceSyncPending",
  source_sync_failed: "runError.sourceSyncFailed",
  source_sync_runner_rejected: "runError.runnerRejected",
  source_sync_runner_unavailable: "runError.runnerHostUnavailable",
  source_sync_revision_unavailable: "runError.sourceRefNotFound",
  customer_execution_consent_changed: "runError.runnerUnverified",
  customer_execution_consent_expired: "runError.revisionReviewExpired",
  install_plan_failed: "controlError.planFailed",
  revision_plan_failed: "controlError.planFailed",
  run_quota_concurrency_exceeded: "controlError.runQuotaConcurrency",
  run_quota_daily_exceeded: "controlError.runQuotaDaily",
  run_quota_monthly_exceeded: "controlError.runQuotaMonthly",
  free_quota_capsules_exceeded: "controlError.freeQuotaCapsules",
  free_quota_sources_exceeded: "controlError.freeQuotaSources",
  free_quota_connections_exceeded: "controlError.freeQuotaConnections",
  source_build_disabled: "controlError.sourceBuildDisabled",
  repository_source_build_disabled: "controlError.sourceBuildDisabled",
  payment_required: "runError.allowanceExhausted",
  allowance_exhausted: "runError.allowanceExhausted",
  host_allowance_exhausted: "runError.allowanceExhausted",
  insufficient_allowance: "runError.allowanceExhausted",
  credit_limit_exceeded: "runError.allowanceExhausted",
};

const QUOTA_ERROR_CODES = new Set([
  "run_quota_concurrency_exceeded",
  "run_quota_daily_exceeded",
  "run_quota_monthly_exceeded",
  "free_quota_capsules_exceeded",
  "free_quota_sources_exceeded",
  "free_quota_connections_exceeded",
]);

function formatRetryAfterHint(
  retryAfterSeconds: number,
  t: FriendlyErrorTranslate,
): string | undefined {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  if (seconds < 120) {
    return translateLoaded(t, "controlError.quotaRetryAfterSeconds", { seconds });
  }
  if (seconds < 7200) {
    return translateLoaded(t, "controlError.quotaRetryAfterMinutes", {
      minutes: Math.ceil(seconds / 60),
    });
  }
  return translateLoaded(t, "controlError.quotaRetryAfterHours", {
    hours: Math.ceil(seconds / 3600),
  });
}

function formatQuotaErrorMessage(
  err: ControlApiError,
  baseKey: MessageKey,
  t: FriendlyErrorTranslate,
): string {
  const details =
    err.details && typeof err.details === "object"
      ? (err.details as Record<string, unknown>)
      : undefined;
  const resolvedKey =
    baseKey === "controlError.freeQuotaCapsules" && details?.scope === "drafts"
      ? "controlError.freeQuotaDraftCapsules"
      : baseKey;
  let message = translateLoaded(t, resolvedKey);
  if (message === undefined) return t("error.generic");
  const current =
    typeof details?.current === "number" && Number.isFinite(details.current)
      ? details.current
      : undefined;
  const limit =
    typeof details?.limit === "number" && Number.isFinite(details.limit)
      ? details.limit
      : undefined;
  if (current !== undefined && limit !== undefined) {
    const suffix = translateLoaded(t, "controlError.quotaUsageSuffix", {
      current,
      limit,
    });
    if (suffix !== undefined) message += suffix;
  }
  const rawRetryAfter =
    typeof details?.retryAfterSeconds === "number" &&
    Number.isFinite(details.retryAfterSeconds) &&
    details.retryAfterSeconds > 0
      ? details.retryAfterSeconds
      : undefined;
  const resetSeconds =
    rawRetryAfter === undefined && typeof details?.resetsAt === "string"
      ? (() => {
          const parsed = Date.parse(details.resetsAt);
          if (!Number.isFinite(parsed)) return undefined;
          const remaining = Math.ceil((parsed - Date.now()) / 1000);
          return remaining > 0 ? remaining : undefined;
        })()
      : undefined;
  const retryAfter = rawRetryAfter ?? resetSeconds;
  if (retryAfter !== undefined) {
    const hint = formatRetryAfterHint(retryAfter, t);
    if (hint !== undefined) message += ` ${hint}`;
  }
  return message;
}

function translateControlKey(
  t: FriendlyErrorTranslate,
  key: MessageKey,
): string {
  return translateLoaded(t, key) ?? t("error.generic");
}

function mappedControlApiMessage(
  err: unknown,
  t: FriendlyErrorTranslate,
): string | undefined {
  if (!(err instanceof ControlApiError)) return undefined;
  if (err.status === 402) {
    return translateControlKey(t, "runError.allowanceExhausted");
  }
  const codeKey = err.code ? CODE_MESSAGES[err.code] : undefined;
  if (codeKey) {
    if (err.code && QUOTA_ERROR_CODES.has(err.code)) {
      return formatQuotaErrorMessage(err, codeKey, t);
    }
    return translateControlKey(t, codeKey);
  }
  if (
    err.status === 409 &&
    err.code === "failed_precondition" &&
    err.reason === "destroy_connection_recovery_unproven"
  ) {
    const details = err.details;
    if (
      details &&
      typeof details === "object" &&
      "connectionRecoveryFailure" in details
    ) {
      switch (details.connectionRecoveryFailure) {
        case "replacement_unverified":
          return translateControlKey(t, "app.uninstall.replacementVerifyFirst");
        case "replacement_auth_mode_mismatch":
          return translateControlKey(
            t,
            "app.uninstall.replacementAuthModeMismatch",
          );
        case "bindings_mismatch":
          return translateControlKey(
            t,
            "app.uninstall.replacementSettingsMismatch",
          );
        case "applied_evidence_unavailable":
          return translateControlKey(
            t,
            "app.uninstall.replacementAppliedEvidenceUnavailable",
          );
      }
    }
  }
  // A plan diagnostic arrives as the error CODE (no `reason`), and it uses
  // the same snake_case vocabulary; look it up there too.
  const key =
    (err.reason ? REASON_MESSAGES[err.reason] : undefined) ??
    (err.code ? REASON_MESSAGES[err.code] : undefined);
  if (!key) return undefined;
  const quotaCode =
    (err.reason && QUOTA_ERROR_CODES.has(err.reason) ? err.reason : undefined) ??
    (err.code && QUOTA_ERROR_CODES.has(err.code) ? err.code : undefined);
  return quotaCode
    ? formatQuotaErrorMessage(err, key, t)
    : translateControlKey(t, key);
}

export function friendlyError(
  err: unknown,
  t: FriendlyErrorTranslate,
): FriendlyError {
  const mapped = mappedControlApiMessage(err, t);
  if (mapped !== undefined) return { message: mapped };
  return coreFriendlyError(err, t);
}

/**
 * One-line copy for a failed READ (list/detail fetch).
 */
export function fetchFailedMessage(
  err: unknown,
  t: FriendlyErrorTranslate,
): string {
  const friendly = friendlyError(err, t);
  return friendly.message === t("error.generic")
    ? t("common.fetchFailedGeneric")
    : t("common.fetchFailed", { message: friendly.message });
}
