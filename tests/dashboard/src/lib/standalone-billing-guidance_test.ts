import { expect, test } from "bun:test";
import {
  billingSetupUrlForRunFailure,
  isBillingOrPaymentFailure,
} from "../../../../dashboard/src/lib/run-errors.ts";

test("detects 402 payment-required diagnostics and returns only trusted setup URLs", () => {
  expect(
    isBillingOrPaymentFailure("opentofu_plan_failed", [
      {
        code: "opentofu_plan_failed",
        message: "Error: HTTP 402 Payment Required",
        detail:
          "A payment method is required on Takoserver before creating resources. Register a payment method at https://account.takoserver.com/account/payment-method and retry.",
      },
    ]),
  ).toBe(true);

  expect(
    billingSetupUrlForRunFailure(
      "opentofu_apply_failed",
      [
        {
          message: "payment-required",
          detail: "https://evil.example/account/payment-method",
        },
      ],
      "https://account.takoserver.com",
    ),
  ).toBe("https://account.takoserver.com/account");

  expect(
    billingSetupUrlForRunFailure(
      "opentofu_apply_failed",
      [
        {
          message: "payment-required",
          detail: "Register at https://account.takoserver.com/account/payment-method",
        },
      ],
      "https://account.takoserver.com",
    ),
  ).toBe("https://account.takoserver.com/account/payment-method");

  expect(
    isBillingOrPaymentFailure("opentofu_plan_failed", [
      {
        message: 'Offering "edge-v2-sqlitedatabase" requires an Allowance; set allowance_id or settlement_allowance_id',
      },
    ]),
  ).toBe(true);

  expect(
    billingSetupUrlForRunFailure(
      "opentofu_plan_failed",
      [
        {
          message: 'Offering "edge-v2-sqlitedatabase" requires an Allowance; set allowance_id or settlement_allowance_id',
        },
      ],
      "https://account.takoserver.com",
    ),
  ).toBe("https://account.takoserver.com/account");

  expect(
    billingSetupUrlForRunFailure(
      "opentofu_plan_failed",
      [{ message: "syntax error in main.tf" }],
      "https://account.takoserver.com",
    ),
  ).toBeUndefined();
});
