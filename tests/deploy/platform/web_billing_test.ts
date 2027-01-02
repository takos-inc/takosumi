import { expect, test } from "bun:test";
import { handlePlatformWebBillingRequest, WEB_BILLING_PATH } from "../../../deploy/platform/web-billing.ts";
import platformWorker from "../../../deploy/platform/worker.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";
import type { SharedAuthIdentity } from "../../../worker/src/shared_auth_rpc.ts";

const origin = "https://app-staging.takosumi.com";
const productionOrigin = "https://app.takosumi.com";
const path = origin + WEB_BILLING_PATH;
const id = "550e8400-e29b-41d4-a716-446655440000";
const identity: SharedAuthIdentity = { kind: "authenticated", accountId: "tsub_current", sid: "grant_current" };
const plan = {
  sandbox: true, state: "unstarted", baseMicros: 2_000_000, thresholdMicros: 10_000_000,
  cardMinimumMicros: 0, maximumMicros: null, basePaidMicros: 0, usage: "0", reserved: "0",
  projected: "0", periodEnd: null, active: { management: false, runtime: false },
  available: ["management", "runtime"], hasPaymentMethod: false, canRegisterPayment: true, cancelReviews: {},
};
function fixture(environment: "staging" | "production" = "staging") {
  const calls: unknown[] = [];
  const authCalls: number[] = [];
  const requestOrigin = environment === "staging" ? origin : productionOrigin;
  const accountOrigin = environment === "staging" ? "https://account-staging.takoserver.com" : "https://account.takoserver.com";
  const env = {
    TAKOSUMI_ENVIRONMENT: environment, TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: requestOrigin,
    TAKOSUMI_SHARED_AUTH_ISSUER: environment === "staging" ? "https://auth-staging.takos.jp" : "https://auth.takos.jp",
    TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: "fixture", TAKOSUMI_SHARED_AUTH_SESSION_SECRET: "x".repeat(32),
    TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: accountOrigin,
    TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN: "https://checkout.stripe.com",
    TAKOSUMI_CONTROL_WRITE_RATE_LIMITER: { limit: async () => ({ success: true }) },
    TAKOSUMI_WEB_BILLING: { webBilling: async (input: unknown) => {
      calls.push(input);
      return Response.json({ kind: "state", plan }, { headers: { "cache-control": "no-store" } });
    } },
  } as unknown as CloudflareWorkerEnv;
  const authenticate = async () => { authCalls.push(1); return identity; };
  const get = (headers: Record<string, string> = {}) => new Request(requestOrigin + WEB_BILLING_PATH, { headers: {
    cookie: "__Host-takosumi_rp_session=opaque", "sec-fetch-site": "same-origin",
    "x-takosumi-billing": "1", ...headers,
  } });
  const post = (body: unknown, headers: Record<string, string> = {}) => new Request(requestOrigin + WEB_BILLING_PATH, {
    method: "POST", headers: { cookie: "__Host-takosumi_rp_session=opaque", origin: requestOrigin,
      "sec-fetch-site": "same-origin", "x-takosumi-billing": "1", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { env, calls, authCalls, authenticate, get, post };
}

test("current browser session projects only subject, sid and exact state command", async () => {
  const f = fixture();
  const response = await handlePlatformWebBillingRequest(f.get(), f.env, f.authenticate);
  expect(response?.status).toBe(200);
  expect(response?.headers.get("cache-control")).toBe("no-store");
  expect(await response?.json()).toEqual({ kind: "state", plan: { ...plan, checkoutOrigin: "https://checkout.stripe.com" } });
  expect(f.calls).toEqual([{ v: 1, subject: "tsub_current", sid: "grant_current", command: { kind: "state" } }]);
});

test("staging and production bind billing state sandbox to their configured RP and billing binding", async () => {
  for (const environment of ["staging", "production"] as const) {
    const f = fixture(environment);
    const expectedSandbox = environment === "staging";
    const goodPlan = { ...plan, sandbox: expectedSandbox };
    const goodEnv = { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () =>
      Response.json({ kind: "state", plan: goodPlan }, { headers: { "cache-control": "no-store" } }) } };
    expect((await handlePlatformWebBillingRequest(f.get(), goodEnv, f.authenticate)).status).toBe(200);

    const wrongSandboxEnv = { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () =>
      Response.json({ kind: "state", plan: { ...goodPlan, sandbox: !expectedSandbox } }, { headers: { "cache-control": "no-store" } }) } };
    expect((await handlePlatformWebBillingRequest(f.get(), wrongSandboxEnv, f.authenticate)).status).toBe(503);
    const mobileUsage = f.get({ "x-takosumi-billing": "usage", "user-agent": "Android WebView" });
    expect((await handlePlatformWebBillingRequest(mobileUsage, wrongSandboxEnv, f.authenticate)).status).toBe(503);

    const badConfigs = [
      { ...f.env, TAKOSUMI_SHARED_AUTH_ISSUER: environment === "staging" ? "https://auth.tak.jp" : "https://auth-staging.takos.jp" },
      { ...f.env, TAKOSUMI_SHARED_AUTH_ORIGIN: environment === "staging" ? productionOrigin : origin },
      { ...f.env, TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: environment === "staging" ? "https://account.takoserver.com" : "https://account-staging.takoserver.com" },
      { ...f.env, TAKOSUMI_WEB_BILLING: undefined },
    ];
    for (const bad of badConfigs) {
      expect((await handlePlatformWebBillingRequest(f.get(), bad as CloudflareWorkerEnv, f.authenticate)).status).toBe(404);
    }
  }
});

test("usage mode returns only the restricted statement fields for the current same-origin browser session", async () => {
  const f = fixture();
  const detail = { ...plan, state: "current", basePaidMicros: 2_000_000, maximumMicros: 12_000_000,
    usage: "1.25", reserved: "0.50", projected: "1.75", periodEnd: "2027-01-01T00:00:00Z",
    active: { management: true, runtime: true }, available: [], hasPaymentMethod: true,
    canRegisterPayment: false, cancelReviews: { runtime: "private-review" },
    breakdown: { management: "1", runtime: "2", paidUsage: "3", payments: [] } };
  const env = { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async (input: unknown) => {
    f.calls.push(input);
    return Response.json({ kind: "state", plan: detail }, { headers: { "cache-control": "no-store" } });
  } } };
  const response = await handlePlatformWebBillingRequest(f.get({
    "x-takosumi-billing": "usage",
    "user-agent": "Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36",
  }), env, f.authenticate);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ kind: "usage", usage: {
    sandbox: true, state: "current", basePaidMicros: 2_000_000, maximumMicros: 12_000_000,
    usage: "1.25", reserved: "0.50", projected: "1.75", periodEnd: "2027-01-01T00:00:00Z",
  } });
  expect(f.calls).toEqual([{ v: 1, subject: "tsub_current", sid: "grant_current", command: { kind: "state" } }]);
});

test("usage mode and known webviews fail closed before authentication or private billing calls", async () => {
  const f = fixture();
  const invalid = [
    f.get({ "x-takosumi-billing": "usage", origin: "https://evil.example" }),
    f.get({ "x-takosumi-billing": "usage", origin, authorization: "Bearer mobile-token",
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36" }),
    new Request(path, { method: "POST", headers: {
      cookie: "__Host-takosumi_rp_session=opaque", origin, "sec-fetch-site": "same-origin",
      "x-takosumi-billing": "usage", "content-type": "application/json",
    }, body: "{}" }),
    f.get({ "user-agent": "Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36" }),
    f.post({ kind: "payment", requestId: id }, { "user-agent": "Example WebView/1.0" }),
    f.get({ "sec-ch-ua": '"Chromium";v="131", "Android WebView";v="131"' }),
    f.get({ "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36", cookie: "" }),
  ];
  for (const request of invalid) expect((await handlePlatformWebBillingRequest(request, f.env, f.authenticate)).ok).toBe(false);
  expect(f.authCalls).toHaveLength(0);
  expect(f.calls).toHaveLength(0);
});

test("monthly limit review has one exact owner and never accepts change fields from a viewer", async () => {
  const f = fixture();
  const reply = (data: unknown) => ({ ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async (input: unknown) => {
    f.calls.push(input);
    return Response.json(data, { headers: { "cache-control": "no-store" } });
  } } });
  const change = { kind: "cap-review", maximumMicros: 12_000_000 };
  const apply = { ...change, kind: "cap-apply", review: "signed_limit" };
  const reviewed = { ...change, previousMaximumMicros: 2_000_000, periodEnd: "2027-02-01T00:00:00.000Z",
    review: apply.review };
  const accepted = { kind: "accepted", action: "cap-apply" };
  for (const invalid of [
    { ...change, maximumMicros: 2_000_001 }, { ...change, maximumMicros: "12000000" },
    { ...apply, review: "" }, { ...apply, previousMaximumMicros: 0 }, { ...apply, actor: "other" },
    { ...change, maximumMicros: 0 }, { ...apply, maximumMicros: -2_000_000 },
  ]) {
    expect((await handlePlatformWebBillingRequest(f.post(invalid), reply(accepted), f.authenticate)).status).toBe(400);
  }
  for (const headers of [
    { "x-takosumi-billing": "usage" }, { "user-agent": "App WebView" },
    { authorization: "Bearer viewer" }, { "sec-fetch-site": "cross-site" },
  ]) {
    expect((await handlePlatformWebBillingRequest(f.post(apply, headers), reply(accepted), f.authenticate)).status).toBe(401);
  }
  expect(f.calls).toHaveLength(0);
  expect(await (await handlePlatformWebBillingRequest(f.post(change), reply(reviewed), f.authenticate)).json())
    .toEqual(reviewed);
  expect(await (await handlePlatformWebBillingRequest(f.post(apply), reply(accepted), f.authenticate)).json())
    .toEqual(accepted);
  expect(f.calls).toEqual([change, apply].map(command => ({
    v: 1, subject: "tsub_current", sid: "grant_current", command,
  })));
  for (const bad of [
    accepted, { ...reviewed, previousMaximumMicros: change.maximumMicros },
    { ...reviewed, maximumMicros: 13_000_000 }, { ...reviewed, periodEnd: "tomorrow" },
    { ...reviewed, sessionId: "must_not_reach_browser" },
  ]) expect((await handlePlatformWebBillingRequest(f.post(change), reply(bad), f.authenticate)).status).toBe(503);
  const current = { ...plan, maximumMicros: 2_000_000, state: "current", basePaidMicros: 2_000_000,
    active: { management: true, runtime: false }, periodEnd: reviewed.periodEnd,
    capChange: { minimumMicros: 2_000_000, maximumMicros: null } };
  const read = (item: object) => handlePlatformWebBillingRequest(f.get(), reply({ kind: "state", plan: item }), f.authenticate);
  expect((await read(current)).status).toBe(200);
  const running = { ...current, maximumMicros: 12_000_000, active: { management: true, runtime: true },
    capChange: { minimumMicros: 13_000_000, maximumMicros: 1_002_000_000 } };
  expect((await read(running)).status).toBe(200);
  // While apps run only a raise with a highest amount can be offered.
  for (const item of [{ ...running, state: "pending" },
    { ...running, capChange: { minimumMicros: 12_000_000, maximumMicros: 1_002_000_000 } },
    { ...running, capChange: { minimumMicros: 2_000_000, maximumMicros: 1_002_000_000 } },
    { ...running, capChange: { minimumMicros: 13_000_000, maximumMicros: null } },
  ]) expect((await read(item)).status).toBe(503);
  expect((await read({ ...running, dataKeptDays: 30 })).status).toBe(200);
  for (const dataKeptDays of [0, 1.5, "30", null])
    expect((await read({ ...running, dataKeptDays })).status).toBe(503);
  for (const item of [{ ...current, state: "pending" }, { ...current, active: { management: true, runtime: true } },
    { ...current, capChange: { minimumMicros: 1_000_000, maximumMicros: null } },
    { ...current, capChange: { minimumMicros: 2_000_000, maximumMicros: 2_000_001 } },
    { ...current, capChange: { ...current.capChange, review: "private" } },
  ]) expect((await read(item)).status).toBe(503);
});

test("dashboard billing is discoverable only on a matched first-party RP with the private binding", async () => {
  const f = fixture();
  const read = async (env: CloudflareWorkerEnv) => {
    const response = await platformWorker.fetch(new Request(origin + "/.well-known/takosumi?include=capabilities"), env);
    expect(response.status).toBe(200);
    return (await response.json() as { capabilities: { extensions: string[] } }).capabilities.extensions;
  };
  expect(await read(f.env)).toContain("takosumi.web-billing.v1");
  for (const target of [undefined, origin, "https://account-staging.takoserver.com",
    "https://auth-staging.takos.jp", "http://pay.example.org", "https://pay.example.org:444",
    "https://pay.example.org/path", "https://*.example.org", "https://a.internal"]) {
    expect(await read({ ...f.env, TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN: target })).not.toContain("takosumi.web-billing.v1");
  }
  expect(await read({ ...f.env, TAKOSUMI_WEB_BILLING: undefined })).not.toContain("takosumi.web-billing.v1");
  expect(await read({ ...f.env, TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: "https://example.test" })).not.toContain("takosumi.web-billing.v1");
  expect(f.calls).toHaveLength(0);
});

test("platform ingress reserves the exact route before generic handlers", async () => {
  const f = fixture();
  const response = await platformWorker.fetch(f.get(), { ...f.env, TAKOSUMI_WEB_BILLING: undefined });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ code: "not_found" });
});

test("only exact browser command shape reaches the private billing method", async () => {
  const f = fixture();
  const invalid = [
    f.post({ kind: "quote", requestId: id, services: ["runtime", "management"], maximumMicros: 12_000_000 }),
    f.post({ kind: "payment", requestId: id, subject: "tsub_forged" }),
    f.post({ kind: "approve", orderId: "order", review: "review" }, { origin: "https://evil.example" }),
    f.post({ kind: "approve", orderId: "order", review: "review" }, { authorization: "Bearer x" }),
    f.post({ kind: "resume", review: "r", handoff: "h" }, { "sec-fetch-site": "cross-site" }),
    new Request(path + "?subject=tsub_forged", { headers: { cookie: "c=v", "sec-fetch-site": "same-origin", "x-takosumi-billing": "1" } }),
  ];
  for (const request of invalid) expect((await handlePlatformWebBillingRequest(request, f.env, f.authenticate))?.ok).toBe(false);
  expect(f.calls).toHaveLength(0);
  const valid = await handlePlatformWebBillingRequest(f.post({ kind: "payment-confirm", requestId: id }), f.env, f.authenticate);
  expect(valid?.status).toBe(503); // The fixture's state reply is the wrong command kind.
  expect(f.calls).toEqual([{ v: 1, subject: "tsub_current", sid: "grant_current", command: { kind: "payment-confirm", requestId: id } }]);
});

test("payment review and apply project only scoped commands for the current account", async () => {
  const f = fixture();
  const calls: unknown[] = [];
  const envFor = (reply: unknown) => ({ ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async (input: unknown) => {
    calls.push(input);
    return Response.json(reply, { headers: { "cache-control": "no-store" } });
  } } });
  const reviewed = { kind: "payment-review", review: "opaque-review", charge: { kind: "activation", amount: "2" } };
  const reviewEnv = envFor(reviewed);
  const reviewResponse = await handlePlatformWebBillingRequest(f.post({ kind: "payment-review", setupRequestId: null }), reviewEnv, f.authenticate);
  expect(reviewResponse.status).toBe(200);
  expect(await reviewResponse.json()).toEqual(reviewed);

  const setupReview = { kind: "payment-review", review: "setup-review", charge: null };
  const setupEnv = envFor(setupReview);
  const setupResponse = await handlePlatformWebBillingRequest(f.post({ kind: "payment-review", setupRequestId: id }), setupEnv, f.authenticate);
  expect(setupResponse.status).toBe(200);
  expect(await setupResponse.json()).toEqual(setupReview);

  const apply = { kind: "accepted", action: "payment-apply" };
  const applyEnv = envFor(apply);
  const applied = await handlePlatformWebBillingRequest(f.post({ kind: "payment-apply", setupRequestId: id, review: "opaque-review" }), applyEnv, f.authenticate);
  expect(applied.status).toBe(200);
  expect(await applied.json()).toEqual(apply);
  expect(calls).toEqual([
    { v: 1, subject: "tsub_current", sid: "grant_current", command: { kind: "payment-review", setupRequestId: null } },
    { v: 1, subject: "tsub_current", sid: "grant_current", command: { kind: "payment-review", setupRequestId: id } },
    { v: 1, subject: "tsub_current", sid: "grant_current", command: { kind: "payment-apply", setupRequestId: id, review: "opaque-review" } },
  ]);
});

test("payment review and apply reject identity substitution and mismatched private replies", async () => {
  const f = fixture();
  const request = (body: unknown) => handlePlatformWebBillingRequest(f.post(body), f.env, f.authenticate);
  for (const body of [
    { kind: "payment-review", setupRequestId: "550e8400-e29b-11d4-a716-446655440000" },
    { kind: "payment-review", setupRequestId: id, accountId: "tsub_other" },
    { kind: "payment-review", setupRequestId: id, amount: "2" },
    { kind: "payment-apply", setupRequestId: "not-a-v4-uuid", review: "opaque-review" },
    { kind: "payment-apply", setupRequestId: null, review: "opaque-review", subject: "tsub_other" },
    { kind: "payment-apply", setupRequestId: id, review: "opaque-review", charge: { kind: "activation", amount: "2" } },
  ]) expect((await request(body)).status).toBe(400);
  expect(f.calls).toHaveLength(0);

  const reply = (body: unknown) => handlePlatformWebBillingRequest(f.post({ kind: "payment-review", setupRequestId: null }), {
    ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () => Response.json(body, { headers: { "cache-control": "no-store" } }) },
  }, f.authenticate);
  const valid = { kind: "payment-review", review: "opaque-review", charge: { kind: "threshold", amount: "0.50" } };
  expect((await reply(valid)).status).toBe(200);
  for (const bad of [
    { kind: "accepted", action: "payment-review" },
    { ...valid, setupRequestId: id },
    { ...valid, accountId: "tsub_other" },
    { ...valid, review: "" },
    { ...valid, charge: null },
    { ...valid, charge: { kind: "activation", amount: "0" } },
    { ...valid, charge: { kind: "activation", amount: "0.00" } },
    { ...valid, charge: { kind: ["activation"], amount: "2.00" } },
    { ...valid, charge: { kind: "activation", amount: "00.50" } },
    { ...valid, charge: { kind: "activation", amount: "1e2" } },
    { ...valid, charge: { kind: "activation", amount: "1.001" } },
    { ...valid, charge: { kind: "activation", amount: "10000000000000" } },
    { ...valid, charge: { kind: "activation", amount: "2", customer: "cus_private" } },
  ]) expect((await reply(bad)).status).toBe(503);
});

test("missing grant, binding, rate limiter, or account profile fails closed", async () => {
  const f = fixture();
  const wrongRoute = await handlePlatformWebBillingRequest(new Request(path + "/", f.get()), f.env, f.authenticate);
  expect(wrongRoute.status).toBe(404);
  const noGrant = await handlePlatformWebBillingRequest(f.get(), f.env, async () => ({ kind: "authenticated", accountId: "tsub_current" }));
  expect(noGrant?.status).toBe(401);
  const absent = await handlePlatformWebBillingRequest(f.get(), { ...f.env, TAKOSUMI_WEB_BILLING: undefined }, f.authenticate);
  expect(absent?.status).toBe(404);
  const wrongAccount = await handlePlatformWebBillingRequest(f.get(), { ...f.env, TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: "https://example.com" }, f.authenticate);
  expect(wrongAccount?.status).toBe(404);
  const noLimit = await handlePlatformWebBillingRequest(f.post({ kind: "payment", requestId: id }), { ...f.env, TAKOSUMI_CONTROL_WRITE_RATE_LIMITER: undefined }, f.authenticate);
  expect(noLimit?.status).toBe(503);
  expect(f.calls).toHaveLength(0);
});

test("private response cannot smuggle fields, HTML, cookies or unsafe checkout URLs", async () => {
  const f = fixture();
  const reply = async (body: unknown, headers: Record<string, string> = {}) => {
    const env = { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () => Response.json(body, { headers: { "cache-control": "no-store", ...headers } }) } };
    return await handlePlatformWebBillingRequest(f.get(), env, f.authenticate);
  };
  const limits = { minimumMicros: 3_000_000, maximumMicros: 1_002_000_000 };
  const range = (runtimeCap: unknown) => reply({ kind: "state", plan: { ...plan, runtimeCap } });
  expect((await range(limits)).status).toBe(200);
  for (const bad of [
    null, [], { ...limits, account: "unexpected" }, { ...limits, minimumMicros: plan.baseMicros },
    { ...limits, maximumMicros: 2_999_999 }, { ...limits, maximumMicros: 2_990_000 },
    { ...limits, maximumMicros: "1002" }, { ...limits, minimumMicros: 3_000_001 },
  ]) expect((await range(bad)).status).toBe(503);
  const row = { kind: "activation", status: "paid", amount: "2", date: "2026-12-29T00:00:00.000Z" };
  const rate = { service: "runtime", label: "Worker", unit: "100万回", amount: "0.5" };
  const preview = (entry: unknown) => reply({ kind: "state", plan: { ...plan, previewRates: [entry] } });
  expect((await preview(rate))?.status).toBe(200);
  expect((await preview({ ...rate, orderId: "unexpected" }))?.status).toBe(503);
  expect((await preview({ ...rate, amount: "0.000000001" }))?.status).toBe(503);
  const history = (payments: unknown[]) => reply({ kind: "state", plan: { ...plan,
    breakdown: { management: "0.00000001", runtime: "0.04", paidUsage: "0", payments } } });
  expect((await history([row]))?.status).toBe(200);
  for (const bad of [{ ...row, customer: "cus_external" }, { ...row, status: ["paid"] }, { ...row, amount: "-4" }]) {
    expect((await history([bad]))?.status).toBe(503);
  }
  expect((await history(Array(21).fill(row)))?.status).toBe(503);
  expect((await reply({ kind: "state", plan: { ...plan, secret: "leak" } }))?.status).toBe(503);
  expect((await reply({ kind: "state", plan }, { "set-cookie": "secret=1" }))?.status).toBe(503);
  const env = { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () => Response.json({ kind: "payment", url: "https://evil.example/pay" }, { headers: { "cache-control": "no-store" } }) } };
  expect((await handlePlatformWebBillingRequest(f.post({ kind: "payment", requestId: id }), env, f.authenticate))?.status).toBe(503);
});

test("bounded Stripe fragment and a full offer quote survive the safe projection", async () => {
  const f = fixture();
  const url = "https://checkout.stripe.com/c/pay/cs_test_abc123#fidkdWxOYHwnPyd1blpx";
  const payment = { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () => Response.json({ kind: "payment", url }, { headers: { "cache-control": "no-store" } }) } };
  const paymentResponse = await handlePlatformWebBillingRequest(f.post({ kind: "payment", requestId: id }), payment, f.authenticate);
  expect(paymentResponse?.status).toBe(200);
  const other = { ...payment, TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN: "https://pay.example.test" };
  expect((await handlePlatformWebBillingRequest(f.post({ kind: "payment", requestId: id }), other, f.authenticate))?.status).toBe(503);
  expect(await paymentResponse?.json()).toEqual({ kind: "payment", url });
  const hostedUrl = "https://pay.example.test/setup/trial-123#ticket";
  const setup = { ...other, TAKOSUMI_WEB_BILLING: { webBilling: async () =>
    Response.json({ kind: "payment", url: hostedUrl }, { headers: { "cache-control": "no-store" } }) } };
  const accepted = await handlePlatformWebBillingRequest(f.post({ kind: "payment", requestId: id }), setup, f.authenticate);
  expect(accepted?.status).toBe(200);
  expect(await accepted?.json()).toEqual({ kind: "payment", url: hostedUrl });
  const quote = { kind: "quote", quote: { orderId: id, review: "review", expiresAt: "2026-12-29T04:00:00Z",
    services: ["management", "runtime"], maximumMicros: 12_000_000, baseMicros: 2_000_000,
    thresholdMicros: 10_000_000, cardMinimumMicros: 0, basePaid: false, priceVersion: "v1",
    rates: Array.from({ length: 200 }, (_, i) => ({ service: i % 2 ? "runtime" : "management",
      label: `料金項目 ${i} ${"x".repeat(100)}`, unit: "100万回", amount: "0.55" })) } };
  const quotes = { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () => Response.json(quote, { headers: { "cache-control": "no-store" } }) } };
  const quoted = await handlePlatformWebBillingRequest(f.post({ kind: "quote", requestId: id, services: ["management", "runtime"], maximumMicros: 12_000_000 }), quotes, f.authenticate);
  expect(quoted?.status).toBe(200);
  expect(await quoted?.json()).toEqual(quote);
});

test("quote replies must echo the exact requested services and agreed maximum", async () => {
  const f = fixture();
  const requested = { kind: "quote", requestId: id, services: ["management"], maximumMicros: 12_000_000 } as const;
  const quote = { orderId: id, review: "review", expiresAt: "2026-12-29T04:00:00Z",
    services: ["management"], maximumMicros: 12_000_000, baseMicros: 2_000_000,
    thresholdMicros: 10_000_000, cardMinimumMicros: 0, basePaid: false, priceVersion: "v1",
    rates: [{ service: "management", label: "実行時間", unit: "1分", amount: "0.55" }] };
  const run = (value: unknown) => handlePlatformWebBillingRequest(f.post(requested), {
    ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () => Response.json(value, { headers: { "cache-control": "no-store" } }) },
  }, f.authenticate);
  expect((await run({ kind: "quote", quote })).status).toBe(200);
  for (const bad of [
    { ...quote, maximumMicros: 12_010_000 },
    { ...quote, services: ["runtime"] },
    { ...quote, services: ["management", "runtime"] },
    { ...quote, services: ["runtime", "management"] },
    { ...quote, services: ["management"], unexpected: true },
  ]) expect((await run({ kind: "quote", quote: bad })).status).toBe(503);
});

test("resume choices require a handoff only when choices exist", async () => {
  const f = fixture();
  const run = (reply: unknown) => handlePlatformWebBillingRequest(
    f.post({ kind: "resume-options" }),
    { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () => Response.json(reply, { headers: { "cache-control": "no-store" } }) } },
    f.authenticate,
  );
  expect((await run({ kind: "resume-options", handoff: null, items: [] }))?.status).toBe(200);
  expect((await run({ kind: "resume-options", handoff: "proof", items: [] }))?.status).toBe(503);
  expect((await run({ kind: "resume-options", handoff: null, items: [{ name: "app", hostname: "example.com", resources: 1, review: "r" }] }))?.status).toBe(503);
});

test("private failures expose only fixed status codes, never provider text", async () => {
  const f = fixture();
  const env = { ...f.env, TAKOSUMI_WEB_BILLING: { webBilling: async () => Response.json(
    { code: "provider_private_reference", secret: "do_not_expose" },
    { status: 409, headers: { "cache-control": "no-store" } },
  ) } };
  const response = await handlePlatformWebBillingRequest(f.post({ kind: "payment", requestId: id }), env, f.authenticate);
  expect(response?.status).toBe(409);
  expect(await response?.json()).toEqual({ code: "conflict" });
});
