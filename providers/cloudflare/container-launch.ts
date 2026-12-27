import type { ProviderConnection } from "takosumi-contract/connections";
import {
  CLOUDFLARE_ACCOUNT_ID_PATTERN,
  CLOUDFLARE_ACCOUNT_WORKERS_SUBDOMAIN_CAPABILITY,
  CLOUDFLARE_WORKERS_SUBDOMAIN_PATTERN,
  verifiedCloudflareAccountId,
} from "./connection-verification.ts";

/** Canonical OCI launch capability matching core's connection_runner admission check. */
export const CLOUDFLARE_CONTAINER_LAUNCH_CAPABILITY = "runner.oci.launch" as const;
/** Cloudflare-specific capability proving the token can manage account Containers. */
export const CLOUDFLARE_CONTAINERS_API_CAPABILITY =
  "cloudflare.account-containers-launch.v1" as const;

const CLOUDFLARE_API_ORIGIN = "https://api.cloudflare.com";
const CLOUDFLARE_API_PATH = "/client/v4";
const DEFAULT_CLOUDFLARE_API_BASE = `${CLOUDFLARE_API_ORIGIN}${CLOUDFLARE_API_PATH}`;
const MAX_PROBE_RESPONSE_BYTES = 65_536;
const TOKEN_CONTROL_CHAR_PATTERN = /[\u0000-\u0020\u007f]/u;
const APPLICATION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

export type CloudflareContainerFetch = (
  input: Request | string,
  init?: RequestInit,
) => Promise<Response>;

export type CloudflareContainerQualificationFailureReason =
  | "connection_invalid"
  | "deployment_only_connection"
  | "account_mismatch"
  | "token_inactive"
  | "containers_permission_missing"
  | "workers_permission_missing"
  | "probe_unavailable";

export type CloudflareContainerConnectionValidation =
  | {
      readonly ok: true;
      readonly accountId: string;
      readonly workersSubdomain: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "connection_invalid"
        | "deployment_only_connection"
        | "account_mismatch";
    };

export type CloudflareContainerQualificationResult =
  | {
      readonly ok: true;
      readonly accountId: string;
      readonly workersSubdomain: string;
      readonly capabilities: readonly [
        typeof CLOUDFLARE_CONTAINER_LAUNCH_CAPABILITY,
        typeof CLOUDFLARE_CONTAINERS_API_CAPABILITY,
      ];
    }
  | {
      readonly ok: false;
      readonly reason: CloudflareContainerQualificationFailureReason;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly pins Cloudflare API calls to `https://api.cloudflare.com/client/v4`
 * so customer Cloudflare API tokens can never be redirected to an arbitrary host.
 */
export function normalizeCloudflareApiBase(apiBaseUrl?: string): string {
  if (apiBaseUrl === undefined) return DEFAULT_CLOUDFLARE_API_BASE;
  let parsed: URL;
  try {
    parsed = new URL(apiBaseUrl);
  } catch {
    throw new TypeError("Invalid Cloudflare API base URL");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, "");
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== CLOUDFLARE_API_ORIGIN ||
    normalizedPath !== CLOUDFLARE_API_PATH ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new TypeError(
      "Cloudflare API base URL must be https://api.cloudflare.com/client/v4",
    );
  }
  return DEFAULT_CLOUDFLARE_API_BASE;
}

/**
 * Static fail-closed admission check on a customer's Cloudflare ProviderConnection.
 * Explicitly rejects deployment-only connections that lack `runner.oci.launch`,
 * operator-owned connections, unverified/expired connections, and account mismatches.
 */
export function validateCloudflareContainerConnection(
  connection: ProviderConnection | undefined,
  expectedAccountId?: string,
  now: () => number = Date.now,
): CloudflareContainerConnectionValidation {
  return validateCloudflareConnection(connection, expectedAccountId, now, true);
}

/** A deployment Connection identifies the account; only a separate private
 * Container host can grant launch. This never upgrades credential capabilities. */
export function validateCloudflarePrivateContainerHostConnection(
  connection: ProviderConnection | undefined,
  expectedAccountId: string,
  now: () => number = Date.now,
): CloudflareContainerConnectionValidation {
  return validateCloudflareConnection(connection, expectedAccountId, now, false);
}

function validateCloudflareConnection(
  connection: ProviderConnection | undefined,
  expectedAccountId: string | undefined,
  now: () => number,
  requireCredentialLaunch: boolean,
): CloudflareContainerConnectionValidation {
  if (
    !connection ||
    connection.kind !== undefined ||
    connection.status !== "verified" ||
    connection.providerSource !== "registry.opentofu.org/cloudflare/cloudflare" ||
    !connection.verifiedAt ||
    !Number.isFinite(Date.parse(connection.verifiedAt)) ||
    (connection.expiresAt !== undefined && !(Date.parse(connection.expiresAt) > now()))
  ) {
    return { ok: false, reason: "connection_invalid" };
  }

  const verification = connection.credentialVerification;
  const accountId = verifiedCloudflareAccountId(connection);
  const subdomain = connection.scopeHints?.providerSettings?.workersSubdomain;
  if (
    verification?.kind !== "takosumi.credential-verification@v1" ||
    !Array.isArray(verification.capabilities) ||
    !accountId ||
    typeof subdomain !== "string" ||
    !CLOUDFLARE_WORKERS_SUBDOMAIN_PATTERN.test(subdomain)
  ) {
    return { ok: false, reason: "connection_invalid" };
  }

  if (expectedAccountId !== undefined) {
    if (!CLOUDFLARE_ACCOUNT_ID_PATTERN.test(expectedAccountId) || accountId !== expectedAccountId) {
      return { ok: false, reason: "account_mismatch" };
    }
  }

  // A deployment-only Cloudflare token carries `cloudflare.account-workers-subdomain.v1`
  // without `runner.oci.launch`; never allow it to boot Runner Containers.
  if (
    !verification.capabilities.includes(CLOUDFLARE_ACCOUNT_WORKERS_SUBDOMAIN_CAPABILITY) ||
    (requireCredentialLaunch && !verification.capabilities.includes(CLOUDFLARE_CONTAINER_LAUNCH_CAPABILITY))
  ) {
    return { ok: false, reason: "deployment_only_connection" };
  }

  return { ok: true, accountId, workersSubdomain: subdomain };
}

async function readBoundedJson(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown | undefined> {
  if (
    signal?.aborted ||
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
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

async function probeGet(
  fetchImpl: CloudflareContainerFetch,
  url: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ readonly status: number; readonly body: unknown } | null> {
  if (signal?.aborted) return null;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
    });
    if (
      response.redirected ||
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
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
 * Live fail-closed qualification of a customer Cloudflare API token for launching
 * isolated Runner Containers in the exact target Cloudflare account.
 *
 * Security invariants:
 * - Never logs or embeds the token or raw Cloudflare API diagnostics in results/errors.
 * - Requires an active API token, exact target account match, Workers subdomain
 *   access, AND Cloudflare Containers applications API access (rejecting
 *   deployment-only Workers/DNS tokens fail-closed).
 */
export async function verifyCloudflareContainerLaunchToken(input: {
  readonly token: string;
  readonly accountId: string;
  readonly applicationId?: string;
  readonly apiBaseUrl?: string;
  readonly fetch?: CloudflareContainerFetch;
  readonly signal?: AbortSignal;
}): Promise<CloudflareContainerQualificationResult> {
  const { token, accountId, applicationId, signal } = input;
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 4096 ||
    TOKEN_CONTROL_CHAR_PATTERN.test(token)
  ) {
    return { ok: false, reason: "token_inactive" };
  }
  if (typeof accountId !== "string" || !CLOUDFLARE_ACCOUNT_ID_PATTERN.test(accountId)) {
    return { ok: false, reason: "account_mismatch" };
  }
  if (applicationId !== undefined && !APPLICATION_ID_PATTERN.test(applicationId)) {
    return { ok: false, reason: "containers_permission_missing" };
  }
  let apiBase: string;
  try {
    apiBase = normalizeCloudflareApiBase(input.apiBaseUrl);
  } catch {
    return { ok: false, reason: "probe_unavailable" };
  }
  const fetchImpl = input.fetch ?? ((req, init) => globalThis.fetch(req, init));

  // 1. Verify the token itself is explicitly active.
  const verify = await probeGet(fetchImpl, `${apiBase}/user/tokens/verify`, token, signal);
  if (!verify) return { ok: false, reason: "probe_unavailable" };
  if (verify.status === 401 || verify.status === 403) {
    return { ok: false, reason: "token_inactive" };
  }
  if (
    verify.status !== 200 ||
    !isRecord(verify.body) ||
    verify.body.success !== true ||
    !isRecord(verify.body.result) ||
    verify.body.result.status !== "active"
  ) {
    return { ok: false, reason: "token_inactive" };
  }

  // 2. Verify exact target account access (blocks cross-account tokens).
  const account = await probeGet(
    fetchImpl,
    `${apiBase}/accounts/${encodeURIComponent(accountId)}`,
    token,
    signal,
  );
  if (!account) return { ok: false, reason: "probe_unavailable" };
  if (account.status === 401 || account.status === 403 || account.status === 404) {
    return { ok: false, reason: "account_mismatch" };
  }
  if (
    account.status !== 200 ||
    !isRecord(account.body) ||
    account.body.success !== true ||
    !isRecord(account.body.result) ||
    account.body.result.id !== accountId
  ) {
    return { ok: false, reason: "account_mismatch" };
  }

  // 3. Verify Workers subdomain eligibility on the target account.
  const subdomainProbe = await probeGet(
    fetchImpl,
    `${apiBase}/accounts/${encodeURIComponent(accountId)}/workers/subdomain`,
    token,
    signal,
  );
  if (!subdomainProbe) return { ok: false, reason: "probe_unavailable" };
  if (subdomainProbe.status === 401 || subdomainProbe.status === 403) {
    return { ok: false, reason: "workers_permission_missing" };
  }
  const subdomain =
    isRecord(subdomainProbe.body) &&
    subdomainProbe.body.success === true &&
    isRecord(subdomainProbe.body.result)
      ? subdomainProbe.body.result.subdomain
      : undefined;
  if (
    subdomainProbe.status !== 200 ||
    typeof subdomain !== "string" ||
    !CLOUDFLARE_WORKERS_SUBDOMAIN_PATTERN.test(subdomain)
  ) {
    return { ok: false, reason: "workers_permission_missing" };
  }

  // 4. Verify Cloudflare Containers permission on the exact target account
  // (and pinned application when supplied). A deployment-only token fails
  // 401/403 here and is refused fail-closed.
  const containersUrl = applicationId
    ? `${apiBase}/accounts/${encodeURIComponent(accountId)}/containers/applications/${encodeURIComponent(applicationId)}`
    : `${apiBase}/accounts/${encodeURIComponent(accountId)}/containers/applications`;
  const containers = await probeGet(fetchImpl, containersUrl, token, signal);
  if (!containers) return { ok: false, reason: "probe_unavailable" };
  if (containers.status === 401 || containers.status === 403 || containers.status === 404) {
    return { ok: false, reason: "containers_permission_missing" };
  }
  if (
    containers.status !== 200 ||
    !isRecord(containers.body) ||
    containers.body.success !== true
  ) {
    return { ok: false, reason: "containers_permission_missing" };
  }
  if (applicationId) {
    if (!isRecord(containers.body.result) || containers.body.result.id !== applicationId) {
      return { ok: false, reason: "containers_permission_missing" };
    }
  } else if (!Array.isArray(containers.body.result)) {
    return { ok: false, reason: "containers_permission_missing" };
  }

  return Object.freeze({
    ok: true,
    accountId,
    workersSubdomain: subdomain,
    capabilities: Object.freeze([
      CLOUDFLARE_CONTAINER_LAUNCH_CAPABILITY,
      CLOUDFLARE_CONTAINERS_API_CAPABILITY,
    ] as const),
  });
}

/**
 * Full fail-closed qualification combining static connection verification and
 * live Cloudflare Containers token/account capability verification.
 */
export async function qualifyCloudflareContainerConnection(input: {
  readonly connection: ProviderConnection | undefined;
  readonly token: string;
  readonly expectedAccountId: string;
  readonly applicationId?: string;
  readonly apiBaseUrl?: string;
  readonly fetch?: CloudflareContainerFetch;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}): Promise<CloudflareContainerQualificationResult> {
  const staticCheck = validateCloudflareContainerConnection(
    input.connection,
    input.expectedAccountId,
    input.now,
  );
  if (!staticCheck.ok) return staticCheck;
  const live = await verifyCloudflareContainerLaunchToken({
    token: input.token,
    accountId: staticCheck.accountId,
    applicationId: input.applicationId,
    apiBaseUrl: input.apiBaseUrl,
    fetch: input.fetch,
    signal: input.signal,
  });
  if (!live.ok) return live;
  if (live.workersSubdomain !== staticCheck.workersSubdomain) {
    return { ok: false, reason: "account_mismatch" };
  }
  return live;
}
