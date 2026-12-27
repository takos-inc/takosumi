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
  runner_mutation_indeterminate: "runError.mutationIndeterminate",
  apply_output_projection_failed: "runError.outputProjectionFailed",
  opentofu_resource_precondition_failed: "runError.resourcePreconditionFailed",
  required_output_not_declared: "installStore.problem.requiredOutput",
  provider_connection_not_ready: "run.summary.connectionVerificationHint",
  provider_connection_setup_required: "run.summary.connectionSetupHint",
  provider_connection_changed: "run.summary.connectionChangedHint",
  credential_service_unavailable: "run.summary.credentialServiceHint",
  runtime_safety_mismatch: "runError.runtimeSafetyMismatch",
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

export function runMutationOutcomeUnknown(
  run: { readonly errorCode?: string } | undefined,
): boolean {
  return run?.errorCode === "runner_mutation_indeterminate";
}

/** Neither an unconfirmed mutation nor a failed projection may retry Apply. */
export function runApplyRequiresRecovery(
  run: { readonly errorCode?: string } | undefined,
): run is { readonly errorCode: "runner_mutation_indeterminate" | "apply_output_projection_failed" } {
  return run?.errorCode === "runner_mutation_indeterminate" ||
    run?.errorCode === "apply_output_projection_failed";
}

const NON_DISMISSIBLE_RUN_ERROR_CODES: ReadonlySet<string> = new Set([
  "runner_mutation_indeterminate",
  "apply_output_projection_failed",
  "capsule_lifecycle_action_failed",
]);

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
  if (run.errorCode && NON_DISMISSIBLE_RUN_ERROR_CODES.has(run.errorCode)) {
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

const ALLOWANCE_DIAGNOSTIC_PATTERN =
  /\b(?:402\s+payment\s+required|payment[_ -]required|payment[_ -]failed|payment\s+method\s+(?:is\s+)?required|requires\s+an\s+allowance|settlement_allowance_id|allowance_exhausted|insufficient_allowance|credit_limit_exceeded|allowance\s+(?:exhausted|exceeded|limit))\b/iu;

export function isBillingOrPaymentFailure(
  errorCode: string | undefined,
  diagnostics?: readonly { readonly code?: string; readonly message?: string; readonly detail?: string }[],
): boolean {
  const action = executionProblem(errorCode)?.action;
  if (action) return action === "payment-method" || action === "account" || action === "owner";
  if (errorCode && isPlanBillingDenial(errorCode)) return true;
  if (errorCode && KNOWN_RUN_ERROR_HINTS[errorCode] === "runError.allowanceExhausted") return true;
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

/** Friendly failure hint for a run summary, never exposing the raw error code. */
export function runFailureHint(
  errorCode: string | undefined,
  diagnostics?: readonly { readonly code?: string; readonly message?: string; readonly detail?: string }[],
): string {
  const key = executionProblem(errorCode)?.key ??
    (errorCode && Object.hasOwn(KNOWN_RUN_ERROR_HINTS, errorCode) ? KNOWN_RUN_ERROR_HINTS[errorCode] : undefined);
  if (key && key !== "runError.applyFailed" && key !== "runError.planFailed" && key !== "runError.runFailed") {
    return translateRunHint(key);
  }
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
  return translateRunHint(key ?? "run.summary.failedHint");
}
