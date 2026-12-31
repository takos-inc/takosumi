import { expect, test } from "bun:test";
import {
  billingSetupUrlForRunFailure,
  executionProblem,
  isBillingOrPaymentFailure,
} from "../../../../dashboard/src/lib/run-errors.ts";

const origin = "https://account.takoserver.com";
const web = { readOnly: false, compute: "operator" } as const;
const diagnostics = [{
  code: "opentofu_plan_failed",
  message: "Error: HTTP 402 Payment Required",
  detail: `Register a payment method at ${origin}/account/payment-method and retry.`,
}];

test("only the ten trusted execution problems select a localized explanation and action", () => {
  const cases = [
    ["runner_connection_missing", "runError.runnerMissing", "connections"],
    ["runner_connection_unavailable", "runError.runnerUnavailable", "connections"],
    ["runner_connection_expired", "runError.runnerExpired", "connections"],
    ["runner_connection_unverified", "runError.runnerUnverified", "connections"],
    ["runner_connection_ambiguous", "runError.runnerAmbiguous", "connections"],
    ["runner_connection_host_mismatch", "runError.runnerHostMismatch", "connections"],
    ["runner_host_unavailable", "runError.runnerHostUnavailable", "settings"],
    ["runner_payment_method_required", "runError.runnerCard", "payment-method"],
    ["runner_spending_limit_reached", "runError.runnerLimit", "account"],
    ["runner_billing_permission_required", "runError.runnerPermission", "owner"],
  ] as const;
  expect(new Set(cases.map(([, key]) => key)).size).toBe(10);
  for (const [code, key, action] of cases) {
    expect(executionProblem(code)).toEqual({ key, action });
  }
  expect(executionProblem("payment_required_from_untrusted_repository")).toBeUndefined();
});

test("provider failure details can explain a charge but cannot select a payment recipient", () => {
  for (const details of [
    diagnostics,
    [{ message: 'Offering "edge-v2-sqlitedatabase" requires an Allowance; set allowance_id or settlement_allowance_id' }],
    [{ message: "payment-required", detail: "https://evil.example/account/payment-method" }],
  ]) {
    expect(isBillingOrPaymentFailure("opentofu_plan_failed", details)).toBe(true);
    expect(billingSetupUrlForRunFailure("opentofu_apply_failed", origin, web)).toBeUndefined();
  }
  expect(billingSetupUrlForRunFailure("opentofu_plan_failed", origin, web)).toBeUndefined();
  expect(billingSetupUrlForRunFailure("provider_payment_required", origin, web)).toBeUndefined();
});

test("standalone setup follows the confirmed payer and exact account origin on Web", () => {
  expect(billingSetupUrlForRunFailure("runner_payment_method_required", origin, web)).toBe(origin + "/account/payment-method");
  expect(billingSetupUrlForRunFailure("runner_spending_limit_reached", origin, web)).toBe(origin + "/account");
  expect(billingSetupUrlForRunFailure("payment_required", origin, web))
    .toBe(origin + "/account");
  expect(billingSetupUrlForRunFailure("plan_billing_payment_method_required", origin, web))
    .toBe(origin + "/account/payment-method");
  expect(billingSetupUrlForRunFailure("plan_billing_monthly_spending_limit", origin, web))
    .toBe(origin + "/account");
  for (const value of [undefined, "http://example.com", "https://user@example.com", origin + "/anything", origin + "?next=elsewhere"]) {
    expect(billingSetupUrlForRunFailure("payment_required", value, web)).toBeUndefined();
  }
});

test("read-only devices, external compute and missing operator authority omit purchase guidance", () => {
  for (const code of ["payment_required", "runner_payment_method_required", "runner_spending_limit_reached", "plan_billing_payment_required", "plan_billing_payment_method_required"]) {
    expect(billingSetupUrlForRunFailure(code, origin, { ...web, readOnly: true })).toBeUndefined();
    expect(billingSetupUrlForRunFailure(code, origin, { readOnly: false, compute: "customer" })).toBeUndefined();
  }
  expect(billingSetupUrlForRunFailure("payment_required", origin, { readOnly: false })).toBeUndefined();
  for (const code of ["runner_host_unavailable", "runner_billing_permission_required", "runner_connection_unverified", "plan_billing_sales_paused", "plan_billing_billing_permission_required"]) {
    expect(billingSetupUrlForRunFailure(code, origin, web)).toBeUndefined();
  }
});
