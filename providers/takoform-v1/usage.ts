/**
 * Takoform v1 native read-only usage & allowance driver.
 *
 * Works against any standards-compliant Takoform v1 Host discovered via
 * `/.well-known/takoform` (no hostnames or vendors are hardcoded). Queries
 * Settlement `GET {root}/billing/summary` (spec §3.3) and
 * `GET {root}/allowances?status=active` (spec §4.1) with bounded timeouts,
 * full SSRF public HTTPS validation, and strict response size caps.
 */
import {
  safeTakoformResumeUrl,
  type ConnectionUsageBudget,
  type ConnectionUsageSummary,
} from "takosumi-contract/connections";
import type { CredentialRecipeDriverContext } from "takosumi-contract/credential-recipe-host";
import { assertHostNotBlocked } from "takosumi-contract/reference/host-blocklist";
import { REFERENCE_CREDENTIAL_RECIPES } from "../credential-recipes.generated.ts";

const USAGE_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_BUDGETS = 12;
const DECIMAL_AMOUNT_PATTERN = /^-?\d+(?:\.\d+)?$/u;

interface DiscoveryResult {
  readonly baseUrl: string;
  readonly hasSettlement: boolean;
  readonly manageUrl?: string;
}

interface AllowanceItem {
  readonly id?: string;
  readonly status?: string;
  readonly asset?: string;
  readonly maxAmount?: string;
  readonly fundedAmount?: string;
  readonly remainingAmount?: string;
  readonly spentAmount?: string;
  readonly periodStart?: string;
  readonly periodEnd?: string;
  readonly label?: string;
}

interface SummaryCurrencyItem {
  readonly asset: string;
  readonly spent?: string;
  readonly remaining?: string;
  readonly limit?: string;
  readonly activeAllowances?: number;
  readonly label?: string;
}

function resolveRecipeEnvValue(
  input: CredentialRecipeDriverContext,
  logicalName: "endpoint" | "token" | "allowance_id",
): string | undefined {
  const recipeRef = input.connection.credentialRecipe;
  const recipe = REFERENCE_CREDENTIAL_RECIPES.find(
    (candidate) => candidate.id === (recipeRef?.id ?? "takoform-v1"),
  );
  const mode = recipeRef?.authMode
    ? recipe?.authModes[recipeRef.authMode]
    : recipe?.authModes.direct_login ?? recipe?.authModes.token;
  if (mode?.env) {
    for (const [envName, binding] of Object.entries(mode.env)) {
      if (binding.name === logicalName) {
        const value = nonEmpty(input.values[envName]);
        if (value) return value;
      }
    }
  }
  return undefined;
}

function resolveRecipeEnvName(
  input: CredentialRecipeDriverContext,
  logicalName: "endpoint" | "token" | "allowance_id",
): string | undefined {
  const recipeRef = input.connection.credentialRecipe;
  const recipe = REFERENCE_CREDENTIAL_RECIPES.find(
    (candidate) => candidate.id === (recipeRef?.id ?? "takoform-v1"),
  );
  const mode = recipeRef?.authMode
    ? recipe?.authModes[recipeRef.authMode]
    : recipe?.authModes.direct_login ?? recipe?.authModes.token;
  if (mode?.env) {
    for (const [envName, binding] of Object.entries(mode.env)) {
      if (binding.name === logicalName) {
        return envName;
      }
    }
  }
  return undefined;
}

const ACTIVE_ALLOWANCE_ID_PATTERN = /^[A-Za-z0-9._:-]+$/u;

// A display projection may shorten IDs, discard malformed rows and hide later
// pages. None of those are safe ways to select the payer for a deployment.
// Keep free Hosts usable if there is no unambiguous default.
function singleActiveAllowance(payload: unknown, nowMs: number): string | undefined {
  if (
    !isRecord(payload) || !Array.isArray(payload.items) ||
    payload.nextCursor != null || !Number.isFinite(nowMs)
  ) return undefined;
  let chosen: string | undefined;
  for (const item of payload.items) {
    if (!isRecord(item)) return undefined;
    if (item.status === "active") {
      if (
        chosen !== undefined || typeof item.id !== "string" ||
        item.id.length > 128 || !ACTIVE_ALLOWANCE_ID_PATTERN.test(item.id) ||
        item.stoppedAt != null || item.settlement != null
      ) return undefined;
      if (item.windowSeconds != null || item.windowExpiresAt != null) {
        if (typeof item.windowExpiresAt !== "string" || !(Date.parse(item.windowExpiresAt) > nowMs)) {
          return undefined;
        }
      }
      if (item.availableAmount !== undefined && (
        typeof item.availableAmount !== "string" ||
        !/^(0|[1-9][0-9]{0,25})(\.[0-9]{1,8})?$/u.test(item.availableAmount) ||
        !/[1-9]/u.test(item.availableAmount)
      )) return undefined;
      chosen = item.id;
    } else if (typeof item.status !== "string" || !["pending", "exhausted", "closing", "closed"].includes(item.status)) {
      return undefined;
    }
  }
  return chosen;
}

export async function mintTakoformV1Credentials(
  input: CredentialRecipeDriverContext,
): Promise<{
  readonly env: Readonly<Record<string, string>>;
  readonly evidence: ReturnType<CredentialRecipeDriverContext["staticEvidence"]>;
}> {
  const env: Record<string, string> = { ...input.values };
  const existingAllowance = resolveRecipeEnvValue(input, "allowance_id");
  const rawEndpoint =
    resolveRecipeEnvValue(input, "endpoint") ??
    nonEmpty(readStringConfig(input.connection.scopeHints?.providerConfig, "endpoint"));
  const token = resolveRecipeEnvValue(input, "token");

  if (!existingAllowance && rawEndpoint && token) {
    let origin: string | undefined;
    try {
      origin = validatePublicHttpsOrigin(rawEndpoint);
    } catch {
      origin = undefined;
    }
    if (origin) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), USAGE_TIMEOUT_MS);
      try {
        const discovery = await discoverTakoformV1(
          origin,
          input.fetch,
          controller.signal,
        );
        if (discovery?.hasSettlement) {
          const res = await safeJsonGet(
            `${discovery.baseUrl}/allowances?status=active`,
            {
              accept: "application/json",
              authorization: `Bearer ${token}`,
            },
            input.fetch,
            controller.signal,
          );
          if (res.kind === "http" && res.ok) {
            const active = singleActiveAllowance(res.json, input.now().getTime());
            if (active) {
              const allowanceEnvName =
                resolveRecipeEnvName(input, "allowance_id") ??
                "TAKOFORM_ALLOWANCE_ID";
              env[allowanceEnvName] = active;
            }
          }
        }
      } catch {
        // Fail soft: leave env unchanged so non-settlement hosts and plans proceed.
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return {
    env,
    evidence: {
      ...input.staticEvidence(),
      issuer: "takoform_v1",
    },
  };
}

export async function readTakoformV1Usage(
  input: CredentialRecipeDriverContext,
): Promise<ConnectionUsageSummary> {
  const asOf = input.now().toISOString();
  const rawEndpoint =
    resolveRecipeEnvValue(input, "endpoint") ??
    nonEmpty(readStringConfig(input.connection.scopeHints?.providerConfig, "endpoint"));
  const token = resolveRecipeEnvValue(input, "token");
  const activeAllowanceId = resolveRecipeEnvValue(input, "allowance_id");

  if (!rawEndpoint || !token) {
    return {
      status: "unavailable",
      asOf,
      reason: "missing_credentials",
    };
  }

  let origin: string;
  try {
    origin = validatePublicHttpsOrigin(rawEndpoint);
  } catch {
    return {
      status: "unavailable",
      asOf,
      reason: "invalid_endpoint",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), USAGE_TIMEOUT_MS);

  try {
    const discovery = await discoverTakoformV1(
      origin,
      input.fetch,
      controller.signal,
    );
    if (!discovery) {
      return {
        status: "unavailable",
        asOf,
        reason: "provider_unreachable",
      };
    }

    const authHeaders = {
      accept: "application/json",
      authorization: `Bearer ${token}`,
    };

    const [summaryRes, allowancesRes] = await Promise.all([
      safeJsonGet(
        `${discovery.baseUrl}/billing/summary`,
        authHeaders,
        input.fetch,
        controller.signal,
      ),
      safeJsonGet(
        `${discovery.baseUrl}/allowances?status=active`,
        authHeaders,
        input.fetch,
        controller.signal,
      ),
    ]);
    const summaryOk = summaryRes.kind === "http" && summaryRes.ok;
    const allowancesOk = allowancesRes.kind === "http" && allowancesRes.ok;
    const parsedSummary = summaryOk ? parseBillingSummary(summaryRes.json) : undefined;
    const resumeUrl = summaryRes.kind === "http" && summaryRes.ok && parsedSummary
      ? safeTakoformResumeUrl(
          summaryRes.headers.get("x-takoform-resume-url"),
          { trustedOrigin: new URL(discovery.baseUrl).origin },
        )
      : undefined;

    if (summaryRes.kind === "network" && allowancesRes.kind === "network") {
      return {
        status: "unavailable",
        asOf,
        ...(discovery.manageUrl ? { manageUrl: discovery.manageUrl } : {}),
        reason: "provider_unreachable",
      };
    }

    const authRejected =
      (summaryRes.kind === "http" && (summaryRes.status === 401 || summaryRes.status === 403)) ||
      (allowancesRes.kind === "http" && (allowancesRes.status === 401 || allowancesRes.status === 403));
    if (authRejected) {
      return {
        status: "unavailable",
        asOf,
        ...(discovery.manageUrl ? { manageUrl: discovery.manageUrl } : {}),
        ...(resumeUrl ? { resumeUrl } : {}),
        reason: "unauthorized",
      };
    }

    const summaryUnsupported =
      summaryRes.kind === "http" && (summaryRes.status === 404 || summaryRes.status === 501);
    const allowancesUnsupported =
      allowancesRes.kind === "http" && (allowancesRes.status === 404 || allowancesRes.status === 501);
    if (summaryUnsupported && allowancesUnsupported) {
      return {
        status: "unsupported",
        asOf,
        ...(discovery.manageUrl ? { manageUrl: discovery.manageUrl } : {}),
      };
    }

    if (!summaryOk && !allowancesOk) {
      if (summaryUnsupported || allowancesUnsupported) {
        return {
          status: "unsupported",
          asOf,
          ...(discovery.manageUrl ? { manageUrl: discovery.manageUrl } : {}),
        };
      }
      return {
        status: "unavailable",
        asOf,
        ...(discovery.manageUrl ? { manageUrl: discovery.manageUrl } : {}),
        reason: "provider_unreachable",
      };
    }

    const parsedAllowances = allowancesOk ? parseAllowances(allowancesRes.json) : [];
    const budgets = mergeBudgets(
      parsedSummary?.currencies ?? [],
      parsedAllowances,
      activeAllowanceId,
    );
    const manageUrl = parsedSummary?.manageUrl ?? discovery.manageUrl;

    if (budgets.length === 0) {
      return {
        status: "unsupported",
        asOf,
        ...(manageUrl ? { manageUrl } : {}),
        ...(resumeUrl ? { resumeUrl } : {}),
      };
    }

    const periodStart =
      parsedSummary?.periodStart ??
      budgets.find((budget) => budget.periodStart)?.periodStart;
    const periodEnd =
      parsedSummary?.periodEnd ??
      budgets.find((budget) => budget.periodEnd)?.periodEnd;

    return {
      status: "available",
      asOf,
      ...(periodStart ? { periodStart } : {}),
      ...(periodEnd ? { periodEnd } : {}),
      budgets,
      ...(manageUrl ? { manageUrl } : {}),
      ...(resumeUrl ? { resumeUrl } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function discoverTakoformV1(
  origin: string,
  fetchImpl: CredentialRecipeDriverContext["fetch"],
  signal: AbortSignal,
): Promise<DiscoveryResult | undefined> {
  const res = await safeJsonGet(
    `${origin}/.well-known/takoform`,
    { accept: "application/json" },
    fetchImpl,
    signal,
  );
  if (res.kind !== "http" || !res.ok || !isRecord(res.json)) {
    return undefined;
  }
  const doc = res.json;
  if (doc.api !== "takoform.com/v1") {
    return undefined;
  }
  const v1 = isRecord(doc.v1) ? doc.v1 : undefined;
  const rawBaseUrl =
    nonEmpty(readString(doc, "baseUrl")) ??
    nonEmpty(readString(v1, "baseUrl")) ??
    nonEmpty(readString(v1, "root"));
  if (!rawBaseUrl) return undefined;

  let baseUrl: string;
  try {
    const parsed = new URL(rawBaseUrl, origin);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.origin !== origin
    ) {
      return undefined;
    }
    assertPublicHttpsHostname(parsed.hostname, "Takoform discovery baseUrl");
    baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
  } catch {
    return undefined;
  }

  const manageUrl =
    parseSafeHttpsUrl(readString(doc, "manageUrl")) ??
    parseSafeHttpsUrl(readString(doc, "billingUrl")) ??
    parseSafeHttpsUrl(readString(doc, "dashboardUrl")) ??
    parseSafeHttpsUrl(readString(v1, "manageUrl")) ??
    parseSafeHttpsUrl(readString(v1, "billingUrl")) ??
    parseSafeHttpsUrl(readString(v1, "dashboardUrl"));

  return {
    baseUrl,
    hasSettlement: doc.settlement !== undefined && doc.settlement !== null,
    ...(manageUrl ? { manageUrl } : {}),
  };
}

function parseBillingSummary(payload: unknown): {
  readonly periodStart?: string;
  readonly periodEnd?: string;
  readonly manageUrl?: string;
  readonly currencies: readonly SummaryCurrencyItem[];
} | undefined {
  if (!isRecord(payload)) return undefined;
  const period = isRecord(payload.period) ? payload.period : undefined;
  const periodStart =
    parseIsoString(readString(payload, "periodStart")) ??
    parseIsoString(readString(period, "start"));
  const periodEnd =
    parseIsoString(readString(payload, "periodEnd")) ??
    parseIsoString(readString(period, "end"));
  const manageUrl =
    parseSafeHttpsUrl(readString(payload, "manageUrl")) ??
    parseSafeHttpsUrl(readString(payload, "billingUrl"));

  const rawCurrencies = Array.isArray(payload.currencies) ? payload.currencies : [];
  const currencies: SummaryCurrencyItem[] = [];
  for (const entry of rawCurrencies) {
    if (!isRecord(entry)) continue;
    const asset = normalizeAsset(readString(entry, "asset") ?? readString(entry, "currency"));
    if (!asset) continue;
    const spent =
      parseDecimal(entry.estimatedSpend) ??
      parseDecimal(entry.chargedAmount) ??
      parseDecimal(entry.spent) ??
      parseDecimal(entry.used);
    const remaining =
      parseDecimal(entry.availableBalance) ??
      parseDecimal(entry.availableAmount) ??
      parseDecimal(entry.remaining) ??
      parseDecimal(entry.balance);
    const limit =
      parseDecimal(entry.maxAmount) ??
      parseDecimal(entry.limit) ??
      parseDecimal(entry.fundedAmount);
    const activeAllowances = parseNonNegativeInt(entry.activeAllowances);
    const label = boundedText(readString(entry, "label"), 80);
    currencies.push({
      asset,
      ...(spent !== undefined ? { spent } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(activeAllowances !== undefined ? { activeAllowances } : {}),
      ...(label ? { label } : {}),
    });
    if (currencies.length >= MAX_BUDGETS) break;
  }

  return {
    ...(periodStart ? { periodStart } : {}),
    ...(periodEnd ? { periodEnd } : {}),
    ...(manageUrl ? { manageUrl } : {}),
    currencies,
  };
}

function parseAllowances(payload: unknown): readonly AllowanceItem[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.items)
      ? payload.items
      : isRecord(payload) && Array.isArray(payload.allowances)
        ? payload.allowances
        : [];
  const items: AllowanceItem[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const status = readString(entry, "status")?.toLowerCase();
    if (status && status !== "active" && status !== "open") continue;
    const asset = normalizeAsset(readString(entry, "asset") ?? readString(entry, "currency"));
    const id = boundedText(readString(entry, "id") ?? readString(entry, "allowanceId"), 128);
    // Canonical Takoform v1 Settlement fields first, with fallbacks for alternate aliases.
    const maxAmount =
      parseDecimal(entry.maxAmount) ??
      parseDecimal(entry.fundedAmount) ??
      parseDecimal(entry.limit);
    const fundedAmount = parseDecimal(entry.fundedAmount);
    const remainingAmount =
      parseDecimal(entry.availableAmount) ??
      parseDecimal(entry.remainingAmount) ??
      parseDecimal(entry.remaining);
    const spentAmount =
      parseDecimal(entry.chargedAmount) ??
      parseDecimal(entry.spentAmount) ??
      parseDecimal(entry.spent) ??
      parseDecimal(entry.usedAmount) ??
      parseDecimal(entry.used);
    const periodStart =
      parseIsoString(readString(entry, "windowStartedAt")) ??
      parseIsoString(readString(entry, "periodStart")) ??
      parseIsoString(readString(entry, "startsAt")) ??
      parseIsoString(readString(entry, "createdAt"));
    const periodEnd =
      parseIsoString(readString(entry, "windowExpiresAt")) ??
      parseIsoString(readString(entry, "periodEnd")) ??
      parseIsoString(readString(entry, "expiresAt"));
    const label = boundedText(readString(entry, "label") ?? readString(entry, "name"), 80);
    items.push({
      ...(id ? { id } : {}),
      ...(status ? { status } : {}),
      ...(asset ? { asset } : {}),
      ...(maxAmount !== undefined ? { maxAmount } : {}),
      ...(fundedAmount !== undefined ? { fundedAmount } : {}),
      ...(remainingAmount !== undefined ? { remainingAmount } : {}),
      ...(spentAmount !== undefined ? { spentAmount } : {}),
      ...(periodStart ? { periodStart } : {}),
      ...(periodEnd ? { periodEnd } : {}),
      ...(label ? { label } : {}),
    });
  }
  return items;
}

function mergeBudgets(
  currencies: readonly SummaryCurrencyItem[],
  allowances: readonly AllowanceItem[],
  activeAllowanceId: string | undefined,
): readonly ConnectionUsageBudget[] {
  const byAsset = new Map<string, SummaryCurrencyItem>();
  for (const currency of currencies) {
    if (!byAsset.has(currency.asset)) {
      byAsset.set(currency.asset, currency);
    }
  }

  const allowancesByAsset = new Map<string, AllowanceItem[]>();
  for (const allowance of allowances) {
    const asset = allowance.asset ?? (currencies.length === 1 ? currencies[0]!.asset : "USD");
    const group = allowancesByAsset.get(asset) ?? [];
    group.push(allowance);
    allowancesByAsset.set(asset, group);
  }

  const assetOrder = new Set<string>([
    ...byAsset.keys(),
    ...allowancesByAsset.keys(),
  ]);

  const result: ConnectionUsageBudget[] = [];
  for (const asset of assetOrder) {
    const summary = byAsset.get(asset);
    const assetAllowances = allowancesByAsset.get(asset) ?? [];
    const pinned = activeAllowanceId
      ? assetAllowances.find((candidate) => candidate.id === activeAllowanceId)
      : undefined;
    const primary = pinned ?? (assetAllowances.length === 1 ? assetAllowances[0] : undefined);

    const limit =
      summary?.limit ??
      primary?.maxAmount ??
      primary?.fundedAmount ??
      sumDecimals(assetAllowances.map((a) => a.maxAmount ?? a.fundedAmount));
    const remaining =
      summary?.remaining ??
      primary?.remainingAmount ??
      sumDecimals(assetAllowances.map((a) => a.remainingAmount));
    const spent =
      summary?.spent ??
      primary?.spentAmount ??
      sumDecimals(assetAllowances.map((a) => a.spentAmount));
    const activeAllowances =
      summary?.activeAllowances ??
      (assetAllowances.length > 0 ? assetAllowances.length : undefined);
    const periodStart = primary?.periodStart ?? assetAllowances.find((a) => a.periodStart)?.periodStart;
    const periodEnd = primary?.periodEnd ?? assetAllowances.find((a) => a.periodEnd)?.periodEnd;
    const label = summary?.label ?? primary?.label;

    if (
      spent === undefined &&
      remaining === undefined &&
      limit === undefined &&
      activeAllowances === undefined
    ) {
      continue;
    }

    result.push({
      asset,
      ...(spent !== undefined ? { spent } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(activeAllowances !== undefined ? { activeAllowances } : {}),
      ...(periodStart ? { periodStart } : {}),
      ...(periodEnd ? { periodEnd } : {}),
      ...(label ? { label } : {}),
    });
    if (result.length >= MAX_BUDGETS) break;
  }

  return result;
}

type SafeJsonGetResult =
  | {
      readonly kind: "http";
      readonly ok: boolean;
      readonly status: number;
      readonly json: unknown;
      readonly headers: Headers;
    }
  | { readonly kind: "network" };

async function safeJsonGet(
  url: string,
  headers: Readonly<Record<string, string>>,
  fetchImpl: CredentialRecipeDriverContext["fetch"],
  signal: AbortSignal,
): Promise<SafeJsonGetResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers,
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
    return {
      kind: "http",
      ok: false,
      status: response.status,
      json: undefined,
      headers: response.headers,
    };
  }
  let json: unknown;
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return {
    kind: "http",
    ok: response.ok,
    status: response.status,
    json,
    headers: response.headers,
  };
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

function assertPublicHttpsHostname(hostname: string, label: string): void {
  const host = hostname.toLowerCase();
  if (
    host.length === 0 ||
    host.endsWith(".") ||
    !host.includes(".") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new Error(`${label} must be a public HTTPS host`);
  }
  assertHostNotBlocked(host, label);
}

function validatePublicHttpsOrigin(raw: string): string {
  const parsed = new URL(raw);
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("Takoform endpoint must be an origin-only https URL");
  }
  assertPublicHttpsHostname(parsed.hostname, "Takoform endpoint");
  return parsed.origin;
}

function parseSafeHttpsUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return undefined;
    }
    assertPublicHttpsHostname(parsed.hostname, "Provider manage URL");
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeAsset(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toUpperCase();
  return /^[A-Z0-9_-]{2,16}$/u.test(trimmed) ? trimmed : undefined;
}

function finiteNumberToDecimal(value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined;
  if (Object.is(value, -0)) return "0";
  const raw = String(value);
  if (!/[eE]/u.test(raw)) return raw;
  const fixed = value.toFixed(12).replace(/\.?0+$/u, "");
  return fixed === "-0" ? "0" : fixed;
}

function parseDecimal(value: unknown): string | undefined {
  if (typeof value === "number") {
    const formatted = finiteNumberToDecimal(value);
    return formatted && DECIMAL_AMOUNT_PATTERN.test(formatted) ? formatted : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return DECIMAL_AMOUNT_PATTERN.test(trimmed) ? trimmed : undefined;
  }
  return undefined;
}

function sumDecimals(values: readonly (string | undefined)[]): string | undefined {
  const present = values.filter((v): v is string => v !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  let scale = 0;
  for (const item of present) {
    const dot = item.indexOf(".");
    if (dot >= 0) {
      scale = Math.max(scale, Math.min(8, item.length - dot - 1));
    }
  }
  const factor = 10n ** BigInt(scale);
  let total = 0n;
  for (const item of present) {
    const scaled = parseScaledDecimal(item, scale);
    if (scaled === undefined) return undefined;
    total += scaled;
  }
  return formatScaledDecimal(total, scale, factor);
}

function parseScaledDecimal(raw: string, scale: number): bigint | undefined {
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const [wholePart = "0", fracPart = ""] = unsigned.split(".");
  if (!/^\d+$/u.test(wholePart) || (fracPart && !/^\d+$/u.test(fracPart))) {
    return undefined;
  }
  const paddedFrac = fracPart.slice(0, scale).padEnd(scale, "0");
  const magnitude = BigInt(wholePart + paddedFrac);
  return negative ? -magnitude : magnitude;
}

function formatScaledDecimal(value: bigint, scale: number, factor: bigint): string {
  if (scale === 0) return value.toString();
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / factor;
  const frac = (abs % factor).toString().padStart(scale, "0").replace(/0+$/u, "");
  const body = frac.length > 0 ? `${whole.toString()}.${frac}` : whole.toString();
  return negative ? `-${body}` : body;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function parseIsoString(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function boundedText(value: string | undefined, maxLength: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/[\u0000-\u001f\u007f]/gu, "");
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : undefined;
}

function readStringConfig(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  if (!record) return undefined;
  return typeof record[key] === "string" ? record[key] : undefined;
}

function readString(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  if (!record) return undefined;
  return typeof record[key] === "string" ? record[key] : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
