import { randomUuid } from "./random-uuid.ts";

/** First-party Web display contract. All prices and authority come from Account. */
export type WebBillingService = "management" | "runtime";
export type WebBillingStatus = "unstarted" | "current" | "due" | "pending" | "failed" | "action-required" | "stopped";
export type WebBillingRate = { service: WebBillingService; label: string; unit: string; amount: string };
export type WebBillingPlan = {
  /** Combined limit, including the base fee, when the Host runs an app. */
  runtimeCap?: { minimumMicros: number; maximumMicros: number };
  /** Offered explicitly by the Account for an amendable agreement. */
  capChange?: { minimumMicros: number; maximumMicros: number | null };
  /** Days that the Host keeps the data of stopped apps, while apps run. */
  dataKeptDays?: number;
  previewRates?: WebBillingRate[];
  checkoutOrigin?: string;
  sandbox: boolean; state: WebBillingStatus; baseMicros: number; thresholdMicros: number;
  cardMinimumMicros: number; maximumMicros: number | null; basePaidMicros: number;
  usage: string; reserved: string; projected: string; periodEnd: string | null;
  active: Record<WebBillingService, boolean>; available: WebBillingService[];
  hasPaymentMethod: boolean; canRegisterPayment: boolean;
  cancelReviews: Partial<Record<WebBillingService, string>>;
  breakdown?: {
    management: string; runtime: string; paidUsage: string;
    payments: {
      kind: "activation" | "renewal" | "threshold" | "final";
      status: "paid" | "pending" | "failed" | "action-required" | "voided";
      amount: string; date: string;
    }[];
  };
};
export type WebBillingUsage = Pick<WebBillingPlan,
  "sandbox" | "state" | "basePaidMicros" | "maximumMicros" | "usage" | "reserved" | "projected" | "periodEnd">;
export type WebBillingQuote = {
  orderId: string; review: string; expiresAt: string; services: WebBillingService[];
  maximumMicros: number; baseMicros: number; thresholdMicros: number;
  cardMinimumMicros: number; basePaid: boolean; priceVersion: string;
  rates: WebBillingRate[];
};
export type WebCapReview = {
  kind: "cap-review"; review: string;
  previousMaximumMicros: number; maximumMicros: number; periodEnd: string;
};
export type WebPaymentReview = {
  kind: "payment-review";
  review: string;
  charge: { kind: "activation" | "threshold" | "renewal" | "final"; amount: string } | null;
};
export type WebBillingReply =
  | WebCapReview
  | WebPaymentReview
  | { kind: "state"; plan: WebBillingPlan }
  | { kind: "quote"; quote: WebBillingQuote }
  | { kind: "accepted"; action: "approve" | "cancel" | "resume" | "payment-confirm" | "payment-apply" | "cap-apply" }
  | { kind: "payment"; url: string }
  | { kind: "resume-options"; handoff: string | null; items: { name: string; hostname: string; resources: number; review: string }[] };
export type WebBillingCommand =
  | { kind: "quote"; requestId: string; services: WebBillingService[]; maximumMicros: number }
  | { kind: "approve"; orderId: string; review: string }
  | { kind: "cancel"; requestId: string; service: WebBillingService; review: string }
  | { kind: "payment"; requestId: string }
  | { kind: "payment-confirm"; requestId: string }
  | { kind: "cap-review"; maximumMicros: number }
  | { kind: "cap-apply"; maximumMicros: number; review: string }
  | { kind: "payment-review"; setupRequestId: string | null }
  | { kind: "payment-apply"; setupRequestId: string | null; review: string }
  | { kind: "resume-options" }
  | { kind: "resume"; review: string; handoff: string };
/** Nothing runs, but the agreement and its card remain. The next subscription
 * pays with that card, so a new card must replace it, not only be added. */
export function webBillingEnded(plan: Pick<WebBillingPlan, "state" | "maximumMicros"> | undefined): boolean {
  return plan?.state === "stopped" && plan.maximumMicros !== null;
}
export class WebBillingError extends Error {
  constructor(readonly status: number, readonly code: string) { super(`Web billing ${status}: ${code}`); }
}
export function webBillingRequestId(): string { return randomUuid(); }
/** Whole cents only. A blank, exponent or fractional-cent input is invalid. */
export function webBillingCapMicros(value: string): number | undefined {
  const normalized = value.trim();
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/u.test(normalized)) return undefined;
  const [dollars, cents = ""] = normalized.split(".");
  const amount = Number(dollars) * 1_000_000 + Number(cents.padEnd(2, "0")) * 10_000;
  return Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;
}
export function webBillingCapInput(micros: number | null): string {
  return micros === null ? "12.00" : (micros / 1_000_000).toFixed(2);
}
/** Provider supplied decimal money. Never coerce a missing or malformed sum to zero. */
export function webBillingMoney(value: string): string | undefined {
  if (!/^(?:0|[1-9]\d{0,12})(?:\.\d{1,8})?$/u.test(value)) return undefined;
  const [whole, fraction = ""] = value.split(".");
  return `$${BigInt(whole).toLocaleString("en-US")}.${fraction.padEnd(2, "0")}`;
}
type RecordedCharges = Pick<WebBillingPlan, "basePaidMicros" | "usage">;

function recordedAtoms(plan: RecordedCharges) {
  if (!micros(plan.basePaidMicros) || !decimal(plan.usage)) return undefined;
  return BigInt(plan.basePaidMicros) * 100n + usageAtoms(plan.usage);
}

/** Visual proportion of the cap already used. Holds affect admission only. */
export function recordedBillingShare(plan: RecordedCharges & Pick<WebBillingPlan, "maximumMicros">) {
  const atoms = recordedAtoms(plan);
  if (atoms === undefined || !micros(plan.maximumMicros) || !plan.maximumMicros) return undefined;
  const limit = BigInt(plan.maximumMicros) * 100n;
  return atoms >= limit ? 1 : Number(atoms * 10_000n / limit) / 10_000;
}

/** Usage is measured in hundred-millionths of USD. An admission hold is
 * neither usage nor a card payment. Keep the exact value in the statement
 * and truncate only the combined headline, once, at whole cents. */
export function recordedBillingTotal(plan: RecordedCharges) {
  const atoms = recordedAtoms(plan);
  if (atoms === undefined) return undefined;
  const prefix = `$${(atoms / 100_000_000n).toLocaleString("en-US")}.`;
  const digits = (atoms % 100_000_000n).toString().padStart(8, "0");
  return {
    headline: atoms > 0n && atoms < 1_000_000n ? "< $0.01" : prefix + digits.slice(0, 2),
    exact: prefix + digits.replace(/0+$/u, "").padEnd(2, "0"),
  };
}
export { reviewedPaymentSetupUrl as webBillingPaymentUrl } from "takosumi-contract";
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function service(value: unknown): value is WebBillingService {
  return value === "management" || value === "runtime";
}
function token(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 &&
    /^[A-Za-z0-9._-]+$/u.test(value);
}
function micros(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function positiveCents(value: unknown): value is number {
  return micros(value) && value > 0 && value % 10_000 === 0;
}
function decimal(value: unknown): value is string {
  return typeof value === "string" && webBillingMoney(value) !== undefined;
}
function canonicalIsoDate(value: unknown): value is string {
  if (!date(value) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value)) return false;
  return new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}
function date(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    /^\d{4}-\d{2}-\d{2}T/u.test(value);
}
function validPlan(value: unknown): value is WebBillingPlan {
  if (!object(value) || !object(value.active) || !object(value.cancelReviews) ||
    !Array.isArray(value.available)) return false;
  if (value.capChange !== undefined) {
    const change = value.capChange;
    if (!object(change) || Object.keys(change).length !== 2 || !positiveCents(value.maximumMicros) ||
      !positiveCents(value.baseMicros) || !positiveCents(change.minimumMicros) ||
      change.minimumMicros < value.baseMicros ||
      (change.maximumMicros !== null && (!positiveCents(change.maximumMicros) ||
        change.maximumMicros < change.minimumMicros)) ||
      !canonicalIsoDate(value.periodEnd) ||
      (value.state !== "current" && value.state !== "stopped")) return false;
    // While apps run the limit can only go up, to a known highest amount.
    if (value.active.runtime !== false && (value.active.runtime !== true || value.state !== "current" ||
      change.minimumMicros <= value.maximumMicros || change.maximumMicros === null)) return false;
  }
  const range = value.runtimeCap;
  if (range !== undefined && (!object(range) || Object.keys(range).length !== 2 ||
    !micros(value.baseMicros) || !micros(range.minimumMicros) || !micros(range.maximumMicros) ||
    range.minimumMicros <= value.baseMicros || range.maximumMicros < range.minimumMicros ||
    range.minimumMicros % 10_000 !== 0 || range.maximumMicros % 10_000 !== 0)) return false;
  if (value.dataKeptDays !== undefined && (!micros(value.dataKeptDays) || value.dataKeptDays === 0)) return false;
  const breakdown = value.breakdown;
  const validBreakdown = breakdown === undefined || (object(breakdown) &&
    decimal(breakdown.management) && decimal(breakdown.runtime) &&
    decimal(breakdown.paidUsage) && Array.isArray(breakdown.payments) &&
    breakdown.payments.length <= 20 && breakdown.payments.every((payment: unknown) =>
      object(payment) &&
      ["activation", "renewal", "threshold", "final"].includes(String(payment.kind)) &&
      ["paid", "pending", "failed", "action-required", "voided"].includes(String(payment.status)) &&
      decimal(payment.amount) && date(payment.date)));
  return validBreakdown && (value.previewRates === undefined || validRates(value.previewRates)) &&
    (value.checkoutOrigin === undefined || (typeof value.checkoutOrigin === "string" &&
      /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(value.checkoutOrigin))) &&
    typeof value.sandbox === "boolean" &&
    ["unstarted", "current", "due", "pending", "failed", "action-required", "stopped"].includes(String(value.state)) &&
    micros(value.baseMicros) && micros(value.thresholdMicros) && micros(value.cardMinimumMicros) &&
    (value.maximumMicros === null || micros(value.maximumMicros)) &&
    micros(value.basePaidMicros) && decimal(value.usage) && decimal(value.reserved) &&
    decimal(value.projected) && (value.periodEnd === null || date(value.periodEnd)) &&
    typeof value.active.management === "boolean" && typeof value.active.runtime === "boolean" &&
    value.available.every(service) && new Set(value.available).size === value.available.length &&
    typeof value.hasPaymentMethod === "boolean" && typeof value.canRegisterPayment === "boolean" &&
    (value.cancelReviews.management === undefined || token(value.cancelReviews.management)) &&
    (value.cancelReviews.runtime === undefined || token(value.cancelReviews.runtime));
}
function validRates(rates: unknown): rates is WebBillingRate[] {
  return Array.isArray(rates) && rates.length > 0 && rates.length <= 256 && rates.every((row: unknown) =>
      object(row) && service(row.service) &&
      typeof row.label === "string" && row.label.length > 0 && row.label.length <= 160 &&
      typeof row.unit === "string" && row.unit.length > 0 && row.unit.length <= 160 &&
      decimal(row.amount));
}
function validQuote(value: unknown): value is WebBillingQuote {
  if (!object(value) || !Array.isArray(value.services) || !Array.isArray(value.rates)) return false;
  const { services, rates } = value;
  return token(value.orderId) && token(value.review) && date(value.expiresAt) &&
    value.services.length > 0 && value.services.every(service) &&
    new Set(value.services).size === value.services.length &&
    micros(value.maximumMicros) && micros(value.baseMicros) && value.baseMicros > 0 &&
    value.maximumMicros >= value.baseMicros &&
    micros(value.thresholdMicros) && value.thresholdMicros > 0 && micros(value.cardMinimumMicros) &&
    typeof value.basePaid === "boolean" && typeof value.priceVersion === "string" && value.priceVersion.length > 0 &&
    validRates(rates) && rates.every(rate => services.includes(rate.service)) &&
    services.every(name => rates.some(rate => rate.service === name));
}
function validReply(value: unknown): value is WebBillingReply {
  if (!object(value)) return false;
  if (value.kind === "state") return validPlan(value.plan);
  if (value.kind === "quote") return validQuote(value.quote);
  if (value.kind === "cap-review") return Object.keys(value).length === 5 &&
    token(value.review) && positiveCents(value.previousMaximumMicros) && positiveCents(value.maximumMicros) &&
    value.previousMaximumMicros !== value.maximumMicros && canonicalIsoDate(value.periodEnd);
  if (value.kind === "accepted") return Object.keys(value).length === 2 && typeof value.action === "string" &&
    ["approve", "cancel", "resume", "payment-confirm", "payment-apply", "cap-apply"].includes(value.action);
  if (value.kind === "payment-review") {
    const charge = value.charge;
    return token(value.review) && Object.keys(value).length === 3 &&
      (charge === null || (object(charge) && Object.keys(charge).length === 2 &&
        typeof charge.kind === "string" && ["activation", "renewal", "threshold", "final"].includes(charge.kind) &&
        typeof charge.amount === "string" && /^(?:0|[1-9]\d{0,12})(?:\.\d{1,2})?$/u.test(charge.amount) && /[1-9]/u.test(charge.amount)));
  }
  if (value.kind === "payment") return typeof value.url === "string";
  if (value.kind === "resume-options") return (value.handoff === null || token(value.handoff)) &&
    Array.isArray(value.items) && value.items.length <= 32 &&
    value.items.every((item: unknown) => object(item) &&
      typeof item.name === "string" && item.name.length > 0 && item.name.length <= 500 &&
      typeof item.hostname === "string" && item.hostname.length > 0 && item.hostname.length <= 500 &&
      micros(item.resources) && token(item.review));
  return false;
}
const WEB_BILLING_USAGE_FIELDS = [
  "basePaidMicros", "maximumMicros", "periodEnd", "projected", "reserved", "sandbox", "state", "usage",
] as const;
function validWebBillingUsage(value: unknown): value is WebBillingUsage {
  if (!object(value) || WEB_BILLING_USAGE_FIELDS.some((field) => !Object.hasOwn(value, field))) return false;
  return typeof value.sandbox === "boolean" && typeof value.state === "string" &&
    ["unstarted", "current", "due", "pending", "failed", "action-required", "stopped"].includes(value.state) &&
    micros(value.basePaidMicros) && (value.maximumMicros === null || micros(value.maximumMicros)) &&
    decimal(value.usage) && decimal(value.reserved) && decimal(value.projected) &&
    (value.periodEnd === null || canonicalIsoDate(value.periodEnd));
}
function validUsageEnvelope(value: unknown): value is { kind: "usage"; usage: WebBillingUsage } {
  return object(value) && Object.keys(value).length === 2 && value.kind === "usage" &&
    Object.hasOwn(value, "usage") && validWebBillingUsage(value.usage) &&
    // The read-only endpoint must never deliver fields from the full Web plan.
    Object.keys(value.usage).length === WEB_BILLING_USAGE_FIELDS.length;
}
/** Call after validating the provider's unsigned decimal amount. */
function usageAtoms(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
}
/** Safe headroom after both recorded and reserved use. Fractional cents are
 * truncated, never rounded up, and a sub-cent remainder is labeled explicitly. */
export function webBillingRemaining(usage: WebBillingUsage): string | undefined {
  const remaining = remainingAtoms(usage);
  if (remaining === undefined) return undefined;
  if (remaining > 0n && remaining < 1_000_000n) return "< $0.01";
  const cents = remaining / 1_000_000n;
  return `$${(cents / 100n).toLocaleString("en-US")}.${(cents % 100n).toString().padStart(2, "0")}`;
}
/** Holds count too, because new work stops when they fill the limit. */
export function webBillingNearCap(usage: WebBillingUsage): boolean {
  const remaining = remainingAtoms(usage);
  return remaining !== undefined && remaining * 5n <= BigInt(usage.maximumMicros!) * 100n;
}
function remainingAtoms(usage: WebBillingUsage): bigint | undefined {
  if (!validWebBillingUsage(usage) || usage.maximumMicros === null) return undefined;
  const cap = BigInt(usage.maximumMicros) * 100n;
  const committed = BigInt(usage.basePaidMicros) * 100n + usageAtoms(usage.usage) + usageAtoms(usage.reserved);
  const projected = usageAtoms(usage.projected);
  const used = committed > projected ? committed : projected;
  return cap > used ? cap - used : 0n;
}
async function webBillingResponse(fetchImpl: typeof fetch, headers: HeadersInit, command?: WebBillingCommand): Promise<Response> {
  const response = await fetchImpl("/__takosumi/platform/web-billing", {
    method: command ? "POST" : "GET", credentials: "same-origin", cache: "no-store",
    redirect: "error", referrerPolicy: "strict-origin",
    headers,
    ...(command ? { body: JSON.stringify(command) } : {}),
  });
  if (response.ok) return response;
  let code = "unavailable";
  try {
    const data: unknown = await response.json();
    if (object(data) && typeof data.code === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(data.code)) code = data.code;
  } catch { /* safe generic failure */ }
  throw new WebBillingError(response.status, code);
}
export async function readWebBillingUsage(fetchImpl: typeof fetch = fetch): Promise<WebBillingUsage> {
  const response = await webBillingResponse(fetchImpl, { "X-Takosumi-Billing": "usage" });
  const value: unknown = await response.json();
  if (!validUsageEnvelope(value)) throw new WebBillingError(503, "invalid_response");
  return value.usage;
}
export async function webBillingRequest(command?: WebBillingCommand, fetchImpl: typeof fetch = fetch): Promise<WebBillingReply> {
  const response = await webBillingResponse(fetchImpl,
    { "X-Takosumi-Billing": "1", ...(command ? { "Content-Type": "application/json" } : {}) }, command);
  const value: unknown = await response.json();
  if (!validReply(value) ||
    (command?.kind === "cap-apply" && value.kind !== "accepted") ||
    (command?.kind === "cap-review" && value.kind !== "cap-review") ||
    (value.kind === "cap-review" && (command?.kind !== value.kind ||
      value.maximumMicros !== command.maximumMicros)) ||
    (value.kind === "payment-review" && (command?.kind !== value.kind ||
      (value.charge === null && command.setupRequestId === null))) ||
    (value.kind === "accepted" && value.action !== command?.kind))
    throw new WebBillingError(503, "invalid_response");
  return value;
}
