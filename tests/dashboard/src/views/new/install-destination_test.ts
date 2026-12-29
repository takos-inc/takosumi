import { expect, test } from "bun:test";
import { executionRecoveryLink } from "../../../../../dashboard/src/views/new/execution-recovery-link.ts";
import { jaInstall } from "../../../../../dashboard/src/i18n/install/ja.ts";
import { enInstall } from "../../../../../dashboard/src/i18n/install/en.ts";
import { jaConnections } from "../../../../../dashboard/src/i18n/connections/ja.ts";
import { enConnections } from "../../../../../dashboard/src/i18n/connections/en.ts";
import { currentCustomerRunnerConsent, customerRunnerConsent, installDestination, installExecutionDecision, runnerSelectionMatches } from "../../../../../dashboard/src/views/new/install-destination.ts";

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
    .toEqual({ kind: "customer", id: "own", revision: 4, label: "My cloud", approvalRequired: false });
  expect(installExecutionDecision("own", { profiles, executionReviews: {},
    customerApprovalRequiredProfileIds: ["own"], preference: { revision: 4, runnerProfileId: "own" } }))
    .toEqual({ kind: "customer", id: "own", revision: 4, label: "My cloud", approvalRequired: true });
});

test("registered customer approval binds the exact active destination and connection revision", () => {
  const connectionRevision = `sha256:${"a".repeat(64)}` as const;
  const imageDigest = `sha256:${"b".repeat(64)}` as const;
  const catalog = {
    options: [{ hostOptionId: "cloud", connectionId: "conn", connectionName: "My cloud",
      destinationLabel: "Containers", providerSource: "cloudflare/cloudflare",
      standardImageDigest: imageDigest, expectedConnectionRevision: connectionRevision, costOwner: "customer" as const }],
    registrations: [{ id: "reg", profileId: "profile", connectionId: "conn", hostOptionId: "cloud",
      workspaceId: "ws", destinationLabel: "Containers", imageDigest, revision: 7,
      status: "active" as const }],
  };
  expect(customerRunnerConsent("profile", "ws", catalog)).toEqual({ runnerProfileId: "profile",
    registrationId: "reg", registrationRevision: 7, connectionId: "conn",
    connectionRevision, acceptedCustomerComputeCost: true });
  expect(customerRunnerConsent("profile", undefined, catalog)).toBeUndefined();
  expect(customerRunnerConsent("profile", "ws", { ...catalog,
    options: [{ ...catalog.options[0]!, expectedConnectionRevision: connectionRevision,
      standardImageDigest: `sha256:${"c".repeat(64)}` as const }] })).toBeUndefined();
  expect(customerRunnerConsent("profile", "ws", { ...catalog,
    registrations: [{ ...catalog.registrations[0]!, status: "unavailable" as const }] })).toBeUndefined();
});

test("current registration creates consent only for the same selected revision without another lookup", async () => {
  const registration = { runnerProfileId: "profile", runnerPreferenceRevision: 4,
    registrationId: "reg", registrationRevision: 7, connectionId: "conn",
    connectionRevision: `sha256:${"a".repeat(64)}` as const };
  const settings = { profiles: [{ id: "profile", connectionName: "My cloud" }],
    customerApprovalRequiredProfileIds: ["profile"],
    preference: { revision: 4, runnerProfileId: "profile" },
    customerExecutionRegistration: registration };
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => { fetches += 1; throw new Error("unexpected registration lookup"); }) as typeof fetch;
  try {
    expect(await currentCustomerRunnerConsent("profile", settings)).toEqual({
      ...registration, acceptedCustomerComputeCost: true,
    });
    expect(installExecutionDecision("profile", { ...settings, customerExecutionRegistration: null }))
      .toEqual({ kind: "blocked", reason: "unavailable" });
    expect(await currentCustomerRunnerConsent("profile", { ...settings, customerExecutionRegistration: null }))
      .toBeUndefined();
    expect(installExecutionDecision("profile", { ...settings,
      customerExecutionRegistration: { ...registration, runnerPreferenceRevision: 5 } }))
      .toEqual({ kind: "blocked", reason: "unavailable" });
    expect(fetches).toBe(0);
  } finally { globalThis.fetch = originalFetch; }
});

test("execution costs describe the selected cloud without selling a separate Runner", () => {
  for (const [install, connections, localCostText, approvalText, hostingSeparateText] of [
    [jaInstall, jaConnections, "ローカル実行", "互換性を確認", "配備先とは別"],
    [enInstall, enConnections, "Local work", "compatibility checks", "Hosting is separate"],
  ] as const) {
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
    expect(install["installStore.runnerCustomerCost"]).toContain(localCostText);
    expect(install["installStore.runnerCustomerCost"]).toContain(hostingSeparateText);
    expect(install["installStore.runnerCustomerApproval"]).toContain(approvalText);
    for (const key of ["installStore.installNowButton", "installStore.combinedButton",
      "installStore.executionConsentButton", "installStore.planExecutionConsentButton"] as const) {
      expect(install[key]).not.toMatch(/\$|cap|limit|上限|承認/iu);
    }
    expect(install["installStore.runnerOperatorSummary"]).toContain("Takoserver");
    expect(install["installStore.runnerOperatorSummary"]).not.toContain("$");
    expect(install["installStore.combinedCap"]).toContain("Takoserver");
    for (const price of [install["installStore.allInCap"], install["installStore.combinedCap"]]) {
      const terms = price + install["installStore.installPriceParts"] + install["installStore.planSharedBase"];
      expect(terms.match(/\$0\.01/gu)).toHaveLength(1);
      expect(terms.match(/\$2\b/gu)).toHaveLength(1);
    }
  }
});

test("offer the next action only for the authenticated execution provider and platform", () => {
  const origin = "https://account.example.test";
  const link = (reason: string, operator = true, mobile = false) =>
    executionRecoveryLink(reason, operator, mobile, origin);
  expect(link("payment_method_required")).toEqual({
    label: "installStore.setupPaymentMethod", href: origin + "/account/payment-method",
  });
  for (const reason of ["spending_limit_reached", "payment_required"]) {
    expect(link(reason)?.href).toBe(origin + "/account");
  }
  for (const reason of ["payment_method_required", "spending_limit_reached", "payment_required"]) {
    expect(link(reason, true, true)).toBeUndefined();
    expect(link(reason, false)).toBeUndefined();
    for (const raw of [undefined, origin + "/?next=other", "http://example.test", "https://user@example.test"])
      expect(executionRecoveryLink(reason, true, false, raw)).toBeUndefined();
  }
  for (const reason of ["connection_expired", "connection_unverified", "connection_required",
    "connection_ambiguous", "connection_host_mismatch"]) {
    expect(link(reason)?.href).toBe("/connections");
  }
  expect(link("billing_permission_required")).toBeUndefined();
  expect(link("review_changed")).toBeUndefined();
  expect(link("unavailable")?.href).toBe("/account#runner-settings");
});
