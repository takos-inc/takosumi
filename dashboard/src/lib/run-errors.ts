/**
 * Run failure display — friendly one-sentence explanations for run error
 * codes. The public Run carries a stable `errorCode` copied from structured
 * diagnostic/error reasons (never recovered from prose); a general
 * user must never see the raw token. Known codes map to a plain sentence with
 * the next action; unknown codes fall back to the generic hint, and the raw
 * token stays available only in the folded expert details.
 *
 * Provider-access issues (`provider_connection_*`,
 * `credential_service_unavailable`) are classified earlier by RunView's
 * dedicated access-issue layer. App and install cards share its hints.
 * Host extensions must contribute their own UI;
 * this shared client never infers behavior from an extension error-code prefix.
 */
import { runFailureMayAffectRuntime } from "takosumi-contract";
export { runApplyRequiresRecovery, runRequiresStateCheck } from "takosumi-contract";
import { t } from "../i18n/index.ts";
import { standaloneBillingUrl } from "./billing-return-url.ts";
import type { MessageKey } from "../i18n/index.ts";

const PLAN_BILLING_DENIAL_HINTS = {
  plan_billing_denied: "runError.planBillingDenied",
  plan_billing_subscription_required: "runError.planBillingSubscriptionRequired",
  plan_billing_monthly_spending_limit: "runError.planBillingMonthlySpendingLimit",
  plan_billing_payment_method_required: "runError.planBillingPaymentMethodRequired",
  plan_billing_sales_paused: "runError.planBillingSalesPaused",
  plan_billing_billing_permission_required: "runError.planBillingPermissionRequired",
  plan_billing_payment_required: "runError.planBillingPaymentRequired",
} as const satisfies Record<string, MessageKey>;

export function isPlanBillingDenial(code: string | undefined): boolean {
  return code !== undefined && Object.hasOwn(PLAN_BILLING_DENIAL_HINTS, code);
}

const EXECUTION_PROBLEMS = {
  takoserver_connection_required: ["runError.runnerMissing", "connections"],
  runner_connection_missing: ["runError.runnerMissing", "connections"],
  runner_connection_unavailable: ["runError.runnerUnavailable", "connections"],
  runner_connection_expired: ["runError.runnerExpired", "connections"],
  runner_connection_invalid: ["runError.runnerUnverified", "connections"],
  runner_connection_unverified: ["runError.runnerUnverified", "connections"],
  runner_connection_ambiguous: ["runError.runnerAmbiguous", "connections"],
  runner_connection_host_mismatch: ["runError.runnerHostMismatch", "connections"],
  runner_host_unavailable: ["runError.runnerHostUnavailable", "settings"],
  runner_payment_method_required: ["runError.runnerCard", "payment-method"],
  runner_spending_limit_reached: ["runError.runnerLimit", "account"],
  runner_billing_permission_required: ["runError.runnerPermission", "owner"],
} as const satisfies Record<string, readonly [MessageKey, "connections" | "settings" | "payment-method" | "account" | "owner"]>;

export function executionProblem(code: string | undefined) {
  if (!code || !Object.hasOwn(EXECUTION_PROBLEMS, code)) return undefined;
  const [key, action] = EXECUTION_PROBLEMS[code as keyof typeof EXECUTION_PROBLEMS];
  return { key, action };
}

const KNOWN_RUN_ERROR_HINTS: Readonly<Record<string, MessageKey>> = {
  ...PLAN_BILLING_DENIAL_HINTS,
  source_sync_failed: "runError.sourceSyncFailed",
  source_ref_not_found: "runError.sourceRefNotFound",
  state_generation_mismatch: "runError.stateGenerationMismatch",
  state_version_mismatch: "runError.stateGenerationMismatch",
  provider_credential_env_conflict: "runError.providerCredentialEnvConflict",
  runner_mutation_not_dispatched: "runError.notDispatched",
  runner_rejected: "runError.runnerRejected",
  runner_mutation_indeterminate: "runError.mutationIndeterminate",
  removal_unconfirmed: "runError.removalUnconfirmed",
  apply_output_projection_failed: "runError.outputProjectionFailed",
  opentofu_resource_precondition_failed: "runError.resourcePreconditionFailed",
  required_output_not_declared: "installStore.problem.requiredOutput",
  provider_connection_not_ready: "run.summary.connectionVerificationHint",
  provider_connection_setup_required: "run.summary.connectionSetupHint",
  provider_connection_changed: "run.summary.connectionChangedHint",
  credential_service_unavailable: "run.summary.credentialServiceHint",
  runtime_safety_mismatch: "runError.runtimeSafetyMismatch",
  uninstall_state_mismatch: "runError.uninstallStateMismatch",
  provider_checksum_mismatch: "runError.providerChecksumMismatch",
  provider_package_unavailable: "runError.providerUnavailable",
  provider_platform_binary_unavailable: "runError.providerIncompatible",
  provider_protocol_mismatch: "runError.providerIncompatible",
  opentofu_init_failed: "runError.initFailed",
  source_build_failed: "runError.sourceBuildFailed",
  opentofu_plan_failed: "runError.planFailed",
  plan_failed: "runError.planFailed",
  apply_failed: "runError.applyFailed",
  run_failed: "runError.runFailed",
  backup_failed: "runError.backupFailed",
  payment_required: "runError.allowanceExhausted",
  allowance_exhausted: "runError.allowanceExhausted",
  host_allowance_exhausted: "runError.allowanceExhausted",
  insufficient_allowance: "runError.allowanceExhausted",
  credit_limit_exceeded: "runError.allowanceExhausted",
  provider_payment_required: "runError.allowanceExhausted",
  provider_allowance_exhausted: "runError.allowanceExhausted",
  http_402: "runError.allowanceExhausted",
  run_quota_concurrency_exceeded: "controlError.runQuotaConcurrency",
  run_quota_daily_exceeded: "controlError.runQuotaDaily",
  run_quota_monthly_exceeded: "controlError.runQuotaMonthly",
  free_quota_capsules_exceeded: "controlError.freeQuotaCapsules",
};

/**
 * True ONLY when a failed run was strictly read-only (`plan`, `destroy_plan`,
 * or `drift_check`), did NOT report a non-dismissible honesty red-line error,
 * and the app is still applied and healthy (never `error`, `uninstalled`,
 * `destroyed`, `disabled`, or a `destroy_plan` during an active uninstall).
 */
export function runFailureShowsHealthyStillRunning(
  run: { readonly type?: string; readonly status?: string; readonly errorCode?: string } | undefined,
  capsule: {
    readonly currentStateVersionId?: string;
    readonly currentStateGeneration?: number;
    readonly status?: string;
    readonly uninstall?: { readonly phase?: string } | undefined;
  } | undefined,
): boolean {
  if (!run || run.status !== "failed") return false;
  if (run.type !== "plan" && run.type !== "destroy_plan" && run.type !== "drift_check") {
    return false;
  }
  if (runFailureMayAffectRuntime(run)) {
    return false;
  }
  if (!capsule) return false;
  const applied =
    Boolean(capsule.currentStateVersionId) ||
    (typeof capsule.currentStateGeneration === "number" && capsule.currentStateGeneration > 0);
  if (!applied) return false;
  if (
    capsule.status === "error" ||
    capsule.status === "uninstalled" ||
    capsule.status === "destroyed" ||
    capsule.status === "disabled"
  ) {
    return false;
  }
  if (
    run.type === "destroy_plan" &&
    (capsule.uninstall?.phase === "scheduled" || capsule.uninstall?.phase === "destroying")
  ) {
    return false;
  }
  return true;
}

/**
 * Refusals that the destination names with a stable problem type (RFC 9457).
 * A provider prints only that type, never the destination's own explanation.
 */
const HOST_REFUSALS = {
  "resource-limit-reached": { key: "runError.hostResourceLimit", retryable: false, payment: false },
  "billing-limit": { key: "runError.hostUsageLimit", retryable: false, payment: true },
  "allowance-exhausted": { key: "runError.hostUsageLimit", retryable: false, payment: true },
  "payment-required": { key: "runError.hostPaymentRequired", retryable: false, payment: true },
  "offering-changed": { key: "runError.hostTermsChanged", retryable: false, payment: true },
  "rate-limited": { key: "runError.hostRateLimited", retryable: true, payment: false },
} as const satisfies Record<string, {
  readonly key: MessageKey;
  /** The same request can succeed later without the person changing anything. */
  readonly retryable: boolean;
  readonly payment: boolean;
}>;
const HOST_PROBLEM_TYPE = /https:\/\/(takoform\.com\/v1|takoserver\.com)\/problems\/([a-z-]+)(?![\w/?#.-])/gu;
/** A provider's line for an operation that the destination accepted and then reported as failed. */
const HOST_OPERATION_FAILED = /\bOperation \S+ failed \(code ([a-z][a-z0-9_.-]*), effect [a-z_-]+\)/gu;
/**
 * Operation failures that the same version of the app repeats every time: its
 * code, schedule, migrations or container shape cannot pass at this destination.
 * Codes of the Takoform Edge Forms. Anything that a later attempt can pass
 * (an outage, a limit, a download, a migration that stopped) stays out.
 */
const APP_VERSION_FAILURES: ReadonlySet<string> = new Set([
  "invalid_bundle",
  "actor_class_not_exported",
  "worker_missing_queue_handler",
  "worker_missing_scheduled_handler",
  "invalid_cron_expression",
  "unsupported_cron_schedule",
  "migration_order_invalid",
  "migration_history_mismatch",
  "unsupported_non_transactional_migration",
  "unsupported_instance_shape",
  "unsupported_egress_mode",
  "unsupported_ephemeral_instance",
]);
/** Failures that say nothing more than which step failed. */
const GENERIC_HINTS: ReadonlySet<MessageKey> = new Set(["runError.applyFailed", "runError.planFailed", "runError.runFailed"]);

type RunDiagnostics = readonly { readonly code?: string; readonly message?: string; readonly detail?: string }[];
export type HostRefusal = (typeof HOST_REFUSALS)[keyof typeof HOST_REFUSALS] & {
  readonly code: keyof typeof HOST_REFUSALS;
  /** The type belongs to Takoserver rather than to every Takoform Host. */
  readonly takoserver: boolean;
};

function knownHint(errorCode: string | undefined): MessageKey | undefined {
  return executionProblem(errorCode)?.key ??
    (errorCode && Object.hasOwn(KNOWN_RUN_ERROR_HINTS, errorCode) ? KNOWN_RUN_ERROR_HINTS[errorCode] : undefined);
}

function specificHint(errorCode: string | undefined): MessageKey | undefined {
  const key = knownHint(errorCode);
  return key && !GENERIC_HINTS.has(key) ? key : undefined;
}

/** Why the destination refused, when nothing more specific explains the failure. */
export function hostRefusal(
  errorCode: string | undefined,
  diagnostics: RunDiagnostics | undefined,
): HostRefusal | undefined {
  if (specificHint(errorCode)) return undefined;
  for (const { message, detail } of diagnostics ?? []) {
    for (const [, authority, code] of `${message ?? ""} ${detail ?? ""}`.matchAll(HOST_PROBLEM_TYPE)) {
      if (code && Object.hasOwn(HOST_REFUSALS, code)) {
        const known = code as keyof typeof HOST_REFUSALS;
        return { ...HOST_REFUSALS[known], code: known, takoserver: authority === "takoserver.com" };
      }
    }
  }
  return undefined;
}

/** A fixed public page, so repository text can never choose the address. */
export function hostRefusalHelpUrl(
  refusal: HostRefusal,
  standaloneAccountOrigin: string | undefined,
): string | undefined {
  const account = standaloneBillingUrl(standaloneAccountOrigin, "account");
  return refusal.takoserver || (account && new URL(account).hostname.endsWith(".takoserver.com"))
    ? `https://takoserver.com/problems/${refusal.code}` : undefined;
}

const ALLOWANCE_DIAGNOSTIC_PATTERN =
  /\b(?:402\s+payment\s+required|payment[_ -]required|payment[_ -]failed|payment\s+method\s+(?:is\s+)?required|requires\s+an\s+allowance|settlement_allowance_id|allowance_exhausted|insufficient_allowance|credit_limit_exceeded|allowance\s+(?:exhausted|exceeded|limit))\b/iu;

export function isBillingOrPaymentFailure(
  errorCode: string | undefined,
  diagnostics?: RunDiagnostics,
): boolean {
  const action = executionProblem(errorCode)?.action;
  if (action) return action === "payment-method" || action === "account" || action === "owner";
  if (errorCode && isPlanBillingDenial(errorCode)) return true;
  if (errorCode && KNOWN_RUN_ERROR_HINTS[errorCode] === "runError.allowanceExhausted") return true;
  const refusal = hostRefusal(errorCode, diagnostics);
  if (refusal) return refusal.payment;
  if (diagnostics?.length) {
    for (const diag of diagnostics) {
      if (diag.code && KNOWN_RUN_ERROR_HINTS[diag.code] === "runError.allowanceExhausted") {
        return true;
      }
      const text = `${diag.message ?? ""} ${diag.detail ?? ""}`;
      if (ALLOWANCE_DIAGNOSTIC_PATTERN.test(text)) return true;
    }
  }
  return false;
}

/** Only a trusted reason and the configured billing origin can select an action. */
export function billingSetupUrlForRunFailure(
  errorCode: string | undefined,
  standaloneAccountOrigin: string | undefined,
  context: { readonly readOnly: boolean; readonly compute?: "operator" | "customer" },
): string | undefined {
  if (context.readOnly || context.compute === "customer" ||
    errorCode === "plan_billing_sales_paused" || errorCode === "plan_billing_billing_permission_required") return undefined;
  // A provider error, an arbitrary repository message, or an HTTP status alone
  // never establishes that this account is responsible for the cost.
  const action = executionProblem(errorCode)?.action;
  const computeBilling = action === "account" || action === "payment-method" || errorCode === "payment_required";
  if (!isPlanBillingDenial(errorCode) && (context.compute !== "operator" || !computeBilling)) return undefined;
  return standaloneBillingUrl(standaloneAccountOrigin,
    errorCode === "plan_billing_payment_method_required" || action === "payment-method"
      ? "payment-method" : "account");
}

/** Translate a run-error key, falling back to `run.summary.failedHint` if unloaded. */
function translateRunHint(key: MessageKey): string {
  const rendered = t(key);
  return rendered === key ? t("run.summary.failedHint") : rendered;
}

/** The codes of failed operations. OpenTofu wraps and frames the provider's text. */
function hostOperationFailures(diagnostics: RunDiagnostics | undefined): readonly string[] {
  return (diagnostics ?? []).flatMap(({ message, detail }) =>
    [...`${message ?? ""} ${detail ?? ""}`.replace(/[\s│|]+/gu, " ").matchAll(HOST_OPERATION_FAILED)]
      .map(([, code]) => code ?? ""));
}

/** Another attempt with this version fails in the same way, so a retry cannot be the first action. */
export function appVersionCannotWork(
  errorCode: string | undefined,
  diagnostics: RunDiagnostics | undefined,
): boolean {
  return !specificHint(errorCode) && !hostRefusal(errorCode, diagnostics) &&
    !isBillingOrPaymentFailure(errorCode, diagnostics) &&
    hostOperationFailures(diagnostics).some((code) => APP_VERSION_FAILURES.has(code));
}

/** Friendly failure hint for a run summary, never exposing the raw error code. */
export function runFailureHint(
  errorCode: string | undefined,
  diagnostics?: RunDiagnostics,
): string {
  const key = specificHint(errorCode);
  if (key) return translateRunHint(key);
  const refusal = hostRefusal(errorCode, diagnostics);
  if (refusal) return translateRunHint(refusal.key);
  if (diagnostics?.length) {
    for (const diag of diagnostics) {
      if (diag.code && KNOWN_RUN_ERROR_HINTS[diag.code] === "runError.allowanceExhausted") {
        return translateRunHint("runError.allowanceExhausted");
      }
      const text = `${diag.message ?? ""} ${diag.detail ?? ""}`;
      if (ALLOWANCE_DIAGNOSTIC_PATTERN.test(text)) {
        return translateRunHint("runError.allowanceExhausted");
      }
    }
  }
  const operations = hostOperationFailures(diagnostics);
  if (operations.length > 0) {
    return translateRunHint(operations.includes("invalid_bundle") ? "runError.hostCodeCannotStart"
      : operations.some((code) => APP_VERSION_FAILURES.has(code)) ? "runError.appVersionUnsupported"
      : "runError.hostOperationFailed");
  }
  return translateRunHint(knownHint(errorCode) ?? "run.summary.failedHint");
}
