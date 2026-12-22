import { expect, spyOn, test } from "bun:test";
import { billingContributionHref } from "../../../dashboard/src/lib/hosted-billing-link.ts";
import platformWorker, { type CloudflareWorkerEnv } from "../../../deploy/platform/worker.ts";
import { handlePlatformBrowserBillingRequest } from "../../../deploy/platform/browser-billing.ts";
import type { PlatformExtensionRoute } from "../../../deploy/platform/platform_extensions.ts";
import type { SharedAuthIdentity } from "../../../worker/src/shared_auth_rpc.ts";

const origin = "https://hosted.staging.example.test";
const cookie = "__Host-takosumi_hosted_session=synthetic-browser-session";
const root = "/api/v1/billing";
const start = { workspaceId: "ws_selected", operationKey: "intent_original", planKey: "prepaid_10", consent: "subscription-checkout" };
const topUp = { workspaceId: "ws_selected", operationKey: "topup_original", amountMinor: 1000, checkoutConsent: "interactive-checkout" };
const cancel = { workspaceId: "ws_selected", operationKey: "cancel_original", consent: "cancel-subscription" };
const plan = { workspaceId: "ws_selected", operationKey: "plan_original", planKey: "prepaid_50", consent: "change-subscription-plan" };
function request(path = root + "?workspaceId=ws_selected", init: RequestInit = {}) {
  return new Request(origin + path, { ...init, headers: { cookie, ...Object.fromEntries(new Headers(init.headers)) } });
}
function post(path = root + "/subscription", body: unknown = start, headers: Record<string, string> = {}) {
  return request(path, { method: "POST", headers: { origin, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body) });
}
function fixture() {
  const seen: { auth: Request[]; dashboard: { request: Request; session: unknown }[]; generic: Request[]; selected: number } = {
    auth: [], dashboard: [], generic: [], selected: 0,
  };
  const route: PlatformExtensionRoute = { basePath: root, handlerKey: "HOSTED", authDelivery: "context", workspaceContext: "query-required", ownsPathSubtree: true,
    contributions: [{ id: "shared-billing", slot: "workspace.billing", href: root, label: "Workspace billing", presentation: "link" }] };
  const rpc = {
    fetchSharedAuth: async () => new Response(null, { status: 204 }),
    authenticateSharedAuth: async function(value: Request): Promise<SharedAuthIdentity> {
      expect(this).toBe(rpc);
      seen.auth.push(value);
      return { kind: "authenticated", accountId: "tsub_canonical" };
    },
    resolveSharedAuthWorkspace: async () => { seen.selected++; return { kind: "forbidden" as const }; },
    fetchWorkspaceDashboard: async function(value: Request, session: unknown) {
      expect(this).toBe(rpc);
      seen.dashboard.push({ request: value, session });
      return new Response("synthetic private dashboard", { headers: { "cache-control": "public", "x-test-owner-response": "retained" } });
    },
    fetchAuthenticated: async (value: Request) => { seen.generic.push(value); return new Response("ordinary extension"); },
  };
  const env = {
    TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: origin,
    TAKOSUMI_ENVIRONMENT: "staging",
    TAKOSUMI_PLATFORM_EXTENSIONS: JSON.stringify([route]),
    HOSTED: rpc,
  };
  return { route, rpc, env, seen };
}
async function fetch(value: Request, env: ReturnType<typeof fixture>["env"]) {
  return await platformWorker.fetch(value, env as CloudflareWorkerEnv);
}

test("actual platform fetch captures RP cookie before generic stripping and sends the exact private session assertion", async () => {
  const f = fixture();
  const value = request(root + "?workspaceId=ws_outside_bounded_menu&format=json", { headers: {
    origin, "sec-fetch-site": "same-origin", accept: "application/json", "x-untrusted-extra": "strip-me",
  } });
  const result = await fetch(value, f.env);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("x-test-owner-response")).toBe("retained");
  expect(f.seen.auth).toHaveLength(1);
  expect(f.seen.dashboard).toHaveLength(1);
  expect(f.seen.selected).toBe(0); // Reading billing must not invoke chooseWorkspace's POST.
  expect(f.seen.generic).toHaveLength(0);
  const forwarded = f.seen.dashboard[0]!;
  expect(forwarded.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  expect(Object.isFrozen(forwarded.session)).toBe(true);
  expect(forwarded.request.url).toBe(value.url);
  expect(forwarded.request.method).toBe("GET");
  expect([...forwarded.request.headers.keys()].sort()).toEqual(["accept", "cookie", "origin", "sec-fetch-site"]);
  expect(forwarded.request.headers.get("cookie")).toBe(cookie);
  expect(forwarded.request.headers.get("x-untrusted-extra")).toBeNull();
  expect(value.bodyUsed).toBe(false);
});

test("staging billing HTML adds only the authenticated RP and billing RPC timings", async () => {
  const f = fixture();
  const authenticate = f.rpc.authenticateSharedAuth;
  const dispatch = f.rpc.fetchWorkspaceDashboard;
  let now = 1_000;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    f.rpc.authenticateSharedAuth = async function (incoming) {
      const identity = await authenticate.call(this, incoming);
      now += 24;
      return identity;
    };
    f.rpc.fetchWorkspaceDashboard = async function (incoming, session) {
      await dispatch.call(this, incoming, session);
      now += 36;
      return new Response("<h1>Workspace billing</h1>", { headers: {
        "content-type": "text/html; charset=utf-8",
        "content-language": "ja",
        "server-timing": "tk_hosted_billing_workspace;dur=8.0, tk_hosted_billing_reply;dur=1.0",
      } });
    };
    const result = await fetch(request(root + "?workspaceId=ws_selected&lang=ja", { headers: {
      accept: "text/html",
      "server-timing": "client_supplied;dur=123",
    } }), f.env);
    expect(result.status).toBe(200);
    expect(result.headers.get("server-timing")).toBe(
      "tk_hosted_billing_workspace;dur=8.0, tk_hosted_billing_reply;dur=1.0, tk_billing_rp_auth;dur=24.0, tk_billing_rpc;dur=36.0",
    );
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(result.headers.get("content-language")).toBe("ja");
    expect(await result.text()).toBe("<h1>Workspace billing</h1>");
    expect(f.seen.auth).toHaveLength(1);
    expect(f.seen.auth[0]!.headers.has("server-timing")).toBe(false);
    expect(f.seen.dashboard).toHaveLength(1);
    expect(f.seen.dashboard[0]!.request.headers.has("server-timing")).toBe(false);
    expect(f.seen.dashboard[0]!.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  } finally {
    clock.mockRestore();
  }
});

test("billing timings leave JSON, actions, redirects, errors and financial leaves untouched", async () => {
  const existing = "tk_hosted_existing;dur=1.0";
  const view = root + "?workspaceId=ws_selected";
  for (const [value, status, contentType, expected] of [
    [request(view + "&format=json"), 200, "text/html", 200],
    [request(view), 200, "application/json", 200],
    [request(view), 206, "text/html", 206],
    [post(view, "workspaceId=ws_selected", { "content-type": "application/x-www-form-urlencoded" }), 200, "text/html", 200],
    [post(view, { workspaceId: "ws_selected" }), 303, "text/html", 200],
    [request(view), 303, "text/html", 303],
    [request(view), 401, "text/html", 401],
    [request(view), 503, "text/html", 503],
    [request(root + "/subscription?workspaceId=ws_selected"), 200, "text/html", 200],
  ] as const) {
    const f = fixture();
    f.rpc.fetchWorkspaceDashboard = async () => new Response(status === 303 ? null : "fixture", { status, headers: {
      "content-type": contentType,
      "server-timing": existing,
      ...(status === 303 ? { location: "https://console.example.test/original-view" } : {}),
    } });
    const response = await fetch(value, f.env);
    expect(response.status).toBe(expected);
    expect(response.headers.get("server-timing")).toBe(existing);
  }
  const anonymous = fixture();
  anonymous.rpc.authenticateSharedAuth = async () => ({ kind: "unauthenticated" });
  const denied = await fetch(request(view), anonymous.env);
  expect(denied.status).toBe(401);
  expect(denied.headers.get("server-timing")).toBeNull();
  expect(anonymous.seen.dashboard).toHaveLength(0);
});

test("exact staging billing base views generate a private auth trace, never forwarding a browser trace", async () => {
  const f = fixture();
  for (let i = 0; i < 2; i++) {
    expect((await fetch(request(), f.env)).status).toBe(200);
  }
  const traces = f.seen.auth.map((value) => value.headers.get("x-takosumi-internal-billing-trace"));
  expect(traces).toHaveLength(2);
  for (const trace of traces) expect(trace).toMatch(/^brpc_[0-9a-f]{32}$/u);
  expect(traces[0]).not.toBe(traces[1]);
  expect(f.seen.dashboard[0]!.request.headers.has("x-takosumi-internal-billing-trace")).toBe(false);
  expect((await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), f.env)).status).toBe(200);
  expect(f.seen.auth[2]!.headers.get("x-takosumi-internal-billing-trace")).toMatch(/^brpc_[0-9a-f]{32}$/u);
  expect(f.seen.dashboard[2]!.request.headers.has("x-takosumi-internal-billing-trace")).toBe(false);

  const forged = request(undefined, { headers: { "x-takosumi-internal-billing-trace": traces[0]! } });
  expect((await fetch(forged, f.env)).status).toBe(401);
  expect(f.seen.auth).toHaveLength(3);
});

test("base POST forwards only an exact selected Workspace view request with its original Cookie", async () => {
  const f = fixture();
  for (const [body, contentType] of [
    [JSON.stringify({ workspaceId: "ws_selected" }), "application/json"],
    ["workspaceId=ws_selected", "application/x-www-form-urlencoded"],
  ] as const) {
    const value = post(root + "?workspaceId=ws_selected", body, {
      "content-type": contentType, "sec-fetch-site": "same-origin",
    });
    const result = await fetch(value, f.env);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    const forwarded = f.seen.dashboard.at(-1)!;
    expect(forwarded.request.url).toBe(value.url);
    expect(forwarded.request.method).toBe("POST");
    expect(forwarded.request.headers.get("cookie")).toBe(cookie);
    expect(forwarded.request.headers.get("origin")).toBe(origin);
    expect(await forwarded.request.text()).toBe(body);
    expect(forwarded.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  }
  expect(f.seen.auth).toHaveLength(2);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("only the base billing view relays locale and preserves the old receiver's selectors", async () => {
  const f = fixture();
  const dashboard = f.rpc.fetchWorkspaceDashboard;
  f.rpc.fetchWorkspaceDashboard = async function (value, session) {
    const allowed = value.method === "GET" ? ["workspaceId", "format"] : ["workspaceId"];
    if ([...new URL(value.url).searchParams.keys()].some((key) => !allowed.includes(key))) {
      return Response.json({ error: "invalid_billing_request" }, { status: 400 });
    }
    return dashboard.call(this, value, session);
  };
  const browserLanguage = "ja-JP,ja;q=0.9,en;q=0.7";
  const headers = { "accept-language": browserLanguage };
  const query = "?workspaceId=%77s_selected";
  const form = "workspaceId=ws%5Fselected";
  for (const [value, forwardedQuery, language] of [
    [request(root + query + "&lang=ja", { headers }), query, "ja"],
    [request(root + query + "&l%61ng=en&format=j%73on", { headers }), query + "&format=j%73on", "en"],
    [post(root + query + "&lang=ja", form, { ...headers, "content-type": "application/x-www-form-urlencoded" }), query, "ja"],
    [request(root + query, { headers }), query, browserLanguage],
  ] as const) {
    expect((await fetch(value, f.env)).status).toBe(200);
    const forwarded = f.seen.dashboard.at(-1)!;
    expect(forwarded.request.url).toBe(origin + root + forwardedQuery);
    expect(forwarded.request.headers.get("accept-language")).toBe(language);
    expect(forwarded.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
    expect(f.seen.auth.at(-1)!.url).toBe(value.url);
    expect(f.seen.auth.at(-1)!.headers.get("accept-language")).toBeNull();
  }
  expect(await f.seen.dashboard[2]!.request.text()).toBe(form);
  expect((await fetch(request(root + "/subscription" + query, { headers }), f.env)).status).toBe(200);
  expect(f.seen.dashboard.at(-1)!.request.headers.get("accept-language")).toBeNull();
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("billing rejects invalid or duplicate locale and locale on financial leaves or JSON POST before authentication", async () => {
  const f = fixture();
  const query = "?workspaceId=ws_selected";
  const formHeaders = { "content-type": "application/x-www-form-urlencoded" };
  for (const value of [
    request(root + query + "&lang="),
    request(root + query + "&lang=fr"),
    request(root + query + "&lang=en&lang=en"),
    request(root + "/top-up" + query + "&lang=ja"),
    post(root + "/subscription" + query + "&lang=ja"),
    post(root + query + "&lang=en", { workspaceId: "ws_selected" }),
    post(root + query + "&lang=ja&lang=en", "workspaceId=ws_selected", formHeaders),
    post(root + query + "&lang=ja", "workspaceId=ws_selected&lang=ja", formHeaders),
  ]) {
    expect((await fetch(value, f.env)).status).toBe(400);
  }
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("base POST rejects absent, mismatched or extra Workspace selectors before authentication", async () => {
  const f = fixture();
  const invalid = [
    post(root, { workspaceId: "ws_selected" }),
    post(root + "?workspaceId=ws_selected", { workspaceId: "ws_other" }),
    post(root + "?workspaceId=ws_selected&workspaceId=ws_selected", { workspaceId: "ws_selected" }),
    post(root + "?workspaceId=ws_selected&format=json", { workspaceId: "ws_selected" }),
    post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected", operationKey: "forged" }),
    post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected", principal: "forged" }),
    post(root + "?workspaceId=ws_selected", '{"workspaceId":"ws_selected","workspaceId":"ws_selected"}'),
    post(root + "?workspaceId=ws_selected", "workspaceId=ws_selected&workspaceId=ws_selected", {
      "content-type": "application/x-www-form-urlencoded",
    }),
    post(root + "?workspaceId=ws_selected", "workspaceId=ws_selected&consent=forged", {
      "content-type": "application/x-www-form-urlencoded",
    }),
    post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected\n" }),
    post(root + "?workspaceId=ws_selected%0A", { workspaceId: "ws_selected\n" }),
  ];
  for (const value of invalid) {
    expect((await fetch(value, f.env)).status, value.url).toBe(400);
  }
  expect((await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }, {
    origin: "https://evil.example.test",
  }), f.env)).status).toBe(403);
  expect((await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }, {
    authorization: "Bearer forged",
  }), f.env)).status).toBe(401);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("only three published GET views and the four dedicated original-command actions dispatch", async () => {
  const f = fixture();
  const contributions = await fetch(request("/__takosumi/platform/contributions"), f.env);
  expect(contributions.status).toBe(200);
  expect((await contributions.json()).contributions).toEqual(f.route.contributions);
  for (const path of [root, root + "/subscription", root + "/top-up"]) {
    expect((await fetch(request(path + "?workspaceId=ws_selected"), f.env)).status).toBe(200);
  }
  for (const [path, body] of [["/subscription", start], ["/subscription/cancel", cancel], ["/subscription/plan", plan], ["/top-up", topUp]] as const) {
    const value = post(root + path + "?workspaceId=ws_selected", body);
    expect((await fetch(value, f.env)).status).toBe(200);
    expect(value.bodyUsed).toBe(true);
    const auth = f.seen.auth.at(-1)!;
    expect(auth.method).toBe("POST");
    expect(auth.body).toBeNull();
    const forwarded = f.seen.dashboard.at(-1)!.request;
    expect(forwarded.bodyUsed).toBe(false);
    expect(await forwarded.text()).toBe(JSON.stringify(body));
    await expect(forwarded.text()).rejects.toThrow();
  }
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
  // Actual Hosted financial authority, guarded stores and Customer admission
  // are deliberately not synthesized by a successful transport fixture.
});

test("URLencoded exact cash and retained-action consent remain byte-for-byte unmodified", async () => {
  const f = fixture();
  const form = new URLSearchParams({ workspaceId: "ws_selected", operationKey: "topup_next", expectedOperationKey: "topup_original",
    amountUsd: "10.01", checkoutConsent: "interactive-checkout" }).toString();
  const result = await fetch(post(root + "/top-up?workspaceId=ws_selected", form, { "content-type": "application/x-www-form-urlencoded" }), f.env);
  expect(result.status).toBe(200);
  expect(await f.seen.dashboard[0]!.request.text()).toBe(form);
  const next = { ...start, expectedOperationKey: "intent_original_A", reconcileOriginalConsent: "check-original-subscription" };
  expect((await fetch(post(undefined, next), f.env)).status).toBe(200);
  expect(await f.seen.dashboard[1]!.request.json()).toEqual(next);
});

test("invalid public paths, methods and selectors reject before authentication or financial RPC", async () => {
  const f = fixture();
  const invalid: [Request, number][] = [
    ...["config", "transactions", "checkout", "auto-recharge", "portal"].map((path): [Request, number] =>
      [request(root + "/" + path + "?workspaceId=ws_selected"), 404]),
    [request(root + "/summary?workspaceId=ws_selected"), 404],
    [request(root + "?workspaceId=ws_selected&embed=1"), 400],
    [request(root + "/subscription/extra?workspaceId=ws_selected"), 404],
    [request(root + "/?workspaceId=ws_selected"), 404],
    [request(root + "/subscription/cancel?workspaceId=ws_selected"), 405],
    [request(undefined, { method: "HEAD" }), 405],
    [request(undefined, { method: "OPTIONS" }), 405],
    [request(undefined, { method: "DELETE" }), 405],
    [post(root), 400],
    [request(root), 400],
    [request(root + "?workspaceId=ws_selected&workspaceId=ws_other"), 400],
    [request(root + "?workspaceId=ws_selected&workspace%49d=ws_selected"), 400],
    [request(root + "?workspaceId=ws_selected&organizationId=org_chosen"), 400],
    [request(root + "?workspaceId=ws_selected&cursor=opaque"), 400],
    [request(root + "?workspaceId=ws_selected&format=html"), 400],
    [request(root + "?workspaceId=ws_selected&format=json&format=json"), 400],
    [request(root + "?workspaceId="), 400],
    [request(root + "?workspaceId=unsafe%2Fworkspace"), 400],
    [post(root + "/subscription?workspaceId=ws_other"), 400],
    [post(root + "/subscription?workspaceId=ws_selected&format=json"), 400],
    [post(root + "/subscription?workspaceId=ws_selected&workspaceId=ws_selected"), 400],
  ];
  for (const [value, expected] of invalid) {
    const result = await fetch(value, f.env);
    expect(result.status, value.method + " " + value.url).toBe(expected);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
  }
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("duplicate JSON keys, escaped duplicates, unknown fields and invalid action DTOs never reach an RP", async () => {
  const f = fixture();
  const bad = [
    '{"workspaceId":"ws_selected","workspaceId":"ws_other","operationKey":"intent_original","planKey":"prepaid_10","consent":"subscription-checkout"}',
    '{"workspaceId":"ws_selected","workspace\\u0049d":"ws_selected","operationKey":"intent_original","planKey":"prepaid_10","consent":"subscription-checkout"}',
    JSON.stringify(start).replace('"intent_original"', '"intent_original","operationKey":"intent_replacement"'),
    JSON.stringify({ ...start, organizationId: "org_other" }),
    JSON.stringify({ ...start, workspaceRef: "opaque_other" }),
    JSON.stringify({ ...start, principal: "owner" }),
    JSON.stringify({ ...start, sourceEpoch: "current" }),
    JSON.stringify({ ...start, cursor: "backend-cursor" }),
    JSON.stringify({ ...start, workspaceId: "ws/unsafe" }),
    JSON.stringify({ ...start, operationKey: "unsafe key" }),
    JSON.stringify({ ...start, planKey: "unsafe/plan" }),
    JSON.stringify({ workspaceId: "ws_selected", operationKey: "intent_original", planKey: "prepaid_10" }),
    JSON.stringify({ ...start, consent: true }),
    JSON.stringify({ ...start, expectedOperationKey: "original" }),
    JSON.stringify({ ...start, reconcileOriginalConsent: "check-original-subscription" }),
    JSON.stringify({ ...start, expectedOperationKey: "original", reconcileOriginalConsent: "browser-says-terminated" }),
    JSON.stringify({ ...start, nested: { workspaceId: "ws_other" } }),
    '[{"workspaceId":"ws_selected"}]', '{}', 'null', JSON.stringify(start) + ' true',
    JSON.stringify(start).replace('"ws_selected"', '"ws_selected",'),
  ];
  for (const body of bad) expect((await fetch(post(undefined, body), f.env)).status, body).toBe(400);
  for (const body of [
    { ...topUp, amountMinor: "1000" }, { ...topUp, amountMinor: 1.5 }, { ...topUp, amountMinor: 0 },
    { ...topUp, amountMinor: Number.MAX_SAFE_INTEGER + 1 }, { ...topUp, amountUsd: "10" },
  ]) expect((await fetch(post(root + "/top-up", body), f.env)).status).toBe(400);
  for (const body of [{ ...cancel, planKey: "prepaid_10" }, { ...plan, consent: "cancel-subscription" }]) {
    expect((await fetch(post(root + ("planKey" in body && body.consent !== "cancel-subscription" ? "/subscription/plan" : "/subscription/cancel"), body), f.env)).status).toBe(400);
  }
  const form = "workspaceId=ws_selected&operationKey=topup_original&amountUsd=10&checkoutConsent=interactive-checkout";
  for (const suffix of ["&workspaceId=ws_selected", "&workspace%49d=ws_other", "&amountUsd=20", "&organizationId=org_forged"]) {
    expect((await fetch(post(root + "/top-up", form + suffix, { "content-type": "application/x-www-form-urlencoded" }), f.env)).status).toBe(400);
  }
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("Origin, fetch-site and explicit credentials/context cannot authorize billing", async () => {
  const f = fixture();
  for (const headers of [
    { origin: "https://evil.example.test" }, { origin: "" }, { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" }, { authorization: "Bearer forged" }, { "proxy-authorization": "Basic forged" },
    { "x-takosumi-platform-subject": "tsub_attacker" }, { "x-takosumi-account-session": "sess_forged" },
    { "x-takosumi-caller": "trusted-gateway" }, { "x-auth-user-service-key": "forged" },
    { "x-financial-principal": "owner" }, { "x-payer": "owner" }, { "x-source-epoch": "current" },
  ]) {
    expect([401, 403]).toContain((await fetch(post(undefined, start, headers), f.env)).status);
  }
  const noOrigin = post(); noOrigin.headers.delete("origin");
  expect((await fetch(noOrigin, f.env)).status).toBe(403);
  expect((await fetch(request(undefined, { headers: { origin: "https://evil.example.test" } }), f.env)).status).toBe(403);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("4096-byte exact body accepted; oversized chunked or misleading Content-Length bodies are bounded and cancelled", async () => {
  const f = fixture();
  const exact = JSON.stringify(start).padEnd(4096, " ");
  expect((await fetch(post(undefined, exact), f.env)).status).toBe(200);
  expect(await f.seen.dashboard[0]!.request.text()).toBe(exact);
  for (const headers of [{}, { "content-length": "1" }]) {
    const value = post(undefined, exact + " ", headers);
    expect((await fetch(value, f.env)).status).toBe(413);
  }
  let reads = 0; let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { reads++; controller.enqueue(new Uint8Array(2048).fill(32)); },
    cancel() { cancelled = true; },
  });
  expect((await fetch(request(root + "/subscription", { method: "POST", headers: { origin, "content-type": "application/json" }, body: stream }), f.env)).status).toBe(413);
  expect(cancelled).toBe(true);
  expect(reads).toBeLessThanOrEqual(4);
  const declared = post(undefined, start, { "content-length": "4097" });
  expect((await fetch(declared, f.env)).status).toBe(413);
  expect(declared.bodyUsed).toBe(false);
  expect(f.seen.auth).toHaveLength(1);
  expect(f.seen.dashboard).toHaveLength(1);
});

test("never-settling unauthenticated body and underlying cancel are bounded without any RPC", async () => {
  const f = fixture();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull() { return new Promise<void>(() => {}); },
    cancel() { cancelled = true; return new Promise<void>(() => {}); },
  });
  const began = performance.now();
  const result = await fetch(request(root + "/subscription", { method: "POST",
    headers: { origin, "content-type": "application/json" }, body: stream }), f.env);
  expect(result.status).toBe(408);
  expect(performance.now() - began).toBeGreaterThanOrEqual(4_900);
  expect(performance.now() - began).toBeLessThan(6_500);
  expect(cancelled).toBe(true);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
}, 10_000);

test("aborting a pending body cancels its reader before any authentication or financial RPC", async () => {
  const f = fixture();
  const controller = new AbortController();
  let cancelled = false;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const stream = new ReadableStream<Uint8Array>({
    pull() { entered(); return new Promise<void>(() => {}); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }); // Entered means an actual reader, not eager stream prefill.
  const pending = fetch(request(root + "/subscription", { method: "POST", signal: controller.signal,
    headers: { origin, "content-type": "application/json" }, body: stream }), f.env);
  await started;
  controller.abort();
  expect((await pending).status).toBe(400);
  expect(cancelled).toBe(true);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("already-aborted GET and buffered POST never dispatch identity or dashboard RPC", async () => {
  for (const method of ["GET", "POST"]) {
    const f = fixture();
    const controller = new AbortController(); controller.abort();
    const value = method === "GET" ? request(undefined, { signal: controller.signal }) :
      request(root + "/subscription", { method, signal: controller.signal,
        headers: { origin, "content-type": "application/json" }, body: JSON.stringify(start) });
    expect(value.signal.aborted).toBe(true);
    expect((await fetch(value, f.env)).status).toBe(400);
    expect(value.bodyUsed).toBe(false);
    expect(f.seen.auth).toHaveLength(0);
    expect(f.seen.dashboard).toHaveLength(0);
  }
});

test("abort while fully buffered body resolves cannot lose a Promise.race and authorize a request", async () => {
  const f = fixture();
  const controller = new AbortController();
  const value = request(root + "/subscription", { method: "POST", signal: controller.signal,
    headers: { origin, "content-type": "application/json" }, body: JSON.stringify(start) });
  // Direct handler entry starts its real reader before the next microtask;
  // all bytes already exist, so no network wait is needed for the race.
  const pending = handlePlatformBrowserBillingRequest(value, f.env, f.route);
  queueMicrotask(() => controller.abort());
  expect((await pending)?.status).toBe(400);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("GET or completed POST aborted during actual identity await cannot dispatch a dashboard", async () => {
  for (const method of ["GET", "POST"]) {
    const f = fixture();
    const controller = new AbortController();
    let release!: () => void; let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    f.rpc.authenticateSharedAuth = async (value) => {
      f.seen.auth.push(value); entered(); await blocked;
      return { kind: "authenticated", accountId: "tsub_canonical" };
    };
    const value = method === "GET" ? request(undefined, { signal: controller.signal }) :
      request(root + "/subscription", { method, signal: controller.signal,
        headers: { origin, "content-type": "application/json" }, body: JSON.stringify(start) });
    const pending = fetch(value, f.env);
    await started;
    expect(value.bodyUsed).toBe(method === "POST");
    controller.abort(); release();
    expect((await pending).status).toBe(400);
    expect(f.seen.auth).toHaveLength(1);
    expect(f.seen.dashboard).toHaveLength(0);
  }
});

test("missing or foreign binding/method is unavailable without falling back to ordinary extension delivery", async () => {
  for (const change of ["missing", "foreign", "wrong-origin", "missing-route", "handler-auth", "header-auth"] as const) {
    const f = fixture();
    const env: Record<string, unknown> = { ...f.env };
    if (change === "missing") delete (env.HOSTED as Record<string, unknown>).fetchWorkspaceDashboard;
    if (change === "foreign") { env.OTHER = { ...f.rpc }; env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{ ...f.route, handlerKey: "OTHER" }]); }
    if (change === "wrong-origin") env.TAKOSUMI_SHARED_AUTH_ORIGIN = "https://other.staging.example.test";
    if (change === "missing-route") env.TAKOSUMI_PLATFORM_EXTENSIONS = "[]";
    if (change === "handler-auth") env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{ ...f.route, authMode: "handler" }]);
    if (change === "header-auth") env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{ ...f.route, authDelivery: "headers" }]);
    expect((await platformWorker.fetch(request(), env as CloudflareWorkerEnv)).status).toBe(change === "wrong-origin" ? 404 : 503);
    expect(f.seen.auth).toHaveLength(0);
    expect(f.seen.dashboard).toHaveLength(0);
    expect(f.seen.generic).toHaveLength(0);
  }
});

test("actual RP unauthenticated/unavailable/malformed results and missing financial receiver fail closed", async () => {
  for (const identity of [{ kind: "unauthenticated" }, { kind: "unavailable" }, { kind: "authenticated", accountId: "unsafe/account" }, { kind: "authenticated", subject: "tsub_forged" }]) {
    const f = fixture();
    f.rpc.authenticateSharedAuth = async () => identity as SharedAuthIdentity;
    expect((await fetch(request(), f.env)).status).toBe(identity.kind === "unauthenticated" ? 401 : 503);
    expect(f.seen.dashboard).toHaveLength(0);
    expect(f.seen.generic).toHaveLength(0);
  }
  const f = fixture();
  f.rpc.fetchWorkspaceDashboard = async () => new Response("", { status: 503 });
  expect((await fetch(request(), f.env)).status).toBe(503);
  f.rpc.fetchWorkspaceDashboard = async () => { throw new Error("private exception must not escape"); };
  const result = await fetch(post(), f.env);
  expect(result.status).toBe(503);
  expect(await result.text()).not.toContain("private exception");
});

test("request headers, selected URL, binding methods, route and environment stay captured across authentication awaits", async () => {
  const f = fixture();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  f.rpc.authenticateSharedAuth = async (value) => {
    f.seen.auth.push(value); entered(); await waiting;
    return { kind: "authenticated", accountId: "tsub_original" };
  };
  const original = post(root + "/top-up?workspaceId=ws_selected", topUp, { accept: "application/json" });
  const pending = handlePlatformBrowserBillingRequest(original, f.env, f.route);
  await started;
  original.headers.set("cookie", "attacker-cookie"); original.headers.set("origin", "https://evil.example.test");
  original.headers.set("content-type", "text/plain");
  const old = f.rpc.fetchWorkspaceDashboard;
  f.rpc.fetchWorkspaceDashboard = async () => { throw new Error("mutated method used"); };
  f.env.HOSTED = fixture().rpc; f.env.TAKOSUMI_SHARED_AUTH_ORIGIN = "https://evil.example.test";
  Reflect.set(f.route, "handlerKey", "OTHER"); Reflect.set(f.route, "basePath", "/api/v1/other");
  release();
  expect((await pending)?.status).toBe(200);
  expect(f.seen.dashboard).toHaveLength(1);
  const captured = f.seen.dashboard[0]!;
  expect(captured.request.headers.get("cookie")).toBe(cookie);
  expect(captured.request.headers.get("origin")).toBe(origin);
  expect(captured.request.headers.get("content-type")).toBe("application/json");
  expect(captured.request.url).toBe(origin + root + "/top-up?workspaceId=ws_selected");
  expect(await captured.request.json()).toEqual(topUp);
  expect(captured.session).toEqual({ authKind: "session", subject: "tsub_original" });
  expect(old).not.toBe(f.rpc.fetchWorkspaceDashboard);
});

test("concurrent requests never share a cookie, canonical assertion or action body closure", async () => {
  const f = fixture();
  f.rpc.authenticateSharedAuth = async (value) => {
    const which = value.headers.get("cookie");
    await Promise.resolve();
    return { kind: "authenticated", accountId: which === "A" ? "tsub_A" : "tsub_B" };
  };
  const values = [post(root + "/top-up", { ...topUp, workspaceId: "ws_A" }, { cookie: "A" }),
    post(root + "/subscription", { ...start, workspaceId: "ws_B" }, { cookie: "B" })];
  const results = await Promise.all(values.map((value) => fetch(value, f.env)));
  expect(results.map((result) => result.status)).toEqual([200, 200]);
  for (const { request: value, session } of f.seen.dashboard) {
    const which = value.headers.get("cookie");
    expect(session).toEqual({ authKind: "session", subject: "tsub_" + which });
    expect((await value.json()).workspaceId).toBe("ws_" + which);
  }
});

test("profile OFF preserves ordinary configured extension and unrelated/reserved roots remain outside the bridge", async () => {
  const f = fixture();
  expect(await handlePlatformBrowserBillingRequest(post(), { HOSTED: f.rpc }, f.route)).toBeUndefined();
  const off = { HOSTED: { fetch: async (value: Request) => {
    f.seen.generic.push(value); return new Response("existing handler-owned flow");
  } }, TAKOSUMI_PLATFORM_EXTENSIONS: JSON.stringify([{ basePath: root, handlerKey: "HOSTED", authMode: "handler" }]) };
  expect((await platformWorker.fetch(post(), off as CloudflareWorkerEnv)).status).toBe(200);
  expect(f.seen.generic[0]!.headers.get("cookie")).toBeNull(); // Existing handler-owned delivery strips local sessions.
  expect(await f.seen.generic[0]!.json()).toEqual(start);
  for (const path of ["/api/v1/billing-other", "/v1/hosted/workspaces/billing", "/api/v1/account/subscription", "/extensions/other"]) {
    expect(await handlePlatformBrowserBillingRequest(request(path), f.env, f.route)).toBeUndefined();
  }
  expect((await fetch(request("/v1/hosted/workspaces/billing"), f.env)).status).toBe(404);
  expect((await fetch(request("/api/v1/account/shared-workspaces/bootstrap"), f.env)).status).toBe(404);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

const failurePhaseMarker = "takosumi_browser_billing_failure_phase";

async function captureFailurePhase(run: () => Promise<Response>, throwOnLog = false) {
  const original = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    calls.push(args);
    if (throwOnLog) throw new Error("synthetic console failure");
  };
  try {
    return { result: await run(), calls };
  } finally {
    console.error = original;
  }
}

test("billing failure phase is a closed staging-only, error-only console event", async () => {
  const cases = [
    { phase: "preflight", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.fetchWorkspaceDashboard = undefined as unknown as typeof f.rpc.fetchWorkspaceDashboard;
    } },
    { phase: "auth-unavailable", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.authenticateSharedAuth = async () => ({ kind: "unavailable" });
    } },
    { phase: "auth-unavailable", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.authenticateSharedAuth = async () => { throw new Error("sensitive issuer exception"); };
    } },
    { phase: "dispatch-nonresponse", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.fetchWorkspaceDashboard = async () => undefined as unknown as Response;
    } },
    { phase: "dispatch-rejected", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.fetchWorkspaceDashboard = async () => { throw new Error("sensitive receiver exception"); };
    } },
    { phase: "receiver-returned503", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.fetchWorkspaceDashboard = async () => new Response("sensitive receiver body", {
        status: 503, headers: { "x-test-owner-response": "retained" },
      });
    } },
  ];
  for (const { phase, setup } of cases) {
    const f = fixture();
    setup(f);
    const { result, calls } = await captureFailurePhase(() => fetch(request(), f.env));
    expect(result.status, phase).toBe(503);
    expect(result.headers.get("x-takosumi-failure-phase"), phase).toBe(phase);
    expect(result.headers.get("cache-control"), phase).toBe("private, no-store");
    if (phase === "receiver-returned503") {
      expect(result.headers.get("x-test-owner-response")).toBe("retained");
      expect(await result.text()).toBe("sensitive receiver body");
    } else {
      expect(await result.json()).toEqual({ error: "billing_unavailable" });
    }
    expect(calls, phase).toEqual([[failurePhaseMarker, phase, expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
    if (f.seen.auth.length === 1) {
      expect(calls[0]![2]).toBe(f.seen.auth[0]!.headers.get("x-takosumi-internal-billing-trace"));
    }
    expect(JSON.stringify(calls)).not.toContain("sensitive");
    expect(JSON.stringify(calls)).not.toContain("tsub_canonical");
    expect(JSON.stringify(calls)).not.toContain("ws_selected");
  }

  const success = fixture();
  const good = await captureFailurePhase(() => fetch(request(), success.env));
  expect(good.result.status).toBe(200);
  expect(good.result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(good.calls).toEqual([]);

  const forbidden = fixture();
  const blocked = await captureFailurePhase(() => fetch(post(undefined, start, { origin: "null" }), forbidden.env));
  expect(blocked.result.status).toBe(403);
  expect(blocked.result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(blocked.calls).toEqual([]);

  const unauthenticated = fixture();
  unauthenticated.rpc.authenticateSharedAuth = async () => ({ kind: "unauthenticated" });
  const denied = await captureFailurePhase(() => fetch(request(), unauthenticated.env));
  expect(denied.result.status).toBe(401);
  expect(denied.result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(denied.calls).toEqual([]);

  const other = fixture();
  other.env.TAKOSUMI_ENVIRONMENT = "production";
  const nonstaging = await captureFailurePhase(() => fetch(request(), other.env));
  expect(nonstaging.result.status).toBe(503);
  expect(nonstaging.result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(nonstaging.calls).toEqual([]);
});

test("only the selected staging base view 503 owns the failure phase header, never the receiver", async () => {
  for (const [value, status, expected] of [
    [request(), 200, null],
    [request(), 401, null],
    [request(), 403, null],
    [request(root + "/subscription?workspaceId=ws_selected"), 503, null],
    [post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), 503, "receiver-returned503"],
    [request(), 503, "receiver-returned503"],
  ] as const) {
    const f = fixture();
    let dispatched = 0;
    f.rpc.fetchWorkspaceDashboard = async () => {
      dispatched++;
      return new Response("receiver body", { status, headers: {
        "cache-control": "public", "x-takosumi-failure-phase": "spoofed-receiver-value",
      } });
    };
    const result = await fetch(value, f.env);
    expect(result.status).toBe(status);
    expect(result.headers.get("x-takosumi-failure-phase")).toBe(expected);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.text()).toBe("receiver body");
    expect(dispatched).toBe(1);
  }

  const child = fixture();
  child.rpc.authenticateSharedAuth = async () => ({ kind: "unavailable" });
  const childResult = await fetch(request(root + "/subscription?workspaceId=ws_selected"), child.env);
  expect(childResult.status).toBe(503);
  expect(childResult.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(await childResult.json()).toEqual({ error: "billing_unavailable" });

  const action = fixture();
  action.rpc.fetchWorkspaceDashboard = undefined as unknown as typeof action.rpc.fetchWorkspaceDashboard;
  const actionResult = await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), action.env);
  expect(actionResult.status).toBe(503);
  expect(actionResult.headers.get("x-takosumi-failure-phase")).toBe("preflight");
  expect(await actionResult.json()).toEqual({ error: "billing_unavailable" });
});

test("base view timeout remains finite, traced and single-dispatch at 120 seconds", async () => {
  const query = "?workspaceId=ws_selected";
  const browserForm = post(root + query + "&lang=ja", "workspaceId=ws_selected", {
    accept: "text/html", "content-type": "application/x-www-form-urlencoded",
  });
  for (const value of [request(), post(root + query, { workspaceId: "ws_selected" }), browserForm]) {
    const f = fixture();
    let dispatched = 0;
    let release!: (value: Response) => void;
    f.rpc.fetchWorkspaceDashboard = async () => {
      dispatched++;
      return await new Promise<Response>((resolve) => { release = resolve; });
    };
    const original = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      delays.push(delay ?? 0);
      return original(handler, delay === 120_000 || delay === 40_000 ? 0 : delay, ...args);
    }) as typeof setTimeout;
    try {
      const { result, calls } = await captureFailurePhase(() => fetch(value, f.env));
      expect(result.status).toBe(503);
      expect(result.headers.get("x-takosumi-failure-phase")).toBe("dispatch-timeout");
      expect(delays).toContain(120_000);
      expect(delays).not.toContain(40_000);
      expect(calls).toEqual([[failurePhaseMarker, "dispatch-timeout", expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
      expect(calls[0]![2]).toBe(f.seen.auth[0]!.headers.get("x-takosumi-internal-billing-trace"));
      release(new Response("late result"));
      await Promise.resolve();
      expect(dispatched).toBe(1);
      expect(result.status).toBe(503);
      if (value === browserForm) {
        expect(result.headers.get("content-language")).toBe("ja");
        expect(await result.text()).toContain(`href="${root}${query}&amp;lang=ja"`);
      } else {
        expect(await result.json()).toEqual({ error: "billing_unavailable" });
      }
    } finally {
      globalThis.setTimeout = original;
    }
  }
});

test("base view can receive its original navigation after the old 40-second boundary", async () => {
  for (const value of [request(), post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" })]) {
    const f = fixture();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: (value: Response) => void;
    let dispatched = 0;
    f.rpc.fetchWorkspaceDashboard = async () => {
      dispatched++;
      entered();
      return await new Promise<Response>((resolve) => { release = resolve; });
    };
    const original = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    const pending = new Map<ReturnType<typeof setTimeout>, { delay: number; fire: () => void }>();
    globalThis.setTimeout = ((handler: TimerHandler, delay = 0, ...args: unknown[]) => {
      const handle = original(() => {}, 60_000);
      pending.set(handle, { delay, fire: () => { (handler as (...args: unknown[]) => void)(...args); } });
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      pending.delete(handle);
      originalClear(handle);
    }) as typeof clearTimeout;
    try {
      const result = fetch(value, f.env);
      await started;
      // Advance the old product deadline, without waiting or widening a test timeout.
      for (const timer of pending.values()) if (timer.delay <= 40_000) timer.fire();
      release(new Response(null, { status: 303, headers: { location: "https://console.example.test/original-view" } }));
      const response = await result;
      expect(response.status).toBe(value.method === "POST" ? 200 : 303);
      if (value.method === "POST") {
        expect(response.headers.get("location")).toBeNull();
        expect(await response.text()).toContain('href="https://console.example.test/original-view"');
      } else {
        expect(response.headers.get("location")).toBe("https://console.example.test/original-view");
      }
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(dispatched).toBe(1);
      expect(pending.size).toBe(0);
    } finally {
      for (const handle of pending.keys()) originalClear(handle);
      globalThis.setTimeout = original;
      globalThis.clearTimeout = originalClear;
    }
  }
});

test("base POST keeps strict form CSP and exposes one escaped explicit Console GET link", async () => {
  const f = fixture();
  const destination = "https://console.example.test/billing/hosted-continuations/original_view?x=1&y=%22%3C";
  let dispatched = 0;
  f.rpc.fetchWorkspaceDashboard = async () => {
    dispatched++;
    return new Response(null, { status: 303, headers: {
      location: destination, "x-takosumi-failure-phase": "forged", "x-test-owner-response": "retained",
      refresh: "0;url=https://other.example.test", link: '<https://other.example.test>;rel=preload',
    } });
  };
  const result = await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), f.env);
  expect(result.status).toBe(200);
  expect(result.headers.get("location")).toBeNull();
  expect(result.headers.get("refresh")).toBeNull();
  expect(result.headers.get("link")).toBeNull();
  expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  expect(result.headers.get("content-security-policy")).toContain("form-action 'self'");
  expect(result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(result.headers.get("x-test-owner-response")).toBe("retained");
  const html = await result.text();
  expect(html).toContain('href="https://console.example.test/billing/hosted-continuations/original_view?x=1&amp;y=%22%3C"');
  expect(html).toContain("Open billing in Takoserver Console");
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<form");
  expect(dispatched).toBe(1);
  expect(f.seen.auth).toHaveLength(1);
});

test("base POST gives the Console confirmation the same language as the billing view", async () => {
  const query = "?workspaceId=ws_selected";
  const destination = "https://console.example.test/billing/hosted-continuations/original_view";
  const labels = { en: "Open billing in Takoserver Console", ja: "Takoserver Consoleで請求を開く" };
  for (const [languageQuery, browserPreferences, expected] of [
    ["&lang=ja", "en-US,ja;q=0.2", "ja"],
    ["&lang=en", "ja-JP,en;q=0.2", "en"],
    ["", "en-US;q=0.25, JA-jp;q=0.8", "ja"],
    ["", "ja;q=0.5,en;q=0.5", "ja"],
    ["", "ja;q=0, fr;q=1, *;q=1", "en"],
  ] as const) {
    const f = fixture();
    f.rpc.fetchWorkspaceDashboard = async () => new Response(null, {
      status: 303, headers: { location: destination, "content-language": "fr" },
    });
    const result = await fetch(post(root + query + languageQuery, "workspaceId=ws_selected", {
      "content-type": "application/x-www-form-urlencoded",
      "accept-language": browserPreferences,
    }), f.env);

    expect(result.status).toBe(200);
    const html = await result.text();
    expect(html).toContain(`<html lang="${expected}">`);
    expect(result.headers.get("content-language")).toBe(expected);
    expect(html).toContain(`<a href="${destination}" referrerpolicy="no-referrer">${labels[expected]}</a>`);
  }
});

test("an unconfirmed browser view POST offers one GET for the same Workspace and language", async () => {
  const query = "?workspaceId=ws_selected";
  for (const [phase, languageQuery, expected] of [
    ["dispatch-rejected", "&lang=ja", "ja"],
    ["dispatch-nonresponse", "", "en"],
  ] as const) {
    const f = fixture();
    const dispatched: Request[] = [];
    f.rpc.fetchWorkspaceDashboard = async (request) => {
      dispatched.push(request);
      if (phase === "dispatch-rejected") throw new Error("synthetic unavailable dispatch");
      return undefined as unknown as Response;
    };
    const { result, calls } = await captureFailurePhase(() => fetch(post(root + query + languageQuery, "workspaceId=ws_selected", {
      accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      "content-type": "application/x-www-form-urlencoded",
      "accept-language": "en-US,ja;q=0.2",
    }), f.env));

    expect(result.status).toBe(503);
    expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(result.headers.get("content-language")).toBe(expected);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(result.headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(result.headers.get("location")).toBeNull();
    expect(result.headers.get("x-takosumi-failure-phase")).toBe(phase);
    expect(calls).toEqual([[failurePhaseMarker, phase, f.seen.auth[0]!.headers.get("x-takosumi-internal-billing-trace")]]);
    const html = await result.text();
    expect(html).toContain(`<html lang="${expected}">`);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<script");
    expect([...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1])).toEqual([
      `${root}${query}&amp;lang=${expected}`,
    ]);
    expect(dispatched.map((request) => [request.method, new URL(request.url).search])).toEqual([["POST", query]]);
  }
});

test("a lost browser billing GET response gives an explicit GET back to the same Workspace and language", async () => {
  const f = fixture();
  const path = root + "?workspaceId=ws_selected&lang=ja";
  const headers = { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en" };
  const dispatch = f.rpc.fetchWorkspaceDashboard;
  f.rpc.fetchWorkspaceDashboard = async function (incoming, session) {
    await dispatch.call(this, incoming, session);
    if (f.seen.dashboard.length === 1) throw new Error("synthetic lost response");
    return new Response("<h1>請求</h1>", { headers: { "content-type": "text/html; charset=utf-8" } });
  };

  const { result } = await captureFailurePhase(() => fetch(request(path, { headers }), f.env));
  expect(result.status).toBe(503);
  expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(result.headers.get("content-language")).toBe("ja");
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("content-security-policy")).toContain("form-action 'none'");
  expect(result.headers.get("x-takosumi-failure-phase")).toBe("dispatch-rejected");
  const html = await result.text();
  expect(html).not.toContain("<form");
  const links = [...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1]!.replaceAll("&amp;", "&"));
  expect(links).toEqual([path]);
  expect(f.seen.dashboard).toHaveLength(1);

  const retried = await fetch(request(links[0], { headers }), f.env);
  expect(retried.status).toBe(200);
  expect(await retried.text()).toBe("<h1>請求</h1>");
  expect(f.seen.dashboard.map(({ request }) => [request.method, new URL(request.url).search, request.headers.get("accept-language")])).toEqual([
    ["GET", "?workspaceId=ws_selected", "ja"],
    ["GET", "?workspaceId=ws_selected", "ja"],
  ]);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

async function expectBillingSignIn(result: Response, workspace: string, language: string) {
  expect(result.status).toBe(401);
  expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(result.headers.get("content-language")).toBe(language);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  expect(result.headers.get("content-security-policy"))
    .toBe("default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
  for (const header of ["location", "refresh", "link", "set-cookie", "www-authenticate"]) {
    expect(result.headers.has(header)).toBe(false);
  }
  const html = await result.text();
  expect(html).toContain(`<html lang="${language}">`);
  expect(html).toContain(language === "ja" ? "サインイン" : "Sign in");
  expect(html).not.toContain("<form");
  expect(html).not.toContain("<script");
  const destination = `${root}?workspaceId=${encodeURIComponent(workspace)}&lang=${language}&resume=1`;
  expect([...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1])).toEqual([
    `/auth/oidc/login?return=${encodeURIComponent(destination)}`,
  ]);
}

test("an anonymous billing GET offers only a local sign-in link returning to its Workspace", async () => {
  const f = fixture();
  f.rpc.authenticateSharedAuth = async incoming => {
    f.seen.auth.push(incoming);
    expect(incoming.headers.has("cookie")).toBe(false);
    return { kind: "unauthenticated" };
  };
  f.rpc.fetchSharedAuth = async () => { throw new Error("billing must not initiate login"); };
  const response = await fetch(new Request(origin + root + "?workspaceId=ws%3Aview&lang=ja", {
    headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en" },
  }), f.env);
  await expectBillingSignIn(response, "ws:view", "ja");
  expect(f.seen.auth.map(incoming => incoming.method)).toEqual(["GET"]);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("a billing view form whose session expired offers sign-in without dispatching the form", async () => {
  const f = fixture();
  f.rpc.authenticateSharedAuth = async incoming => {
    f.seen.auth.push(incoming);
    expect(incoming.body).toBeNull();
    return { kind: "unauthenticated" };
  };
  const response = await fetch(post(root + "?workspaceId=ws_selected", "workspaceId=ws_selected", {
    accept: "text/html", "content-type": "application/x-www-form-urlencoded",
    "accept-language": "en-US,ja;q=0.2",
  }), f.env);
  await expectBillingSignIn(response, "ws_selected", "en");
  expect(f.seen.auth.map(incoming => incoming.method)).toEqual(["POST"]);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("a qualified Hosted 401 during billing navigation cancels its body without waiting or replaying", async () => {
  const f = fixture();
  const dispatch = f.rpc.fetchWorkspaceDashboard;
  let cancels = 0;
  f.rpc.fetchWorkspaceDashboard = async function (incoming, session) {
    await dispatch.call(this, incoming, session);
    return new Response(new ReadableStream({
      cancel() { cancels++; return new Promise<never>(() => {}); },
    }), { status: 401, headers: {
      "content-type": "application/json",
      refresh: "0;url=https://other.example.test/",
      link: "<https://other.example.test/>",
      "set-cookie": "synthetic=unused",
      "www-authenticate": "Bearer",
    } });
  };
  const response = await fetch(post(root + "?workspaceId=ws_selected&lang=ja", "workspaceId=ws_selected", {
    accept: "text/html", "content-type": "application/x-www-form-urlencoded",
  }), f.env);
  await expectBillingSignIn(response, "ws_selected", "ja");
  expect(cancels).toBe(1);
  expect(f.seen.auth).toHaveLength(1);
  expect(f.seen.dashboard.map(({ request }) => [request.method, new URL(request.url).search])).toEqual([
    ["POST", "?workspaceId=ws_selected"],
  ]);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

const billingReturnNavigation = {
  accept: "text/html,application/xhtml+xml,*/*;q=0.8",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
  "sec-fetch-site": "cross-site",
};

test("the cross-site OIDC billing return opens only a data-free landing before a same-origin GET", async () => {
  const f = fixture();
  const billing = root + "?workspaceId=ws%3Aselected&lang=ja";
  const landing = await fetch(request(billing + "&resume=1", { headers: billingReturnNavigation }), f.env);
  expect(landing.status).toBe(200);
  expect(landing.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(landing.headers.get("content-language")).toBe("ja");
  expect(landing.headers.get("cache-control")).toBe("private, no-store");
  expect(landing.headers.get("referrer-policy")).toBe("no-referrer");
  expect(landing.headers.get("content-security-policy")).toContain("form-action 'none'");
  for (const header of ["location", "set-cookie", "server-timing"]) expect(landing.headers.has(header)).toBe(false);
  const html = await landing.text();
  for (const value of ["<form", "<script", cookie, "tsub_canonical", "synthetic private dashboard"]) {
    expect(html).not.toContain(value);
  }
  expect(f.seen).toEqual({ auth: [], dashboard: [], selected: 0, generic: [] });
  const links = [...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1]!.replaceAll("&amp;", "&"));
  expect(links).toEqual([billing]);

  const view = await fetch(request(links[0], {
    headers: { ...billingReturnNavigation, "sec-fetch-site": "same-origin" },
  }), f.env);
  expect(view.status).toBe(200);
  expect(await view.text()).toBe("synthetic private dashboard");
  expect(f.seen.auth.map(incoming => incoming.method)).toEqual(["GET"]);
  expect(f.seen.dashboard.map(({ request }) => [request.method, new URL(request.url).search])).toEqual([
    ["GET", "?workspaceId=ws%3Aselected"],
  ]);
  expect(f.seen.generic).toHaveLength(0);
});

test("billing resume is restricted to a validated top-level HTML GET", async () => {
  const billing = root + "?workspaceId=ws_selected&lang=en";
  const landing = billing + "&resume=1";
  const crossSite = billingReturnNavigation;
  for (const [value, status] of [
    [request(billing, { headers: crossSite }), 403],
    [request(landing + "&resume=1", { headers: crossSite }), 403],
    [request(landing + "&format=json", { headers: crossSite }), 403],
    [request(landing + "&workspaceId=other", { headers: crossSite }), 403],
    [request(landing.replace("lang=en", "lang=fr"), { headers: crossSite }), 403],
    [request(landing.replace("&lang=en", ""), { headers: crossSite }), 403],
    [request(landing.replace("ws_selected", "ws%2Fother"), { headers: crossSite }), 403],
    [request(landing, { headers: { ...crossSite, accept: "application/json" } }), 403],
    [request(landing, { headers: { ...crossSite, "sec-fetch-mode": "cors" } }), 403],
    [request(landing, { headers: { ...crossSite, "sec-fetch-dest": "iframe" } }), 403],
    [request(landing, { headers: { ...crossSite, origin: "https://foreign.example.test" } }), 403],
    [request(landing, { headers: { ...crossSite, authorization: "Bearer synthetic" } }), 401],
    [request(landing, { method: "HEAD", headers: crossSite }), 405],
    [request(landing.replace(root, root + "/subscription"), { headers: crossSite }), 403],
    [post(landing, "workspaceId=ws_selected", {
      ...crossSite, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded",
    }), 400],
  ] as const) {
    const f = fixture();
    expect((await fetch(value, f.env)).status).toBe(status);
    expect(f.seen).toEqual({ auth: [], dashboard: [], selected: 0, generic: [] });
  }
});

test("billing sign-in recovery leaves API, financial and non-browser refusals intact", async () => {
  const view = root + "?workspaceId=ws_selected";
  for (const [value, status, code, dashboard] of [
    [request(view), 401, "unauthenticated", true],
    [request(view + "&format=json", { headers: { accept: "text/html" } }), 401, "unauthenticated", true],
    [request(root + "/subscription?workspaceId=ws_selected", { headers: { accept: "text/html" } }), 401, "unauthenticated", true],
    [post(view, { workspaceId: "ws_selected" }, { accept: "text/html" }), 401, "unauthenticated", true],
    [request(view, { headers: { accept: "text/html", authorization: "Bearer synthetic" } }), 401, "unauthenticated", false],
    [request(view, { headers: { accept: "text/html", "sec-fetch-site": "cross-site" } }), 403, "csrf_failed", false],
    [post(view, "workspaceId=other", { accept: "text/html", "content-type": "application/x-www-form-urlencoded" }), 400, "invalid_billing_request", false],
  ] as const) {
    const f = fixture();
    const dispatch = f.rpc.fetchWorkspaceDashboard;
    f.rpc.fetchWorkspaceDashboard = async function (incoming, session) {
      await dispatch.call(this, incoming, session);
      return Response.json({ error: "unauthenticated" }, { status: 401 });
    };
    const response = await fetch(value, f.env);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: code });
    expect(f.seen.dashboard).toHaveLength(dashboard ? 1 : 0);
    expect(f.seen.generic).toHaveLength(0);
  }
});

test("browser billing recovery leaves API requests, financial forms and known Hosted responses intact", async () => {
  const query = "?workspaceId=ws_selected";
  const form = "workspaceId=ws_selected";
  const browserHeaders = { accept: "text/html", "content-type": "application/x-www-form-urlencoded" };
  for (const value of [
    request(root + query),
    request(root + query + "&format=json", { headers: { accept: "text/html" } }),
    request(root + "/subscription" + query, { headers: { accept: "text/html" } }),
    post(root + query, { workspaceId: "ws_selected" }, { accept: "text/html" }),
    post(root + query, form, { ...browserHeaders, accept: "application/json" }),
    post(root + "/subscription" + query, new URLSearchParams(start).toString(), browserHeaders),
  ]) {
    const f = fixture();
    f.rpc.fetchWorkspaceDashboard = async () => { throw new Error("synthetic unavailable dispatch"); };
    const { result } = await captureFailurePhase(() => fetch(value, f.env));
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: "billing_unavailable" });
  }

  const beforeDispatch = fixture();
  beforeDispatch.rpc.authenticateSharedAuth = async () => ({ kind: "unavailable" });
  const denied = await captureFailurePhase(() => fetch(post(root + query, form, browserHeaders), beforeDispatch.env));
  expect(denied.result.headers.get("x-takosumi-failure-phase")).toBe("auth-unavailable");
  expect(await denied.result.json()).toEqual({ error: "billing_unavailable" });
  expect(beforeDispatch.seen.dashboard).toHaveLength(0);

  const known = fixture();
  const selector = { error: "billing_capture_unknown", continuationRef: "view_original" };
  known.rpc.fetchWorkspaceDashboard = async () => Response.json(selector, { status: 503 });
  const { result } = await captureFailurePhase(() => fetch(post(root + query + "&lang=ja", form, browserHeaders), known.env));
  expect(result.status).toBe(503);
  expect(result.headers.get("x-takosumi-failure-phase")).toBe("receiver-returned503");
  expect(await result.json()).toEqual(selector);
});

test("base POST refuses malformed or non-HTTPS receiver navigation without exposing it", async () => {
  for (const location of [null, "javascript:alert(1)", "http://console.example.test/view", "//console.example.test/view", "https://user:password@console.example.test/view", "https://console.example.test/view#fragment", "https://console.example.test/a b", "https://console.example.test/" + "x".repeat(4097)]) {
    const f = fixture();
    let dispatched = 0;
    f.rpc.fetchWorkspaceDashboard = async () => {
      dispatched++;
      return new Response(null, { status: 303, headers: location === null ? {} : { location } });
    };
    const { result, calls } = await captureFailurePhase(() => fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), f.env));
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: "billing_unavailable" });
    expect(result.headers.get("location")).toBeNull();
    expect(result.headers.get("x-takosumi-failure-phase")).toBe("dispatch-invalid-redirect");
    expect(calls).toEqual([[failurePhaseMarker, "dispatch-invalid-redirect", expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
    expect(dispatched).toBe(1);
  }
});

test("base POST cancels an unused RPC redirect stream without waiting or forwarding it", async () => {
  const f = fixture();
  let cancelled = 0;
  f.rpc.fetchWorkspaceDashboard = async () => new Response(new ReadableStream({
    cancel() { cancelled++; return new Promise<void>(() => {}); },
  }), { status: 303, headers: { location: "https://console.example.test/original-view" } });
  const result = await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), f.env);
  expect(result.status).toBe(200);
  expect(await result.text()).toContain('href="https://console.example.test/original-view"');
  expect(cancelled).toBe(1);
});

test("base GET and financial POST retain the receiver's original redirect", async () => {
  for (const value of [request(), post(root + "/subscription", start)]) {
    const f = fixture();
    f.rpc.fetchWorkspaceDashboard = async () => new Response(null, { status: 303, headers: { location: "https://console.example.test/original-view" } });
    const result = await fetch(value, f.env);
    expect(result.status).toBe(303);
    expect(result.headers.get("location")).toBe("https://console.example.test/original-view");
    expect(result.body).toBeNull();
  }
});

test("financial leaves retain their 40-second deadline and never retry", async () => {
  for (const value of [
    request(root + "/subscription?workspaceId=ws_selected"),
    request(root + "/top-up?workspaceId=ws_selected"),
    post(root + "/subscription", start), post(root + "/subscription/cancel", cancel),
    post(root + "/subscription/plan", plan), post(root + "/top-up", topUp),
  ]) {
    const f = fixture();
    let dispatched = 0;
    f.rpc.fetchWorkspaceDashboard = async () => { dispatched++; return await new Promise<Response>(() => {}); };
    const original = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      delays.push(delay ?? 0);
      return original(handler, delay === 40_000 ? 0 : delay, ...args);
    }) as typeof setTimeout;
    try {
      const { result, calls } = await captureFailurePhase(() => fetch(value, f.env));
      expect(result.status).toBe(503);
      expect(result.headers.get("x-takosumi-failure-phase")).toBeNull();
      expect(calls).toEqual([[failurePhaseMarker, "dispatch-timeout"]]);
      expect(delays).toContain(40_000);
      expect(delays).not.toContain(120_000);
      expect(dispatched).toBe(1);
    } finally {
      globalThis.setTimeout = original;
    }
  }
});

test("billing auth deadline returns a private unavailable response and ignores a late Hosted success", async () => {
  const f = fixture();
  let releaseAuth!: (identity: SharedAuthIdentity) => void;
  let enteredAuth!: () => void;
  const authStarted = new Promise<void>((resolve) => { enteredAuth = resolve; });
  const delayedAuth = new Promise<SharedAuthIdentity>((resolve) => { releaseAuth = resolve; });
  f.rpc.authenticateSharedAuth = async (value) => {
    f.seen.auth.push(value);
    enteredAuth();
    return await delayedAuth;
  };

  const original = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    delays.push(delay ?? 0);
    return original(handler, delay === 5_000 ? 0 : delay, ...args);
  }) as typeof setTimeout;
  let result: Response;
  let calls: unknown[][];
  try {
    const captured = await captureFailurePhase(async () => {
      const pending = fetch(request(), f.env);
      await authStarted;
      return await pending;
    });
    result = captured.result;
    calls = captured.calls;
  } finally {
    globalThis.setTimeout = original;
  }

  expect(delays).toContain(5_000);
  expect(result.status).toBe(503);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("x-takosumi-failure-phase")).toBe("auth-unavailable");
  expect(await result.json()).toEqual({ error: "billing_unavailable" });
  expect(calls).toEqual([[failurePhaseMarker, "auth-unavailable", expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
  expect(calls[0]![2]).toBe(f.seen.auth[0]!.headers.get("x-takosumi-internal-billing-trace"));
  expect(f.seen.auth).toHaveLength(1);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);

  releaseAuth({ kind: "authenticated", accountId: "tsub_late_success" });
  await new Promise<void>((resolve) => original(resolve, 0));
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("billing phase logger failure cannot alter a preflight 503 or its closed phase header", async () => {
  const f = fixture();
  f.rpc.fetchWorkspaceDashboard = undefined as unknown as typeof f.rpc.fetchWorkspaceDashboard;
  const { result, calls } = await captureFailurePhase(() => fetch(request(), f.env), true);
  expect(calls).toEqual([[failurePhaseMarker, "preflight", expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
  expect(result.status).toBe(503);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("x-takosumi-failure-phase")).toBe("preflight");
  expect(await result.json()).toEqual({ error: "billing_unavailable" });
});

test("Next checkout uses a dedicated opted-in Workspace route and the existing private RP session", async () => {
  const f = fixture();
  const next = "/api/v1/billing/account";
  const selected = "?workspaceId=ws_selected";
  const value = request(next + selected);
  expect((await fetch(value, f.env)).status).toBe(503);
  expect(f.seen.dashboard).toHaveLength(0);
  const contribution = {
    id: "hosted-workspace-billing", slot: "workspace.billing", href: next,
    label: "使用量と課金", labels: { en: "Usage and billing", ja: "使用量と課金" }, presentation: "link",
  } as const;
  f.env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{
    ...f.route,
    contributions: [contribution],
  }]);
  expect((await fetch(request(root + selected), f.env)).status).toBe(404);
  expect((await fetch(post(root + "/top-up", topUp), f.env)).status).toBe(404);
  expect(f.seen.dashboard).toHaveLength(0);
  const link = billingContributionHref(contribution, "ws_selected", false, "ja");
  expect(link).toBe(next + selected);
  expect((await fetch(request(link + "&lang=ja"), f.env)).status).toBe(400);
  const get = await fetch(request(link), f.env);
  expect((await fetch(request(link + "&orderId=order-1"), f.env)).status).toBe(200);
  expect(get.status).toBe(200);
  expect(f.seen.dashboard[0]!.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  expect(f.seen.dashboard[0]!.request.headers.get("cookie")).toBe(cookie);
  const send = (suffix: string, fields: Record<string, string>, from = origin) =>
    fetch(request(next + suffix + selected, { method: "POST", headers: {
      origin: from, "content-type": "application/x-www-form-urlencoded",
    }, body: new URLSearchParams(fields).toString() }), f.env);
  const quote = { maximumUsd: "10", paymentMethodId: "method-1", runtime: "1", key: "quote-next-0000001" };
  expect((await send("/quote", quote)).status).toBe(200);
  const quoted = f.seen.dashboard.filter(({ request }) =>
    request.method === "POST" && new URL(request.url).pathname === next + "/quote");
  expect(quoted).toHaveLength(1);
  expect(await quoted[0]!.request.text()).toBe(new URLSearchParams(quote).toString());
  const yen = { key: "yen-quote-00000001", paymentMethodId: "method-1", maximumYen: "200", management: "1" };
  expect((await send("/quote", yen)).status).toBe(200);
  expect(await f.seen.dashboard.at(-1)!.request.text()).toBe(new URLSearchParams(yen).toString());
  const exact = next + selected + "&runnerPlanId=plan-42";
  expect((await fetch(request(exact), f.env)).status).toBe(200);
  for (const suffix of ["&orderId=foo","&runnerPlanId=plan-42","&other=x"]) {
    expect((await fetch(request(exact + suffix), f.env)).status).toBe(400);
  }
  const review = "sha256:" + "a".repeat(64);
  expect((await send("/runner-approve", { review })).status).toBe(200);
  expect(await f.seen.dashboard.at(-1)!.request.text()).toBe(new URLSearchParams({ review }).toString());
  const count = f.seen.dashboard.length;
  expect((await send("/runner-approve", { review, amount: "1" })).status).toBe(400);
  expect((await send("/runner-approve", { review: "bad" })).status).toBe(400);
  expect((await send("/runner-approve", { review }, "https://other.example")).status).toBe(403);
  for (const maximumYen of ["0", "1.2", "1e3", "-1", " 2", "", "10000000000"]) {
    expect((await send("/quote", { ...yen, maximumYen })).status).toBe(400);
  }
  expect((await send("/quote", { ...quote, maximumYen: "200" })).status).toBe(400);
  expect((await send("/quote", { ...yen, maximumUsd: "" })).status).toBe(400);
  expect(f.seen.dashboard).toHaveLength(count);
  expect((await send("/quote", { ...quote, organization: "other" })).status).toBe(400);
  expect((await send("/approve", { order: "{}" }, "https://other.example")).status).toBe(403);
  expect((await send("/cancel", { service: "management", key: "cancel-next-0000001" })).status).toBe(200);
  expect((await fetch(request(next + selected + "&workspaceId=other"), f.env)).status).toBe(400);
  expect((await fetch(request(next + "/unknown" + selected), f.env)).status).toBe(404);
  expect(f.seen.generic).toHaveLength(0);
  f.rpc.fetchWorkspaceDashboard = async () => new Response(null, { status: 303, headers: { location: next + selected + "&orderId=order-1" } });
  expect((await send("/approve", { order: "{}" })).status).toBe(303);
  expect((await send("/runner-approve", {review})).status).toBe(503);
  f.rpc.fetchWorkspaceDashboard = async () => new Response(null, { status:303, headers:{ location:exact } });
  expect((await send("/runner-approve", {review})).status).toBe(303);
  expect((await send("/approve", {order:"{}"})).status).toBe(503);
  for (const location of ["https://other.example/", next + "?workspaceId=other", next + selected + "&unknown=x"]) {
    f.rpc.fetchWorkspaceDashboard = async () => new Response(null, { status: 303, headers: { location } });
    expect((await send("/approve", { order: "{}" })).status).toBe(503);
  }
});

test("quote input mistakes return to the selected Workspace without forwarding private fields or retrying", async () => {
  const f = fixture();
  const next = root + "/account";
  const route = { ...f.route, contributions: [{ ...f.route.contributions![0]!, href: next }] };
  let calls = 0;
  f.rpc.fetchWorkspaceDashboard = async () => {
    calls++;
    return Response.json({ error: "private_reason" }, { status: 400, headers: { refresh: "0", location: "/unsafe" } });
  };
  const send = async (suffix: string, accept: string, language: string) => {
    const result = await handlePlatformBrowserBillingRequest(post(next + "/quote?workspaceId=ws%3Aselected",
      "key=quote-private-000001&paymentMethodId=private_method&maximumUsd=2.00" + suffix, {
        "content-type": "application/x-www-form-urlencoded", accept, "accept-language": language,
      }), f.env, route);
    if (!result) throw new Error("Missing quote response");
    expect(result.status).toBe(400);
    return result;
  };
  for (const language of ["ja", "en"]) {
    for (const suffix of ["", "&runtime=1"]) {
      const before = calls;
      const page = await send(suffix, "text/html", language);
      expect(calls).toBe(before + Number(!!suffix));
      expect(page.headers.get("content-language")).toBe(language);
      expect(page.headers.get("cache-control")).toContain("no-store");
      expect(page.headers.has("refresh") || page.headers.has("location")).toBe(false);
      const html = await page.text();
      expect(html).toContain(language === "ja" ? (suffix ? "月間上限" : "1つ以上") : (suffix ? "monthly limit" : "at least one"));
      expect(html).toContain('href="/api/v1/billing/account?workspaceId=ws%3Aselected"');
      expect(html).not.toMatch(/private|<form|<script|2\.00|unsafe/);
    }
  }
  expect(await (await send("", "application/json", "en")).json()).toEqual({ error: "invalid_billing_request" });
  expect(await (await send("&runtime=1", "application/json", "en")).json()).toEqual({ error: "private_reason" });
  expect(await (await send("&organization=other", "text/html", "ja")).json()).toEqual({ error: "invalid_billing_request" });
  expect(calls).toBe(3);
});

test("Next Account form failures offer a GET only and never repeat a mutation", async () => {
  const f = fixture();
  const next = root + "/account";
  const route = { ...f.route, contributions: [{ ...f.route.contributions![0]!, href: next }] };
  let calls = 0;
  for (const status of [401, 403, 409, 503, 0]) {
    f.rpc.fetchWorkspaceDashboard = async () => {
      calls++;
      if (!status) throw new Error("private failure");
      return new Response("private message", { status, headers: { refresh: "0", location: "/unsafe" } });
    };
    for (const language of ["ja", "en"]) {
      const before = calls;
      const req = post(next + "/cancel?workspaceId=ws_selected", "service=runtime&key=cancel-next-00000001", {
        "content-type": "application/x-www-form-urlencoded", accept: "text/html", "accept-language": language,
      });
      const result = await handlePlatformBrowserBillingRequest(req, f.env, route);
      if (!result) throw new Error("Missing account failure response");
      expect(result.status).toBe(status || 503);
      expect(calls).toBe(before + 1);
      expect(result.headers.get("content-language")).toBe(language);
      expect(result.headers.get("cache-control")).toContain("no-store");
      expect(result.headers.has("refresh")).toBe(false);
      expect(result.headers.has("location")).toBe(false);
      const html = await result.text();
      expect(html).toContain(language === "ja" ? "再送信する前に" : "before submitting again");
      expect(html).toContain('href="/api/v1/billing/account?workspaceId=ws_selected"');
      expect(html).not.toMatch(/private|cancel-next|<form|<script|\/cancel|\/approve/);
    }
  }
});

test("Next Account GET forwards only normalized browser language while POST and auth remain unchanged", async () => {
  const f = fixture();
  const next = "/api/v1/billing/account";
  const contribution = {
    id: "hosted-workspace-billing", slot: "workspace.billing", href: next,
    label: "Usage and billing", presentation: "link",
  } as const;
  f.env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{
    ...f.route,
    contributions: [contribution],
  }]);

  const cases = [
    { suffix: "&orderId=order-7", headers: { "accept-language": "ja-JP,ja;q=0.9,en;q=0.7" }, forwarded: "ja" },
    { suffix: "", headers: { "accept-language": "ja;q=0.2,en-US;q=0.8" }, forwarded: "en" },
    { suffix: "", headers: { "accept-language": "fr-FR, de;q=0.9" }, forwarded: "en" },
    { suffix: "", headers: {}, forwarded: null },
  ] as const;
  for (const [index, entry] of cases.entries()) {
    const value = request(next + "?workspaceId=ws_selected" + entry.suffix, { headers: entry.headers });
    expect((await fetch(value, f.env)).status).toBe(200);
    const auth = f.seen.auth.at(-1)!;
    const forwarded = f.seen.dashboard.at(-1)!.request;
    expect(auth.url).toBe(value.url);
    expect(auth.headers.has("accept-language")).toBe(false);
    expect(forwarded.headers.get("accept-language")).toBe(entry.forwarded);
    expect(forwarded.url).toBe(value.url);
    expect(f.seen.dashboard[index]!.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  }

  const quote = { key: "quote-next-0000001", paymentMethodId: "method-1", maximumUsd: "10", runtime: "1" };
  const post = request(next + "/quote?workspaceId=ws_selected", {
    method: "POST",
    headers: { origin, "content-type": "application/x-www-form-urlencoded", "accept-language": "ja-JP,ja;q=0.9" },
    body: new URLSearchParams(quote).toString(),
  });
  expect((await fetch(post, f.env)).status).toBe(200);
  expect(f.seen.auth.at(-1)!.headers.has("accept-language")).toBe(false);
  expect(f.seen.dashboard.at(-1)!.request.headers.has("accept-language")).toBe(false);
});

test("Next statements are scoped GETs with a bounded period and payment offset", async () => {
  const f = fixture();
  const account = "/api/v1/billing/account";
  const statement = account + "/statement";
  const work = "?workspaceId=ws_selected";
  const complete = work + "&startMs=1769860800000&after=20";
  expect((await fetch(request(statement + complete), f.env)).status).toBe(503);
  f.env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{
    ...f.route,
    contributions: [{
      id: "hosted-workspace-billing", slot: "workspace.billing", href: account,
      label: "Usage and billing", presentation: "link",
    }],
  }]);
  const value = request(statement + complete, { headers: { "accept-language": "ja-JP" } });
  const response = await fetch(value, f.env);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const forwarded = f.seen.dashboard.at(-1)?.request;
  expect(forwarded?.url).toBe(value.url);
  expect(forwarded?.headers.get("accept-language")).toBe("ja");
  expect(f.seen.dashboard.at(-1)?.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  for (const query of [
    "?startMs=1&after=0", work, work + "&startMs=1", work + "&after=0",
    work + "&startMs=1&after=01", work + "&startMs=+1&after=0",
    work + "&startMs=8640000000000001&after=0",
    work + "&startMs=1&after=9007199254740992",
    complete + "&after=0", complete + "&orderId=order-1",
    complete + "&workspaceId=ws_second", complete + "&lang=en",
  ]) {
    expect((await fetch(request(statement + query), f.env)).status).toBe(400);
  }
  expect((await fetch(request(account + complete), f.env)).status).toBe(400);
  expect((await fetch(request(statement + complete, { method: "POST" }), f.env)).status).toBe(405);
  expect(f.seen.dashboard).toHaveLength(1);
  expect(f.seen.generic).toHaveLength(0);
});


test("an expired Account session returns to a fresh Workspace GET without replaying an order", async () => {
  const f = fixture();
  const next = root + "/account";
  f.env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{
    ...f.route, contributions: [{ ...f.route.contributions![0]!, href: next }],
  }]);
  f.rpc.authenticateSharedAuth = async () => ({ kind: "unauthenticated" });
  const path = next + "?workspaceId=ws%3Aview";
  const expired = await fetch(request(path + "&orderId=prior", {
    headers: { accept: "text/html", "accept-language": "ja" },
  }), f.env);
  expect(expired.status).toBe(401);
  const html = await expired.text();
  const landing = path + "&lang=ja&resume=1";
  expect(html).toContain('href="/auth/oidc/login?return=' + encodeURIComponent(landing) + '"');
  expect(html).not.toContain("prior");
  const back = await fetch(request(landing, { headers: billingReturnNavigation }), f.env);
  expect(back.status).toBe(200);
  expect(await back.text()).toContain('href="' + path + '"');
  expect((await fetch(request(landing + "&orderId=prior", { headers: billingReturnNavigation }), f.env)).status).not.toBe(200);
  expect((await fetch(request(path), f.env)).headers.get("content-type")).toContain("application/json");
  expect(f.seen.dashboard).toHaveLength(0);
});

test("Account authentication outages offer a clean retry and optional sign-in only for HTML reads", async () => {
  const f = portalFixture();
  f.enable();
  f.rpc.authenticateSharedAuth = async () => { throw new Error("private diagnostic"); };
  const path = root + "/account?workspaceId=ws%3Aview";
  for (const locale of ["ja", "en"]) {
    const result = await fetch(request(path + "&orderId=prior", {
      headers: { accept: "text/html", "accept-language": locale },
    }), f.env);
    expect(result.status).toBe(503);
    expect(result.headers.get("location")).toBeNull();
    expect(result.headers.get("cache-control")).toContain("no-store");
    const html = await result.text();
    expect(html).toContain(locale === "ja" ? "ログインし直す" : "Sign in again");
    expect([...html.matchAll(/href="([^"]+)"/gu)].map(match => match[1])).toEqual([
      path, "/auth/oidc/login?return=" + encodeURIComponent(path + "&lang=" + locale + "&resume=1"),
    ]);
    expect(html).not.toMatch(/prior|orderId|private diagnostic|<form|<script|http-equiv/iu);
  }
  const api = await fetch(request(path), f.env);
  expect(api.status).toBe(503);
  expect(api.headers.get("content-type")).toContain("application/json");
  expect(f.seen.dashboard).toHaveLength(0);
});

const portalPath = "/account/payment-method?workspaceId=ws_selected";
const proof = "a".repeat(64);
const beginSetup = "begin=46f7a4ff-6a6b-4e02-bf8a-e665da9347ff." + proof;
const portalPost = (body: string, headers: Record<string, string> = {}) =>
  post(portalPath, body, { "content-type": "application/x-www-form-urlencoded", ...headers });

function portalFixture() {
  const f = fixture();
  const calls: Request[] = [];
  Object.assign(f.env, { TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN: "https://checkout.stripe.com" });
  const enable = () => {
    f.env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{
      ...f.route, contributions: [{ ...f.route.contributions![0], href: root + "/account" }],
    }]);
  };
  const rpc = Object.assign(f.rpc, {
    async fetchNextPaymentMethod(value: Request) {
      expect(this).toBe(f.rpc);
      expect(arguments.length).toBe(1);
      calls.push(value);
      return new Response("portal", { headers: {
        "content-security-policy": "default-src 'none'", "set-cookie": "discard", refresh: "0", "cache-control": "public",
      } });
    },
  });
  return { ...f, calls, enable, rpc };
}

test("payment portal requires the Account link and delegates only the browser request to Hosted", async () => {
  const f = portalFixture();
  expect((await fetch(request(portalPath), f.env)).status).toBe(503);
  f.enable();
  const result = await fetch(request(portalPath, { headers: { "x-extra": "discard", "accept-language": "ja" } }), f.env);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("content-security-policy")).toBe("default-src 'none'");
  expect(result.headers.has("set-cookie")).toBeFalse();
  expect(result.headers.has("refresh")).toBeFalse();
  expect(f.calls).toHaveLength(1);
  expect(Object.fromEntries(f.calls[0]!.headers)).toEqual({ cookie, "accept-language": "ja" });
  for (const suffix of ["&setup=" + proof, "&cancel=1"]) {
    const value = request(portalPath + suffix, { headers: {
      origin: "https://checkout.stripe.com", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document", "accept-language": "en",
    } });
    expect((await fetch(value, f.env)).status).toBe(200);
    expect(f.calls.at(-1)!.url).toBe(value.url);
    expect(Object.fromEntries(f.calls.at(-1)!.headers)).toEqual({ "accept-language": "en" });
  }
  for (const body of [beginSetup, "finish=" + proof, "authenticate=" + proof]) {
    expect((await fetch(portalPost(body, { accept: "application/json" }), f.env)).status).toBe(200);
    expect(await f.calls.at(-1)!.text()).toBe(body);
    expect(f.calls.at(-1)!.headers.get("cookie")).toBe(cookie);
    expect(f.calls.at(-1)!.redirect).toBe("manual");
  }
  expect(f.seen).toEqual({ auth: [], dashboard: [], generic: [], selected: 0 });
});

test("an unavailable payment return keeps its workspace without exposing or replaying setup", async () => {
  const f = portalFixture();
  f.enable();
  for (const suffix of ["&setup=" + proof, "&cancel=1"]) {
    for (const language of ["ja", "en"]) {
      const headers = {
        accept: "text/html,application/xhtml+xml", "accept-language": language,
        "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
      };
      for (const status of [404, 403, 503, 502, 204, 302, 200, 0]) {
        let calls = 0;
        f.rpc.fetchNextPaymentMethod = async (incoming) => {
          calls++;
          expect(incoming.method).toBe("GET");
          expect(Object.fromEntries(incoming.headers)).toEqual({ "accept-language": language });
          if (!status) throw Error("provider problem");
          return new Response(status === 204 || status === 404 ? null : "private diagnostic", {
            status, headers: { location: "https://checkout.stripe.com/", "set-cookie": "private", "content-type": "text/plain" },
          });
        };
        const result = await fetch(request(portalPath + suffix, { headers }), f.env);
        expect(calls).toBe(1);
        expect(result.status).toBe(status >= 400 ? status : 503);
        expect(result.headers.get("cache-control")).toBe("private, no-store");
        expect(result.headers.get("referrer-policy")).toBe("no-referrer");
        expect(result.headers.get("content-security-policy")).toContain("form-action 'none'");
        expect(result.headers.has("set-cookie")).toBe(false);
        expect(result.headers.has("location")).toBe(false);
        const page = await result.text();
        expect(page).toContain('lang="' + language + '"');
        expect(page).toContain('href="/api/v1/billing/account?workspaceId=ws_selected"');
        expect(page).not.toContain(proof);
        expect(page).not.toMatch(/<form|private diagnostic|checkout.stripe.com|provider problem|cancel=1/);
      }
      for (const empty of ["", "  ", "x".repeat(65537)]) {
        f.rpc.fetchNextPaymentMethod = async () => new Response(empty, { headers: { "content-type": "text/html" } });
        const recovery = await fetch(request(portalPath + suffix, { headers }), f.env);
        expect(recovery.status).toBe(503);
        expect(await recovery.text()).toContain('href="/api/v1/billing/account?workspaceId=ws_selected"');
      }
      f.rpc.fetchNextPaymentMethod = async () => new Response("<main>Confirmation</main>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
      const ready = await fetch(request(portalPath + suffix, { headers }), f.env);
      expect(ready.status).toBe(200);
      expect(await ready.text()).toBe("<main>Confirmation</main>");
    }
  }
  f.rpc.fetchNextPaymentMethod = async () => new Response(null, { status: 404 });
  const api = await fetch(request(portalPath + "&cancel=1", { headers: { accept: "application/json" } }), f.env);
  expect(api.status).toBe(404);
  expect(await api.text()).toBe("");
  expect(f.seen).toEqual({ auth: [], dashboard: [], generic: [], selected: 0 });
});

test("payment portal rejects noncanonical queries, authority, foreign writes and malformed or oversized forms before RPC", async () => {
  const f = portalFixture();
  f.enable();
  for (const value of [
    request(portalPath + "&setup=" + proof.toUpperCase()), request(portalPath + "&setup=" + proof + "&cancel=1"),
    request(portalPath + "&workspaceId=ws_selected"), request(portalPath.replace("ws_", "%77s_")),
    request(portalPath, { headers: { "x-organization-id": "org" } }),
    request(portalPath, { headers: { "sec-fetch-site": "cross-site" } }),
    request(portalPath, { method: "DELETE" }), new Request(origin + portalPath),
    portalPost(beginSetup, { origin: "https://elsewhere.example" }), portalPost(beginSetup, { "sec-fetch-site": "none" }),
    portalPost(beginSetup, { "content-encoding": "gzip" }), portalPost(beginSetup, { "content-type": "application/json" }),
    portalPost("authenticate=" + proof), portalPost("finish=" + proof + "&payer=other"), portalPost("finish=" + proof + "\n"),
    portalPost("begin=" + proof), portalPost("x".repeat(129)), portalPost(beginSetup, { "content-length": "129" }),
    post(portalPath + "&cancel=1", beginSetup, { "content-type": "application/x-www-form-urlencoded" }),
  ]) expect((await fetch(value, f.env)).status).toBeGreaterThanOrEqual(400);
  expect(f.calls).toHaveLength(0);
  expect(f.seen).toEqual({ auth: [], dashboard: [], generic: [], selected: 0 });
});

test("payment portal restricts 303s to checkout start or the exact original billing account", async () => {
  const f = portalFixture();
  f.enable();
  const checkout = "https://checkout.stripe.com/c/pay/example#opaque";
  const back = origin + root + "/account?workspaceId=ws_selected";
  for (const [value, location, status, expected] of [
    [portalPost(beginSetup), checkout, 303, 303], [portalPost("finish=" + proof), back, 303, 303],
    [portalPost(beginSetup), checkout, 307, 503], [request(portalPath), checkout, 303, 503],
    [portalPost("finish=" + proof), checkout, 303, 503], [portalPost(beginSetup), back + "&orderId=other", 303, 503],
    [portalPost(beginSetup), "https://checkout.stripe.com.example.test/", 303, 503],
    [portalPost(beginSetup), "https://user@checkout.stripe.com/", 303, 503],
  ] as const) {
    f.rpc.fetchNextPaymentMethod = async () => new Response(null, { status, headers: { location } });
    const result = await fetch(value, f.env);
    expect(result.status).toBe(expected);
    expect(result.headers.get("location")).toBe(expected === 303 ? location : null);
  }
});

test("payment portal returns to Account without replay after expiry or an unconfirmed form", async () => {
  const f = portalFixture();
  f.enable();
  const headers = { accept: "text/html", "accept-language": "en" };
  const missing = await fetch(new Request(origin + portalPath, { headers }), f.env);
  expect(missing.status).toBe(401);
  expect(await missing.text()).toContain("/auth/oidc/login?return=");
  expect(f.calls).toHaveLength(0);
  f.rpc.fetchNextPaymentMethod = async () => new Response(null, { status: 401 });
  expect(await (await fetch(request(portalPath, { headers }), f.env)).text()).toContain("/auth/oidc/login?return=");
  for (const status of [401, 403, 404, 503]) {
    f.rpc.fetchNextPaymentMethod = async () => Response.json({ error: "private" }, { status });
    const result = await fetch(portalPost(beginSetup, headers), f.env);
    const text = await result.text();
    expect(result.status).toBe(status);
    expect(text).toContain('href="/api/v1/billing/account?workspaceId=ws_selected"');
    expect(text).not.toContain("private");
    expect(text).not.toContain("<form");
  }
  f.rpc.fetchNextPaymentMethod = async () => new Response("operator recovery", {
    status: 503, headers: { "content-type": "text/html; charset=utf-8" },
  });
  expect(await (await fetch(portalPost(beginSetup, headers), f.env)).text()).toBe("operator recovery");
});

test("setup needs an exact external HTTPS checkout origin before contacting Hosted", async () => {
  const f = portalFixture();
  f.enable();
  for (const value of [undefined, "", origin, "https://checkout.example/", "http://checkout.example", "https://*.example"]) {
    Object.assign(f.env, { TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN: value });
    expect((await fetch(portalPost(beginSetup), f.env)).status).toBe(503);
  }
  expect(f.calls).toHaveLength(0);
  expect((await fetch(request(root + "/account?workspaceId=ws_selected"), f.env)).status).toBe(200);
});

test("a disabled payment portal keeps the 404 and gives browser users a safe way back", async () => {
  const f = portalFixture();
  f.enable();
  f.rpc.fetchNextPaymentMethod = async () => new Response(null, { status: 404 });
  for (const [language, title] of [["ja", "お支払い方法を登録できません"], ["en", "Payment setup is unavailable"]] as const) {
    const headers = { accept: "text/html", "accept-language": language };
    const result = await fetch(request(portalPath, { headers }), f.env);
    expect(result.status).toBe(404);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(result.headers.get("content-security-policy")).toContain("form-action 'none'");
    const text = await result.text();
    expect(text).toContain(title);
    expect(text).toContain('href="/api/v1/billing/account?workspaceId=ws_selected"');
    expect(text).not.toContain("<form");
    expect(text).not.toContain("checkout.stripe.com");
  }
  const json = await fetch(request(portalPath, { headers: { accept: "application/json" } }), f.env);
  expect(json.status).toBe(404);
  expect(await json.text()).toBe("");
});

test("only direct verified shared-staging Account and payment requests carry the private certificate argument", async () => {
  const staging = "https://app-staging.takosumi.com";
  const fingerprint = "Ab09".repeat(16);
  const tls = { certPresented: "1", certVerified: "SUCCESS", certRevoked: "0", certFingerprintSHA256: fingerprint };
  const account = root + "/account?workspaceId=ws_selected";
  const statement = root + "/account/statement?workspaceId=ws_selected&startMs=1769860800000&after=20";
  async function verify(path: string, cf: object | undefined, expected: boolean, host = staging, worker = false) {
    const f = portalFixture();
    f.env.TAKOSUMI_SHARED_AUTH_ORIGIN = host;
    if (!path.startsWith(root + "?")) f.enable();
    const value = new Request(host + path, { headers: {
      cookie, "cf-cert-fingerprint-sha256": fingerprint, ...(worker ? { "cf-worker": "example.test" } : {}),
    } });
    Object.defineProperty(value, "cf", { value: cf, configurable: true });
    const calls: unknown[][] = [];
    const record = async (...args: unknown[]) => {
      calls.push(args);
      return new Response("ok", { headers: path === hostLogin ? { ...hostHeaders, "set-cookie": issuedCookie } : {} });
    };
    f.rpc.fetchWorkspaceDashboard = record;
    f.rpc.fetchNextPaymentMethod = record;
    const authenticate = f.rpc.authenticateSharedAuth;
    f.rpc.authenticateSharedAuth = async function(input) {
      Object.defineProperty(value, "cf", { value: undefined });
      return authenticate.call(this, input);
    };
    const result = await fetch(value, f.env);
    expect(result.status).toBe(200);
    expect(calls).toHaveLength(1);
    const [forwarded, ...extra] = calls[0]!;
    expect(extra).toEqual([
      ...(path === portalPath ? [] : [{ authKind: "session", subject: "tsub_canonical" }]),
      ...(expected ? [{ clientCertificateSha256: fingerprint.toLowerCase() }] : []),
    ]);
    for (const req of [...f.seen.auth, forwarded as Request]) {
      expect([...req.headers.keys()].filter(name => name !== "x-takosumi-internal-billing-trace")).toEqual(["cookie"]);
      expect(Reflect.get(req, "cf")).toBeUndefined();
    }
    expect(await result.text()).toBe("ok");
    expect(JSON.stringify([...result.headers])).not.toContain(fingerprint.toLowerCase());
  }
  const valid = { tlsClientAuth: tls };
  for (const path of [account, portalPath]) {
    await verify(path, valid, true);
    await verify(path, undefined, false);
    await verify(path, valid, false, origin);
    await verify(path, { ...valid, worker: { upstreamZone: "example.test" } }, false);
    await verify(path, valid, false, staging, true);
    for (const change of [
      { certPresented: "0" }, { certVerified: "FAILED" }, { certRevoked: "1" }, { certRevoked: undefined },
      { certFingerprintSHA256: "g".repeat(64) }, { certFingerprintSHA256: fingerprint.slice(1) },
    ]) await verify(path, { tlsClientAuth: { ...tls, ...change } }, false);
  }
  await verify(statement, valid, true);
  await verify(hostLogin, valid, true);
  await verify(root + "?workspaceId=ws_selected", valid, false);
});

const exportsUrl = root + "/account/exports?workspaceId=ws_selected";
const exportForm = "uid=db_1.a-b&generation=123456789012345";
const downloadHeaders = {
  "content-type": "application/vnd.sqlite3",
  "content-disposition": 'attachment; filename="db_1.a-b.sqlite3"',
  "content-length": "4", "x-content-sha256": "a1".repeat(32),
  "cache-control": "private, no-store", "x-content-type-options": "nosniff",
};
function download(body = exportForm, path = exportsUrl, headers: Record<string, string> = {}) {
  return post(path, body, { "content-type": "application/x-www-form-urlencoded", ...headers });
}

test("SQLite exports use the Account session for HTML pagination and stream the exact attachment", async () => {
  const f = portalFixture();
  expect((await fetch(request(exportsUrl), f.env)).status).toBe(503);
  f.enable();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  f.rpc.fetchWorkspaceDashboard = async (value, session) => {
    f.seen.dashboard.push({ request: value, session });
    if (value.method === "GET") return new Response("<p>Exports</p>", { headers: {
      "content-type": "text/html; charset=utf-8", "content-language": "ja", "set-cookie": "discard",
    } });
    return new Response(new ReadableStream<Uint8Array>({ start(c) { stream = c; } }), {
      headers: { ...downloadHeaders, "set-cookie": "discard", "access-control-allow-origin": "*" },
    });
  };
  const headers = { "accept-language": "ja-JP,en;q=0.6", "x-extra": "not forwarded" };
  for (const suffix of ["", "&after=db_1.a-b"]) {
    const page = await fetch(request(exportsUrl + suffix, { headers }), f.env);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-language")).toBe("ja");
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    expect(page.headers.has("set-cookie")).toBe(false);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(await page.text()).toBe("<p>Exports</p>");
    expect(f.seen.dashboard.at(-1)?.request.url).toBe(origin + exportsUrl + suffix);
  }
  const result = await fetch(download(exportForm, exportsUrl, headers), f.env);
  expect(result.status).toBe(200);
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  for (const [key, value] of Object.entries(downloadHeaders)) expect(result.headers.get(key)).toBe(value);
  expect(result.headers.has("set-cookie")).toBe(false);
  expect(result.headers.has("access-control-allow-origin")).toBe(false);
  stream.enqueue(new Uint8Array([83, 81, 76, 0]));
  stream.close();
  expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([83, 81, 76, 0]));
  expect(await f.seen.dashboard.at(-1)!.request.text()).toBe(exportForm);
  expect(f.seen.dashboard).toHaveLength(3);
  for (const { request: value, session } of f.seen.dashboard) {
    expect(session).toEqual({ authKind: "session", subject: "tsub_canonical" });
    expect(value.headers.get("cookie")).toBe(cookie);
    expect(value.headers.get("accept-language")).toBe("ja");
    expect(value.headers.has("x-extra")).toBe(false);
    expect(value.redirect).toBe("manual");
  }
  expect(f.seen.generic).toHaveLength(0);
});

test("exports reject extra scope, non-browser credentials and invalid form or cursor before dispatch", async () => {
  const f = portalFixture();
  f.enable();
  for (const suffix of ["&after=", "&after=-bad", "&after=" + "x".repeat(129), "&after=a&after=b",
    "&workspaceId=other", "&orderId=other", "&lang=ja", "&format=json", "&origin=https://other.test"]) {
    expect((await fetch(request(exportsUrl + suffix), f.env)).status).toBe(400);
  }
  for (const body of ["uid=db", "generation=1", "uid=.bad&generation=1", exportForm + "&uid=other",
    exportForm + "&generation=1", exportForm + "&workspaceId=ws_other", exportForm + "&role=owner",
    ...["0", "01", "-1", "1.2", "1000000000000000", "1e2"].map(g => "uid=db&generation=" + g)]) {
    expect((await fetch(download(body), f.env)).status).toBe(400);
  }
  expect((await fetch(download(exportForm, exportsUrl + "&after=db"), f.env)).status).toBe(400);
  expect((await fetch(post(exportsUrl), f.env)).status).toBe(415);
  expect((await fetch(request(exportsUrl, { method: "DELETE" }), f.env)).status).toBe(405);
  for (const headers of [{ origin: "https://other.test" }, { "sec-fetch-site": "cross-site" }] as const) {
    expect((await fetch(download(exportForm, exportsUrl, headers), f.env)).status).toBe(403);
  }
  expect((await fetch(request(exportsUrl, { headers: { authorization: "Bearer mobile" } }), f.env)).status).toBe(401);
  expect(f.seen.auth).toHaveLength(0);
  f.rpc.authenticateSharedAuth = async () => ({ kind: "unauthenticated" });
  expect((await fetch(download(), f.env)).status).toBe(401);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("export rejection cancels private bodies and never redirects or forwards a denial payload", async () => {
  const f = portalFixture();
  f.enable();
  async function rejected(input: Request, status: number, patch: Record<string, string>, expected = 503) {
    let cancelled = false;
    f.rpc.fetchWorkspaceDashboard = async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status, headers: { ...downloadHeaders, ...patch } });
    const result = await fetch(input, f.env);
    expect(result.status).toBe(expected);
    expect(cancelled).toBe(true);
    expect(result.headers.has("location")).toBe(false);
    expect(result.headers.has("content-disposition")).toBe(false);
    expect(result.headers.has("x-content-sha256")).toBe(false);
  }
  await rejected(request(exportsUrl), 200, {});
  await rejected(download(), 303, { location: root + "/account?workspaceId=ws_selected" });
  await rejected(download(), 403, {}, 403);
  await rejected(download(), 206, {});
  for (const patch of [
    { "content-type": "text/html" }, { "content-disposition": 'attachment; filename="other.sqlite3"' },
    { "content-length": "0" }, { "content-length": "1.5" }, { "x-content-sha256": "A".repeat(64) },
    { "x-content-sha256": "a".repeat(63) }, { "cache-control": "public" }, { "x-content-type-options": "" },
    { "content-encoding": "gzip" }, { location: "https://other.test/" },
  ] as const) await rejected(download(), 200, patch);
});

test("a late SQLite attachment is cancelled after the single dispatch deadline", async () => {
  const f = portalFixture();
  f.enable();
  const pending = Promise.withResolvers<Response>();
  let dispatched = 0;
  f.rpc.fetchWorkspaceDashboard = () => { dispatched++; return pending.promise; };
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
    original(handler, delay === 40_000 ? 0 : delay, ...args)) as typeof setTimeout;
  try {
    const { result } = await captureFailurePhase(() => fetch(download(), f.env));
    expect(result.status).toBe(503);
    let cancelled = false;
    pending.resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
      headers: downloadHeaders,
    }));
    await Promise.resolve();
    expect(cancelled).toBe(true);
    expect(dispatched).toBe(1);
  } finally {
    globalThis.setTimeout = original;
  }
});

const hostAttempt = "abcd".repeat(12);
const hostLogin = root + "/account/host-login/" + hostAttempt;
const hostCookie = "__Host-tsn-confirm-" + hostAttempt + "=";
const hostProof = "a".repeat(32) + "." + "b".repeat(64);
const hostFlags = "; HttpOnly; SameSite=Strict; Secure";
const issuedCookie = hostCookie + hostProof + "; Path=/; Max-Age=900" + hostFlags;
const clearedCookie = hostCookie + "; Path=/; Max-Age=0" + hostFlags;
const hostForm = "csrf=" + hostProof + "&userCode=ABCD1234&organization=org1&action=approve";
const hostHeaders = { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" };

test("host sign-in keeps the attempt private to the exact path across navigation and sign-in", async () => {
  const f = portalFixture();
  expect((await fetch(request(hostLogin), f.env)).status).toBe(503);
  f.enable();
  const headers = { accept: "text/html", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const landing = await fetch(request(hostLogin, { headers }), f.env);
  expect(landing.status).toBe(200);
  expect(landing.headers.has("set-cookie")).toBe(false);
  expect(landing.headers.get("cache-control")).toContain("no-store");
  const html = await landing.text();
  expect(html).toContain(`href="${hostLogin}">Continue`);
  expect(html).not.toContain("<form");
  expect(f.seen.auth).toHaveLength(0);
  const signIn = await fetch(request("/sign-in?return=" + encodeURIComponent(hostLogin)), f.env);
  expect(signIn.status).toBe(302);
  expect(signIn.headers.get("location")).toBe(origin + "/auth/oidc/login?return=" + encodeURIComponent(hostLogin));
  f.rpc.authenticateSharedAuth = async () => ({ kind: "unauthenticated" });
  for (const value of [new Request(origin + hostLogin), download(hostForm, hostLogin)]) {
    const result = await fetch(value, f.env);
    expect(result.status).toBe(401);
    expect(result.headers.has("location")).toBe(false);
    expect(await result.text()).toContain(`href="/sign-in?return=${encodeURIComponent(hostLogin)}"`);
  }
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("host sign-in forwards the RP and exact form to Hosted without browser grant or Workspace", async () => {
  const f = portalFixture();
  f.enable();
  f.rpc.fetchWorkspaceDashboard = async (value, session) => {
    f.seen.dashboard.push({ request: value, session });
    return new Response("confirmation", { headers: {
      ...hostHeaders, "set-cookie": value.method === "GET" ? issuedCookie : clearedCookie,
      "access-control-allow-origin": "*", "x-extra": "private",
    } });
  };
  const cookies = cookie + "; " + hostCookie + hostProof;
  for (const body of [undefined, hostForm, hostForm.replace("org1", "").replace("approve", "deny")]) {
    const value = body ? download(body, hostLogin, { cookie: cookies, "sec-fetch-site": "same-origin" })
      : request(hostLogin, { headers: { "x-extra": "strip", accept: "text/html" } });
    const result = await fetch(value, f.env);
    expect(result.status).toBe(200);
    expect(await result.text()).toBe("confirmation");
    expect(result.headers.get("set-cookie")).toBe(body ? clearedCookie : issuedCookie);
    expect(result.headers.get("referrer-policy")).toBe("same-origin");
    expect(result.headers.has("access-control-allow-origin")).toBe(false);
    expect(result.headers.has("x-extra")).toBe(false);
    const forwarded = f.seen.dashboard.at(-1)!;
    expect(forwarded.request.url).toBe(origin + hostLogin);
    expect(forwarded.request.headers.get("cookie")).toBe(body ? cookies : cookie);
    expect(forwarded.request.headers.has("x-extra")).toBe(false);
    expect(forwarded.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
    expect(await forwarded.request.text()).toBe(body ?? "");
    expect(f.seen.auth.at(-1)?.body).toBeNull();
  }
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("host sign-in refuses noncanonical paths, authority headers and invalid forms before RP access", async () => {
  const f = portalFixture();
  f.enable();
  for (const value of [
    ...["?workspaceId=ws_leak", "?", "#data", "/", "a"].map(suffix => request(hostLogin + suffix)),
    request(hostLogin.replace(hostAttempt, hostAttempt.toUpperCase())),
    request(hostLogin.replace(hostAttempt, "ws/" + hostAttempt)),
    request(hostLogin, { method: "DELETE" }),
    request(hostLogin, { headers: { authorization: "Bearer synthetic" } }),
    request(hostLogin, { headers: { "x-takosumi-grant": "synthetic" } }),
    request(hostLogin, { headers: { "sec-fetch-site": "cross-site" } }),
    download(hostForm, hostLogin, { origin: "https://foreign.example.test" }),
    download(hostForm, hostLogin, { "sec-fetch-site": "none" }),
    download(hostForm, hostLogin, { "content-encoding": "gzip" }),
    post(hostLogin, { action: "approve" }),
    ...["&grant=true", "&csrf=extra", "&workspaceId=x", "x", "a".repeat(4096)].map(extra => download(hostForm + extra, hostLogin)),
    download(hostForm.replace("organization", "grant"), hostLogin),
  ]) expect((await fetch(value, f.env)).status).toBeGreaterThanOrEqual(400);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("host sign-in blocks redirects, cookie substitution and non-HTML replies", async () => {
  const f = portalFixture();
  f.enable();
  const multiple = new Headers({ ...hostHeaders, "set-cookie": issuedCookie });
  multiple.append("set-cookie", "unexpected=yes");
  for (const headers of [
    hostHeaders, multiple, { ...hostHeaders, "set-cookie": issuedCookie.replace(hostAttempt, "0".repeat(48)) },
    { ...hostHeaders, "set-cookie": issuedCookie.replace("; Secure", "") },
    { ...hostHeaders, "content-type": "application/json" }, { ...hostHeaders, "cache-control": "public" },
    { ...hostHeaders, location: "https://foreign.example.test" },
  ]) {
    f.rpc.fetchWorkspaceDashboard = async () => new Response("private", { headers });
    const result = await fetch(request(hostLogin), f.env);
    expect(result.status).toBe(503);
    expect(result.headers.has("set-cookie")).toBe(false);
    expect(await result.text()).not.toContain("private");
  }
  f.rpc.fetchWorkspaceDashboard = async () => new Response(null, { status: 303, headers: { location: origin } });
  const result = await fetch(download(hostForm, hostLogin), f.env);
  expect(result.status).toBe(503);
  expect(result.headers.has("location")).toBe(false);
  expect(await result.text()).not.toContain("subscriptions");
});

test("host confirmation can refresh only its own proof on a retryable rejection", async () => {
  const f = portalFixture();
  f.enable();
  f.rpc.fetchWorkspaceDashboard = async () => new Response("retry", {
    status: 429, headers: { ...hostHeaders, "set-cookie": issuedCookie, "retry-after": "15" },
  });
  const result = await fetch(download(hostForm, hostLogin), f.env);
  expect(result.status).toBe(429);
  expect(result.headers.get("set-cookie")).toBe(issuedCookie);
  expect(result.headers.get("retry-after")).toBe("15");
  expect(await result.text()).toBe("retry");
  f.rpc.fetchWorkspaceDashboard = async () => new Response("select organization", {
    status: 400, headers: { ...hostHeaders, "set-cookie": issuedCookie },
  });
  const invalid = await fetch(download(hostForm.replace("org1", ""), hostLogin), f.env);
  expect(invalid.status).toBe(400);
  expect(await invalid.text()).toBe("select organization");
});

test("a failed account return keeps its status and offers only a clean Workspace GET", async () => {
  const path = root + "/account?workspaceId=ws_selected";
  for (const status of [403, 409, 503]) {
    const f = portalFixture();
    f.enable();
    let calls = 0;
    f.rpc.fetchWorkspaceDashboard = async () => {
      calls++;
      return Response.json({ error: "account_scope_changed" }, { status, headers: { "set-cookie": "private" } });
    };
    const { result } = await captureFailurePhase(() => fetch(request(path + "&orderId=old_order", {
      headers: { accept: "text/html", "accept-language": "ja" },
    }), f.env));
    expect(result.status).toBe(status);
    expect(result.headers.has("set-cookie")).toBeFalse();
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    const html = await result.text();
    expect(html).toContain('href="' + path + '"');
    expect(html).not.toMatch(/account_scope_changed|old_order|<form|<script|payment-method/);
    expect(calls).toBe(1);
    const api = await captureFailurePhase(() => fetch(request(path, { headers: { accept: "application/json" } }), f.env));
    expect(await api.result.json()).toEqual({ error: "account_scope_changed" });
  }
});

test("Next account GET uses the 40s browser auth deadline and retries only explicit RP unavailable contention", async () => {
  const path = root + "/account?workspaceId=ws_selected";
  const quotePath = root + "/account/quote?workspaceId=ws_selected";
  const quoteBody = new URLSearchParams({
    key: "quote-contention-0001",
    paymentMethodId: "method-1",
    maximumUsd: "10",
    management: "1",
  }).toString();

  // 1. Retries explicit RP { kind: "unavailable" } on GET and succeeds once peer refresh settles.
  {
    const f = portalFixture();
    f.enable();
    let attempts = 0;
    f.rpc.authenticateSharedAuth = async (value) => {
      f.seen.auth.push(value);
      attempts++;
      return attempts < 3
        ? { kind: "unavailable" }
        : { kind: "authenticated", accountId: "tsub_canonical" };
    };
    const original = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      delays.push(delay ?? 0);
      return original(handler, delay === 300 || delay === 900 || delay === 1_800 ? 0 : delay, ...args);
    }) as typeof setTimeout;
    try {
      const res = await fetch(request(path), f.env);
      expect(res.status).toBe(200);
      expect(attempts).toBe(3);
      expect(delays).toContain(40_000);
      expect(delays).toContain(300);
      expect(delays).toContain(900);
      expect(delays).not.toContain(5_000);
      expect(f.seen.dashboard).toHaveLength(1);
    } finally {
      globalThis.setTimeout = original;
    }
  }

  // 2. Never retries unauthenticated, thrown RPC errors, or mutating POST requests.
  for (const mode of ["unauthenticated", "throw", "post"] as const) {
    const f = portalFixture();
    f.enable();
    let attempts = 0;
    f.rpc.authenticateSharedAuth = async (value) => {
      f.seen.auth.push(value);
      attempts++;
      if (mode === "unauthenticated") return { kind: "unauthenticated" };
      if (mode === "throw") throw new Error("synthetic transport error");
      return { kind: "unavailable" };
    };
    const target = mode === "post"
      ? request(quotePath, {
          method: "POST",
          headers: { origin, "content-type": "application/x-www-form-urlencoded" },
          body: quoteBody,
        })
      : request(path);
    const { result } = await captureFailurePhase(() => fetch(target, f.env));
    expect(result.status).toBe(mode === "unauthenticated" ? 401 : 503);
    expect(attempts).toBe(1);
    expect(f.seen.dashboard).toHaveLength(0);
  }

  // 3. Aborts immediately during retry wait when client disconnects.
  {
    const f = portalFixture();
    f.enable();
    const controller = new AbortController();
    let attempts = 0;
    f.rpc.authenticateSharedAuth = async (value) => {
      f.seen.auth.push(value);
      attempts++;
      controller.abort();
      return { kind: "unavailable" };
    };
    const { result } = await captureFailurePhase(() =>
      fetch(new Request(request(path), { signal: controller.signal }), f.env),
    );
    expect(result.status).toBe(400);
    expect(attempts).toBe(1);
  }
});

test("TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN serves thin read-only account handoff without billing HTML proxy or mTLS", async () => {
  const standaloneOrigin = "https://account.takoserver.example";
  const accountUrl = root + "/account?workspaceId=ws_selected";
  const paymentUrl = "/account/payment-method?workspaceId=ws_selected";
  const f = portalFixture();
  f.enable();
  let dashboardCalls = 0;
  let portalCalls = 0;
  f.rpc.fetchWorkspaceDashboard = async () => { dashboardCalls++; return new Response("must not be called"); };
  f.rpc.fetchNextPaymentMethod = async () => { portalCalls++; return new Response("must not be called"); };
  const standaloneEnv = {
    ...f.env,
    TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: standaloneOrigin,
  };

  // GET HTML (ja and en) succeeds without client-cert mTLS or billing RPC calls.
  for (const [lang, expectedTitle] of [
    ["ja,en;q=0.8", "Takoserver アカウントを開く"],
    ["en-US,en;q=0.9", "Manage your Takoserver account"],
  ] as const) {
    for (const path of [accountUrl, paymentUrl, accountUrl + "&runnerPlanId=plan_1"]) {
      const res = await fetch(request(path, {
        headers: { accept: "text/html", "accept-language": lang, "sec-fetch-site": "same-origin" },
      }), standaloneEnv);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("content-security-policy")).toContain("form-action 'none'");
      const html = await res.text();
      expect(html).toContain(expectedTitle);
      expect(html).toContain(`href="${standaloneOrigin}/account"`);
      expect(html).not.toContain("ws_selected");
      expect(html).not.toContain("tsub_canonical");
      expect(html).not.toContain("<form");
    }
  }

  // JSON clients receive a compact structured handoff, including when text/html has q=0.
  for (const accept of ["application/json", "text/html;q=0, application/json"]) {
    const jsonRes = await fetch(request(accountUrl, {
      headers: { accept, "sec-fetch-site": "same-origin" },
    }), standaloneEnv);
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await jsonRes.json()).toEqual({
      kind: "takosumi.account-handoff@v1",
      accountUrl: `${standaloneOrigin}/account`,
    });
  }

  // Non-GET methods on standalone paths return consistent 405 Allow: GET (never advertising POST).
  for (const targetPath of [accountUrl, paymentUrl]) {
    for (const method of ["POST", "DELETE"]) {
      const methodRes = await fetch(request(targetPath, {
        method,
        headers: { origin, "sec-fetch-site": "same-origin" },
      }), standaloneEnv);
      expect(methodRes.status).toBe(405);
      expect(methodRes.headers.get("allow")).toBe("GET");
    }
  }

  // Retired account subpaths fail closed with 404 across GET/POST/DELETE (never advertising POST).
  for (const retiredPath of [
    root + "/account/cancel?workspaceId=ws_selected",
    root + "/account/quote?workspaceId=ws_selected",
    root + "/account/statement?workspaceId=ws_selected",
  ]) {
    for (const method of ["GET", "POST", "DELETE"]) {
      const retiredRes = await fetch(request(retiredPath, {
        method,
        headers: { origin, "sec-fetch-site": "same-origin" },
      }), standaloneEnv);
      expect(retiredRes.status).toBe(404);
      expect(retiredRes.headers.get("allow")).toBeNull();
    }
  }

  // Staging allows *.workers.dev standalone origin; production rejects it fail-closed.
  const workersDevStandalone = "https://standalone-account.example.workers.dev";
  const stagingWdev = await fetch(request(accountUrl, {
    headers: { accept: "application/json", "sec-fetch-site": "same-origin" },
  }), {
    ...standaloneEnv,
    TAKOSUMI_ENVIRONMENT: "staging",
    TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: workersDevStandalone,
  });
  expect(stagingWdev.status).toBe(200);
  const prodWdev = await fetch(request(accountUrl, {
    headers: { accept: "application/json", "sec-fetch-site": "same-origin" },
  }), {
    ...standaloneEnv,
    TAKOSUMI_ENVIRONMENT: "production",
    TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: workersDevStandalone,
  });
  expect(prodWdev.status).toBe(503);

  // Unauthenticated session is refused cleanly.
  f.rpc.authenticateSharedAuth = async () => ({ kind: "unauthenticated" });
  const unauthHtml = await fetch(request(accountUrl, { headers: { accept: "text/html" } }), standaloneEnv);
  expect(unauthHtml.status).toBe(401);
  const unauthJson = await fetch(request(accountUrl, { headers: { accept: "application/json" } }), standaloneEnv);
  expect(unauthJson.status).toBe(401);

  // Malformed, HTTP, loopback, CGNAT, internal, or self-origin standalone targets fail closed with 503.
  for (const bad of ["", "http://account.takoserver.example", "https://localhost", "https://127.0.0.1",
    "https://100.64.0.1", "https://host.home.arpa", "https://intranet",
    `${standaloneOrigin}/path`, `${standaloneOrigin}?q=1`, origin, "not-a-url"]) {
    const failed = await fetch(request(accountUrl, { headers: { accept: "text/html" } }), {
      ...standaloneEnv, TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: bad,
    });
    expect(failed.status).toBe(503);
  }

  expect(dashboardCalls).toBe(0);
  expect(portalCalls).toBe(0);
});

test("paymentMethod preserves no-referrer and 405 Allow from thin Hosted handoff", async () => {
  const f = portalFixture();
  f.enable();
  f.rpc.fetchNextPaymentMethod = async (value) => {
    if (value.method === "POST") {
      return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow: "GET, HEAD" } });
    }
    return new Response("<!doctype html><a href=\"https://account.takoserver.example/account\">Account</a>", {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-language": "en",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  };
  const getRes = await fetch(request("/account/payment-method?workspaceId=ws_selected", {
    headers: { accept: "text/html", "sec-fetch-site": "same-origin" },
  }), f.env);
  expect(getRes.status).toBe(200);
  expect(getRes.headers.get("referrer-policy")).toBe("no-referrer");
  expect(await getRes.text()).toContain("https://account.takoserver.example/account");
});
