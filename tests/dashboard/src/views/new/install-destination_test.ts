import { expect, test } from "bun:test";
import { jaInstall } from "../../../../../dashboard/src/i18n/install/ja.ts";
import { enInstall } from "../../../../../dashboard/src/i18n/install/en.ts";
import { jaConnections } from "../../../../../dashboard/src/i18n/connections/ja.ts";
import { enConnections } from "../../../../../dashboard/src/i18n/connections/en.ts";
import { installDestination, installExecutionDecision, runnerSelectionMatches } from "../../../../../dashboard/src/views/new/install-destination.ts";

test("install guidance explains supported routes without assuming an official account", () => {
  for (const prefix of ["", "registry.opentofu.org/", "registry.terraform.io/"]) {
    expect(installDestination([prefix + "cloudflare/cloudflare"])).toBe("cloudflare");
    expect(installDestination([prefix + "takos-inc/edge", prefix + "takos-inc/takoform"])).toBe("host");
  }
  for (const providers of [
    [], ["example/cloudflare"], ["example/edge"], ["other.example/takos-inc/edge"],
    ["cloudflare/cloudflare", "takos-inc/edge"], ["tako0614/takoform"],
  ]) expect(installDestination(providers)).toBeUndefined();
});

test("a browser Runner is pinned only when the account still offers the same choice", () => {
  const profiles = [{ id: "own" }, { id: "paid", operatorCompute: true as const }];
  expect(runnerSelectionMatches("own", { profiles, executionReviews: {} })).toBe(false);
  expect(runnerSelectionMatches("own", { profiles, executionReviews: {}, preference: { revision: 2, runnerProfileId: "own" } })).toBe(true);
  for (const runnerProfileId of ["paid", null]) {
    expect(runnerSelectionMatches("own", { profiles, executionReviews: {}, preference: { revision: 2, runnerProfileId } })).toBe(false);
  }
  expect(runnerSelectionMatches("withdrawn", { profiles, executionReviews: {} })).toBe(false);
  expect(runnerSelectionMatches("own", undefined)).toBe(false);
});

test("execution admission distinguishes exact customer, paid review and refusal", () => {
  const profiles = [{ id: "own", connectionName: "My cloud" },
    { id: "paid", operatorCompute: true as const }];
  const preference = { revision: 3, runnerProfileId: "paid" };
  expect(installExecutionDecision("paid", { profiles, executionReviews: {
    paid: { status: "ready", priceReviewId: "review-3" } }, preference }))
    .toEqual({ kind: "operator", id: "paid", revision: 3, label: "paid", priceReviewId: "review-3" });
  expect(installExecutionDecision("paid", { profiles, executionReviews: {
    paid: { status: "payment_method_required" } }, preference }))
    .toEqual({ kind: "blocked", reason: "payment_method_required" });
  expect(installExecutionDecision("paid", { profiles, executionReviews: {}, preference }))
    .toEqual({ kind: "blocked", reason: "unavailable" });
  expect(installExecutionDecision("own", { profiles, executionReviews: {}, preference }))
    .toEqual({ kind: "blocked", reason: "selection_changed" });
  expect(installExecutionDecision("own", { profiles, executionReviews: {},
    preference: { revision: 4, runnerProfileId: "own" } }))
    .toEqual({ kind: "customer", id: "own", revision: 4, label: "My cloud" });
});

test("execution costs describe the selected cloud without selling a separate Runner", () => {
  for (const [install, connections] of [[jaInstall, jaConnections], [enInstall, enConnections]] as const) {
    const copy = [...Object.values(install), ...Object.values(connections)].join(" ");
    expect(copy).not.toMatch(/(?:official|managed|your own|公式|自前|運営側の)\s*Runner/iu);
    expect(install["installStore.runnerProfileUnavailable"]).toContain("Docker");
    expect(install["installStore.runnerOperatorCost"]).toContain("$0.01");
    for (const text of [install["installStore.runnerOperatorCost"], install["installStore.runnerReturn"],
      connections["conn.directLogin.allowanceReturn"]]) {
      expect(text).toContain("Takoserver");
      expect(text.match(/\$2/gu)).toHaveLength(1);
    }
    expect(install["installStore.runnerCustomerCost"]).not.toContain("Takoserver");
  }
});
