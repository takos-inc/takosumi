import type { ProviderConnection } from "takosumi-contract/connections";
import { assertHostNotBlocked } from "takosumi-contract/reference/host-blocklist";

/** Canonical Edge Forms 2.0.0 Container Form ExactUrl. */
export const TAKOFORM_CONTAINER_FORM_URL =
  "https://edge.forms.takoform.com/forms/Container/2.0.0/" as const;
/** Canonical OCI launch capability matching Core's connection_runner admission check. */
export const TAKOFORM_CONTAINER_LAUNCH_CAPABILITY = "runner.oci.launch" as const;
/** Takoform-specific capability proving the Host supports Edge v2 Container launch. */
export const TAKOFORM_CONTAINER_V2_CAPABILITY =
  "takoform.edge-v2-container-launch.v1" as const;

export const TAKOFORM_PROVIDER_SOURCES = Object.freeze([
  "registry.opentofu.org/takos-inc/edge",
  "registry.terraform.io/takos-inc/edge",
  "takos-inc/edge",
  "registry.opentofu.org/takos-inc/takoform",
  "registry.terraform.io/takos-inc/takoform",
  "takos-inc/takoform",
] as const);

const TAKOFORM_PROVIDER_SOURCE_SET = new Set<string>(TAKOFORM_PROVIDER_SOURCES);
const MAX_PROBE_RESPONSE_BYTES = 65_536;
const MAX_SECRET_BYTES = 32_768;
const TOKEN_CONTROL_CHAR_PATTERN = /[\u0000-\u0020\u007f]/u;
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const OCI_REGISTRY_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::[1-9][0-9]{0,4})?$/u;
const OCI_REPO_SEGMENT_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;

export type TakoformContainerFetch = (
  input: Request | string,
  init?: RequestInit,
) => Promise<Response>;

export interface NormalizeTakoformHostOriginOptions {
  /**
   * Explicit staging-only opt-in to permit `*.workers.dev` Takoform Host origins.
   * Defaults to `false` (fail-closed) so production rejects `.workers.dev`.
   */
  readonly allowWorkersDev?: boolean;
}

export type TakoformContainerQualificationFailureReason =
  | "connection_invalid"
  | "deployment_only_connection"
  | "host_mismatch"
  | "token_inactive"
  | "container_form_unsupported"
  | "probe_unavailable";

export type TakoformContainerConnectionValidation =
  | {
      readonly ok: true;
      readonly hostOrigin: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "connection_invalid"
        | "deployment_only_connection"
        | "host_mismatch";
    };

export type TakoformContainerHostDiscovery =
  | {
      readonly ok: true;
      readonly hostOrigin: string;
      readonly baseUrl: string;
      readonly publicForms: boolean;
      readonly privateInputs: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "probe_unavailable";
    };

export type TakoformContainerQualificationResult =
  | {
      readonly ok: true;
      readonly hostOrigin: string;
      readonly baseUrl: string;
      readonly principal: string;
      readonly capabilities: readonly [
        typeof TAKOFORM_CONTAINER_LAUNCH_CAPABILITY,
        typeof TAKOFORM_CONTAINER_V2_CAPABILITY,
      ];
    }
  | {
      readonly ok: false;
      readonly reason: TakoformContainerQualificationFailureReason;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

function readEndpointHint(connection: ProviderConnection): string | undefined {
  const config = connection.scopeHints?.providerConfig;
  if (isRecord(config) && typeof config.endpoint === "string" && config.endpoint.trim()) {
    return config.endpoint.trim();
  }
  const settings = connection.scopeHints?.providerSettings;
  if (isRecord(settings) && typeof settings.endpoint === "string" && settings.endpoint.trim()) {
    return settings.endpoint.trim();
  }
  return undefined;
}

/**
 * Validates that a Takoform Host origin is a bare public `https://` origin
 * passing Takosumi's host SSRF blocklist (and rejecting `.workers.dev` unless
 * explicitly opted in for staging).
 */
export function normalizeTakoformHostOrigin(
  raw: string,
  options?: NormalizeTakoformHostOriginOptions,
): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > 512 ||
    raw !== raw.trim() ||
    /[\u0000-\u001f\u007f\s\\]/u.test(raw)
  ) {
    throw new TypeError("Takoform Host origin must be a valid public HTTPS origin");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError("Takoform Host origin must be a valid public HTTPS origin");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.origin !== raw.replace(/\/$/u, "")
  ) {
    throw new TypeError("Takoform Host origin must be an exact https:// origin");
  }
  const host = parsed.hostname.toLowerCase();
  const isBracketedIpv6 = host.startsWith("[") && host.endsWith("]");
  if (
    host.length === 0 ||
    host.endsWith(".") ||
    (!isBracketedIpv6 && !host.includes(".")) ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new TypeError("Takoform Host origin must be a public HTTPS host");
  }
  if (
    options?.allowWorkersDev !== true &&
    (host === "workers.dev" || host.endsWith(".workers.dev"))
  ) {
    throw new TypeError("Takoform Host origin cannot use workers.dev");
  }
  assertHostNotBlocked(host, "Takoform Host origin");
  return parsed.origin;
}

/**
 * Validates a digest-pinned OCI image reference per Edge Forms Container/2.0.0 `[CNT-1]`:
 * `<registry>/<repo>@sha256:<64-hex>` (tag-only references are rejected fail-closed).
 */
export function validatePinnedOciImageRef(
  imageRef: string,
  expectedDigest?: string,
): { readonly imageRef: string; readonly digest: `sha256:${string}` } {
  if (
    typeof imageRef !== "string" ||
    imageRef.length === 0 ||
    imageRef.length > 512 ||
    imageRef !== imageRef.trim() ||
    /[\u0000-\u0020\u007f]/u.test(imageRef)
  ) {
    throw new TypeError("Container image must be a digest-pinned OCI reference");
  }
  const atIndex = imageRef.indexOf("@");
  if (atIndex <= 0 || imageRef.indexOf("@", atIndex + 1) !== -1) {
    throw new TypeError("Container image must include an explicit @sha256 digest");
  }
  const namePart = imageRef.slice(0, atIndex);
  const digestPart = imageRef.slice(atIndex + 1);
  if (!SHA256_DIGEST_PATTERN.test(digestPart)) {
    throw new TypeError("Container image digest must match sha256:<64-hex>");
  }
  if (expectedDigest !== undefined && digestPart !== expectedDigest) {
    throw new TypeError("Container image digest does not match pinned Runner imageDigest");
  }
  const slashIndex = namePart.indexOf("/");
  if (slashIndex <= 0) {
    throw new TypeError("Container image must include an explicit OCI registry and repository");
  }
  const registry = namePart.slice(0, slashIndex);
  const repository = namePart.slice(slashIndex + 1);
  if (!OCI_REGISTRY_PATTERN.test(registry)) {
    throw new TypeError("Container image registry is invalid");
  }
  const portIndex = registry.lastIndexOf(":");
  if (portIndex !== -1) {
    const port = Number(registry.slice(portIndex + 1));
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new TypeError("Container image registry port is invalid");
    }
  }
  const registryHost = (portIndex === -1 ? registry : registry.slice(0, portIndex)).toLowerCase();
  if (
    registryHost === "localhost" ||
    registryHost.endsWith(".localhost") ||
    registryHost.endsWith(".local") ||
    registryHost.endsWith(".internal") ||
    registryHost.endsWith(".home.arpa")
  ) {
    throw new TypeError("Container image registry host must be public");
  }
  assertHostNotBlocked(registryHost, "Container image registry");
  const segments = repository.split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0 || !OCI_REPO_SEGMENT_PATTERN.test(segment))
  ) {
    throw new TypeError("Container image repository path must not contain tags or invalid segments");
  }
  return Object.freeze({
    imageRef,
    digest: digestPart as `sha256:${string}`,
  });
}

/**
 * Validates `Container/2.0.0` `registryAuthSecret` JSON payload:
 * strictly `{"username":"...","password":"..."}` or `{"bearer":"..."}`.
 */
export function validateTakoformRegistryAuthJson(raw: string): boolean {
  if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > MAX_SECRET_BYTES) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  const keys = Object.keys(parsed);
  if (keys.length === 1 && keys[0] === "bearer") {
    return typeof parsed.bearer === "string" && parsed.bearer.length > 0;
  }
  if (keys.length === 2 && Object.hasOwn(parsed, "username") && Object.hasOwn(parsed, "password")) {
    return (
      typeof parsed.username === "string" &&
      parsed.username.length > 0 &&
      typeof parsed.password === "string" &&
      parsed.password.length > 0
    );
  }
  return false;
}

/**
 * Static fail-closed admission check on a customer's Takoform v1 ProviderConnection.
 * Refuses deployment-only connections lacking `runner.oci.launch`, operator-owned
 * connections, unverified/expired connections, and Host origin mismatches.
 */
export function validateTakoformContainerConnection(
  connection: ProviderConnection | undefined,
  expectedHostOrigin?: string,
  options?: NormalizeTakoformHostOriginOptions & { readonly now?: () => number },
): TakoformContainerConnectionValidation {
  const now = options?.now ?? Date.now;
  if (
    !connection ||
    connection.kind !== undefined ||
    connection.status !== "verified" ||
    !connection.verifiedAt ||
    !Number.isFinite(Date.parse(connection.verifiedAt)) ||
    (connection.expiresAt !== undefined && !(Date.parse(connection.expiresAt) > now()))
  ) {
    return { ok: false, reason: "connection_invalid" };
  }

  const isTakoformProvider =
    connection.credentialRecipe?.id === "takoform-v1" ||
    TAKOFORM_PROVIDER_SOURCE_SET.has(connection.providerSource);
  if (!isTakoformProvider) {
    return { ok: false, reason: "connection_invalid" };
  }

  const verification = connection.credentialVerification;
  if (
    verification?.kind !== "takosumi.credential-verification@v1" ||
    !Array.isArray(verification.capabilities)
  ) {
    return { ok: false, reason: "connection_invalid" };
  }

  let normalizedExpected: string | undefined;
  if (expectedHostOrigin !== undefined) {
    try {
      normalizedExpected = normalizeTakoformHostOrigin(expectedHostOrigin, options);
    } catch {
      return { ok: false, reason: "host_mismatch" };
    }
  }

  const rawHint = readEndpointHint(connection);
  let normalizedHint: string | undefined;
  if (rawHint !== undefined) {
    try {
      normalizedHint = normalizeTakoformHostOrigin(rawHint, options);
    } catch {
      return { ok: false, reason: "connection_invalid" };
    }
  }

  const hostOrigin = normalizedHint ?? normalizedExpected;
  if (!hostOrigin) {
    return { ok: false, reason: "connection_invalid" };
  }
  if (normalizedExpected !== undefined && hostOrigin !== normalizedExpected) {
    return { ok: false, reason: "host_mismatch" };
  }

  if (!verification.capabilities.includes(TAKOFORM_CONTAINER_LAUNCH_CAPABILITY)) {
    return { ok: false, reason: "deployment_only_connection" };
  }

  return { ok: true, hostOrigin };
}

async function readBoundedJson(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown | undefined> {
  if (signal?.aborted || isRedirectResponse(response)) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!isJsonContentType(response.headers.get("content-type"))) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_PROBE_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const abortRead = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", abortRead, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PROBE_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener("abort", abortRead);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

async function probeJsonGet(
  fetchImpl: TakoformContainerFetch,
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ readonly status: number; readonly body: unknown } | null> {
  if (signal?.aborted) return null;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers,
    });
    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const body = await readBoundedJson(response, signal);
    if (signal?.aborted) return null;
    return { status: response.status, body };
  } catch {
    return null;
  }
}

/**
 * Discovers a Takoform v1 Host's same-origin API root via `/.well-known/takoform`.
 */
export async function discoverTakoformContainerHost(input: {
  readonly hostOrigin: string;
  readonly allowWorkersDev?: boolean;
  readonly fetch?: TakoformContainerFetch;
  readonly signal?: AbortSignal;
}): Promise<TakoformContainerHostDiscovery> {
  let hostOrigin: string;
  try {
    hostOrigin = normalizeTakoformHostOrigin(input.hostOrigin, {
      allowWorkersDev: input.allowWorkersDev,
    });
  } catch {
    return { ok: false, reason: "probe_unavailable" };
  }
  const fetchImpl = input.fetch ?? ((req, init) => globalThis.fetch(req, init));
  const probe = await probeJsonGet(
    fetchImpl,
    `${hostOrigin}/.well-known/takoform`,
    { accept: "application/json" },
    input.signal,
  );
  if (!probe || probe.status !== 200 || !isRecord(probe.body) || probe.body.api !== "takoform.com/v1") {
    return { ok: false, reason: "probe_unavailable" };
  }
  const v1 = isRecord(probe.body.v1) ? probe.body.v1 : undefined;
  const rawBaseUrl =
    (typeof probe.body.baseUrl === "string" && probe.body.baseUrl.trim()) ||
    (typeof v1?.baseUrl === "string" && v1.baseUrl.trim()) ||
    (typeof v1?.root === "string" && v1.root.trim()) ||
    "";
  if (!rawBaseUrl) {
    return { ok: false, reason: "probe_unavailable" };
  }
  let baseUrl: string;
  try {
    const parsed = new URL(rawBaseUrl, hostOrigin);
    if (
      parsed.protocol !== "https:" ||
      parsed.origin !== hostOrigin ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return { ok: false, reason: "probe_unavailable" };
    }
    baseUrl = parsed.toString().replace(/\/+$/u, "");
  } catch {
    return { ok: false, reason: "probe_unavailable" };
  }
  return Object.freeze({
    ok: true,
    hostOrigin,
    baseUrl,
    publicForms: probe.body.publicForms !== false,
    privateInputs: probe.body.privateInputs === true,
  });
}

/**
 * Live fail-closed qualification of a customer Takoform v1 bearer token against
 * the target Host's `/.well-known/takoform`, `/me`, and `/forms` endpoints to
 * confirm active authentication and Edge Forms `Container/2.0.0/` support.
 */
export async function verifyTakoformContainerLaunchToken(input: {
  readonly token: string;
  readonly hostOrigin: string;
  readonly allowWorkersDev?: boolean;
  readonly fetch?: TakoformContainerFetch;
  readonly signal?: AbortSignal;
}): Promise<TakoformContainerQualificationResult> {
  const { token, signal } = input;
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 4096 ||
    TOKEN_CONTROL_CHAR_PATTERN.test(token)
  ) {
    return { ok: false, reason: "token_inactive" };
  }

  const discovery = await discoverTakoformContainerHost({
    hostOrigin: input.hostOrigin,
    allowWorkersDev: input.allowWorkersDev,
    fetch: input.fetch,
    signal,
  });
  if (!discovery.ok) {
    return { ok: false, reason: "probe_unavailable" };
  }

  const fetchImpl = input.fetch ?? ((req, init) => globalThis.fetch(req, init));
  const authHeaders = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };

  // 1. Confirm the customer's Takoform bearer token is active and authorized.
  const me = await probeJsonGet(fetchImpl, `${discovery.baseUrl}/me`, authHeaders, signal);
  if (!me) return { ok: false, reason: "probe_unavailable" };
  if (me.status === 401 || me.status === 403) {
    return { ok: false, reason: "token_inactive" };
  }
  const principal =
    me.status === 200 && isRecord(me.body) && typeof me.body.principal === "string"
      ? me.body.principal.trim()
      : "";
  if (!principal) {
    return { ok: false, reason: "token_inactive" };
  }

  // 2. Confirm the Host advertises Edge Forms Container/2.0.0/.
  const formsUrl = `${discovery.baseUrl}/forms?form=${encodeURIComponent(TAKOFORM_CONTAINER_FORM_URL)}`;
  const forms = await probeJsonGet(fetchImpl, formsUrl, authHeaders, signal);
  if (!forms) return { ok: false, reason: "probe_unavailable" };
  if (forms.status === 401 || forms.status === 403) {
    return { ok: false, reason: "token_inactive" };
  }
  if (forms.status !== 200 || !isRecord(forms.body) || !Array.isArray(forms.body.items)) {
    return { ok: false, reason: "container_form_unsupported" };
  }
  const hasContainerForm = forms.body.items.some(
    (item) => isRecord(item) && item.form === TAKOFORM_CONTAINER_FORM_URL,
  );
  if (!hasContainerForm) {
    return { ok: false, reason: "container_form_unsupported" };
  }

  return Object.freeze({
    ok: true,
    hostOrigin: discovery.hostOrigin,
    baseUrl: discovery.baseUrl,
    principal,
    capabilities: Object.freeze([
      TAKOFORM_CONTAINER_LAUNCH_CAPABILITY,
      TAKOFORM_CONTAINER_V2_CAPABILITY,
    ] as const),
  });
}

/**
 * Full fail-closed qualification combining static ProviderConnection checks and
 * live Takoform v1 Host discovery + `Container/2.0.0/` support verification.
 */
export async function qualifyTakoformContainerConnection(input: {
  readonly connection: ProviderConnection | undefined;
  readonly token: string;
  readonly expectedHostOrigin: string;
  readonly allowWorkersDev?: boolean;
  readonly fetch?: TakoformContainerFetch;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}): Promise<TakoformContainerQualificationResult> {
  const staticCheck = validateTakoformContainerConnection(
    input.connection,
    input.expectedHostOrigin,
    { allowWorkersDev: input.allowWorkersDev, now: input.now },
  );
  if (!staticCheck.ok) return staticCheck;
  return verifyTakoformContainerLaunchToken({
    token: input.token,
    hostOrigin: staticCheck.hostOrigin,
    allowWorkersDev: input.allowWorkersDev,
    fetch: input.fetch,
    signal: input.signal,
  });
}
