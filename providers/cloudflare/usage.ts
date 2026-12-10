/**
 * Cloudflare native read-only usage & plan lookup driver.
 *
 * Queries read-only Cloudflare account subscription metadata with a bounded
 * 5-second timeout. Minimal tokens without Billing Read permission cleanly
 * return `{ status: "unsupported", manageUrl }` rather than failing.
 */
import type {
  ConnectionUsageBudget,
  ConnectionUsageSummary,
} from "takosumi-contract/connections";
import type { CredentialRecipeDriverContext } from "takosumi-contract/credential-recipe-host";
import {
  CLOUDFLARE_ACCOUNT_ID_PATTERN,
  cloudflareProviderSettings,
  verifiedCloudflareAccountId,
} from "./settings.ts";

const CLOUDFLARE_ACCOUNTS_URL = "https://api.cloudflare.com/client/v4/accounts";
const CLOUDFLARE_DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
const USAGE_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_BUDGETS = 8;

export async function readCloudflareUsage(
  input: CredentialRecipeDriverContext,
): Promise<ConnectionUsageSummary> {
  const asOf = input.now().toISOString();
  const token =
    nonEmpty(input.values.CLOUDFLARE_API_TOKEN) ??
    nonEmpty(input.values.CF_API_TOKEN);
  const rawAccountId =
    verifiedCloudflareAccountId(input.connection) ??
    nonEmpty(input.values.CLOUDFLARE_ACCOUNT_ID) ??
    nonEmpty(input.values.CF_ACCOUNT_ID) ??
    nonEmpty(cloudflareProviderSettings(input.connection.scopeHints).accountId);
  const accountId =
    rawAccountId && CLOUDFLARE_ACCOUNT_ID_PATTERN.test(rawAccountId)
      ? rawAccountId
      : undefined;
  const manageUrl = accountId
    ? `${CLOUDFLARE_DASHBOARD_ORIGIN}/${encodeURIComponent(accountId)}`
    : CLOUDFLARE_DASHBOARD_ORIGIN;

  if (!token || !accountId) {
    return {
      status: "unavailable",
      asOf,
      manageUrl,
      reason: "missing_credentials",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), USAGE_TIMEOUT_MS);

  try {
    const response = await safeCloudflareGet(
      `${CLOUDFLARE_ACCOUNTS_URL}/${encodeURIComponent(accountId)}/subscriptions`,
      token,
      input.fetch,
      controller.signal,
    );
    if (response.kind === "network") {
      return {
        status: "unavailable",
        asOf,
        manageUrl,
        reason: "provider_unreachable",
      };
    }
    if (response.status === 401) {
      return {
        status: "unavailable",
        asOf,
        manageUrl,
        reason: "unauthorized",
      };
    }
    // Minimal Workers tokens commonly omit Account Billing Read. Report this
    // honestly as unsupported while keeping the dashboard manage link handy.
    if (response.status === 403 || response.status === 404) {
      return {
        status: "unsupported",
        asOf,
        manageUrl,
        reason: "scope_not_granted",
      };
    }
    if (!response.ok || !isRecord(response.json) || response.json.success !== true) {
      return {
        status: "unavailable",
        asOf,
        manageUrl,
        reason: "provider_unreachable",
      };
    }

    const items = Array.isArray(response.json.result) ? response.json.result : [];
    const budgets: ConnectionUsageBudget[] = [];
    let periodStart: string | undefined;
    let periodEnd: string | undefined;

    for (const item of items) {
      if (!isRecord(item)) continue;
      const state = typeof item.state === "string" ? item.state.toLowerCase() : undefined;
      if (state && state !== "paid" && state !== "active" && state !== "trial") continue;

      const ratePlan = isRecord(item.rate_plan) ? item.rate_plan : undefined;
      const label =
        boundedText(typeof ratePlan?.public_name === "string" ? ratePlan.public_name : undefined, 80) ??
        boundedText(typeof ratePlan?.id === "string" ? ratePlan.id : undefined, 80);
      const currency = normalizeAsset(
        typeof item.currency === "string"
          ? item.currency
          : typeof ratePlan?.currency === "string"
            ? ratePlan.currency
            : "USD",
      );
      const price = parseNonNegativeAmount(item.price);
      const itemStart = parseIsoString(
        typeof item.current_period_start === "string" ? item.current_period_start : undefined,
      );
      const itemEnd = parseIsoString(
        typeof item.current_period_end === "string" ? item.current_period_end : undefined,
      );
      periodStart ??= itemStart;
      periodEnd ??= itemEnd;

      if (currency && (price !== undefined || label)) {
        budgets.push({
          asset: currency,
          ...(price !== undefined ? { spent: price } : {}),
          ...(label ? { label } : {}),
          ...(itemStart ? { periodStart: itemStart } : {}),
          ...(itemEnd ? { periodEnd: itemEnd } : {}),
        });
        if (budgets.length >= MAX_BUDGETS) break;
      }
    }

    if (budgets.length === 0) {
      return {
        status: "unsupported",
        asOf,
        manageUrl,
      };
    }

    return {
      status: "available",
      asOf,
      ...(periodStart ? { periodStart } : {}),
      ...(periodEnd ? { periodEnd } : {}),
      budgets,
      manageUrl,
    };
  } finally {
    clearTimeout(timer);
  }
}

type SafeGetResult =
  | { readonly kind: "http"; readonly ok: boolean; readonly status: number; readonly json: unknown }
  | { readonly kind: "network" };

async function safeCloudflareGet(
  url: string,
  token: string,
  fetchImpl: CredentialRecipeDriverContext["fetch"],
  signal: AbortSignal,
): Promise<SafeGetResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      redirect: "manual",
      signal,
    });
  } catch {
    return { kind: "network" };
  }
  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    return { kind: "network" };
  }
  const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
  if (text === undefined) {
    return { kind: "http", ok: false, status: response.status, json: undefined };
  }
  let json: unknown;
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { kind: "http", ok: response.ok, status: response.status, json };
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  if (!response.body) {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength <= maxBytes ? text : undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function parseNonNegativeAmount(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    const raw = String(value);
    if (!/[eE]/u.test(raw)) return raw;
    const fixed = value.toFixed(12).replace(/\.?0+$/u, "");
    return fixed === "-0" ? "0" : fixed;
  }
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value.trim())) {
    return value.trim();
  }
  return undefined;
}

function normalizeAsset(raw: string): string | undefined {
  const trimmed = raw.trim().toUpperCase();
  return /^[A-Z0-9_-]{2,16}$/u.test(trimmed) ? trimmed : undefined;
}

function parseIsoString(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function boundedText(value: string | undefined, maxLength: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/[\u0000-\u001f\u007f]/gu, "");
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
