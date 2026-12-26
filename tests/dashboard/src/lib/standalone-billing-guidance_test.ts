import { expect, test } from "bun:test";
import {
  billingSetupUrlForRunFailure,
  isBillingOrPaymentFailure,
} from "../../../../dashboard/src/lib/run-errors.ts";

const origin = "https://account.takoserver.com";
const web = { readOnly: false, compute: "operator" } as const;
const diagnostics = [{
  code: "opentofu_plan_failed",
  message: "Error: HTTP 402 Payment Required",
  detail: `Register a payment method at ${origin}/account/payment-method and retry.`,
}];

test("provider failure details can explain a charge but cannot select a payment recipient", () => {
  for (const details of [
    diagnostics,
    [{ message: 'Offering "edge-v2-sqlitedatabase" requires an Allowance; set allowance_id or settlement_allowance_id' }],
    [{ message: "payment-required", detail: "https://evil.example/account/payment-method" }],
  ]) {
    expect(isBillingOrPaymentFailure("opentofu_plan_failed", details)).toBe(true);
    expect(billingSetupUrlForRunFailure("opentofu_apply_failed", details, origin, web)).toBeUndefined();
  }
  expect(billingSetupUrlForRunFailure("opentofu_plan_failed", [{ message: "syntax error" }], origin, web)).toBeUndefined();
  expect(billingSetupUrlForRunFailure("provider_payment_required", diagnostics, origin, web)).toBeUndefined();
});

test("standalone setup follows the confirmed payer and exact account origin on Web", () => {
  expect(billingSetupUrlForRunFailure("payment_required", diagnostics, origin, web)).toBe(origin + "/account/payment-method");
  expect(billingSetupUrlForRunFailure("payment_required", [{ detail: "https://evil.example/account/payment-method" }], origin, web))
    .toBe(origin + "/account");
  expect(billingSetupUrlForRunFailure("plan_billing_payment_method_required", undefined, origin, web))
    .toBe(origin + "/account/payment-method");
  expect(billingSetupUrlForRunFailure("plan_billing_monthly_spending_limit", undefined, origin, web))
    .toBe(origin + "/account");
  for (const value of [undefined, "http://example.com", "https://user@example.com", origin + "/anything", origin + "?next=elsewhere"]) {
    expect(billingSetupUrlForRunFailure("payment_required", diagnostics, value, web)).toBeUndefined();
  }
});

test("read-only devices, external compute and missing operator authority omit purchase guidance", () => {
  for (const code of ["payment_required", "plan_billing_payment_required", "plan_billing_payment_method_required"]) {
    expect(billingSetupUrlForRunFailure(code, diagnostics, origin, { ...web, readOnly: true })).toBeUndefined();
    expect(billingSetupUrlForRunFailure(code, diagnostics, origin, { readOnly: false, compute: "customer" })).toBeUndefined();
  }
  expect(billingSetupUrlForRunFailure("payment_required", diagnostics, origin, { readOnly: false })).toBeUndefined();
  for (const code of ["plan_billing_sales_paused", "plan_billing_billing_permission_required"]) {
    expect(billingSetupUrlForRunFailure(code, diagnostics, origin, web)).toBeUndefined();
  }
});
