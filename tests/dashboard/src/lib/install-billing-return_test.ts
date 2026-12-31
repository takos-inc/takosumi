import { describe, expect, test } from "bun:test";
import {
  clearInstallBillingReturn, officialInstallBillingRefusal, installBillingReturnFromLocation, installBillingReturnTarget, saveInstallBillingReturn,
} from "../../../../dashboard/src/lib/install-billing-return.ts";

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

const owner = { subject: "person-1", accountId: "account-1", workspaceId: "workspace-1" };
const source = {
  git: "https://github.com/acme/example.git", ref: "v2", sourcePath: ".", path: "deploy/app",
  store: { base: "https://store.example.test", listingId: "acme/example" },
};

describe("install billing return", () => {
  test("only definite official payment refusals qualify for a local checkout roundtrip", () => {
    for (const code of ["payment_required", "runner_payment_method_required", "runner_spending_limit_reached",
      "plan_billing_subscription_required", "plan_billing_monthly_spending_limit",
      "plan_billing_payment_method_required", "plan_billing_payment_required"]) {
      expect(officialInstallBillingRefusal(code)).toBe(true);
    }
    for (const code of [undefined, "plan_billing_denied", "plan_billing_sales_paused",
      "plan_billing_billing_permission_required", "provider_payment_required", "runner_billing_permission_required"]) {
      expect(officialInstallBillingRefusal(code)).toBe(false);
    }
  });
  test("keeps one reviewed source and attempt for the same account and Workspace", () => {
    const state = storage();
    expect(saveInstallBillingReturn({ ...owner, source, attemptId: "gip_1234567890abcdef" }, state, 1000)).toBe(true);
    const { path, workspaceId } = installBillingReturnTarget(owner, state, 1001)!;
    expect(workspaceId).toBe(owner.workspaceId);
    expect(path).toStartWith("/new?git=");
    expect(new URL(path, "https://example.test").searchParams.get("installPlan")).toBe("gip_1234567890abcdef");
    expect(new URL(path, "https://example.test").searchParams.get("path")).toBe("deploy/app");
    expect(installBillingReturnTarget({ subject: owner.subject, accountId: owner.accountId }, state, 1001))
      .toEqual({ path, workspaceId: owner.workspaceId });
    expect(installBillingReturnTarget({ ...owner, subject: "other" }, state, 1001)).toBeUndefined();
    expect(installBillingReturnTarget({ ...owner, accountId: "other" }, state, 1001)).toBeUndefined();
    expect(installBillingReturnTarget(owner, state, 31 * 60_000)).toBeUndefined();
    clearInstallBillingReturn(state);
    expect(installBillingReturnTarget(owner, state, 1001)).toBeUndefined();
  });

  test("rejects credentials, arbitrary destinations and forged attempt IDs", () => {
    const state = storage();
    expect(saveInstallBillingReturn({ ...owner, source: { ...source, git: "https://user:secret@github.com/acme/example.git" } }, state)).toBe(false);
    expect(saveInstallBillingReturn({ ...owner, source: { ...source, git: "https://github.com/acme/example.git?token=secret" } }, state)).toBe(false);
    expect(saveInstallBillingReturn({ ...owner, source, attemptId: "../../outside" }, state)).toBe(false);
    for (const workspaceId of ["ws:invalid/segment", ".", ".."]) {
      expect(saveInstallBillingReturn({ ...owner, workspaceId, source }, state)).toBe(false);
    }
    expect(saveInstallBillingReturn({ ...owner, source }, state, 1000)).toBe(true);
    const [key, value] = [...state.values][0]!;
    state.values.set(key, JSON.stringify({ ...JSON.parse(value), path: "//evil.test/new?git=https://github.com/acme/app" }));
    expect(installBillingReturnTarget(owner, state, 1001)).toBeUndefined();
    state.values.set(key, JSON.stringify({ ...JSON.parse(value), path: "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fapp.git&installPlan=../../outside" }));
    expect(installBillingReturnTarget(owner, state, 1001)).toBeUndefined();
  });

  test("an existing install URL supplies only validated public source fields", () => {
    const path = "/new?" + new URLSearchParams({
      git: source.git, ref: source.ref, sourcePath: source.sourcePath, path: source.path,
      installPlan: "gip_1234567890abcdef",
    });
    expect(installBillingReturnFromLocation(new URL(path, "https://app.example.test"))).toMatchObject({
      source: { git: source.git, ref: source.ref, path: source.path },
      attemptId: "gip_1234567890abcdef",
    });
    expect(installBillingReturnFromLocation(new URL(path.replace("/new?", "/runs?"), "https://app.example.test"))).toBeUndefined();
    expect(installBillingReturnFromLocation(new URL(path + "&return_uri=https://evil.test", "https://app.example.test"))).toBeUndefined();
    expect(installBillingReturnFromLocation(new URL(path + "&installPlan=gip_aaaaaaaaaaaaaaaa", "https://app.example.test"))).toBeUndefined();
  });
});
