import { expect, test } from "bun:test";
import type { BillingRpcService } from "takosumi-contract/billing";
import { workerBillingComposition } from "../../../worker/src/billing_rpc.ts";

const paid = { TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "1" } as const;

test("the official management profile requires billable runner decisions even without a separate required flag", () => {
  expect(workerBillingComposition({})).toEqual({});
  expect(() => workerBillingComposition(paid)).toThrow("not configured");
  expect(() => workerBillingComposition({ ...paid, TAKOSUMI_BILLING_REQUIRED: "0" })).toThrow("must be 1");
  expect(() => workerBillingComposition({
    TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "true",
  })).toThrow("must be 1");
  expect(() => workerBillingComposition({
    ...paid, TAKOSUMI_BILLING: {} as BillingRpcService,
  })).toThrow("all seven");
  const factory = { create: () => ({}) };
  expect(workerBillingComposition({
    ...paid, TAKOSUMI_BILLING_EXTENSION_FACTORY: factory,
  })).toEqual({ billingExtensionFactory: factory, billingEnforcementRequired: true });
});

test("required runner billing keeps non-USD evidence without fabricating a USD amount", async () => {
  const audit = { currency: "JPY", maximumMicros: 12_000_000, pricingVersion: "example" };
  const seen: string[] = [];
  const rpc: BillingRpcService = {
    async ratePlan() { return { ratingStatus: "unrated", usdMicros: 0, audit }; },
    async rateUsage() { return { ratingStatus: "unrated", usdMicros: 0 }; },
    async evaluatePlanQuota() { return { reasons: [] }; },
    async reservePlanBilling(ctx) {
      expect(ctx).toMatchObject({ mode: "disabled", ratingStatus: "unrated", estimatedUsdMicros: 0 });
      seen.push("reserve");
      return { reasons: [] };
    },
    async assertReservationSatisfied() { seen.push("admit"); },
    async captureRunBilling(ctx) {
      expect(ctx).toMatchObject({ ratingStatus: "unrated", capturedUsdMicros: 0 });
      seen.push("capture");
    },
    async releaseReservation() { throw new Error("Already used"); },
  };
  const result = workerBillingComposition({ ...paid, TAKOSUMI_BILLING: rpc });
  expect(result.billingEnforcementRequired).toBe(true);
  const ports = await result.billingExtensionFactory!.create();
  const run = {
    workspaceId: "ws", billingSubjectId: "owner", payerAccountId: "owner", capsuleId: "cap",
    runId: "plan", now: 1, planResourceChanges: [],
  };
  const rating = await ports.showbackRater!.ratePlan(run);
  expect(rating).toEqual({ ratingStatus: "unrated", usdMicros: 0, audit });
  await ports.billingEnforcement!.reservePlanBilling({
    ...run, mode: "disabled", ratingStatus: rating.ratingStatus,
    estimatedUsdMicros: rating.usdMicros, policyPassedBeforeBilling: true,
  });
  await ports.billingEnforcement!.assertReservationSatisfied(run);
  await ports.billingEnforcement!.captureRunBilling({
    ...run, applyRunId: "apply", ratingStatus: rating.ratingStatus, capturedUsdMicros: rating.usdMicros,
  });
  expect(seen).toEqual(["reserve", "admit", "capture"]);
});

test("staging Runner scope requires one exact Workspace, observed execution and the private RPC", () => {
  const rpc = {
    ratePlan() {}, rateUsage() {}, reservePlanBilling() {}, assertReservationSatisfied() {},
    captureRunBilling() {}, releaseReservation() {}, evaluatePlanQuota() {},
  } as unknown as BillingRpcService;
  const env = {
    TAKOSUMI_ENVIRONMENT: "staging", TAKOSUMI_BILLING_REQUIRED: "1",
    TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS: "1", TAKOSUMI_STAGING_RUNNER_WORKSPACE_ID: "ws_test",
    TAKOSUMI_BILLING: rpc,
  };
  expect(workerBillingComposition(env)).toMatchObject({ billingRunnerWorkspaceId: "ws_test", billingEnforcementRequired: true });
  for (const patch of [
    { TAKOSUMI_ENVIRONMENT: "production" }, { TAKOSUMI_ENVIRONMENT: "" }, { TAKOSUMI_BILLING_REQUIRED: "0" },
    { TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS: "0" }, { TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "1" },
    ...["", " ", "*", "a,b", ".ws", "a".repeat(129)].map(id => ({ TAKOSUMI_STAGING_RUNNER_WORKSPACE_ID: id })),
  ]) expect(() => workerBillingComposition({ ...env, ...patch })).toThrow("scope");
  const { TAKOSUMI_BILLING, ...unbound } = env;
  expect(() => workerBillingComposition(unbound)).toThrow("scope");
});
