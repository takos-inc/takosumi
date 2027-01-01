import { expect, test } from "bun:test";
import { locale, setLocale, t } from "../../../../dashboard/src/i18n/index.ts";
import {
  appVersionCannotWork,
  hostRefusal,
  hostRefusalHelpUrl,
  isBillingOrPaymentFailure,
  runFailureHint,
} from "../../../../dashboard/src/lib/run-errors.ts";

const account = "https://account.takoserver.com";
/** What a Takoform provider prints for a refused request, as OpenTofu wraps it. */
const output = (type: string) => [
  { code: "runner_diagnostics_redacted", message: "runner provider diagnostics omitted" },
  {
    code: "apply_failed",
    message: "OpenTofu provider execution failed after dispatch",
    detail: `Error: Cannot create Takoform Resource\n\n  with edge_worker.app,\n  on main.tf line 1\n\ntakoform v1: host returned HTTP 409\n(${type})`,
  },
];
const core = (code: string) => output(`https://takoform.com/v1/problems/${code}`);
const host = (code: string) => output(`https://takoserver.com/problems/${code}`);

const cases = [
  [host("resource-limit-reached"), "runError.hostResourceLimit", false, false],
  [host("billing-limit"), "runError.hostUsageLimit", false, true],
  [core("allowance-exhausted"), "runError.hostUsageLimit", false, true],
  [core("payment-required"), "runError.hostPaymentRequired", false, true],
  [core("offering-changed"), "runError.hostTermsChanged", false, true],
  [core("rate-limited"), "runError.hostRateLimited", true, false],
] as const;

test("a refusal the destination names becomes one sentence and one action in both languages", () => {
  const previous = locale();
  try {
    for (const lang of ["ja", "en"] as const) {
      setLocale(lang);
      for (const [diagnostics, key, retryable, payment] of cases) {
        for (const code of ["apply_failed", "opentofu_plan_failed", "provider_execution_failed", undefined]) {
          expect(hostRefusal(code, diagnostics)).toMatchObject({ key, retryable, payment });
          const hint = runFailureHint(code, diagnostics);
          expect(hint).toBe(t(key));
          expect(hint).not.toContain("problems/");
          // Takosumi is a free installer: it names no price.
          expect(hint).not.toMatch(/[$¥]|USD|円|料金|price/iu);
          expect(isBillingOrPaymentFailure(code, diagnostics)).toBe(payment);
        }
      }
    }
  } finally {
    setLocale(previous);
  }
});

test("the link is always the explanation of the recognised code", () => {
  const url = (diagnostics: ReturnType<typeof output>, origin?: string) =>
    hostRefusalHelpUrl(hostRefusal("apply_failed", diagnostics)!, origin);
  expect(url(host("resource-limit-reached"))).toBe("https://takoserver.com/problems/resource-limit-reached");
  // A shared problem type does not say which Host refused. Only the configured one is known.
  expect(url(core("offering-changed"), account)).toBe("https://takoserver.com/problems/offering-changed");
  for (const origin of [undefined, "https://host.example", "https://takoserver.com.evil.example", "not a url"]) {
    expect(url(core("offering-changed"), origin)).toBeUndefined();
  }
});

test("other text, other origins and unknown codes stay a generic failure", () => {
  for (const diagnostics of [
    output("about:blank"),
    host("something-new"),
    host("constructor"),
    output("https://evil.example/problems/resource-limit-reached"),
    output("http://takoserver.com/problems/resource-limit-reached"),
    output("https://takoserver.com/problems/resource-limit-reached/../../login"),
    output("https://takoserver.com/problems/resource-limit-reached?next=elsewhere"),
    output("https://takoserver.com/problems/resource-limit-reached-again"),
    [{ message: "resource-limit-reached" }],
    [],
    undefined,
  ]) {
    expect(hostRefusal("apply_failed", diagnostics)).toBeUndefined();
  }
});

test("a more specific failure keeps its own explanation", () => {
  for (const code of ["runtime_safety_mismatch", "runner_mutation_indeterminate", "runner_connection_expired", "provider_checksum_mismatch"]) {
    expect(hostRefusal(code, host("resource-limit-reached"))).toBeUndefined();
    expect(runFailureHint(code, host("resource-limit-reached"))).not.toBe(t("runError.hostResourceLimit"));
  }
});

/** What a Takoform provider prints for an operation that failed, in OpenTofu's frame. */
const operation = (code: string) => [{
  code: "apply_failed",
  message: "OpenTofu provider execution failed after dispatch",
  detail: `│ Error: Cannot update Takoform Resource\n│\n│   with edge_worker.app,\n│ Operation "op_0123456789abcdef" failed (code\n│ ${code}, effect none): Execution failed\n`,
}];

test("a change that the destination could not carry out says so, and names broken app code", () => {
  const previous = locale();
  try {
    for (const lang of ["ja", "en"] as const) {
      setLocale(lang);
      for (const [code, key] of [
        ["invalid_bundle", "runError.hostCodeCannotStart"],
        ["target_unavailable", "runError.hostOperationFailed"],
      ] as const) {
        const hint = runFailureHint("apply_failed", operation(code));
        expect(hint).toBe(t(key));
        expect(hint).not.toBe(key);
        // No identifier or raw provider text, and never a claim that nothing changed.
        expect(hint).not.toMatch(/op_|invalid_bundle|target_unavailable|OpenTofu|Worker/u);
        expect(hint).toMatch(lang === "ja" ? /一部の変更はすでに適用されている可能性/u : /Some changes may already be in place/u);
        expect(hostRefusal("apply_failed", operation(code))).toBeUndefined();
      }
      // A specific reason, or text that only mentions the code, keeps its own explanation.
      expect(runFailureHint("state_version_mismatch", operation("invalid_bundle"))).toBe(t("runError.stateGenerationMismatch"));
      expect(runFailureHint("apply_failed", [{ message: "invalid_bundle" }])).toBe(t("runError.applyFailed"));
    }
  } finally {
    setLocale(previous);
  }
});

test("only a failure that every attempt with this version repeats asks for another version", () => {
  const previous = locale();
  try {
    for (const lang of ["ja", "en"] as const) {
      setLocale(lang);
      for (const code of [
        "actor_class_not_exported", "worker_missing_queue_handler", "worker_missing_scheduled_handler",
        "invalid_cron_expression", "unsupported_cron_schedule",
        "migration_order_invalid", "migration_history_mismatch", "unsupported_non_transactional_migration",
        "unsupported_instance_shape", "unsupported_egress_mode", "unsupported_ephemeral_instance",
      ]) {
        expect(appVersionCannotWork("apply_failed", operation(code)), code).toBe(true);
        expect(runFailureHint("apply_failed", operation(code)), code).toBe(t("runError.appVersionUnsupported"));
      }
    }
  } finally {
    setLocale(previous);
  }
  expect(appVersionCannotWork("apply_failed", operation("invalid_bundle"))).toBe(true);
  // One part that can never pass decides, whatever else stopped with it.
  expect(appVersionCannotWork("apply_failed", [...operation("target_unavailable"), ...operation("invalid_bundle")])).toBe(true);
  // These can pass later, or after the person changes something else.
  for (const code of [
    "target_unavailable", "quota_exceeded", "artifact_fetch_failed", "artifact_integrity_failed",
    "migration_sql_failed", "health_check_failed", "container_startup_failed", "image_pull_failed",
    "secret_missing", "name_conflict", "binding_conflict", "domain_not_allowed", "tls_issuance_failed",
    "storage_limit_exceeded", "something_new", "constructor",
  ]) {
    expect(appVersionCannotWork("apply_failed", operation(code)), code).toBe(false);
  }
  // A more specific reason, a refusal, or text that only names the code is not this failure.
  expect(appVersionCannotWork("state_version_mismatch", operation("invalid_bundle"))).toBe(false);
  expect(appVersionCannotWork("apply_failed", [...core("payment-required"), ...operation("invalid_bundle")])).toBe(false);
  expect(appVersionCannotWork("apply_failed", [{ message: "invalid_bundle" }])).toBe(false);
  expect(appVersionCannotWork("apply_failed", undefined)).toBe(false);
});
