import { expect, test } from "bun:test";
import { portableBillingPlan } from "../../e2e/fixture-data.ts";
import {
  recordedBillingShare, recordedBillingTotal, readWebBillingUsage, webBillingCapMicros, webBillingEnded, webBillingMoney,
  webBillingNearCap, webBillingPaymentUrl, webBillingRemaining, webBillingRequest, WebBillingError,
} from "../../../../dashboard/src/lib/web-billing.ts";

const usage = {
  sandbox: true, state: "current" as const, basePaidMicros: 2_000_000, maximumMicros: 12_000_000,
  usage: "0.13198716", reserved: "0.03798725", projected: "2.16997441",
  periodEnd: "2030-01-01T00:00:00.000Z",
};

test("readWebBillingUsage requests the dedicated read-only first-party projection", async () => {
  const seen: { url?: RequestInfo | URL; init?: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    seen.push({ url, init });
    return Response.json({ kind: "usage", usage });
  };
  expect(await readWebBillingUsage(fetchImpl)).toEqual(usage);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.url).toBe("/__takosumi/platform/web-billing");
  expect(seen[0]?.init).toMatchObject({ method: "GET", credentials: "same-origin", cache: "no-store",
    redirect: "error", referrerPolicy: "strict-origin", headers: { "X-Takosumi-Billing": "usage" } });
  expect(seen[0]?.init?.headers).not.toHaveProperty("Content-Type");
});

test("usage projection rejects unknown fields, state envelopes, noncanonical values and malformed data", async () => {
  const read = (value: unknown) => readWebBillingUsage((async () => Response.json(value)) as typeof fetch);
  expect(await read({ kind: "usage", usage })).toEqual(usage);
  expect(await read({ kind: "usage", usage: { ...usage, usage: "0.10", reserved: "0.00000000",
    periodEnd: "2026-12-29T12:00:00Z" } })).toMatchObject({ usage: "0.10", reserved: "0.00000000" });
  const invalid = [
    { kind: "state", plan: usage },
    { kind: "usage", extra: true, usage },
    { kind: "usage", usage: { ...usage, extra: true } },
    { kind: "usage", usage: { ...usage, state: "unknown" } },
    { kind: "usage", usage: { ...usage, state: ["current"] } },
    { kind: "usage", usage: { ...usage, sandbox: 1 } },
    { kind: "usage", usage: { ...usage, basePaidMicros: Number.NaN } },
    { kind: "usage", usage: { ...usage, basePaidMicros: Number.POSITIVE_INFINITY } },
    { kind: "usage", usage: { ...usage, basePaidMicros: Number.MAX_SAFE_INTEGER + 1 } },
    { kind: "usage", usage: { ...usage, maximumMicros: "12000000" } },
    { kind: "usage", usage: { ...usage, usage: "01" } },
    { kind: "usage", usage: { ...usage, usage: "1e3" } },
    { kind: "usage", usage: { ...usage, reserved: "NaN" } },
    { kind: "usage", usage: { ...usage, projected: "-1" } },
    { kind: "usage", usage: { ...usage, periodEnd: "not-a-date" } },
    { kind: "usage", usage: { ...usage, periodEnd: "2030-02-30T00:00:00Z" } },
  ];
  for (const value of invalid) await expect(read(value)).rejects.toMatchObject({ status: 503, code: "invalid_response" });
});

test("usage read preserves the safe first-party error treatment", async () => {
  await expect(readWebBillingUsage((async () => Response.json({ code: "usage_unavailable" }, { status: 503 })) as typeof fetch))
    .rejects.toMatchObject({ status: 503, code: "usage_unavailable" });
  await expect(readWebBillingUsage((async () => new Response("bad", { status: 502 })) as typeof fetch))
    .rejects.toMatchObject({ status: 502, code: "unavailable" });
});

test("remaining cap uses the larger of posted plus reserved and projected totals, truncated to cents", () => {
  expect(webBillingRemaining(usage)).toBe("$9.83");
  const plan = { ...usage, baseMicros: 2_000_000, active: { management: true, runtime: true } };
  expect(webBillingRemaining(plan)).toBe("$9.83");
  expect(webBillingRemaining({ ...usage, projected: "1", basePaidMicros: 0, usage: "1", reserved: "0" }))
    .toBe("$11.00");
  expect(webBillingRemaining({ ...usage, projected: "11.99999999" })).toBe("< $0.01");
  expect(webBillingRemaining({ ...usage, projected: "12" })).toBe("$0.00");
  expect(webBillingRemaining({ ...usage, projected: "13" })).toBe("$0.00");
  expect(webBillingRemaining({ ...usage, projected: "0.99999999", basePaidMicros: 0, usage: "0", reserved: "0",
    maximumMicros: 1_000_000 })).toBe("< $0.01");
  expect(webBillingRemaining({ ...usage, maximumMicros: null })).toBeUndefined();
  expect(webBillingRemaining({ ...usage, projected: "1e3" })).toBeUndefined();
  expect(webBillingNearCap(usage)).toBe(false);
  expect(webBillingNearCap({ ...usage, projected: "9.59" })).toBe(false);
  expect(webBillingNearCap({ ...usage, projected: "9.6" })).toBe(true);
  expect(webBillingNearCap({ ...usage, reserved: "9" })).toBe(true);
  expect(webBillingNearCap({ ...usage, maximumMicros: null })).toBe(false);
});

test("a limit change during running apps is a raise with a highest amount", async () => {
  const offered = (change: object, more: object = {}) => webBillingRequest(undefined, (async () => Response.json({
    kind: "state",
    plan: { ...portableBillingPlan({ state: "current", maximumMicros: 12_000_000, basePaidMicros: 2_000_000,
      active: { management: true, runtime: true }, available: [], periodEnd: "2027-02-01T00:00:00.000Z",
      cancelReviews: { management: "end_execution", runtime: "end_hosting" }, ...more }), capChange: change },
  })) as unknown as typeof fetch);
  const change = { minimumMicros: 13_000_000, maximumMicros: 1_002_000_000 };
  expect(await offered(change)).toMatchObject({ plan: { capChange: change } });
  for (const invalid of [
    { ...change, minimumMicros: 12_000_000 }, { ...change, minimumMicros: 2_000_000 }, { ...change, maximumMicros: null },
  ]) await expect(offered(invalid)).rejects.toMatchObject({ code: "invalid_response" });
  await expect(offered(change, { state: "due" })).rejects.toMatchObject({ code: "invalid_response" });
});

test("limit review, apply and read replies cannot be interchanged or change the amount", async () => {
  const command = { kind: "cap-review", maximumMicros: 12_000_000 } as const;
  const decision = { ...command, review: "limit_review", previousMaximumMicros: 2_000_000,
    periodEnd: "2027-01-01T00:00:00.000Z" };
  const apply = { kind: "cap-apply", maximumMicros: command.maximumMicros, review: decision.review } as const;
  const done = { kind: "accepted", action: "cap-apply" };
  const reply = (data: unknown) => (async () => Response.json(data)) as typeof fetch;
  expect(await webBillingRequest(command, reply(decision))).toEqual(decision);
  expect(await webBillingRequest(apply, reply(done))).toEqual(done);
  for (const value of [{ ...decision, previousMaximumMicros: 12_000_000 }, { ...decision, previousMaximumMicros: 2_000_001 },
    { ...decision, maximumMicros: 21_000_000 }, { ...decision, periodEnd: "2027-02-30T00:00:00Z" },
    { ...decision, organization: "private" }, { ...decision, review: "" }, done,
  ]) await expect(webBillingRequest(command, reply(value))).rejects.toMatchObject({ code: "invalid_response" });
  await expect(webBillingRequest(apply, reply(decision))).rejects.toMatchObject({ code: "invalid_response" });
  await expect(webBillingRequest(undefined, reply(decision))).rejects.toMatchObject({ code: "invalid_response" });
  await expect(webBillingRequest(apply, reply({ ...done, action: "approve" }))).rejects.toMatchObject({ code: "invalid_response" });
});

test("Web quote cap is whole cents and finite", () => {
  expect(webBillingCapMicros("12")).toBe(12_000_000);
  expect(webBillingCapMicros("12.34")).toBe(12_340_000);
  for (const input of ["", "0", "-1", "1.234", "1e3", "01.2", "1000000000"]) {
    expect(webBillingCapMicros(input)).toBeUndefined();
  }
});

test("money preserves decimal precision and never renders invalid sums as zero", () => {
  expect(webBillingMoney("0.00000001")).toBe("$0.00000001");
  expect(webBillingMoney("1234.5")).toBe("$1,234.50");
  expect(webBillingMoney("NaN")).toBeUndefined();
});

test("the current total includes the base once and excludes every unspent reservation", () => {
  const plan = {
    basePaidMicros: 2_000_000, usage: "0.13198716", projected: "2.16997441", reserved: "0.03798725",
  };
  expect(recordedBillingTotal(plan)).toEqual({ headline: "$2.13", exact: "$2.13198716" });
  expect(recordedBillingTotal({ ...plan, usage: "0.99999999" }))
    .toEqual({ headline: "$2.99", exact: "$2.99999999" });
  expect(recordedBillingTotal({ basePaidMicros: 0, usage: "0.00000001" })?.headline).toBe("< $0.01");
  expect(recordedBillingTotal({ basePaidMicros: 0, usage: "0" })?.headline).toBe("$0.00");
  expect(recordedBillingTotal({ basePaidMicros: 500, usage: "0.0095" })?.headline).toBe("$0.01");
  expect(recordedBillingTotal({ basePaidMicros: 2_000_000, usage: "NaN" })).toBeUndefined();
  expect(recordedBillingTotal({ basePaidMicros: -1, usage: "0.01" })).toBeUndefined();
});

test("usage indicator tracks posted charges only and never invents a cap", () => {
  const plan = { basePaidMicros: 2_000_000, usage: "0.13198716", maximumMicros: 12_000_000,
    reserved: "9.86801284", projected: "12" };
  expect(recordedBillingShare(plan)).toBe(0.1776);
  expect(recordedBillingShare({ ...plan, usage: "9.99999999" })).toBe(0.9999);
  expect(recordedBillingShare({ ...plan, usage: "10.01" })).toBe(1);
  expect(recordedBillingShare({ ...plan, usage: "0", basePaidMicros: 0 })).toBe(0);
  for (const maximumMicros of [null, 0, -1, 0.5, Number.NaN]) {
    expect(recordedBillingShare({ ...plan, maximumMicros })).toBeUndefined();
  }
  expect(recordedBillingShare({ ...plan, usage: "-" })).toBeUndefined();
});

test("review only shows prices for all and exactly the selected services", async () => {
  const request = {
    kind: "quote" as const, requestId: "req", services: ["management" as const, "runtime" as const], maximumMicros: 12_000_000,
  };
  const rates = ["management", "runtime"].map(service => ({ service, unit: "minute", label: service, amount: "0.001" }));
  const review = (patch: Record<string, unknown>) => webBillingRequest(request,
    (async () => Response.json({ kind: "quote", quote: {
      orderId: "order", review: "review", expiresAt: "2030-01-01T00:00:00.000Z", services: request.services,
      rates, baseMicros: 2_000_000, thresholdMicros: 10_000_000, cardMinimumMicros: 500_000,
      maximumMicros: request.maximumMicros, basePaid: false, priceVersion: "v1", ...patch,
    } })) as typeof fetch);
  expect((await review({})).kind).toBe("quote");
  for (const patch of [
    { services: ["runtime"] }, { rates: [rates[0]] }, { rates: [rates[1], rates[1]] },
    { maximumMicros: 1_999_999 }, { thresholdMicros: 0 }, { priceVersion: "" },
  ]) await expect(review(patch)).rejects.toMatchObject({ code: "invalid_response" });
});

test("a payment review never treats an identity, zero amount or precision below card units as a payable charge", async () => {
  const request = { kind: "payment-review" as const, setupRequestId: null };
  const issue = (charge: unknown) => webBillingRequest(request,
    (async () => Response.json({ kind: "payment-review", review: "opaque", charge })) as typeof fetch);
  expect((await issue({ kind: "final", amount: "0.50" })).kind).toBe("payment-review");
  for (const amount of ["0", "0.00", "0.001", " 5", "-1", "1e4", "NaN", "3\n"]) {
    await expect(issue({ kind: "final", amount })).rejects.toMatchObject({ code: "invalid_response" });
  }
  await expect(issue(null)).rejects.toMatchObject({ code: "invalid_response" });
  await expect(issue({ kind: "activation", amount: "2", card: "private" })).rejects.toMatchObject({ code: "invalid_response" });
});

test("only an agreement without any running service needs its card replaced before the next subscription", () => {
  const ended = { state: "stopped", maximumMicros: 12_000_000 } as const;
  expect(webBillingEnded(ended)).toBe(true);
  expect(webBillingEnded({ ...ended, maximumMicros: null })).toBe(false);
  expect(webBillingEnded({ state: "unstarted", maximumMicros: null })).toBe(false);
  for (const state of ["current", "due", "pending", "failed", "action-required"] as const) {
    expect(webBillingEnded({ ...ended, state })).toBe(false);
  }
  expect(webBillingEnded(undefined)).toBe(false);
});

test("payment destinations are exact Account or Stripe Checkout URLs", () => {
  const account = "https://accounts.example.test";
  const independent = "https://pay.example.test/setup/owner-1234#ticket";
  expect(webBillingPaymentUrl(independent, account, "https://pay.example.test")).toBe(independent);
  expect(webBillingPaymentUrl(account + "/account/payment-method", account)).toBe(account + "/account/payment-method");
  expect(webBillingPaymentUrl("https://checkout.stripe.com/c/pay/cs_test_abc", account)).toBeUndefined();
  expect(webBillingPaymentUrl("https://pay.example.test/c/pay/cs_test_abc", account, "https://checkout.stripe.com")).toBeUndefined();
  expect(webBillingPaymentUrl("https://checkout.stripe.com/c/pay/cs_test_abc123#fidkdWxOYHwnPyd1blpxYHZxWjA0", account, "https://checkout.stripe.com"))
    .toBe("https://checkout.stripe.com/c/pay/cs_test_abc123#fidkdWxOYHwnPyd1blpxYHZxWjA0");
  for (const url of [
    "https://checkout.stripe.com.evil.test/c/pay/cs_test_abc",
    "https://checkout.stripe.com:444/c/pay/cs_test_abc",
    "http://checkout.stripe.com/c/pay/cs_test_abc",
    "https://checkout.stripe.com//external.example/pay",
    "https://checkout.stripe.com/../outside",
    "https://checkout.stripe.com/path/%2f%2fevil",
    "https://checkout.stripe.com/start?",
    "https://user@checkout.stripe.com/c/pay/session",
    "https://checkout.stripe.com/",
    "https://checkout.stripe.com/" + "a".repeat(257),
    "https://checkout.stripe.com/c/pay/cs_test_abc?next=https://evil.test",
    account + "/account/payment-method?next=https://evil.test",
  ]) expect(webBillingPaymentUrl(url, account, "https://checkout.stripe.com")).toBeUndefined();
});

test("Web requests stay same-origin, do not retry commands, and surface safe codes", async () => {
  const seen: RequestInit[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    seen.push(init ?? {});
    return new Response(JSON.stringify({ code: "state_changed" }), {
      status: 409, headers: { "content-type": "application/json" },
    });
  };
  await expect(webBillingRequest({ kind: "payment-confirm", requestId: "00000000-0000-4000-8000-000000000000" }, fetchImpl))
    .rejects.toBeInstanceOf(WebBillingError);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.method).toBe("POST");
  expect(seen[0]?.credentials).toBe("same-origin");
  expect(seen[0]?.redirect).toBe("error");
  expect(seen[0]?.cache).toBe("no-store");
  expect(seen[0]?.referrerPolicy).toBe("strict-origin");
  expect(seen[0]?.headers).toEqual({ "X-Takosumi-Billing": "1", "Content-Type": "application/json" });
});
