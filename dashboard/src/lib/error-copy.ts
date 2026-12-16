/**
 * Shared friendly-error mapper for the dashboard.
 *
 * Turns a raw thrown value — including a `ControlApiError` / `ApiError` whose
 * `.message` may be nothing more than the bare `${status} ${statusText}` HTTP
 * fallback (e.g. `"500 Internal Server Error"`) or an untranslated internal
 * server sentence — into a SAFE, localized `message` plus an optional `detail`
 * that carries the raw text for a folded disclosure (never shown by default).
 *
 * The classification spirit is ported from the `/new` install flow's
 * `safeControlApiErrorMessage` (recognize opaque server/HTTP failures vs.
 * already user-facing messages; strip the bare status line and generic API
 * bucket phrases). This module is intentionally self-contained so any view can
 * import `friendlyError` without pulling in the install-flow helpers.
 *
 * Stable signature (other views depend on it):
 *
 *   friendlyError(err, t) -> { message, detail? }
 *
 * where `t` is the dashboard translator (`i18n/index.ts`). `message` is always
 * safe to render; `detail`, when present, is the raw error text a caller MAY
 * fold behind a `common.details` disclosure. It is never required.
 */
import { ControlApiError } from "./control-api-error.ts";
import { ApiError } from "./account-api-error.ts";
import type { MessageKey } from "../i18n/index.ts";

/** The dashboard translator — the `t` exported by `i18n/index.ts`. */
export type FriendlyErrorTranslate = (
  key: MessageKey,
  params?: Record<string, string | number>,
) => string;

export interface FriendlyError {
  /** Localized, always-safe-to-render headline. */
  readonly message: string;
  /**
   * Raw error text for an optional folded disclosure. Omitted when the raw
   * text is empty or adds nothing to a user (a bare status line / generic API
   * bucket phrase).
   */
  readonly detail?: string;
}

const MAX_DETAIL_LENGTH = 240;

interface RawError {
  readonly status?: number;
  readonly message: string;
  readonly httpStatusFallback: boolean;
  readonly opaque?: boolean;
}

function normalize(message: string): string {
  return message.replace(/\s+/gu, " ").trim();
}

function numericStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** Internal English fallbacks emitted by commercial-billing client helpers. */
function isBillingFallbackMessage(message: string): boolean {
  return (
    /^billing (?:configuration|summary) is unavailable$/iu.test(message) ||
    /^billing request failed \(\d{3}\)$/iu.test(message) ||
    /^billing (?:credit (?:configuration|balance) is unavailable|service (?:returned (?:invalid|an (?:invalid|unsafe))|did not return))/iu.test(
      message,
    )
  );
}

function extract(err: unknown, depth = 0): RawError {
  if (err instanceof ControlApiError || err instanceof ApiError) {
    return {
      status: err.status,
      message: normalize(err.message),
      httpStatusFallback: err.isHttpStatusFallback === true,
    };
  }
  if (
    typeof DOMException !== "undefined" &&
    err instanceof DOMException &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  ) {
    return {
      status: 0,
      message: normalize(err.message),
      httpStatusFallback: true,
      opaque: true,
    };
  }
  if (err instanceof Error) {
    const withMeta = err as Error & {
      readonly status?: unknown;
      readonly isHttpStatusFallback?: unknown;
      readonly cause?: unknown;
    };
    const status = numericStatus(withMeta.status);
    if (err.name === "CommercialBillingLoadError") {
      // CommercialBillingLoadError wraps phase failures with an untranslated
      // English message ("billing summary is unavailable"). Inspect the cause
      // for status / actionable 4xx copy, and keep everything else opaque so
      // raw English never leaks into non-English UIs.
      if (depth < 2 && withMeta.cause !== undefined && withMeta.cause !== err) {
        const inner = extract(withMeta.cause, depth + 1);
        const resolvedStatus = inner.status ?? status;
        const actionableClientError =
          resolvedStatus !== undefined &&
          resolvedStatus >= 400 &&
          resolvedStatus < 500 &&
          !isOpaque(inner);
        return {
          status: resolvedStatus,
          message: inner.message,
          httpStatusFallback: inner.httpStatusFallback,
          opaque: !actionableClientError,
        };
      }
      return {
        status,
        message: normalize(err.message),
        httpStatusFallback: true,
        opaque: true,
      };
    }
    if (err.name === "CommercialBillingRequestError") {
      const message = normalize(err.message);
      return {
        status,
        message,
        httpStatusFallback:
          withMeta.isHttpStatusFallback === true ||
          isBillingFallbackMessage(message),
      };
    }
    if (err.name === "SharedAuthSessionPreflightError") {
      return {
        status,
        message: normalize(err.message),
        httpStatusFallback: true,
        opaque: true,
      };
    }
    if (
      err.name === "ControlReadTransportError" ||
      err.name === "AbortError" ||
      err.name === "TimeoutError"
    ) {
      return {
        status: 0,
        message: normalize(err.message),
        httpStatusFallback: true,
        opaque: true,
      };
    }
    const message = normalize(err.message);
    return {
      status,
      message,
      httpStatusFallback: isBillingFallbackMessage(message),
    };
  }
  if (typeof err === "string") {
    return { message: normalize(err), httpStatusFallback: false };
  }
  return { message: "", httpStatusFallback: false };
}

/** `"500 Internal Server Error"`, `"404 Not Found"`, `"502 Bad Gateway"`, … */
function isBareHttpStatusLine(message: string): boolean {
  return /^[1-5]\d{2}\s+[A-Za-z][A-Za-z ]*$/u.test(message);
}

/** Cross-browser fetch/network TypeError phrases (Chrome, Safari/WebKit, Firefox, Node/Bun). */
function isBrowserNetworkErrorMessage(message: string): boolean {
  return (
    /^failed to fetch\.?$/iu.test(message) ||
    /^load failed\.?$/iu.test(message) ||
    /^networkerror when attempting to fetch resource\.?$/iu.test(message) ||
    /^the internet connection appears to be offline\.?$/iu.test(message) ||
    /^fetch failed\.?$/iu.test(message) ||
    /^network request failed\.?$/iu.test(message)
  );
}

/** Generic API bucket phrases that explain nothing to a user on their own. */
function isGenericBucketPhrase(message: string): boolean {
  return (
    isBrowserNetworkErrorMessage(message) ||
    /^(?:internal(?: server)? error|invalid request|bad request|bad gateway|service unavailable|gateway timeout|request timed out|request failed|network error|unknown error|not found|session expired|unauthorized|forbidden)\.?$/iu.test(
      message,
    )
  );
}

function isOpaque(raw: RawError): boolean {
  if (raw.opaque || raw.httpStatusFallback) return true;
  if (raw.message === "") return true;
  // Server-side (5xx) and transport (status 0: network/timeout/abort) failures
  // are never actionable for a user; keep the message generic.
  if (
    typeof raw.status === "number" &&
    (raw.status === 0 || raw.status >= 500)
  ) {
    return true;
  }
  if (isBareHttpStatusLine(raw.message)) return true;
  if (isGenericBucketPhrase(raw.message)) return true;
  return false;
}

function truncate(message: string): string {
  return message.length > MAX_DETAIL_LENGTH
    ? `${message.slice(0, MAX_DETAIL_LENGTH - 3)}...`
    : message;
}

/**
 * Map any thrown value to safe, localized display copy.
 *
 * - Opaque server/HTTP failures → `t("error.generic")`, with the raw text (when
 *   it carries more than a bare status line / generic phrase) returned as
 *   `detail` for a folded disclosure.
 * - Otherwise the message is a real, user-facing sentence (e.g. a 4xx
 *   validation reason) and is returned as-is.
 */
/**
 * Stable deploy-control `details.reason` tokens → localized sentences.
 *
 * The control plane throws these as 4xx with an engineer-facing English
 * message (`state_generation_mismatch: plan run pr_x was created against …`).
 * `friendlyError` passes 4xx text through by design — a real validation
 * sentence IS the best copy — but these particular ones are internal prose, so
 * they are translated here instead. Unmapped reasons keep the existing
 * behaviour.
 */
const REASON_MESSAGES: Readonly<Record<string, MessageKey>> = {
  // 409 failed_precondition while the operator pauses member/transfer writes.
  app_ownership_mutations_frozen: "controlError.appOwnershipMutationsFrozen",
  destroy_connection_recovery_unproven: "app.uninstall.replacementUnproven",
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
  payment_required: "runError.allowanceExhausted",
  allowance_exhausted: "runError.allowanceExhausted",
  host_allowance_exhausted: "runError.allowanceExhausted",
  insufficient_allowance: "runError.allowanceExhausted",
  credit_limit_exceeded: "runError.allowanceExhausted",
  capsule_not_found: "controlError.capsuleNotFound",
  install_config_not_found: "controlError.configNotFound",
  // A second version change while one is still being prepared (409).
  revision_in_progress: "controlError.revisionInProgress",
  // A version check whose target is exactly the applied revision.
  revision_already_current: "controlError.revisionAlreadyCurrent",
};

const CODE_MESSAGES: Readonly<Record<string, MessageKey>> = {
  app_access_denied: "controlError.appAccessDenied",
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
  install_plan_failed: "controlError.planFailed",
  revision_plan_failed: "controlError.planFailed",
  run_quota_concurrency_exceeded: "controlError.runQuotaConcurrency",
  run_quota_daily_exceeded: "controlError.runQuotaDaily",
  run_quota_monthly_exceeded: "controlError.runQuotaMonthly",
  free_quota_capsules_exceeded: "controlError.freeQuotaCapsules",
  free_quota_sources_exceeded: "controlError.freeQuotaSources",
  free_quota_connections_exceeded: "controlError.freeQuotaConnections",
  source_build_disabled: "controlError.sourceBuildDisabled",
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
): string {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  if (seconds < 120) {
    return t("controlError.quotaRetryAfterSeconds", { seconds });
  }
  if (seconds < 7200) {
    return t("controlError.quotaRetryAfterMinutes", {
      minutes: Math.ceil(seconds / 60),
    });
  }
  return t("controlError.quotaRetryAfterHours", {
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
  let message = t(resolvedKey);
  const current =
    typeof details?.current === "number" && Number.isFinite(details.current)
      ? details.current
      : undefined;
  const limit =
    typeof details?.limit === "number" && Number.isFinite(details.limit)
      ? details.limit
      : undefined;
  if (current !== undefined && limit !== undefined) {
    message += t("controlError.quotaUsageSuffix", { current, limit });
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
    message += ` ${formatRetryAfterHint(retryAfter, t)}`;
  }
  return message;
}

function mappedControlApiMessage(
  err: unknown,
  t: FriendlyErrorTranslate,
): string | undefined {
  if (!(err instanceof ControlApiError)) return undefined;
  if (err.status === 402) return t("runError.allowanceExhausted");
  const codeKey = err.code ? CODE_MESSAGES[err.code] : undefined;
  if (codeKey) {
    if (err.code && QUOTA_ERROR_CODES.has(err.code)) {
      return formatQuotaErrorMessage(err, codeKey, t);
    }
    return t(codeKey);
  }
  if (err.status === 409 && err.code === "failed_precondition" &&
    err.reason === "destroy_connection_recovery_unproven") {
    const details = err.details;
    if (details && typeof details === "object" && "connectionRecoveryFailure" in details) {
      switch (details.connectionRecoveryFailure) {
        case "replacement_unverified":
          return t("app.uninstall.replacementVerifyFirst");
        case "replacement_auth_mode_mismatch":
          return t("app.uninstall.replacementAuthModeMismatch");
        case "bindings_mismatch":
          return t("app.uninstall.replacementSettingsMismatch");
        case "applied_evidence_unavailable":
          return t("app.uninstall.replacementAppliedEvidenceUnavailable");
      }
    }
  }
  // A plan diagnostic arrives as the error CODE (no `reason`), and it uses
  // the same snake_case vocabulary — look it up there too.
  const key =
    (err.reason ? REASON_MESSAGES[err.reason] : undefined) ??
    (err.code ? REASON_MESSAGES[err.code] : undefined);
  if (!key) return undefined;
  const quotaCode =
    (err.reason && QUOTA_ERROR_CODES.has(err.reason) ? err.reason : undefined) ??
    (err.code && QUOTA_ERROR_CODES.has(err.code) ? err.code : undefined);
  return quotaCode ? formatQuotaErrorMessage(err, key, t) : t(key);
}

const DYNAMIC_IMPORT_ERROR_PATTERNS = [
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
  "Expected a JavaScript-or-Wasm module script",
  'MIME type of "text/html"',
  "ChunkLoadError",
];

function isDynamicImportErrorMessage(message: string): boolean {
  return (
    DYNAMIC_IMPORT_ERROR_PATTERNS.some((pattern) => message.includes(pattern)) ||
    /\/assets\/[^ \n?]+\.js(?:\?|$)/u.test(message)
  );
}

export function friendlyError(
  err: unknown,
  t: FriendlyErrorTranslate,
): FriendlyError {
  const mapped = mappedControlApiMessage(err, t);
  if (mapped !== undefined) return { message: mapped };
  if (err instanceof Error && err.name === "OfflineRouteError") {
    return { message: t("errorBoundary.routeOffline") };
  }
  const raw = extract(err);
  if (
    !(err instanceof ControlApiError) &&
    !(err instanceof ApiError) &&
    isDynamicImportErrorMessage(raw.message)
  ) {
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    return {
      message: t(offline ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted"),
    };
  }
  if (isOpaque(raw)) {
    const detail =
      raw.message &&
      !raw.httpStatusFallback &&
      !isBareHttpStatusLine(raw.message) &&
      !isGenericBucketPhrase(raw.message)
        ? truncate(raw.message)
        : undefined;
    return {
      message: t("error.generic"),
      ...(detail !== undefined ? { detail } : {}),
    };
  }
  return { message: raw.message };
}

/**
 * One-line copy for a failed READ (list/detail fetch).
 *
 * Views used to interpolate `ControlApiError.message` straight into
 * `common.fetchFailed`, which put `500 Internal Server Error` on a Japanese
 * screen. Opaque failures now collapse to one localized sentence; a genuine
 * 4xx explanation is still shown, and anything longer is left to `friendlyError`
 * callers that render a folded detail.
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
