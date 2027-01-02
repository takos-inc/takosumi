import { reviewedPaymentSetupUrl } from "takosumi-contract/billing";
import { AUTH_PRODUCTION_PUBLIC_CLIENTS, AUTH_STAGING_PUBLIC_CLIENTS } from "../accounts-cloudflare/src/auth-target.ts";
import { authenticateSharedAuthRequest, type SharedAuthIdentity } from "../../worker/src/shared_auth_rpc.ts";
import { externalOidcConfigured, resolveExternalOidcConfig } from "../../worker/src/external_oidc_rp.ts";
import type { CloudflareWorkerEnv } from "../../worker/src/bindings.ts";
import { readBoundedBody } from "./browser-billing.ts";

export const WEB_BILLING_PATH = "/__takosumi/platform/web-billing";
type Service = "management" | "runtime";
export type WebBillingCommand =
  | { kind: "state" }
  | { kind: "quote"; requestId: string; services: Service[]; maximumMicros: number }
  | { kind: "approve"; orderId: string; review: string }
  | { kind: "cancel"; requestId: string; service: Service; review: string }
  | { kind: "payment"; requestId: string }
  | { kind: "payment-confirm"; requestId: string }
  | { kind: "cap-review"; maximumMicros: number }
  | { kind: "cap-apply"; maximumMicros: number; review: string }
  | { kind: "payment-review"; setupRequestId: string | null }
  | { kind: "payment-apply"; setupRequestId: string | null; review: string }
  | { kind: "resume-options" }
  | { kind: "resume"; review: string; handoff: string };

const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const fail = (status: number, code: string) => Response.json({ code }, { status, headers });
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const string = (value: unknown, max = 512): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/u.test(value);
const opaque = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._-]{1,512}$/u.test(value);
const safeId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/u.test(value);
const requestId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const setupRequestId = (value: unknown): value is string | null => value === null || requestId(value);
const service = (value: unknown): value is Service => value === "management" || value === "runtime";
const micros = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positiveCents = (value: unknown): value is number =>
  micros(value) && value > 0 && value % 10_000 === 0;
const money = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,8})?$/u.test(value);
const date = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/u.test(value) && Number.isFinite(Date.parse(value));
const services = (value: unknown): value is Service[] => Array.isArray(value) && value.length > 0 && value.length <= 2 && value.every(service) && [...value].sort().join() === value.join() && new Set(value).size === value.length;

function command(value: unknown): WebBillingCommand | undefined {
  if (!object(value)) return undefined;
  switch (value.kind) {
    case "state": return keys(value, ["kind"]) ? { kind: "state" } : undefined;
    case "quote": return keys(value, ["kind", "requestId", "services", "maximumMicros"]) && requestId(value.requestId) && services(value.services) && micros(value.maximumMicros) && value.maximumMicros > 0 && value.maximumMicros % 10_000 === 0
      ? { kind: "quote", requestId: value.requestId, services: value.services, maximumMicros: value.maximumMicros } : undefined;
    case "approve": return keys(value, ["kind", "orderId", "review"]) && safeId(value.orderId) && opaque(value.review)
      ? { kind: "approve", orderId: value.orderId, review: value.review } : undefined;
    case "cancel": return keys(value, ["kind", "requestId", "service", "review"]) && requestId(value.requestId) && service(value.service) && opaque(value.review)
      ? { kind: "cancel", requestId: value.requestId, service: value.service, review: value.review } : undefined;
    case "payment": return keys(value, ["kind", "requestId"]) && requestId(value.requestId)
      ? { kind: "payment", requestId: value.requestId } : undefined;
    case "payment-confirm": return keys(value, ["kind", "requestId"]) && requestId(value.requestId)
      ? { kind: "payment-confirm", requestId: value.requestId } : undefined;
    case "cap-review": return keys(value, ["kind", "maximumMicros"]) && positiveCents(value.maximumMicros)
      ? { kind: "cap-review", maximumMicros: value.maximumMicros } : undefined;
    case "cap-apply": return keys(value, ["kind", "maximumMicros", "review"]) &&
      positiveCents(value.maximumMicros) && opaque(value.review)
      ? { kind: "cap-apply", maximumMicros: value.maximumMicros, review: value.review } : undefined;
    case "payment-review": return keys(value, ["kind", "setupRequestId"]) && setupRequestId(value.setupRequestId)
      ? { kind: "payment-review", setupRequestId: value.setupRequestId } : undefined;
    case "payment-apply": return keys(value, ["kind", "setupRequestId", "review"]) && setupRequestId(value.setupRequestId) && opaque(value.review)
      ? { kind: "payment-apply", setupRequestId: value.setupRequestId, review: value.review } : undefined;
    case "resume-options": return keys(value, ["kind"]) ? { kind: "resume-options" } : undefined;
    case "resume": return keys(value, ["kind", "review", "handoff"]) && opaque(value.review) && opaque(value.handoff)
      ? { kind: "resume", review: value.review, handoff: value.handoff } : undefined;
    default: return undefined;
  }
}

function safeBreakdown(value: unknown): boolean {
  return object(value) && keys(value, ["management", "runtime", "paidUsage", "payments"]) &&
    money(value.management) && money(value.runtime) && money(value.paidUsage) &&
    Array.isArray(value.payments) && value.payments.length <= 20 &&
    value.payments.every((row: unknown) => object(row) && keys(row, ["kind", "status", "amount", "date"]) &&
      typeof row.kind === "string" && ["activation", "renewal", "threshold", "final"].includes(row.kind) &&
      typeof row.status === "string" && ["paid", "pending", "failed", "action-required", "voided"].includes(row.status) &&
      money(row.amount) && date(row.date));
}

function safePlan(value: unknown): boolean {
  if (!object(value) || !keys(value, ["sandbox", "state", "baseMicros", "thresholdMicros", "cardMinimumMicros", "maximumMicros", "basePaidMicros", "usage", "reserved", "projected", "periodEnd", "active", "available", "hasPaymentMethod", "canRegisterPayment", "cancelReviews"], ["breakdown", "previewRates", "runtimeCap", "capChange", "dataKeptDays"])) return false;
  if (value.dataKeptDays !== undefined && (!micros(value.dataKeptDays) || value.dataKeptDays === 0)) return false;
  if (value.capChange !== undefined) {
    const change = value.capChange;
    if (!object(change) || !keys(change, ["minimumMicros", "maximumMicros"]) ||
      !positiveCents(value.maximumMicros) || !positiveCents(value.baseMicros) ||
      !positiveCents(change.minimumMicros) || change.minimumMicros < value.baseMicros ||
      (change.maximumMicros !== null && (!positiveCents(change.maximumMicros) ||
        change.maximumMicros < change.minimumMicros)) ||
      !date(value.periodEnd) || !object(value.active) ||
      (value.state !== "current" && value.state !== "stopped")) return false;
    // While apps run the limit can only go up, to a known highest amount.
    if (value.active.runtime !== false && (value.active.runtime !== true || value.state !== "current" ||
      change.minimumMicros <= value.maximumMicros || change.maximumMicros === null)) return false;
  }
  if (value.runtimeCap !== undefined) {
    const range = value.runtimeCap;
    if (!object(range) || !keys(range, ["minimumMicros", "maximumMicros"]) ||
      !micros(range.minimumMicros) || !micros(range.maximumMicros) || !micros(value.baseMicros) ||
      range.minimumMicros <= value.baseMicros || range.maximumMicros < range.minimumMicros ||
      range.minimumMicros % 10_000 !== 0 || range.maximumMicros % 10_000 !== 0) return false;
  }
  if (value.previewRates !== undefined && !safeRates(value.previewRates)) return false;
  if (value.breakdown !== undefined && !safeBreakdown(value.breakdown)) return false;
  if (typeof value.sandbox !== "boolean" || typeof value.state !== "string" || !["unstarted", "current", "due", "pending", "failed", "action-required", "stopped"].includes(String(value.state)) ||
    !micros(value.baseMicros) || !micros(value.thresholdMicros) || !micros(value.cardMinimumMicros) || !micros(value.basePaidMicros) ||
    !(value.maximumMicros === null || micros(value.maximumMicros)) || !money(value.usage) || !money(value.reserved) || !money(value.projected) ||
    !(value.periodEnd === null || date(value.periodEnd)) || typeof value.hasPaymentMethod !== "boolean" || typeof value.canRegisterPayment !== "boolean") return false;
  if (!object(value.active) || !keys(value.active, ["management", "runtime"]) || typeof value.active.management !== "boolean" || typeof value.active.runtime !== "boolean" ||
    !Array.isArray(value.available) || value.available.length > 2 || !value.available.every(service) || new Set(value.available).size !== value.available.length ||
    !object(value.cancelReviews) || !keys(value.cancelReviews, [], ["management", "runtime"]) || !Object.values(value.cancelReviews).every(opaque)) return false;
  return true;
}

function safeRates(rates: unknown): boolean {
  return Array.isArray(rates) && rates.length > 0 && rates.length <= 256 &&
    rates.every((rate: unknown) => object(rate) && keys(rate, ["service", "label", "unit", "amount"]) &&
      service(rate.service) && string(rate.label, 160) && string(rate.unit, 160) && money(rate.amount));
}

function safeQuote(value: unknown): boolean {
  if (!object(value) || !keys(value, ["orderId", "review", "expiresAt", "services", "maximumMicros", "baseMicros", "thresholdMicros", "cardMinimumMicros", "basePaid", "priceVersion", "rates"])) return false;
  return safeId(value.orderId) && opaque(value.review) && date(value.expiresAt) && services(value.services) &&
    micros(value.maximumMicros) && micros(value.baseMicros) && micros(value.thresholdMicros) && micros(value.cardMinimumMicros) &&
    typeof value.basePaid === "boolean" && string(value.priceVersion, 128) && safeRates(value.rates);
}

function safeChargeAmount(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?:0\.(?:[0-9]?[1-9]|[1-9][0-9])|[1-9][0-9]{0,12}(?:\.[0-9]{1,2})?)$/u.test(value)) return false;
  return Number(value) > 0;
}

function safeReply(value: unknown, requested: WebBillingCommand, accountOrigin: string, checkoutOrigin: string, expectedSandbox: boolean): boolean {
  if (!object(value)) return false;
  if (value.kind === "state") return requested.kind === "state" && keys(value, ["kind", "plan"]) && safePlan(value.plan) &&
    object(value.plan) && value.plan.sandbox === expectedSandbox;
  if (value.kind === "quote") return requested.kind === "quote" && keys(value, ["kind", "quote"]) && safeQuote(value.quote) &&
    object(value.quote) && value.quote.maximumMicros === requested.maximumMicros &&
    Array.isArray(value.quote.services) && value.quote.services.length === requested.services.length &&
    value.quote.services.every((name: unknown, index: number) => name === requested.services[index]);
  if (value.kind === "cap-review") return requested.kind === value.kind &&
    keys(value, ["kind", "review", "previousMaximumMicros", "maximumMicros", "periodEnd"]) &&
    opaque(value.review) && positiveCents(value.previousMaximumMicros) &&
    value.maximumMicros === requested.maximumMicros && value.previousMaximumMicros !== value.maximumMicros &&
    date(value.periodEnd);
  if (value.kind === "accepted") return ["approve", "cancel", "resume", "payment-confirm", "payment-apply", "cap-apply"].includes(requested.kind) && keys(value, ["kind", "action"]) && value.action === requested.kind;
  if (value.kind === "payment-review") return requested.kind === "payment-review" && keys(value, ["kind", "review", "charge"]) && opaque(value.review) &&
    (value.charge === null
      ? requested.setupRequestId !== null
      : object(value.charge) && keys(value.charge, ["kind", "amount"]) &&
        typeof value.charge.kind === "string" && ["activation", "threshold", "renewal", "final"].includes(value.charge.kind) && safeChargeAmount(value.charge.amount));
  if (value.kind === "payment") return requested.kind === "payment" && keys(value, ["kind", "url"]) &&
    reviewedPaymentSetupUrl(value.url, accountOrigin, checkoutOrigin) !== undefined;
  if (value.kind === "resume-options") return requested.kind === "resume-options" && keys(value, ["kind", "handoff", "items"]) &&
    Array.isArray(value.items) && value.items.length <= 32 &&
    (value.items.length === 0 ? value.handoff === null : opaque(value.handoff)) &&
    value.items.every((item: unknown) => object(item) &&
      keys(item, ["name", "hostname", "resources", "review"]) && string(item.name, 160) && string(item.hostname, 253) && micros(item.resources) && opaque(item.review));
  return false;
}

/** A UI hint only. Never treat a discovery flag as session or spending authority. */
export const WEB_BILLING_CAPABILITY = "takosumi.web-billing.v1";

/** In-app webviews are presentation-restricted. These markers grant no authority. */
function knownBillingWebView(request: Request): boolean {
  const userAgent = request.headers.get("user-agent") ?? "";
  const brands = request.headers.get("sec-ch-ua") ?? "";
  return /\b(?:wv|webview)\b/iu.test(userAgent) || /\bandroid\s+webview\b/iu.test(brands);
}

export function webBillingAccountOrigin(origin: string, env: CloudflareWorkerEnv): string | undefined {
  const account = env.TAKOSUMI_ENVIRONMENT === "staging"
    ? new URL(AUTH_STAGING_PUBLIC_CLIENTS[0].redirectUris[0]).origin
    : env.TAKOSUMI_ENVIRONMENT === "production"
      ? new URL(AUTH_PRODUCTION_PUBLIC_CLIENTS[0].redirectUris[0]).origin : undefined;
  try {
    const checkout = env.TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN;
    if (account && env.TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN === account &&
      checkout && checkout !== origin && checkout !== account && checkout !== env.TAKOSUMI_SHARED_AUTH_ISSUER &&
      /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(checkout) &&
      !/\.(?:internal|local|localhost)$/u.test(checkout) && new URL(checkout).origin === checkout &&
      typeof env.TAKOSUMI_WEB_BILLING?.webBilling === "function" && externalOidcConfigured(env) &&
      resolveExternalOidcConfig(env).origin === origin) return account;
  } catch { /* An incomplete operator configuration cannot advertise checkout. */ }
  return undefined;
}

/** Only direct external-OIDC browser sessions carry a current issuer grant and opaque sid. */
export async function handlePlatformWebBillingRequest(
  request: Request,
  env: CloudflareWorkerEnv,
  authenticate: typeof authenticateSharedAuthRequest = authenticateSharedAuthRequest,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== WEB_BILLING_PATH) return fail(404, "not_found");
  const binding = env.TAKOSUMI_WEB_BILLING;
  const expectedAccount = webBillingAccountOrigin(url.origin, env);
  const checkoutOrigin = env.TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN;
  if (!binding || !expectedAccount || !checkoutOrigin) return fail(404, "not_found");
  if (url.search || url.hash) return fail(400, "invalid_request");
  if (request.method !== "GET" && request.method !== "POST") return fail(400, "invalid_request");
  const billingMode = request.headers.get("x-takosumi-billing");
  if ((billingMode !== "1" && billingMode !== "usage") ||
    (billingMode === "usage" && request.method !== "GET") ||
    (billingMode === "1" && knownBillingWebView(request)) ||
    request.headers.get("sec-fetch-site") !== "same-origin" || !request.headers.get("cookie") ||
    request.headers.has("authorization") || request.headers.has("proxy-authorization") ||
    request.headers.has("x-takosumi-account-session") || request.headers.has("x-api-key") ||
    [...request.headers.keys()].some(name => name.startsWith("x-auth-") || name.startsWith("x-financial-") ||
      (name.startsWith("x-takosumi-") && name !== "x-takosumi-billing"))) return fail(401, "unauthenticated");
  if (request.method === "POST" && (request.headers.get("origin") !== url.origin ||
    request.headers.get("content-type") !== "application/json")) return fail(403, "forbidden");
  if (request.method === "GET" && (request.headers.get("content-length") !== null || request.headers.get("origin") && request.headers.get("origin") !== url.origin)) return fail(400, "invalid_request");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d{1,4}$/u.test(length) || Number(length) > 2048)) return fail(400, "invalid_request");
  if (request.signal.aborted) return fail(503, "billing_unavailable");
  let parsed: WebBillingCommand = { kind: "state" };
  if (request.method === "POST") {
    try { parsed = command(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBody(request, request.signal, 2048))))!; }
    catch { return fail(400, "invalid_request"); }
    if (!parsed || parsed.kind === "state") return fail(400, "invalid_request");
  }
  let identity: SharedAuthIdentity | undefined;
  try { identity = await authenticate(request, env); }
  catch { return fail(503, "billing_unavailable"); }
  if (identity?.kind === "unavailable") return fail(503, "billing_unavailable");
  if (identity?.kind !== "authenticated" || !safeId(identity.accountId) || !safeId(identity.sid)) return fail(401, "unauthenticated");
  if (request.signal.aborted) return fail(503, "billing_unavailable");
  if (request.method === "POST") {
    const limiter = env.TAKOSUMI_CONTROL_WRITE_RATE_LIMITER;
    if (!limiter) return fail(503, "billing_unavailable");
    try { if ((await limiter.limit({ key: `web-billing:${identity.accountId}` })).success !== true) return fail(429, "rate_limited"); }
    catch { return fail(503, "billing_unavailable"); }
  }
  if (request.signal.aborted) return fail(503, "billing_unavailable");
  try {
    const response = await binding.webBilling({ v: 1, subject: identity.accountId, sid: identity.sid, command: parsed });
    if (!(response instanceof Response) || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
      response.headers.get("cache-control") !== "no-store" || response.headers.has("set-cookie")) return fail(503, "billing_unavailable");
    if ([400, 401, 403, 409, 429, 503].includes(response.status)) {
      const codes: Record<number, string> = { 400: "invalid_request", 401: "unauthenticated", 403: "forbidden", 409: "conflict", 429: "rate_limited", 503: "billing_unavailable" };
      return fail(response.status, codes[response.status]!);
    }
    if (response.status !== 200) return fail(503, "billing_unavailable");
    const maxReplyBytes = parsed.kind === "quote" || parsed.kind === "state" ? 131_072 : parsed.kind === "resume-options" ? 65_536 : 16_384;
    const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBody(response, request.signal, maxReplyBytes)));
    const expectedSandbox = env.TAKOSUMI_ENVIRONMENT === "staging";
    if (!safeReply(reply, parsed, expectedAccount, checkoutOrigin, expectedSandbox)) return fail(503, "billing_unavailable");
    if (billingMode === "usage") {
      if (reply.kind !== "state") return fail(503, "billing_unavailable");
      const plan = reply.plan;
      return Response.json({ kind: "usage", usage: {
        sandbox: plan.sandbox,
        state: plan.state,
        basePaidMicros: plan.basePaidMicros,
        maximumMicros: plan.maximumMicros,
        usage: plan.usage,
        reserved: plan.reserved,
        projected: plan.projected,
        periodEnd: plan.periodEnd,
      } }, { headers });
    }
    // The payment reply cannot choose its own redirect policy. Send only the
    // public origin from the matched operator configuration on the state read.
    return Response.json(reply.kind === "state"
      ? { kind: "state", plan: { ...reply.plan, checkoutOrigin } } : reply, { headers });
  } catch { return fail(503, "billing_unavailable"); }
}
