import { authLanguage } from "../../accounts/service/src/auth-page.ts";
import {
  AUTH_PRODUCTION_HOSTED_CLIENT,
  AUTH_PRODUCTION_ISSUER,
  AUTH_STAGING_CLIENTS,
  AUTH_STAGING_ISSUER,
} from "../../deploy/accounts-cloudflare/src/auth-target.ts";
import type { SharedAuthIdentity } from "./shared_auth_rpc.ts";
import { sha256Digest } from "../../core/shared/runtime/digest.ts";

/**
 * Direct external-OIDC Relying Party mode (ADR 0045).
 *
 * Speaks standard Authorization Code + PKCE (S256) + state + nonce + ES256
 * JWKS verification directly against the canonical Accounts issuer
 * (`https://auth.takos.jp` in production, `https://auth-staging.takos.jp` in
 * staging) and persists the verified session in an AES-256-GCM encrypted
 * `__Host-` cookie. No `env.HOSTED` Service Binding is required.
 */
export interface ExternalOidcEnvironment {
  readonly TAKOSUMI_ENVIRONMENT?: string;
  readonly TAKOSUMI_SHARED_AUTH_PROFILE?: string;
  readonly TAKOSUMI_SHARED_AUTH_ORIGIN?: string;
  readonly TAKOSUMI_SHARED_AUTH_ISSUER?: string;
  readonly TAKOSUMI_SHARED_AUTH_CLIENT_ID?: string;
  readonly TAKOSUMI_SHARED_AUTH_CLIENT_SECRET?: string;
  readonly TAKOSUMI_SHARED_AUTH_CLIENT_AUTH_METHOD?: string;
  readonly TAKOSUMI_SHARED_AUTH_SESSION_SECRET?: string;
  readonly TAKOSUMI_ACCOUNTS_ISSUER?: string;
  readonly TAKOSUMI_ACCOUNTS_HOSTED_PROD_CLIENT_SECRET?: string;
  readonly TAKOSUMI_ACCOUNTS_HOSTED_STAGE_CLIENT_SECRET?: string;
}

export interface ExternalOidcConfig {
  readonly environment: "staging" | "production";
  readonly origin: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientAuthMethod: "client_secret_basic" | "none";
  readonly clientSecret?: string;
  readonly sessionSecret: string;
  readonly redirectUri: string;
}

export const EXTERNAL_OIDC_TX_COOKIE = "__Host-takosumi_oidc_tx";
export const EXTERNAL_OIDC_SESSION_COOKIE = "__Host-takosumi_rp_session";

const TX_AAD = "takosumi.oidc.tx@v1";
const SESSION_AAD = "takosumi.oidc.session@v1";
const TX_TTL_MS = 10 * 60 * 1000;
const SESSION_MAX_AGE_SECONDS = 3 * 24 * 60 * 60;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_JWKS_BYTES = 64 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const CLOCK_SKEW_SECONDS = 60;
const MAX_COOKIE_VALUE_LENGTH = 3_800;

const STAGING_ORIGIN = new URL(AUTH_STAGING_CLIENTS[0].redirectUris[0]).origin;
const PRODUCTION_ORIGIN = new URL(AUTH_PRODUCTION_HOSTED_CLIENT.redirectUris[0]).origin;

interface OidcTransactionPayload {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface OidcSessionPayload {
  readonly accountId: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly issuer: string;
  readonly clientId: string;
  readonly sid?: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

interface JwkKeyEntry {
  readonly kid?: string;
  readonly kty?: string;
  readonly crv?: string;
  readonly use?: string;
  readonly alg?: string;
  readonly x?: string;
  readonly y?: string;
  readonly d?: unknown;
}

interface CachedJwks {
  readonly keys: readonly JwkKeyEntry[];
  readonly fetchedAt: number;
}

const jwksCache = new Map<string, CachedJwks>();
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function externalOidcConfigured(env: ExternalOidcEnvironment): boolean {
  return env.TAKOSUMI_SHARED_AUTH_ISSUER !== undefined;
}

/** Strict fail-closed config parser for direct external-OIDC RP mode. */
export function resolveExternalOidcConfig(env: ExternalOidcEnvironment): ExternalOidcConfig {
  if (
    env.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
    (env.TAKOSUMI_ENVIRONMENT !== "staging" && env.TAKOSUMI_ENVIRONMENT !== "production")
  ) {
    throw new TypeError("external OIDC configuration is invalid");
  }
  const expectedOrigin = env.TAKOSUMI_ENVIRONMENT === "production"
    ? PRODUCTION_ORIGIN
    : STAGING_ORIGIN;
  const expectedIssuer = env.TAKOSUMI_ENVIRONMENT === "production"
    ? AUTH_PRODUCTION_ISSUER
    : AUTH_STAGING_ISSUER;
  const defaultClient = env.TAKOSUMI_ENVIRONMENT === "production"
    ? AUTH_PRODUCTION_HOSTED_CLIENT
    : AUTH_STAGING_CLIENTS[0];

  const origin = exactHttpsOrigin(env.TAKOSUMI_SHARED_AUTH_ORIGIN);
  const issuer = exactHttpsOrigin(env.TAKOSUMI_SHARED_AUTH_ISSUER);
  if (origin !== expectedOrigin || issuer !== expectedIssuer) {
    throw new TypeError("external OIDC origin or issuer is invalid");
  }
  if (
    env.TAKOSUMI_ACCOUNTS_ISSUER !== undefined &&
    env.TAKOSUMI_ACCOUNTS_ISSUER !== issuer
  ) {
    throw new TypeError("external OIDC accounts issuer mismatch");
  }

  const clientId = env.TAKOSUMI_SHARED_AUTH_CLIENT_ID?.trim() || defaultClient.clientId;
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(clientId)) {
    throw new TypeError("external OIDC client ID is invalid");
  }

  const rawAuthMethod = env.TAKOSUMI_SHARED_AUTH_CLIENT_AUTH_METHOD?.trim();
  const clientAuthMethod = rawAuthMethod === undefined || rawAuthMethod === "" || rawAuthMethod === "client_secret_basic"
    ? "client_secret_basic"
    : rawAuthMethod === "none"
      ? "none"
      : (() => {
          throw new TypeError("external OIDC client auth method is invalid");
        })();

  let clientSecret: string | undefined;
  if (clientAuthMethod === "client_secret_basic") {
    const candidate = env.TAKOSUMI_SHARED_AUTH_CLIENT_SECRET ??
      (env.TAKOSUMI_ENVIRONMENT === "production"
        ? env.TAKOSUMI_ACCOUNTS_HOSTED_PROD_CLIENT_SECRET
        : env.TAKOSUMI_ACCOUNTS_HOSTED_STAGE_CLIENT_SECRET);
    if (typeof candidate !== "string" || candidate.trim().length === 0 || /[\r\n\u0000-\u001f\u007f]/u.test(candidate)) {
      throw new TypeError("external OIDC client secret is missing");
    }
    clientSecret = candidate;
  }

  const sessionSecret = env.TAKOSUMI_SHARED_AUTH_SESSION_SECRET;
  if (
    typeof sessionSecret !== "string" ||
    encoder.encode(sessionSecret).byteLength < 32 ||
    /[\u0000-\u001f\u007f]/u.test(sessionSecret)
  ) {
    throw new TypeError("external OIDC session secret is invalid");
  }

  return {
    environment: env.TAKOSUMI_ENVIRONMENT,
    origin,
    issuer,
    clientId,
    clientAuthMethod,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    sessionSecret,
    redirectUri: `${origin}/auth/oidc/callback`,
  };
}

/** Clear cached JWKS (for tests). */
export function clearExternalOidcJwksCache(): void {
  jwksCache.clear();
}

export interface ExternalOidcDependencies {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly revokeHostedGrant?: (input: { subject: string; sid: string }) => Promise<boolean>;
}

export async function handleExternalOidcRoute(
  request: Request,
  config: ExternalOidcConfig,
  deps: ExternalOidcDependencies = {},
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? Date.now;

  if (url.pathname === "/auth/oidc/login") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return methodNotAllowed("GET, HEAD");
    }
    if (
      [...url.searchParams.keys()].some(
        (key) => !["return", "return_to"].includes(key) || url.searchParams.getAll(key).length !== 1,
      ) ||
      (url.searchParams.has("return") && url.searchParams.has("return_to"))
    ) {
      return noStoreJson({ error: "invalid_request" }, 400);
    }
    const returnTo = safeLocalReturnPath(
      url.searchParams.get("return") ?? url.searchParams.get("return_to"),
      config.origin,
    ) ?? "/";
    const state = randomBase64Url(32);
    const nonce = randomBase64Url(32);
    const codeVerifier = randomBase64Url(32);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const currentMs = now();
    const tx: OidcTransactionPayload = {
      state,
      nonce,
      codeVerifier,
      returnTo,
      issuer: config.issuer,
      clientId: config.clientId,
      createdAt: currentMs,
      expiresAt: currentMs + TX_TTL_MS,
    };
    const sealedTx = await sealCookiePayload(tx, config.sessionSecret, TX_AAD);
    const authorize = new URL("/oauth/authorize", config.issuer);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", config.clientId);
    authorize.searchParams.set("redirect_uri", config.redirectUri);
    // The RP keeps its own sealed session cookie and does not retain an
    // issuer refresh token. Keep offline_access registered only for existing
    // grants that still need their original refresh chains.
    authorize.searchParams.set("scope", "openid email");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("nonce", nonce);
    authorize.searchParams.set("code_challenge", codeChallenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    if (authLanguage(request) === "ja") {
      authorize.searchParams.set("ui_locales", "ja");
    }
    const headers = new Headers({
      "cache-control": "no-store",
      vary: "Accept, Sec-Fetch-Site, Sec-Fetch-Mode, Origin",
    });
    headers.append("set-cookie", formatSetCookie(EXTERNAL_OIDC_TX_COOKIE, sealedTx, Math.floor(TX_TTL_MS / 1000)));
    // The dashboard holds a Web Lock and refuses HTTP redirects during fetch.
    // A redirect here makes it start a second transaction via /sign-in.
    // Negotiate only the response format. The client never gets the verifier.
    const origin = request.headers.get("origin");
    if (
      request.method === "GET" && url.origin === config.origin &&
      request.headers.get("accept") === "application/vnd.takosumi.hosted-browser-login+json" &&
      request.headers.get("sec-fetch-site") === "same-origin" &&
      request.headers.get("sec-fetch-mode") !== "navigate" &&
      (origin === null || origin === config.origin)
    ) {
      headers.set("x-content-type-options", "nosniff");
      return Response.json({ location: authorize.href }, { headers });
    }
    headers.set("location", authorize.href);
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/auth/oidc/callback") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const clearTx = formatClearCookie(EXTERNAL_OIDC_TX_COOKIE);
    const oauthError = url.searchParams.get("error");
    if (oauthError === "access_denied") {
      const headers = new Headers({
        location: `${config.origin}/sign-in?cancelled=1`,
        "cache-control": "no-store",
      });
      headers.append("set-cookie", clearTx);
      return new Response(null, { status: 302, headers });
    }
    if (oauthError !== null) {
      return responseWithCookie(noStoreJson({ error: "oidc_callback_failed" }, 400), clearTx);
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || code.length > 2_048 || !state || state.length > 512) {
      return responseWithCookie(noStoreJson({ error: "invalid_request" }, 400), clearTx);
    }
    const txCookie = readCookie(request.headers.get("cookie"), EXTERNAL_OIDC_TX_COOKIE);
    if (!txCookie) {
      return responseWithCookie(noStoreJson({ error: "invalid_state" }, 400), clearTx);
    }
    const currentMs = now();
    const tx = await openCookiePayload<OidcTransactionPayload>(
      txCookie,
      config.sessionSecret,
      TX_AAD,
      currentMs,
    );
    if (
      !tx ||
      tx.issuer !== config.issuer ||
      tx.clientId !== config.clientId ||
      typeof tx.state !== "string" ||
      typeof tx.nonce !== "string" ||
      typeof tx.codeVerifier !== "string" ||
      typeof tx.returnTo !== "string" ||
      !timingSafeEqualStrings(tx.state, state)
    ) {
      return responseWithCookie(noStoreJson({ error: "invalid_state" }, 400), clearTx);
    }
    const returnTo = safeLocalReturnPath(tx.returnTo, config.origin) ?? "/";
    let verified: OidcSessionPayload;
    try {
      const idToken = await exchangeAuthorizationCode(config, code, tx.codeVerifier, fetchImpl);
      verified = await verifyIdToken(idToken, config, tx.nonce, fetchImpl, currentMs);
    } catch {
      return responseWithCookie(noStoreJson({ error: "authentication_unavailable" }, 503), clearTx);
    }
    const sealedSession = await sealCookiePayload(verified, config.sessionSecret, SESSION_AAD);
    const maxAgeSeconds = Math.max(1, Math.floor((verified.expiresAt - currentMs) / 1000));
    const headers = new Headers({
      location: new URL(returnTo, config.origin).href,
      "cache-control": "no-store",
    });
    headers.append("set-cookie", clearTx);
    headers.append("set-cookie", formatSetCookie(EXTERNAL_OIDC_SESSION_COOKIE, sealedSession, maxAgeSeconds));
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/auth/oidc/logout") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (request.headers.get("origin") !== config.origin) return noStoreJson({ error: "csrf_failed" }, 403);
    const session = await readVerifiedExternalOidcSession(request, config, now());
    if (session?.sid) {
      if (!deps.revokeHostedGrant) return noStoreJson({ error: "logout_unavailable" }, 503);
      try {
        if (!await deps.revokeHostedGrant({ subject: session.accountId, sid: session.sid })) {
          return noStoreJson({ error: "logout_unavailable" }, 503);
        }
      } catch {
        return noStoreJson({ error: "logout_unavailable" }, 503);
      }
    }
    const headers = new Headers({
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    });
    headers.append("set-cookie", formatClearCookie(EXTERNAL_OIDC_SESSION_COOKIE));
    headers.append("set-cookie", formatClearCookie(EXTERNAL_OIDC_TX_COOKIE));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }

  if (url.pathname === "/auth/oidc/session") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const session = await readVerifiedExternalOidcSession(request, config, now());
    if (!session) {
      return noStoreJson({ authenticated: false }, 401);
    }
    // This is only an RP availability check. The dashboard deliberately
    // accepts one boolean field and obtains identity from its separate
    // authenticated bootstrap; never expose profile fields here.
    return noStoreJson({ authenticated: true }, 200);
  }

  return undefined;
}

export async function authenticateExternalOidcRequest(
  request: Request,
  config: ExternalOidcConfig,
  nowMs: number = Date.now(),
): Promise<SharedAuthIdentity> {
  const session = await readVerifiedExternalOidcSession(request, config, nowMs);
  if (!session) return { kind: "unauthenticated" };
  return {
    kind: "authenticated",
    accountId: session.accountId,
    ...(session.sid ? { sid: session.sid } : {}),
    ...(session.email ? { email: session.email } : {}),
    ...(typeof session.emailVerified === "boolean" ? { emailVerified: session.emailVerified } : {}),
  };
}

/** Server-only proof of the exact verified RP cookie used for an export.
 * Never return the cookie, its plaintext, or a credential to a browser. */
export async function readExternalOidcExportSession(
  request: Request,
  config: ExternalOidcConfig,
  nowMs: number = Date.now(),
): Promise<{ readonly accountId: string; readonly sid: string; readonly expiresAt: number;
  readonly sessionProof: string } | null> {
  if (new URL(request.url).origin !== config.origin) return null;
  const cookie = readCookie(request.headers.get("cookie"), EXTERNAL_OIDC_SESSION_COOKIE);
  if (!cookie) return null;
  const session = await readVerifiedExternalOidcSession(request, config, nowMs);
  if (!session?.sid || !/^hsid_[A-Za-z0-9_-]{43}$/u.test(session.sid)) return null;
  return {
    accountId: session.accountId, sid: session.sid, expiresAt: session.expiresAt,
    sessionProof: await sha256Digest(encoder.encode(
      JSON.stringify(["takosumi.state-export-rp-session@v1", config.origin, config.issuer, config.clientId, cookie])
    )),
  };
}

async function readVerifiedExternalOidcSession(
  request: Request,
  config: ExternalOidcConfig,
  nowMs: number,
): Promise<OidcSessionPayload | null> {
  const cookie = readCookie(request.headers.get("cookie"), EXTERNAL_OIDC_SESSION_COOKIE);
  if (!cookie) return null;
  const payload = await openCookiePayload<OidcSessionPayload>(
    cookie,
    config.sessionSecret,
    SESSION_AAD,
    nowMs,
  );
  if (
    !payload ||
    payload.issuer !== config.issuer ||
    payload.clientId !== config.clientId ||
    typeof payload.accountId !== "string" ||
    !/^[A-Za-z0-9_.:-]{1,128}$/u.test(payload.accountId) ||
    !Number.isSafeInteger(payload.issuedAt) ||
    !Number.isSafeInteger(payload.expiresAt) ||
    payload.issuedAt > nowMs + CLOCK_SKEW_SECONDS * 1000
  ) {
    return null;
  }
  const email = safeEmail(payload.email);
  return {
    accountId: payload.accountId,
    ...(email ? { email } : {}),
    ...(typeof payload.emailVerified === "boolean" ? { emailVerified: payload.emailVerified } : {}),
    issuer: payload.issuer,
    clientId: payload.clientId,
    ...(typeof payload.sid === "string" && /^[A-Za-z0-9_.:-]{1,128}$/u.test(payload.sid) ? { sid: payload.sid } : {}),
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
  };
}

async function exchangeAuthorizationCode(
  config: ExternalOidcConfig,
  code: string,
  codeVerifier: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    code_verifier: codeVerifier,
  });
  const headers = new Headers({
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded",
  });
  if (config.clientAuthMethod === "client_secret_basic") {
    const basic = btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret!)}`);
    headers.set("authorization", `Basic ${basic}`);
  } else {
    body.set("client_id", config.clientId);
  }
  const response = await fetchImpl(new URL("/oauth/token", config.issuer).href, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
  });
  if (
    response.redirected ||
    response.type === "opaqueredirect" ||
    !response.ok
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error("token_exchange_failed");
  }
  const raw = await readBoundedText(response, MAX_TOKEN_RESPONSE_BYTES);
  const parsed = JSON.parse(raw) as unknown;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>).id_token !== "string"
  ) {
    throw new Error("missing_id_token");
  }
  return (parsed as Record<string, unknown>).id_token as string;
}

async function verifyIdToken(
  token: string,
  config: ExternalOidcConfig,
  expectedNonce: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<OidcSessionPayload> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/u.test(part))) {
    throw new Error("invalid_id_token_format");
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = JSON.parse(decoder.decode(base64UrlDecode(headerPart))) as Record<string, unknown>;
  if (
    header.alg !== "ES256" ||
    (header.typ !== undefined && header.typ !== "JWT") ||
    (header.kid !== undefined && typeof header.kid !== "string")
  ) {
    throw new Error("invalid_id_token_header");
  }
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  let jwk = await findVerificationJwk(config.issuer, kid, false, fetchImpl, nowMs);
  if (!jwk) {
    jwk = await findVerificationJwk(config.issuer, kid, true, fetchImpl, nowMs);
  }
  if (!jwk) {
    throw new Error("signing_key_not_found");
  }
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: jwk.x,
      y: jwk.y,
      ext: true,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const signatureBytes = base64UrlDecode(signaturePart);
  const signingInput = encoder.encode(`${headerPart}.${payloadPart}`);
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    toArrayBuffer(signatureBytes),
    toArrayBuffer(signingInput),
  );
  if (!valid) {
    throw new Error("invalid_id_token_signature");
  }
  const claims = JSON.parse(decoder.decode(base64UrlDecode(payloadPart))) as Record<string, unknown>;
  const nowSec = Math.floor(nowMs / 1000);
  const audMatches = claims.aud === config.clientId || (
    Array.isArray(claims.aud) &&
    claims.aud.includes(config.clientId) &&
    (claims.aud.length === 1 || claims.azp === config.clientId)
  );
  if (
    claims.iss !== config.issuer ||
    !audMatches ||
    typeof claims.sub !== "string" ||
    !/^[A-Za-z0-9_.:-]{1,128}$/u.test(claims.sub) ||
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= nowSec - 30 ||
    typeof claims.iat !== "number" ||
    !Number.isFinite(claims.iat) ||
    claims.iat > nowSec + CLOCK_SKEW_SECONDS ||
    (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf > nowSec + CLOCK_SKEW_SECONDS)) ||
    typeof claims.nonce !== "string" ||
    !timingSafeEqualStrings(claims.nonce, expectedNonce)
  ) {
    throw new Error("invalid_id_token_claims");
  }
  const email = safeEmail(claims.email);
  return {
    accountId: claims.sub,
    ...(email ? { email } : {}),
    ...(typeof claims.email_verified === "boolean" ? { emailVerified: claims.email_verified } : {}),
    issuer: config.issuer,
    clientId: config.clientId,
    ...(typeof claims.sid === "string" && /^[A-Za-z0-9_.:-]{1,128}$/u.test(claims.sid) ? { sid: claims.sid } : {}),
    issuedAt: nowMs,
    expiresAt: nowMs + SESSION_MAX_AGE_SECONDS * 1000,
  };
}

async function findVerificationJwk(
  issuer: string,
  kid: string | undefined,
  forceRefresh: boolean,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<JwkKeyEntry | undefined> {
  let cached = jwksCache.get(issuer);
  if (!cached || forceRefresh || nowMs - cached.fetchedAt >= JWKS_CACHE_TTL_MS) {
    const response = await fetchImpl(new URL("/oauth/jwks", issuer).href, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
    });
    if (
      response.redirected ||
      response.type === "opaqueredirect" ||
      !response.ok
    ) {
      await response.body?.cancel().catch(() => {});
      throw new Error("jwks_fetch_failed");
    }
    const raw = await readBoundedText(response, MAX_JWKS_BYTES);
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !Array.isArray((parsed as Record<string, unknown>).keys)
    ) {
      throw new Error("jwks_invalid");
    }
    cached = {
      keys: (parsed as { keys: readonly JwkKeyEntry[] }).keys,
      fetchedAt: nowMs,
    };
    jwksCache.set(issuer, cached);
  }
  const candidates = cached.keys.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      entry.kty === "EC" &&
      entry.crv === "P-256" &&
      entry.d === undefined &&
      (entry.use === undefined || entry.use === "sig") &&
      (entry.alg === undefined || entry.alg === "ES256") &&
      typeof entry.x === "string" &&
      typeof entry.y === "string" &&
      (kid === undefined || entry.kid === kid),
  );
  return candidates.length === 1 ? candidates[0] : (kid !== undefined ? undefined : candidates[0]);
}

async function deriveCookieKey(secret: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(encoder.encode(secret)),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(encoder.encode("takosumi.external-oidc-rp@v1")),
      info: toArrayBuffer(encoder.encode("aes-256-gcm-cookie-key")),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function sealCookiePayload(
  payload: object,
  secret: string,
  aad: string,
): Promise<string> {
  const key = await deriveCookieKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(encoder.encode(aad)),
      },
      key,
      toArrayBuffer(plaintext),
    ),
  );
  const packed = new Uint8Array(iv.byteLength + ciphertext.byteLength);
  packed.set(iv, 0);
  packed.set(ciphertext, iv.byteLength);
  const encoded = `v1.${base64UrlEncode(packed)}`;
  if (encoded.length > MAX_COOKIE_VALUE_LENGTH) {
    throw new Error("cookie_payload_too_large");
  }
  return encoded;
}

async function openCookiePayload<T extends { readonly expiresAt: number }>(
  cookieValue: string,
  secret: string,
  aad: string,
  nowMs: number,
): Promise<T | null> {
  if (!cookieValue.startsWith("v1.") || cookieValue.length > MAX_COOKIE_VALUE_LENGTH) {
    return null;
  }
  try {
    const packed = base64UrlDecode(cookieValue.slice(3));
    if (packed.byteLength < 12 + 16 + 2) return null;
    const iv = packed.subarray(0, 12);
    const ciphertext = packed.subarray(12);
    const key = await deriveCookieKey(secret);
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(encoder.encode(aad)),
      },
      key,
      toArrayBuffer(ciphertext),
    );
    const parsed = JSON.parse(decoder.decode(new Uint8Array(plaintext))) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const expiresAt = (parsed as Record<string, unknown>).expiresAt;
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= nowMs) {
      return null;
    }
    return parsed as T;
  } catch {
    return null;
  }
}

function exactHttpsOrigin(raw: string | undefined): string {
  if (typeof raw !== "string" || !raw.trim() || raw !== raw.trim()) {
    throw new TypeError("invalid HTTPS origin");
  }
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.origin !== raw
  ) {
    throw new TypeError("invalid HTTPS origin");
  }
  return url.origin;
}

function safeLocalReturnPath(value: string | null, origin: string): string | undefined {
  if (
    !value ||
    value.length > 4096 ||
    encoder.encode(value).byteLength > 4096 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\\\u0000-\u0020\u007f]/u.test(value)
  ) {
    return undefined;
  }
  try {
    const target = new URL(value, origin);
    if (target.origin !== origin || target.username || target.password || target.pathname.startsWith("//")) {
      return undefined;
    }
    const destination = `${target.pathname}${target.search}${target.hash}`;
    return encoder.encode(destination).byteLength <= 4096 ? destination : undefined;
  } catch {
    return undefined;
  }
}

function safeEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 320 || /[\r\n\u0000-\u001f\u007f]/u.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return undefined;
}

function formatSetCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function formatClearCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function noStoreJson(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function responseWithCookie(response: Response, setCookie: string): Response {
  const headers = new Headers(response.headers);
  headers.append("set-cookie", setCookie);
  return new Response(response.body, { status: response.status, headers });
}

function methodNotAllowed(allow: string): Response {
  return Response.json({ error: "method_not_allowed" }, {
    status: 405,
    headers: { allow, "cache-control": "no-store" },
  });
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error("response_too_large");
  }
  return decoder.decode(new Uint8Array(buffer));
}

function randomBase64Url(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return base64UrlEncode(bytes);
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(encoder.encode(value)));
  return base64UrlEncode(new Uint8Array(digest));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/gu, "+").replace(/_/gu, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function timingSafeEqualStrings(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
