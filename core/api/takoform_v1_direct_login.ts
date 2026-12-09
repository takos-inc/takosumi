/**
 * Vendor-neutral Takoform v1 (`takoform.com/v1`) Direct Login service.
 *
 * Implements the standard `takoform.com/v1` Discovery + Direct Login +
 * optional autonomous Settlement Allowance flow against any public HTTPS
 * Takoform v1 Host. Official presets come solely from operator configuration
 * (`TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS`), never hardcoded in OSS Core, and
 * provider env names are derived dynamically from the installed `takoform-v1`
 * CredentialRecipe.
 *
 * Security invariants:
 * - Outbound requests are restricted to validated public HTTPS origins with
 *   literal-IP SSRF blocking and `redirect: "manual"`.
 * - Discovery `baseUrl` and login `verificationUrl` must share the exact same
 *   origin as the requested Host endpoint.
 * - `pollSecret` is never returned to the browser: it is sealed server-side
 *   in an AES-256-GCM AEAD token (HKDF-SHA256 derived key) whose AAD binds it
 *   to the authenticated caller's account subject.
 */
import type { CreateConnectionRequest } from "@takosumi/internal/deploy-control-api";
import type { CredentialRecipe } from "takosumi-contract/credential-recipes";
import { canonicalProviderSource } from "takosumi-contract/provider-env-rules";
import {
  assertHostNotBlocked,
  BlockedHostError,
} from "takosumi-contract/reference/host-blocklist";
import {
  MIN_SECRET_STORE_PASSPHRASE_BYTES,
  SECRET_STORE_KEY_ENV_KEYS,
} from "../adapters/secret-store/memory.ts";
import { OpenTofuControllerError } from "../domains/deploy-control/errors.ts";

export const TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID = "takoform-v1";
export const TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE = "direct_login";
export const TAKOFORM_V1_PRESET_HOSTS_ENV = "TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS";
export const TAKOFORM_V1_LOGIN_STATE_SECRET_ENV =
  "TAKOSUMI_TAKOFORM_V1_LOGIN_STATE_SECRET";

const DIRECT_LOGIN_STATE_LABEL = "takosumi/takoform-v1-direct-login/v1";
const DIRECT_LOGIN_STATE_PREFIX = "tf1l.";
const DIRECT_LOGIN_CLIENT_NAME = "Takosumi";
const DEFAULT_ALLOWANCE_LIMIT = "1.50";
const DEFAULT_POLL_INTERVAL_SECONDS = 2;
const MIN_POLL_INTERVAL_SECONDS = 1;
const MAX_POLL_INTERVAL_SECONDS = 30;
const MAX_LOGIN_TTL_MS = 10 * 60 * 1000;
const MIN_ALLOWANCE_WINDOW_SECONDS = 60;
const EXISTING_ALLOWANCE_MIN_REMAINING_MS = 5 * 60 * 1000;
const OUTBOUND_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SEALED_STATE_LENGTH = 8192;
const MAX_CONSUMED_NONCES = 4096;
const ALLOWANCE_LIMIT_RE = /^(0|[1-9][0-9]{0,25})(\.[0-9]{1,8})?$/u;
const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export type TakoformV1AllowanceWindow = "utc-month" | "standing";

export interface TakoformV1PresetHost {
  readonly id: string;
  readonly label: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly endpoint: string;
  readonly defaultAllowanceLimit?: string;
  readonly defaultAllowanceWindow?: TakoformV1AllowanceWindow;
  /**
   * When true, authenticated personal sessions that do not yet have a
   * connection to this preset endpoint (and have not dismissed it) can
   * auto-connect via federated login (`POST /takoform/v1/login/federated`).
   */
  readonly autoConnect?: boolean;
  /**
   * Optional HTTPS `aud` claim override for federated auto-connect JWT
   * assertions. Defaults to `endpoint` when omitted.
   */
  readonly federatedAudience?: string;
}

export interface TakoformV1DirectLoginDescriptor {
  readonly enabled: boolean;
  readonly recipeId: string;
  readonly authMode: string;
  readonly providerSources: readonly string[];
  readonly presets: readonly TakoformV1PresetHost[];
}

export interface TakoformV1DirectLoginStartInput {
  readonly subject: string;
  readonly presetId?: string;
  readonly endpoint?: string;
  readonly provider?: string;
  readonly workspaceId?: string;
  readonly scope: "personal" | "workspace";
  readonly displayName?: string;
  readonly allowanceLimit?: string;
}

export interface TakoformV1DirectLoginStartResponse {
  readonly state: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly expiresAt: string;
  readonly pollIntervalSeconds: number;
  readonly hostName?: string;
}

export interface TakoformV1DirectLoginPollInput {
  readonly subject: string;
  readonly state: string;
}

export interface TakoformV1DirectLoginStateSummary {
  readonly nonce: string;
  readonly scope: "personal" | "workspace";
  readonly workspaceId?: string;
  readonly expiresAt: number;
  readonly consumed: boolean;
}

export type TakoformV1DirectLoginPollResult =
  | { readonly status: "pending" }
  | { readonly status: "denied" }
  | { readonly status: "expired" }
  | {
      readonly status: "approved";
      readonly nonce: string;
      readonly request: CreateConnectionRequest;
      readonly allowanceId?: string;
      readonly workspaceId?: string;
    };

export interface TakoformV1DirectLoginService {
  descriptor(): TakoformV1DirectLoginDescriptor;
  /**
   * Server-side operator presets configured with `autoConnect: true`.
   * Not exposed in public `descriptor()` payloads.
   */
  autoConnectPresets?(): readonly TakoformV1PresetHost[];
  start(
    input: TakoformV1DirectLoginStartInput,
  ): Promise<TakoformV1DirectLoginStartResponse>;
  inspectState(
    input: TakoformV1DirectLoginPollInput,
  ): Promise<TakoformV1DirectLoginStateSummary>;
  poll(
    input: TakoformV1DirectLoginPollInput,
  ): Promise<TakoformV1DirectLoginPollResult>;
}

export type TakoformV1Fetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface RefreshTakoformV1ConnectionAllowanceInput {
  readonly env: Readonly<Record<string, string>>;
  readonly presets?: readonly TakoformV1PresetHost[];
  readonly endpointEnvName: string;
  readonly tokenEnvName: string;
  readonly allowanceEnvName: string;
  /**
   * When false (default), connections that do not already carry an allowance
   * env value are left untouched so manual API-token connections never open
   * unexpected Allowances or mutate pinned `connection.envNames`.
   * Set true only for Direct Login connections.
   */
  readonly allowCreateWhenMissing?: boolean;
  readonly fetchImpl?: TakoformV1Fetch;
  readonly now?: () => number;
  readonly nonce?: string;
}

export interface RefreshTakoformV1ConnectionAllowanceResult {
  readonly env: Readonly<Record<string, string>>;
  readonly refreshed: boolean;
  readonly allowanceId?: string;
  readonly reason:
    | "unchanged"
    | "refreshed"
    | "missing_config"
    | "no_settlement_method"
    | "unreachable";
}

/**
 * Checks whether a Takoform v1 connection's settlement allowance env var is still
 * active with sufficient remaining lifetime (>= 5 minutes) and positive
 * available balance. When missing (and `allowCreateWhenMissing` is true),
 * expired, expiring soon, closing, closed, or exhausted (e.g., UTC month
 * rollover), reuses an active current-period Allowance or opens a fresh one
 * matching the preset/previous allowance policy.
 *
 * Fails soft on transient network / Host errors so OpenTofu can surface the
 * real Host failure rather than breaking credential decryption.
 */
export async function refreshTakoformV1ConnectionAllowanceIfNeeded(
  input: RefreshTakoformV1ConnectionAllowanceInput,
): Promise<RefreshTakoformV1ConnectionAllowanceResult> {
  const { endpointEnvName, tokenEnvName, allowanceEnvName } = input;
  const rawEndpoint = input.env[endpointEnvName]?.trim();
  const token = input.env[tokenEnvName]?.trim();
  const currentAllowanceId = input.env[allowanceEnvName]?.trim() || undefined;
  if (!rawEndpoint || !token) {
    return { env: input.env, refreshed: false, reason: "missing_config" };
  }
  if (!currentAllowanceId && !input.allowCreateWhenMissing) {
    return { env: input.env, refreshed: false, reason: "unchanged" };
  }
  let origin: string;
  try {
    origin = validateTakoformV1Origin(rawEndpoint);
  } catch {
    return {
      env: input.env,
      refreshed: false,
      ...(currentAllowanceId ? { allowanceId: currentAllowanceId } : {}),
      reason: "missing_config",
    };
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowMs = (input.now ?? (() => Date.now()))();
  let discovery: {
    readonly baseUrl: string;
    readonly hostName?: string;
    readonly settlementMethod?: SelectedSettlementMethod;
  };
  try {
    discovery = await fetchDiscovery(origin, fetchImpl, {
      requireLogin: false,
    });
  } catch {
    return {
      env: input.env,
      refreshed: false,
      ...(currentAllowanceId ? { allowanceId: currentAllowanceId } : {}),
      reason: "unreachable",
    };
  }
  if (!discovery.settlementMethod) {
    return {
      env: input.env,
      refreshed: false,
      ...(currentAllowanceId ? { allowanceId: currentAllowanceId } : {}),
      reason: "no_settlement_method",
    };
  }
  const preset = input.presets?.find((candidate) => candidate.endpoint === origin);
  let previousMaxAmount: string | undefined;
  if (currentAllowanceId && isValidLoginId(currentAllowanceId)) {
    let checkRes: {
      readonly ok: boolean;
      readonly status: number;
      readonly json: unknown;
    };
    try {
      checkRes = await safeJsonFetch(
        `${discovery.baseUrl}/allowances/${encodeURIComponent(currentAllowanceId)}`,
        {
          method: "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
          },
        },
        fetchImpl,
      );
    } catch {
      return {
        env: input.env,
        refreshed: false,
        allowanceId: currentAllowanceId,
        reason: "unreachable",
      };
    }
    if (checkRes.status >= 500 || checkRes.status === 401 || checkRes.status === 403) {
      return {
        env: input.env,
        refreshed: false,
        allowanceId: currentAllowanceId,
        reason: "unreachable",
      };
    }
    if (checkRes.ok && isRecord(checkRes.json)) {
      if (isCurrentAllowanceUsable(checkRes.json, nowMs)) {
        return {
          env: input.env,
          refreshed: false,
          allowanceId: currentAllowanceId,
          reason: "unchanged",
        };
      }
      if (
        typeof checkRes.json.maxAmount === "string" &&
        isPositiveDecimalAmount(checkRes.json.maxAmount.trim())
      ) {
        previousMaxAmount = checkRes.json.maxAmount.trim();
      }
    }
  }

  const limit =
    preset?.defaultAllowanceLimit ??
    previousMaxAmount ??
    DEFAULT_ALLOWANCE_LIMIT;
  const freshAllowanceId = await ensureSettlementAllowance({
    baseUrl: discovery.baseUrl,
    token,
    nonce: input.nonce ?? crypto.randomUUID(),
    settlementMethod: discovery.settlementMethod,
    limit,
    ...(preset?.defaultAllowanceWindow
      ? { allowanceWindow: preset.defaultAllowanceWindow }
      : {}),
    nowMs,
    fetchImpl,
  });
  if (!freshAllowanceId) {
    return {
      env: input.env,
      refreshed: false,
      ...(currentAllowanceId ? { allowanceId: currentAllowanceId } : {}),
      reason: "unreachable",
    };
  }
  if (freshAllowanceId === currentAllowanceId) {
    return {
      env: input.env,
      refreshed: false,
      allowanceId: currentAllowanceId,
      reason: "unchanged",
    };
  }
  return {
    env: { ...input.env, [allowanceEnvName]: freshAllowanceId },
    refreshed: true,
    allowanceId: freshAllowanceId,
    reason: "refreshed",
  };
}

function isCurrentAllowanceUsable(
  allowance: Record<string, unknown>,
  nowMs: number,
): boolean {
  if (allowance.status !== "active") return false;
  const available =
    typeof allowance.availableAmount === "string"
      ? parseScaledDecimalAmount(allowance.availableAmount)
      : parseScaledDecimalAmount(allowance.maxAmount);
  if (available === undefined || available <= 0n) return false;
  const hasFiniteWindow =
    (allowance.windowSeconds !== null && allowance.windowSeconds !== undefined) ||
    typeof allowance.windowExpiresAt === "string";
  if (!hasFiniteWindow) return true;
  if (typeof allowance.windowExpiresAt !== "string") return false;
  const expiresAtMs = Date.parse(allowance.windowExpiresAt);
  return (
    Number.isFinite(expiresAtMs) &&
    expiresAtMs > nowMs + EXISTING_ALLOWANCE_MIN_REMAINING_MS
  );
}

interface RecipeEnvMapping {
  readonly recipe: CredentialRecipe;
  readonly providerSources: readonly string[];
  readonly endpointEnvName: string;
  readonly tokenEnvName: string;
  readonly allowanceEnvName?: string;
}

interface SelectedSettlementMethod {
  readonly method: string;
  readonly asset: string;
  readonly supportsStanding: boolean;
  readonly maxWindowSeconds: number | null;
}

interface SealedLoginState {
  readonly nonce: string;
  readonly endpoint: string;
  readonly baseUrl: string;
  readonly loginId: string;
  readonly pollSecret: string;
  readonly subject: string;
  readonly provider: string;
  readonly scope: "personal" | "workspace";
  readonly workspaceId?: string;
  readonly displayName?: string;
  readonly hostName?: string;
  readonly allowanceLimit?: string;
  readonly allowanceWindow?: TakoformV1AllowanceWindow;
  readonly expiresAt: number;
  readonly settlementMethod?: SelectedSettlementMethod;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Validates that `raw` is a bare public HTTPS origin with no credentials,
 * path, query, fragment, loopback, or private/link-local/metadata IP literal.
 */
export function validateTakoformV1Origin(raw: string): string {
  if (typeof raw !== "string") {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "Host endpoint must be a valid public HTTPS origin.",
    );
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 512 ||
    /[\s\r\n\0\\]/u.test(trimmed)
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "Host endpoint must be a valid public HTTPS origin.",
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "Host endpoint must be a valid public HTTPS origin.",
    );
  }
  if (url.protocol !== "https:") {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "Host endpoint must use HTTPS.",
    );
  }
  if (url.username || url.password) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "Host endpoint must not include credentials.",
    );
  }
  if (url.search || url.hash || (url.pathname !== "" && url.pathname !== "/")) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "Host endpoint must be an origin without a path, query, or fragment.",
    );
  }
  const host = url.hostname.toLowerCase();
  if (
    host.length === 0 ||
    host.endsWith(".") ||
    isDisallowedInternalHostname(host)
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "Host endpoint must be a public HTTPS host.",
    );
  }
  try {
    assertHostNotBlocked(host, "Host endpoint");
  } catch (error) {
    if (error instanceof BlockedHostError) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "Host endpoint must be a public HTTPS host.",
      );
    }
    throw error;
  }
  return url.origin;
}

function validateHttpsFederatedAudience(raw: unknown, label: string): string {
  if (typeof raw !== "string") {
    throw new TypeError(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\s\0]/u.test(trimmed)) {
    throw new TypeError(`${label} must be a valid public HTTPS URL`);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new TypeError(`${label} must be a valid public HTTPS URL`);
  }
  if (url.protocol !== "https:") {
    throw new TypeError(`${label} must use HTTPS`);
  }
  if (url.username || url.password) {
    throw new TypeError(`${label} must not include credentials`);
  }
  if (url.hash) {
    throw new TypeError(`${label} must not include a fragment`);
  }
  const host = url.hostname.toLowerCase();
  if (
    host.length === 0 ||
    host.endsWith(".") ||
    isDisallowedInternalHostname(host)
  ) {
    throw new TypeError(`${label} must be a public HTTPS host`);
  }
  try {
    assertHostNotBlocked(host, label);
  } catch (error) {
    if (error instanceof BlockedHostError) {
      throw new TypeError(`${label} must be a public HTTPS host`);
    }
    throw error;
  }
  if ((url.pathname === "" || url.pathname === "/") && !url.search) {
    return url.origin;
  }
  return url.toString();
}

function isDisallowedInternalHostname(hostname: string): boolean {
  return (
    !hostname.includes(".") ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa")
  );
}

/**
 * Parses operator-configured `TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS`. Empty or
 * unset returns an empty list (OSS self-host default); malformed JSON or
 * invalid endpoints fail loudly at composition time.
 */
export function parseTakoformV1PresetHosts(
  raw: string | undefined,
): readonly TakoformV1PresetHost[] {
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TypeError(`${TAKOFORM_V1_PRESET_HOSTS_ENV} must be valid JSON`);
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError(
      `${TAKOFORM_V1_PRESET_HOSTS_ENV} must be a JSON array`,
    );
  }
  const seenIds = new Set<string>();
  const presets: TakoformV1PresetHost[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) {
      throw new TypeError(
        `${TAKOFORM_V1_PRESET_HOSTS_ENV} entries must be objects`,
      );
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (!PRESET_ID_RE.test(id)) {
      throw new TypeError(
        `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset id is invalid`,
      );
    }
    if (seenIds.has(id)) {
      throw new TypeError(
        `${TAKOFORM_V1_PRESET_HOSTS_ENV} duplicate preset id: ${id}`,
      );
    }
    if (!label || label.length > 120) {
      throw new TypeError(
        `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} label is invalid`,
      );
    }
    if (typeof entry.endpoint !== "string") {
      throw new TypeError(
        `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} endpoint must be a string`,
      );
    }
    let endpoint: string;
    try {
      endpoint = validateTakoformV1Origin(entry.endpoint);
    } catch (error) {
      throw new TypeError(
        `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} endpoint is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let labels: Record<string, string> | undefined;
    if (entry.labels !== undefined) {
      if (!isRecord(entry.labels)) {
        throw new TypeError(
          `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} labels must be an object`,
        );
      }
      labels = {};
      for (const [lang, value] of Object.entries(entry.labels)) {
        if (
          typeof value !== "string" ||
          value.trim() === "" ||
          value.trim().length > 120
        ) {
          throw new TypeError(
            `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} label for ${lang} is invalid`,
          );
        }
        labels[lang] = value.trim();
      }
    }
    let defaultAllowanceLimit: string | undefined;
    if (entry.defaultAllowanceLimit !== undefined) {
      defaultAllowanceLimit = normalizeAllowanceLimit(
        entry.defaultAllowanceLimit,
        `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} defaultAllowanceLimit`,
      );
    }
    let defaultAllowanceWindow: TakoformV1AllowanceWindow | undefined;
    if (entry.defaultAllowanceWindow !== undefined) {
      if (
        entry.defaultAllowanceWindow !== "utc-month" &&
        entry.defaultAllowanceWindow !== "standing"
      ) {
        throw new TypeError(
          `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} defaultAllowanceWindow must be "utc-month" or "standing"`,
        );
      }
      defaultAllowanceWindow = entry.defaultAllowanceWindow;
    }
    let autoConnect: boolean | undefined;
    if (entry.autoConnect !== undefined) {
      if (typeof entry.autoConnect !== "boolean") {
        throw new TypeError(
          `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} autoConnect must be a boolean`,
        );
      }
      autoConnect = entry.autoConnect;
    }
    let federatedAudience: string | undefined;
    if (entry.federatedAudience !== undefined) {
      federatedAudience = validateHttpsFederatedAudience(
        entry.federatedAudience,
        `${TAKOFORM_V1_PRESET_HOSTS_ENV} preset ${id} federatedAudience`,
      );
    }
    seenIds.add(id);
    presets.push({
      id,
      label,
      ...(labels && Object.keys(labels).length > 0 ? { labels } : {}),
      endpoint,
      ...(defaultAllowanceLimit !== undefined
        ? { defaultAllowanceLimit }
        : {}),
      ...(defaultAllowanceWindow !== undefined
        ? { defaultAllowanceWindow }
        : {}),
      ...(autoConnect !== undefined ? { autoConnect } : {}),
      ...(federatedAudience !== undefined ? { federatedAudience } : {}),
    });
  }
  return presets;
}

/**
 * Resolves the state-sealing secret with explicit precedence:
 * 1. `TAKOSUMI_TAKOFORM_V1_LOGIN_STATE_SECRET`
 * 2. `TAKOSUMI_CONNECTION_OAUTH_STATE_SECRET`
 * 3. `TAKOSUMI_SECRET_STORE_PASSPHRASE` / `TAKOSUMI_SECRET_STORE_KEY`
 */
export function takoformV1LoginStateSecretFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const candidates = [
    env[TAKOFORM_V1_LOGIN_STATE_SECRET_ENV],
    env.TAKOSUMI_CONNECTION_OAUTH_STATE_SECRET,
    ...SECRET_STORE_KEY_ENV_KEYS.map((key) => env[key]),
  ];
  for (const candidate of candidates) {
    if (
      typeof candidate === "string" &&
      candidate.trim() !== "" &&
      encoder.encode(candidate).byteLength >= MIN_SECRET_STORE_PASSPHRASE_BYTES
    ) {
      return candidate;
    }
  }
  return undefined;
}

export interface CreateTakoformV1DirectLoginServiceOptions {
  readonly stateSecret: string;
  readonly credentialRecipes: readonly CredentialRecipe[];
  readonly presets?: readonly TakoformV1PresetHost[];
  readonly fetchImpl?: TakoformV1Fetch;
  readonly now?: () => number;
}

export function createTakoformV1DirectLoginServiceFromEnv(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentialRecipes: readonly CredentialRecipe[];
  readonly fetchImpl?: TakoformV1Fetch;
  readonly now?: () => number;
}): TakoformV1DirectLoginService | undefined {
  const presets = parseTakoformV1PresetHosts(
    input.env[TAKOFORM_V1_PRESET_HOSTS_ENV],
  );
  const stateSecret = takoformV1LoginStateSecretFromEnv(input.env);
  if (!stateSecret) return undefined;
  const mapping = resolveRecipeEnvMapping(input.credentialRecipes);
  if (!mapping) return undefined;
  return createTakoformV1DirectLoginService({
    stateSecret,
    credentialRecipes: input.credentialRecipes,
    presets,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
}

export function createTakoformV1DirectLoginService(
  options: CreateTakoformV1DirectLoginServiceOptions,
): TakoformV1DirectLoginService {
  const secretBytes = encoder.encode(options.stateSecret);
  if (secretBytes.byteLength < MIN_SECRET_STORE_PASSPHRASE_BYTES) {
    throw new RangeError(
      `Direct Login state secret must be at least ${MIN_SECRET_STORE_PASSPHRASE_BYTES} bytes`,
    );
  }
  const mapping = resolveRecipeEnvMapping(options.credentialRecipes);
  if (!mapping) {
    throw new Error(
      `Installed credential recipes must include ${TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID} with ${TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE} auth mode`,
    );
  }
  const presets = [...(options.presets ?? [])];
  const presetsById = new Map(presets.map((preset) => [preset.id, preset]));
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  let keyPromise: Promise<CryptoKey> | undefined;
  const derivedKey = (): Promise<CryptoKey> =>
    (keyPromise ??= deriveStateKey(secretBytes));
  const consumedNonces = new Map<string, number>();

  const pruneConsumedNonces = (currentMs: number): void => {
    for (const [nonce, expiresAt] of consumedNonces) {
      if (expiresAt <= currentMs) consumedNonces.delete(nonce);
    }
    while (consumedNonces.size > MAX_CONSUMED_NONCES) {
      const oldest = consumedNonces.keys().next().value;
      if (oldest === undefined) break;
      consumedNonces.delete(oldest);
    }
  };

  const isNonceConsumed = (nonce: string, currentMs: number): boolean => {
    pruneConsumedNonces(currentMs);
    const expiresAt = consumedNonces.get(nonce);
    return expiresAt !== undefined && expiresAt > currentMs;
  };

  const markNonceConsumed = (nonce: string, expiresAt: number): void => {
    pruneConsumedNonces(now());
    consumedNonces.set(nonce, expiresAt);
    while (consumedNonces.size > MAX_CONSUMED_NONCES) {
      const oldest = consumedNonces.keys().next().value;
      if (oldest === undefined) break;
      consumedNonces.delete(oldest);
    }
  };

  const decodeState = async (
    input: TakoformV1DirectLoginPollInput,
  ): Promise<SealedLoginState> => {
    const subject = input.subject.trim();
    if (!subject || typeof input.state !== "string" || !input.state.trim()) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "Direct Login state is required.",
      );
    }
    const state = await openLoginState(
      await derivedKey(),
      input.state.trim(),
      subject,
    );
    if (!state) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "Invalid Direct Login state.",
      );
    }
    return state;
  };

  return {
    descriptor(): TakoformV1DirectLoginDescriptor {
      return {
        enabled: true,
        recipeId: mapping.recipe.id,
        authMode: TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
        providerSources: [...mapping.providerSources],
        presets: presets.map(
          ({
            autoConnect: _autoConnect,
            federatedAudience: _federatedAudience,
            ...publicPreset
          }) => ({
            ...publicPreset,
            ...(publicPreset.labels
              ? { labels: { ...publicPreset.labels } }
              : {}),
          }),
        ),
      };
    },

    autoConnectPresets(): readonly TakoformV1PresetHost[] {
      return presets
        .filter((preset) => preset.autoConnect === true)
        .map((preset) => ({
          ...preset,
          ...(preset.labels ? { labels: { ...preset.labels } } : {}),
        }));
    },

    async start(
      input: TakoformV1DirectLoginStartInput,
    ): Promise<TakoformV1DirectLoginStartResponse> {
      const subject = input.subject.trim();
      if (!subject) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          "Authenticated account subject is required.",
        );
      }
      if (input.scope !== "personal" && input.scope !== "workspace") {
        throw new OpenTofuControllerError(
          "invalid_argument",
          "Invalid connection scope.",
        );
      }
      if (input.scope === "personal" && input.workspaceId !== undefined) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          "Personal Direct Login cannot carry a workspaceId.",
        );
      }
      const preset = input.presetId
        ? presetsById.get(input.presetId.trim())
        : undefined;
      if (input.presetId && !preset) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          "Unknown Direct Login preset.",
        );
      }
      const rawEndpoint = preset ? preset.endpoint : input.endpoint;
      if (!rawEndpoint) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          "Host endpoint is required.",
        );
      }
      const origin = validateTakoformV1Origin(rawEndpoint);
      const provider = resolveProviderSource(mapping, input.provider);
      const allowanceLimit =
        input.allowanceLimit !== undefined
          ? parseUserAllowanceLimit(input.allowanceLimit)
          : preset?.defaultAllowanceLimit;
      const displayName =
        input.displayName?.trim() ||
        preset?.label ||
        undefined;

      const discovery = await fetchDiscovery(origin, fetchImpl);
      const loginStart = await startHostLogin(
        origin,
        discovery.baseUrl,
        fetchImpl,
      );
      const currentMs = now();
      const parsedExpiry = Date.parse(loginStart.expiresAt);
      if (!Number.isFinite(parsedExpiry) || parsedExpiry <= currentMs) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Host returned an already-expired login session.",
        );
      }
      const expiresAtMs = Math.min(parsedExpiry, currentMs + MAX_LOGIN_TTL_MS);
      const sealedState: SealedLoginState = {
        nonce: crypto.randomUUID(),
        endpoint: origin,
        baseUrl: discovery.baseUrl,
        loginId: loginStart.loginId,
        pollSecret: loginStart.pollSecret,
        subject,
        provider,
        scope: input.scope,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(displayName ? { displayName } : {}),
        ...(discovery.hostName ? { hostName: discovery.hostName } : {}),
        ...(allowanceLimit !== undefined ? { allowanceLimit } : {}),
        ...(preset?.defaultAllowanceWindow !== undefined
          ? { allowanceWindow: preset.defaultAllowanceWindow }
          : {}),
        expiresAt: expiresAtMs,
        ...(discovery.settlementMethod
          ? { settlementMethod: discovery.settlementMethod }
          : {}),
      };
      const state = await sealLoginState(await derivedKey(), sealedState);
      return {
        state,
        userCode: loginStart.userCode,
        verificationUrl: loginStart.verificationUrl,
        expiresAt: new Date(expiresAtMs).toISOString(),
        pollIntervalSeconds: loginStart.pollIntervalSeconds,
        ...(discovery.hostName ? { hostName: discovery.hostName } : {}),
      };
    },

    async inspectState(
      input: TakoformV1DirectLoginPollInput,
    ): Promise<TakoformV1DirectLoginStateSummary> {
      const state = await decodeState(input);
      return {
        nonce: state.nonce,
        scope: state.scope,
        ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
        expiresAt: state.expiresAt,
        consumed: isNonceConsumed(state.nonce, now()),
      };
    },

    async poll(
      input: TakoformV1DirectLoginPollInput,
    ): Promise<TakoformV1DirectLoginPollResult> {
      const state = await decodeState(input);
      const currentMs = now();
      if (currentMs >= state.expiresAt) {
        return { status: "expired" };
      }
      if (isNonceConsumed(state.nonce, currentMs)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "This Direct Login session has already been used.",
        );
      }

      const pollUrl = `${state.baseUrl}/login/${encodeURIComponent(state.loginId)}/poll`;
      const response = await safeJsonFetch(
        pollUrl,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify({ pollSecret: state.pollSecret }),
        },
        fetchImpl,
      );
      if (response.status === 404 || response.status === 410) {
        markNonceConsumed(state.nonce, state.expiresAt);
        return { status: "expired" };
      }
      if (response.status === 202) {
        return { status: "pending" };
      }
      if (!response.ok || !isRecord(response.json)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `Host login poll failed with status ${response.status}.`,
        );
      }
      const status = response.json.status;
      if (status === "pending") return { status: "pending" };
      if (status === "denied") {
        markNonceConsumed(state.nonce, state.expiresAt);
        return { status: "denied" };
      }
      if (status === "expired") {
        markNonceConsumed(state.nonce, state.expiresAt);
        return { status: "expired" };
      }
      if (status !== "approved") {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Host returned an unexpected login poll status.",
        );
      }

      const credential = isRecord(response.json.credential)
        ? response.json.credential
        : undefined;
      const scheme = credential?.scheme;
      const token =
        typeof credential?.token === "string" ? credential.token.trim() : "";
      if (scheme !== "Bearer" || !token) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Host approved login without a usable Bearer credential.",
        );
      }
      const session = isRecord(response.json.session)
        ? response.json.session
        : undefined;
      const sessionExpiresAt =
        typeof session?.expiresAt === "string" &&
        Number.isFinite(Date.parse(session.expiresAt))
          ? session.expiresAt
          : undefined;

      let allowanceId: string | undefined;
      if (state.settlementMethod && mapping.allowanceEnvName) {
        allowanceId = await ensureSettlementAllowance({
          baseUrl: state.baseUrl,
          token,
          nonce: state.nonce,
          settlementMethod: state.settlementMethod,
          limit: state.allowanceLimit ?? DEFAULT_ALLOWANCE_LIMIT,
          ...(state.allowanceWindow
            ? { allowanceWindow: state.allowanceWindow }
            : {}),
          nowMs: currentMs,
          fetchImpl,
        });
      }

      const values: Record<string, string> = {
        [mapping.endpointEnvName]: state.endpoint,
        [mapping.tokenEnvName]: token,
        ...(allowanceId && mapping.allowanceEnvName
          ? { [mapping.allowanceEnvName]: allowanceId }
          : {}),
      };
      const defaultDisplayName =
        state.displayName ?? state.hostName ?? new URL(state.endpoint).hostname;
      const request: CreateConnectionRequest = {
        ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
        provider: state.provider,
        credentialRecipe: {
          id: mapping.recipe.id,
          authMode: TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
          secretPartition: mapping.recipe.secretPartition,
        },
        scope: state.scope,
        ownerAccountId: state.subject,
        displayName: defaultDisplayName,
        ...(sessionExpiresAt ? { expiresAt: sessionExpiresAt } : {}),
        values,
      };
      markNonceConsumed(state.nonce, state.expiresAt);
      return {
        status: "approved",
        nonce: state.nonce,
        request,
        ...(allowanceId ? { allowanceId } : {}),
        ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
      };
    },
  };
}

export function resolveTakoformV1EnvNamesForRecipe(
  recipe: CredentialRecipe | undefined,
  authMode: string,
):
  | {
      readonly endpointEnvName: string;
      readonly tokenEnvName: string;
      readonly allowanceEnvName: string;
    }
  | undefined {
  if (!recipe || recipe.id !== TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID) {
    return undefined;
  }
  const mode = recipe.authModes[authMode];
  if (!mode?.env) return undefined;
  let endpointEnvName: string | undefined;
  let tokenEnvName: string | undefined;
  let allowanceEnvName: string | undefined;
  for (const [envName, material] of Object.entries(mode.env)) {
    if (material.from === "value" && material.name === "endpoint") {
      endpointEnvName = envName;
    } else if (material.from === "secret" && material.name === "token") {
      tokenEnvName = envName;
    } else if (material.from === "value" && material.name === "allowance_id") {
      allowanceEnvName = envName;
    }
  }
  if (!endpointEnvName || !tokenEnvName || !allowanceEnvName) return undefined;
  return { endpointEnvName, tokenEnvName, allowanceEnvName };
}

function resolveRecipeEnvMapping(
  recipes: readonly CredentialRecipe[],
): RecipeEnvMapping | undefined {
  const recipe = recipes.find(
    (candidate) => candidate.id === TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
  );
  if (!recipe || !Array.isArray(recipe.terraformSource)) return undefined;
  const mode = recipe.authModes[TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE];
  if (!mode?.env) return undefined;
  let endpointEnvName: string | undefined;
  let tokenEnvName: string | undefined;
  let allowanceEnvName: string | undefined;
  for (const [envName, material] of Object.entries(mode.env)) {
    if (material.from === "value" && material.name === "endpoint") {
      endpointEnvName = envName;
    } else if (material.from === "secret" && material.name === "token") {
      tokenEnvName = envName;
    } else if (material.from === "value" && material.name === "allowance_id") {
      allowanceEnvName = envName;
    }
  }
  if (!endpointEnvName || !tokenEnvName) return undefined;
  const providerSources = recipe.terraformSource.filter(
    (source): source is string =>
      typeof source === "string" && source.trim().length > 0,
  );
  if (providerSources.length === 0) return undefined;
  return {
    recipe,
    providerSources,
    endpointEnvName,
    tokenEnvName,
    ...(allowanceEnvName ? { allowanceEnvName } : {}),
  };
}

function resolveProviderSource(
  mapping: RecipeEnvMapping,
  requested: string | undefined,
): string {
  const trimmed = requested?.trim();
  if (!trimmed) return mapping.providerSources[0]!;
  if (mapping.providerSources.includes(trimmed)) return trimmed;
  const canonicalRequested = canonicalProviderSource(trimmed);
  const matched = mapping.providerSources.find(
    (source) => canonicalProviderSource(source) === canonicalRequested,
  );
  if (matched) return trimmed;
  throw new OpenTofuControllerError(
    "invalid_argument",
    `Provider ${trimmed} does not match the ${mapping.recipe.id} recipe.`,
  );
}

async function fetchDiscovery(
  origin: string,
  fetchImpl: TakoformV1Fetch,
  options: { readonly requireLogin?: boolean } = {},
): Promise<{
  readonly baseUrl: string;
  readonly hostName?: string;
  readonly settlementMethod?: SelectedSettlementMethod;
}> {
  const requireLogin = options.requireLogin !== false;
  const response = await safeJsonFetch(
    `${origin}/.well-known/takoform`,
    {
      method: "GET",
      headers: { accept: "application/json" },
    },
    fetchImpl,
  );
  if (!response.ok || !isRecord(response.json)) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `Host discovery failed with status ${response.status}.`,
    );
  }
  const doc = response.json;
  if (doc.api !== "takoform.com/v1") {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Host does not advertise takoform.com/v1 discovery.",
    );
  }
  if (requireLogin && doc.login !== true) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Host does not support Direct Login.",
    );
  }
  if (typeof doc.baseUrl !== "string" || !doc.baseUrl.trim()) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Host discovery is missing baseUrl.",
    );
  }
  const baseUrl = validateSameOriginUrl(doc.baseUrl, origin, "baseUrl").replace(
    /\/+$/u,
    "",
  );
  const hostName =
    typeof doc.name === "string" && doc.name.trim() !== ""
      ? doc.name.trim().slice(0, 120)
      : undefined;
  const settlementMethod = selectAutonomousSettlementMethod(doc.settlement);
  return {
    baseUrl,
    ...(hostName ? { hostName } : {}),
    ...(settlementMethod ? { settlementMethod } : {}),
  };
}

function selectAutonomousSettlementMethod(
  settlement: unknown,
): SelectedSettlementMethod | undefined {
  if (!isRecord(settlement) || !Array.isArray(settlement.paymentMethods)) {
    return undefined;
  }
  const candidates: Array<
    SelectedSettlementMethod & { readonly prepaid: boolean }
  > = [];
  for (const entry of settlement.paymentMethods) {
    if (!isRecord(entry) || entry.autonomous !== true) continue;
    const method = typeof entry.method === "string" ? entry.method.trim() : "";
    const asset = typeof entry.asset === "string" ? entry.asset.trim() : "";
    if (!method || !asset) continue;
    const supportsStanding = entry.supportsStanding === true;
    const maxWindowSeconds =
      typeof entry.maxWindowSeconds === "number" &&
      Number.isInteger(entry.maxWindowSeconds) &&
      entry.maxWindowSeconds > 0
        ? entry.maxWindowSeconds
        : null;
    candidates.push({
      method,
      asset,
      supportsStanding,
      maxWindowSeconds,
      prepaid: entry.billingModel === "prepaid",
    });
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((left, right) => {
    if (left.supportsStanding !== right.supportsStanding) {
      return left.supportsStanding ? -1 : 1;
    }
    if (left.prepaid !== right.prepaid) return left.prepaid ? -1 : 1;
    return 0;
  });
  const chosen = candidates[0]!;
  return {
    method: chosen.method,
    asset: chosen.asset,
    supportsStanding: chosen.supportsStanding,
    maxWindowSeconds: chosen.maxWindowSeconds,
  };
}

async function startHostLogin(
  origin: string,
  baseUrl: string,
  fetchImpl: TakoformV1Fetch,
): Promise<{
  readonly loginId: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly pollSecret: string;
  readonly expiresAt: string;
  readonly pollIntervalSeconds: number;
}> {
  const response = await safeJsonFetch(
    `${baseUrl}/login`,
    {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ clientName: DIRECT_LOGIN_CLIENT_NAME }),
    },
    fetchImpl,
  );
  if (
    (response.status !== 200 && response.status !== 202) ||
    !isRecord(response.json)
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `Host Direct Login start failed with status ${response.status}.`,
    );
  }
  const body = response.json;
  const loginId = typeof body.id === "string" ? body.id.trim() : "";
  const userCode =
    typeof body.userCode === "string" ? body.userCode.trim() : "";
  const pollSecret =
    typeof body.pollSecret === "string" ? body.pollSecret.trim() : "";
  const expiresAt =
    typeof body.expiresAt === "string" ? body.expiresAt.trim() : "";
  const rawVerificationUrl =
    typeof body.verificationUrl === "string" ? body.verificationUrl.trim() : "";
  if (
    body.status !== "pending" ||
    !isValidLoginId(loginId) ||
    !userCode ||
    !pollSecret ||
    !expiresAt ||
    !rawVerificationUrl
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Host Direct Login response is missing required fields.",
    );
  }
  const verificationUrl = appendUserCodeToSameOriginVerificationUrl(
    rawVerificationUrl,
    origin,
    userCode,
  );
  const rawInterval =
    typeof body.pollIntervalSeconds === "number" &&
    Number.isFinite(body.pollIntervalSeconds)
      ? Math.round(body.pollIntervalSeconds)
      : DEFAULT_POLL_INTERVAL_SECONDS;
  const pollIntervalSeconds = Math.max(
    MIN_POLL_INTERVAL_SECONDS,
    Math.min(MAX_POLL_INTERVAL_SECONDS, rawInterval),
  );
  return {
    loginId,
    userCode,
    verificationUrl,
    pollSecret,
    expiresAt,
    pollIntervalSeconds,
  };
}

function validateSameOriginUrl(
  raw: string,
  expectedOrigin: string,
  label: string,
): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `Host ${label} is not a valid URL.`,
    );
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== expectedOrigin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `Host ${label} must stay on the same HTTPS origin.`,
    );
  }
  return url.toString();
}

function appendUserCodeToSameOriginVerificationUrl(
  raw: string,
  expectedOrigin: string,
  userCode: string,
): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Host verificationUrl is not a valid URL.",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== expectedOrigin ||
    url.username ||
    url.password
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Host verificationUrl must stay on the same HTTPS origin.",
    );
  }
  if (!url.searchParams.has("userCode")) {
    url.searchParams.set("userCode", userCode);
  }
  return url.toString();
}

async function ensureSettlementAllowance(input: {
  readonly baseUrl: string;
  readonly token: string;
  readonly nonce: string;
  readonly settlementMethod: SelectedSettlementMethod;
  readonly limit: string;
  readonly allowanceWindow?: TakoformV1AllowanceWindow;
  readonly nowMs: number;
  readonly fetchImpl: TakoformV1Fetch;
}): Promise<string | undefined> {
  const {
    baseUrl,
    token,
    nonce,
    settlementMethod,
    limit,
    allowanceWindow,
    nowMs,
    fetchImpl,
  } = input;
  const authHeaders = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
  };

  try {
    let cachedTargetPeriodEndMs: number | undefined;
    const getTargetPeriodEndMs = async (): Promise<number> => {
      if (cachedTargetPeriodEndMs === undefined) {
        cachedTargetPeriodEndMs = await resolveTargetPeriodEndMs(
          baseUrl,
          authHeaders,
          nowMs,
          fetchImpl,
        );
      }
      return cachedTargetPeriodEndMs;
    };

    // Takoform v1 `/allowances` strictly validates query parameter names
    // (`limit`, `cursor`, `status`, `clientReference`); filter method/asset client-side.
    const listRes = await safeJsonFetch(
      `${baseUrl}/allowances?status=active`,
      { method: "GET", headers: authHeaders },
      fetchImpl,
    );
    if (listRes.ok && isRecord(listRes.json) && Array.isArray(listRes.json.items)) {
      const targetPeriodEndMs =
        allowanceWindow === "utc-month" &&
        listRes.json.items.some(
          (item) =>
            isRecord(item) &&
            item.status === "active" &&
            item.method === settlementMethod.method &&
            item.asset === settlementMethod.asset &&
            typeof item.windowSeconds === "number" &&
            item.windowSeconds > 0,
        )
          ? await getTargetPeriodEndMs()
          : undefined;
      const existing = pickReusableAllowance(
        listRes.json.items,
        settlementMethod,
        nowMs,
        {
          allowanceWindow,
          requestedLimit: limit,
          targetPeriodEndMs,
        },
      );
      if (existing) return existing;
    }

    if (allowanceWindow !== "utc-month" && settlementMethod.supportsStanding) {
      const standingRes = await safeJsonFetch(
        `${baseUrl}/allowances`,
        {
          method: "POST",
          headers: {
            ...authHeaders,
            "content-type": "application/json",
            "idempotency-key": `takosumi-dl-${nonce}-s`,
          },
          body: JSON.stringify({
            method: settlementMethod.method,
            asset: settlementMethod.asset,
            maxAmount: limit,
            windowSeconds: null,
            clientReference: "takosumi-direct-login",
          }),
        },
        fetchImpl,
      );
      const standingId = extractAllowanceId(standingRes);
      if (standingId) return standingId;
      if (standingRes.status !== 402) return undefined;
    }

    // Expiring free-tier credits reject standing allowances (`windowSeconds: null`)
    // with HTTP 402. Fall back to a finite window bounded by the current billing
    // period end (or next UTC month start).
    const periodEndMs = await getTargetPeriodEndMs();
    const windowSeconds = finiteAllowanceWindowSeconds(
      periodEndMs,
      settlementMethod.maxWindowSeconds,
      nowMs,
    );
    if (windowSeconds === undefined) return undefined;

    const windowedRes = await safeJsonFetch(
      `${baseUrl}/allowances`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          "idempotency-key": `takosumi-dl-${nonce}-f`,
        },
        body: JSON.stringify({
          method: settlementMethod.method,
          asset: settlementMethod.asset,
          maxAmount: limit,
          windowSeconds,
          clientReference: "takosumi-direct-login",
        }),
      },
      fetchImpl,
    );
    return extractAllowanceId(windowedRes);
  } catch {
    // Allowance setup is best-effort so free Offerings still connect cleanly.
    return undefined;
  }
}

function pickReusableAllowance(
  items: readonly unknown[],
  settlementMethod: SelectedSettlementMethod,
  nowMs: number,
  options: {
    readonly allowanceWindow?: TakoformV1AllowanceWindow;
    readonly requestedLimit?: string;
    readonly targetPeriodEndMs?: number;
  } = {},
): string | undefined {
  const finiteOnly = options.allowanceWindow === "utc-month";
  const requestedLimitScaled = parseScaledDecimalAmount(options.requestedLimit);
  const maxPeriodEndMs =
    options.targetPeriodEndMs ?? nextUtcMonthStartMs(nowMs);
  let standingMatch: string | undefined;
  let finiteMatch: string | undefined;
  for (const item of items) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (
      !id ||
      item.status !== "active" ||
      item.method !== settlementMethod.method ||
      item.asset !== settlementMethod.asset
    ) {
      continue;
    }
    const available =
      typeof item.availableAmount === "string"
        ? parseScaledDecimalAmount(item.availableAmount)
        : parseScaledDecimalAmount(item.maxAmount);
    if (available === undefined || available <= 0n) continue;
    const isStanding =
      item.windowSeconds === null || item.windowSeconds === undefined;
    if (isStanding) {
      if (!finiteOnly) standingMatch ??= id;
      continue;
    }
    const expiresAtMs =
      typeof item.windowExpiresAt === "string"
        ? Date.parse(item.windowExpiresAt)
        : Number.NaN;
    if (
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= nowMs + EXISTING_ALLOWANCE_MIN_REMAINING_MS
    ) {
      continue;
    }
    if (finiteOnly) {
      if (expiresAtMs > maxPeriodEndMs) continue;
      const itemMaxAmount = parseScaledDecimalAmount(item.maxAmount);
      if (
        itemMaxAmount === undefined ||
        itemMaxAmount <= 0n ||
        (requestedLimitScaled !== undefined &&
          requestedLimitScaled > 0n &&
          itemMaxAmount > requestedLimitScaled)
      ) {
        continue;
      }
    }
    finiteMatch ??= id;
  }
  return finiteOnly ? finiteMatch : standingMatch ?? finiteMatch;
}

function extractAllowanceId(response: {
  readonly ok: boolean;
  readonly json: unknown;
}): string | undefined {
  if (!response.ok || !isRecord(response.json)) return undefined;
  const id = response.json.id;
  return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
}

function nextUtcMonthStartMs(nowMs: number): number {
  const nowDate = new Date(nowMs);
  return Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth() + 1,
    1,
    0,
    0,
    0,
  );
}

async function resolveTargetPeriodEndMs(
  baseUrl: string,
  authHeaders: Readonly<Record<string, string>>,
  nowMs: number,
  fetchImpl: TakoformV1Fetch,
): Promise<number> {
  try {
    const summaryRes = await safeJsonFetch(
      `${baseUrl}/billing/summary`,
      { method: "GET", headers: authHeaders },
      fetchImpl,
    );
    if (
      summaryRes.ok &&
      isRecord(summaryRes.json) &&
      typeof summaryRes.json.periodEnd === "string"
    ) {
      const parsed = Date.parse(summaryRes.json.periodEnd);
      if (Number.isFinite(parsed) && parsed > nowMs) {
        return parsed;
      }
    }
  } catch {
    // Fall back to next UTC month boundary.
  }
  return nextUtcMonthStartMs(nowMs);
}

function finiteAllowanceWindowSeconds(
  periodEndMs: number,
  maxWindowSeconds: number | null,
  nowMs: number,
): number | undefined {
  const remainingSeconds = Math.floor((periodEndMs - nowMs) / 1000);
  const rawSeconds = remainingSeconds - 60;
  if (rawSeconds < MIN_ALLOWANCE_WINDOW_SECONDS) return undefined;
  return maxWindowSeconds !== null
    ? Math.min(rawSeconds, maxWindowSeconds)
    : rawSeconds;
}

async function safeJsonFetch(
  url: string,
  init: RequestInit,
  fetchImpl: TakoformV1Fetch,
): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly json: unknown;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OUTBOUND_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
    });
    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Host returned an unexpected redirect.",
      );
    }
    const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
    let json: unknown;
    if (text.trim().length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { ok: response.ok, status: response.status, json };
  } catch (error) {
    if (error instanceof OpenTofuControllerError) throw error;
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Could not reach the Takoform v1 Host.",
    );
  } finally {
    clearTimeout(timer);
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (encoder.encode(text).byteLength > maxBytes) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Host response exceeded the maximum allowed size.",
      );
    }
    return text;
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
        await reader.cancel().catch(() => undefined);
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Host response exceeded the maximum allowed size.",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decoder.decode(merged);
}

async function deriveStateKey(secret: Uint8Array): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new ArrayBuffer(0),
      info: toArrayBuffer(encoder.encode(DIRECT_LOGIN_STATE_LABEL)),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function stateAad(subject: string): ArrayBuffer {
  return toArrayBuffer(
    encoder.encode(JSON.stringify([DIRECT_LOGIN_STATE_LABEL, subject])),
  );
}

async function sealLoginState(
  key: CryptoKey,
  state: SealedLoginState,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = encoder.encode(JSON.stringify(state));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: stateAad(state.subject),
      },
      key,
      toArrayBuffer(plaintext),
    ),
  );
  const packed = new Uint8Array(IV_BYTES + ciphertext.byteLength);
  packed.set(iv, 0);
  packed.set(ciphertext, IV_BYTES);
  return `${DIRECT_LOGIN_STATE_PREFIX}${base64UrlEncode(packed)}`;
}

async function openLoginState(
  key: CryptoKey,
  token: string,
  subject: string,
): Promise<SealedLoginState | undefined> {
  if (
    !token.startsWith(DIRECT_LOGIN_STATE_PREFIX) ||
    token.length > MAX_SEALED_STATE_LENGTH
  ) {
    return undefined;
  }
  const packed = base64UrlDecode(token.slice(DIRECT_LOGIN_STATE_PREFIX.length));
  if (!packed || packed.byteLength <= IV_BYTES + TAG_BYTES) return undefined;
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: toArrayBuffer(packed.subarray(0, IV_BYTES)),
          additionalData: stateAad(subject),
        },
        key,
        toArrayBuffer(packed.subarray(IV_BYTES)),
      ),
    );
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(plaintext));
  } catch {
    return undefined;
  }
  return isSealedLoginState(parsed) && parsed.subject === subject
    ? parsed
    : undefined;
}

function isValidLoginId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !/[\s\0]/u.test(value)
  );
}

function isSealedLoginState(value: unknown): value is SealedLoginState {
  if (!isRecord(value)) return false;
  return (
    typeof value.nonce === "string" &&
    value.nonce.length > 0 &&
    typeof value.endpoint === "string" &&
    typeof value.baseUrl === "string" &&
    isValidLoginId(value.loginId) &&
    typeof value.pollSecret === "string" &&
    value.pollSecret.length > 0 &&
    typeof value.subject === "string" &&
    value.subject.length > 0 &&
    typeof value.provider === "string" &&
    value.provider.length > 0 &&
    (value.scope === "personal" || value.scope === "workspace") &&
    typeof value.expiresAt === "number" &&
    Number.isFinite(value.expiresAt)
  );
}

const DECIMAL_AMOUNT_SCALE = 8;
const DECIMAL_AMOUNT_SCALE_FACTOR = 100_000_000n;

function parseScaledDecimalAmount(value: unknown): bigint | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const match = ALLOWANCE_LIMIT_RE.exec(trimmed);
  if (!match) return undefined;
  const whole = match[1]!;
  const frac = (match[2] ? match[2].slice(1) : "").padEnd(
    DECIMAL_AMOUNT_SCALE,
    "0",
  );
  return BigInt(whole) * DECIMAL_AMOUNT_SCALE_FACTOR + BigInt(frac);
}

function isPositiveDecimalAmount(value: string): boolean {
  const scaled = parseScaledDecimalAmount(value);
  return scaled !== undefined && scaled > 0n;
}

function normalizeAllowanceLimit(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a positive decimal string`);
  }
  const trimmed = value.trim();
  if (!isPositiveDecimalAmount(trimmed)) {
    throw new TypeError(`${label} must be a positive decimal string`);
  }
  return trimmed;
}

function parseUserAllowanceLimit(value: string): string {
  const trimmed = value.trim();
  if (!isPositiveDecimalAmount(trimmed)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "allowanceLimit must be a positive decimal amount.",
    );
  }
  return trimmed;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function base64UrlDecode(value: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/u.test(value)) return undefined;
  try {
    const padded = value
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(value.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    if (base64UrlEncode(bytes) !== value) return undefined;
    return bytes;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
