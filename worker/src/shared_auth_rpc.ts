import { authLanguage } from "../../accounts/service/src/auth-page.ts";
import type { CapsuleAuthorizeSessionResolver } from "../../accounts/service/src/oidc-routes.ts";
import {
  AUTH_PRODUCTION_HOSTED_CLIENT,
  AUTH_PRODUCTION_ISSUER,
  AUTH_STAGING_CLIENTS,
  AUTH_STAGING_ISSUER,
} from "../../deploy/accounts-cloudflare/src/auth-target.ts";
import {
  authenticateExternalOidcRequest,
  externalOidcConfigured,
  handleExternalOidcRoute,
  resolveExternalOidcConfig,
  type ExternalOidcConfig,
  type ExternalOidcEnvironment,
} from "./external_oidc_rp.ts";

export { externalOidcConfigured } from "./external_oidc_rp.ts";

/**
 * Optional operator authentication port. The private RP owns opaque sessions,
 * token custody and current issuer checks. No browser-supplied account context
 * enters this port as authority, and the stock OSS composition never enables it.
 */
export type SharedAuthIdentity =
  | {
      readonly kind: "authenticated";
      readonly accountId: string;
      /** Opaque hosted grant from the verified, encrypted external-OIDC RP session. */
      readonly sid?: string;
      readonly email?: string;
      readonly emailVerified?: boolean;
    }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "unavailable" };

export type SharedAuthWorkspace =
  | {
      readonly kind: "authorized";
      readonly accountId: string;
      readonly workspaceId: string;
      readonly role: "owner" | "admin" | "member" | "viewer";
    }
  | { readonly kind: "forbidden" }
  | { readonly kind: "unavailable" };

export interface SharedAuthRpc {
  fetchSharedAuth(request: Request): Promise<Response | null>;
  authenticateSharedAuth(request: Request): Promise<SharedAuthIdentity>;
  authenticateAppAuthorization?: CapsuleAuthorizeSessionResolver;
  resolveSharedAuthWorkspace(
    request: Request,
    workspaceId: string,
  ): Promise<SharedAuthWorkspace>;
  drainSharedAuthRevocations?(): Promise<void>;
}

/** Operator-supplied, approximate per-location admission, never identity. */
export interface SharedAuthLoginRateLimiter {
  limit(input: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

export interface SharedAuthEnvironment extends ExternalOidcEnvironment {
  readonly TAKOSUMI_SHARED_AUTH_PROFILE?: string;
  /** Retired ADR 0043 flag; non-undefined values fail closed at shared-auth ingress. */
  readonly TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION?: string;
  readonly TAKOSUMI_SHARED_AUTH_ORIGIN?: string;
  /**
   * Optional ADR 0043 standalone account origin (e.g. a Takoserver origin).
   * When configured, `/api/v1/billing/account` and `/account/payment-method`
   * return a thin, read-only handoff link to `<origin>/account` directly without
   * proxying billing HTML or requiring client-certificate mTLS.
   */
  readonly TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN?: string;
  readonly TAKOSUMI_HOSTED_AUTH_MAINTENANCE_ENABLED?: string;
  readonly TAKOSUMI_SHARED_AUTH_API_KEYS?: string;
  readonly TAKOSUMI_ENVIRONMENT?: string;
  readonly TAKOSUMI_ACCOUNTS_ISSUER?: string;
  readonly HOSTED?: unknown;
  readonly TAKOSUMI_FEDERATED_ASSERTION_ISSUER?: import("../../deploy/accounts-cloudflare/src/accounts-federated-assertion.ts").HostedFederatedAssertionPort;
  readonly HOSTED_OIDC_LOGIN_GLOBAL_RATE_LIMITER?: SharedAuthLoginRateLimiter;
  readonly HOSTED_OIDC_LOGIN_IP_RATE_LIMITER?: SharedAuthLoginRateLimiter;
}

const SHARED_AUTH_PATHS = new Set([
  "/auth/oidc/login",
  "/auth/oidc/callback",
  "/auth/oidc/logout",
  "/auth/oidc/session",
]);
const SHARED_AUTH_ABSENCE_HEADER = "x-takosumi-shared-auth-absent";
const BROWSER_AUTH_DEADLINE_MS = 40_000;
const SHARED_AUTH_CONTENTION_RETRY_MS = [300, 900, 1_800] as const;
const NOTIFICATION_PUSHER_ROUTE = /^\/api\/v1\/account\/notification-pushers(?:\/[^/]+)?$/u;
const BILLING_TRACE_HEADER = "x-takosumi-internal-billing-trace";
const BILLING_TRACE = /^brpc_[0-9a-f]{32}$/u;
const STAGING_HOSTED_RP = AUTH_STAGING_CLIENTS[0];
const STAGING_PLATFORM_ORIGIN = new URL(STAGING_HOSTED_RP.redirectUris[0]).origin;
const PRODUCTION_PLATFORM_ORIGIN = new URL(AUTH_PRODUCTION_HOSTED_CLIENT.redirectUris[0]).origin;

function sharedAppIssuerTarget(env: SharedAuthEnvironment): {
  readonly platformOrigin: string;
  readonly issuer: string;
  readonly clientId: string;
} | undefined {
  if (env.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account") return undefined;
  // External-OIDC RP mode delegates all OIDC issuance to the external issuer;
  // app.takosumi.com never mounts /oauth/authorize in this mode.
  if (externalOidcConfigured(env)) return undefined;
  if (
    env.TAKOSUMI_ENVIRONMENT === "staging" &&
    env.TAKOSUMI_SHARED_AUTH_ORIGIN === STAGING_PLATFORM_ORIGIN &&
    env.TAKOSUMI_ACCOUNTS_ISSUER === STAGING_PLATFORM_ORIGIN
  ) {
    return {
      platformOrigin: STAGING_PLATFORM_ORIGIN,
      issuer: AUTH_STAGING_ISSUER,
      clientId: STAGING_HOSTED_RP.clientId,
    };
  }
  if (
    env.TAKOSUMI_ENVIRONMENT === "production" &&
    env.TAKOSUMI_SHARED_AUTH_ORIGIN === PRODUCTION_PLATFORM_ORIGIN &&
    env.TAKOSUMI_ACCOUNTS_ISSUER === PRODUCTION_PLATFORM_ORIGIN
  ) {
    return {
      platformOrigin: PRODUCTION_PLATFORM_ORIGIN,
      issuer: AUTH_PRODUCTION_ISSUER,
      clientId: AUTH_PRODUCTION_HOSTED_CLIENT.clientId,
    };
  }
  return undefined;
}

export function sharedAuthConfigured(env: SharedAuthEnvironment): boolean {
  return env.TAKOSUMI_SHARED_AUTH_PROFILE !== undefined ||
    env.TAKOSUMI_SHARED_AUTH_ORIGIN !== undefined ||
    externalOidcConfigured(env);
}

type SharedAuthComposition =
  | {
      readonly mode: "external-oidc";
      readonly origin: string;
      readonly oidc: ExternalOidcConfig;
    }
  | {
      readonly mode: "hosted-rpc";
      readonly origin: string;
      readonly rpc: SharedAuthRpc;
    };

function composition(env: SharedAuthEnvironment): SharedAuthComposition | undefined {
  if (!sharedAuthConfigured(env)) return undefined;
  if (externalOidcConfigured(env)) {
    const oidc = resolveExternalOidcConfig(env);
    return { mode: "external-oidc", origin: oidc.origin, oidc };
  }
  if (
    env.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
    (env.TAKOSUMI_ENVIRONMENT !== "staging" && env.TAKOSUMI_ENVIRONMENT !== "production") ||
    typeof env.TAKOSUMI_SHARED_AUTH_ORIGIN !== "string"
  ) throw new TypeError("shared authentication configuration is invalid");
  if (
    env.TAKOSUMI_ENVIRONMENT === "production" &&
    (env.TAKOSUMI_SHARED_AUTH_ORIGIN !== PRODUCTION_PLATFORM_ORIGIN ||
      (env.TAKOSUMI_ACCOUNTS_ISSUER !== undefined &&
        env.TAKOSUMI_ACCOUNTS_ISSUER !== PRODUCTION_PLATFORM_ORIGIN))
  ) throw new TypeError("shared authentication configuration is invalid");
  const origin = new URL(env.TAKOSUMI_SHARED_AUTH_ORIGIN);
  if (
    origin.protocol !== "https:" ||
    origin.username || origin.password ||
    origin.origin !== env.TAKOSUMI_SHARED_AUTH_ORIGIN
  ) throw new TypeError("shared authentication origin is invalid");
  const rpc = env.HOSTED;
  if (!rpc || typeof rpc !== "object" ||
    typeof (rpc as Partial<SharedAuthRpc>).fetchSharedAuth !== "function" ||
    typeof (rpc as Partial<SharedAuthRpc>).authenticateSharedAuth !== "function" ||
    typeof (rpc as Partial<SharedAuthRpc>).resolveSharedAuthWorkspace !== "function") {
    throw new TypeError("shared authentication service is unavailable");
  }
  return { mode: "hosted-rpc", origin: origin.origin, rpc: rpc as SharedAuthRpc };
}

/** Reuse the existing cron cadence without entering an HTTP auth path. */
export async function runScheduledSharedAuthMaintenance(
  env: SharedAuthEnvironment,
  cron: unknown,
): Promise<void> {
  if (externalOidcConfigured(env)) return;
  const validMaintenanceTarget =
    env.TAKOSUMI_SHARED_AUTH_PROFILE === "shared-account" &&
    ((env.TAKOSUMI_ENVIRONMENT === "staging" &&
      env.TAKOSUMI_SHARED_AUTH_ORIGIN === STAGING_PLATFORM_ORIGIN) ||
      (env.TAKOSUMI_ENVIRONMENT === "production" &&
        env.TAKOSUMI_SHARED_AUTH_ORIGIN === PRODUCTION_PLATFORM_ORIGIN));
  if (
    cron !== "*/5 * * * *" ||
    env.TAKOSUMI_HOSTED_AUTH_MAINTENANCE_ENABLED !== "1" ||
    !validMaintenanceTarget
  ) return;

  try {
    const selected = composition(env);
    const rpc = selected?.mode === "hosted-rpc" ? selected.rpc : undefined;
    if (typeof rpc?.drainSharedAuthRevocations === "function") {
      await rpc.drainSharedAuthRevocations();
      return;
    }
  } catch {
    // Keep other scheduled maintenance independent. A later tick can resume
    // from Hosted's durable revocation state.
  }
  console.warn(JSON.stringify({ event: "hosted_auth_maintenance_failed" }));
}

function safeId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/u.test(value);
}

function safeSharedAuthEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 320 ||
    /[\r\n\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function isSharedStagingAppIssuer(env: SharedAuthEnvironment): boolean {
  return sharedAppIssuerTarget(env) !== undefined;
}

/** Select the shared Accounts key surface on its owning Worker. */
export function sharedStagingApiKeysEnabled(env: SharedAuthEnvironment): boolean {
  if (externalOidcConfigured(env)) {
    try {
      const oidc = resolveExternalOidcConfig(env);
      return env.TAKOSUMI_SHARED_AUTH_API_KEYS === "enabled" &&
        env.TAKOSUMI_ACCOUNTS_ISSUER === oidc.issuer;
    } catch {
      return false;
    }
  }
  return isSharedStagingAppIssuer(env) && env.TAKOSUMI_SHARED_AUTH_API_KEYS === "enabled";
}

function isSharedStagingAppAuthorizeRequest(request: Request, url: URL, platformOrigin = STAGING_PLATFORM_ORIGIN): boolean {
  return request.method === "GET" && url.origin === platformOrigin &&
    url.pathname === "/oauth/authorize" && !!url.searchParams.get("client_id") &&
    !request.headers.has("authorization");
}

async function waitForContentionRetry(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (delayMs <= 0) return true;
  return await new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(!signal?.aborted);
    }, delayMs);
  });
}

export function sharedStagingAppAuthorizeSessionResolver(
  env: SharedAuthEnvironment,
): CapsuleAuthorizeSessionResolver | undefined {
  const target = sharedAppIssuerTarget(env);
  if (!target) return undefined;
  return async (request) => {
    if (!isSharedStagingAppAuthorizeRequest(request, new URL(request.url), target.platformOrigin)) {
      return { kind: "unauthenticated" };
    }
    try {
      const selected = composition(env);
      if (selected?.mode !== "hosted-rpc") return { kind: "unavailable" };
      const rpc = selected.rpc;
      if (!rpc?.authenticateAppAuthorization) return { kind: "unavailable" };
      const deadline = Date.now() + BROWSER_AUTH_DEADLINE_MS;
      for (const delay of [0, ...SHARED_AUTH_CONTENTION_RETRY_MS]) {
        if (delay > 0) {
          const remainingBeforeWait = deadline - Date.now();
          if (remainingBeforeWait <= delay || !(await waitForContentionRetry(delay, request.signal))) {
            return { kind: "unavailable" };
          }
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0 || request.signal.aborted) return { kind: "unavailable" };
        const proof = await boundedRpc(
          () => rpc.authenticateAppAuthorization!(requestForRpc(request)), remaining,
        );
        if (proof?.kind === "unavailable") continue;
        if (proof?.kind === "unauthenticated") return { kind: "unauthenticated" };
        if (proof?.kind !== "authenticated" || !safeId(proof.subject) || !proof.subject.startsWith("tsub_") ||
            proof.issuer !== target.issuer || proof.clientId !== target.clientId ||
            !safeId(proof.sessionId) || !proof.sessionId.startsWith("hsid_") ||
            !Number.isSafeInteger(proof.identityGeneration) || proof.identityGeneration < 0 ||
            !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= Date.now()
        ) return { kind: "unavailable" };
        return proof;
      }
      return { kind: "unavailable" };
    } catch {
      return { kind: "unavailable" };
    }
  };
}

async function boundedRpc<T>(call: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("shared authentication unavailable")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function requestForRpc(request: Request, includeBody = false, billingTrace?: string): Request {
  // An allowlist prevents present and future public context headers from
  // becoming authenticated assertions at the private service boundary.
  const headers = new Headers();
  for (const name of ["cookie", "origin", "sec-fetch-site", "accept"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // Only send the display language on a browser login, never the preference list.
  if (includeBody && request.method === "GET" &&
    ["/auth/oidc/login", "/auth/oidc/callback"].includes(new URL(request.url).pathname) &&
    authLanguage(request) === "ja") {
    headers.set("accept-language", "ja");
  }
  if (includeBody) {
    const contentType = request.headers.get("content-type");
    if (contentType !== null) headers.set("content-type", contentType);
  }
  // This value is generated by the App billing handler, never copied from a
  // browser header and never interpreted as an authentication assertion.
  if (billingTrace !== undefined && BILLING_TRACE.test(billingTrace)) {
    headers.set(BILLING_TRACE_HEADER, billingTrace);
  }
  return new Request(request.url, {
    method: request.method,
    headers,
    ...(includeBody && request.method !== "GET" && request.method !== "HEAD"
      ? { body: request.body }
      : {}),
    redirect: "manual",
  });
}

export function sharedAuthUnavailableResponse(): Response {
  return Response.json({ error: "authentication_unavailable" }, {
    status: 503,
    headers: { "cache-control": "no-store" },
  });
}

/** Validate the existing operator opt-in before any alternate credential lane.
 * Authentication of an independent actor still belongs to its actual verifier. */
export function sharedAuthRequestFailure(
  request: Request,
  env: SharedAuthEnvironment,
): Response | undefined {
  if (!sharedAuthConfigured(env)) return undefined;
  try {
    composition(env);
  } catch {
    return sharedAuthUnavailableResponse();
  }
  if (/^Bearer\s/iu.test(request.headers.get("authorization") ?? "") &&
    (request.headers.has("cookie") || request.headers.has("x-takosumi-account-session"))) {
    return Response.json({ error: "unauthenticated" }, {
      status: 401, headers: { "cache-control": "no-store" },
    });
  }
  return undefined;
}

/** A retired issuer URL is only a help page for an actual browser navigation.
 * Never turn its untrusted OAuth query into a redirect, link, or page content. */
function retiredAppAuthorizeHelp(request: Request): Response | undefined {
  if (request.method !== "GET" ||
    request.headers.get("sec-fetch-mode") !== "navigate" ||
    request.headers.get("sec-fetch-dest") !== "document" ||
    !request.headers.get("accept")?.toLowerCase().includes("text/html") ||
    request.headers.has("authorization") ||
    request.headers.has("x-takosumi-account-session")) return undefined;

  const language = authLanguage(request);
  const ja = language === "ja";
  const title = ja
    ? "このアプリのログイン設定は更新が必要です"
    : "This app's sign-in configuration needs an update";
  const detail = ja
    ? "このアプリは以前のログイン先を使っているため、ログインを完了できません。"
    : "This app uses a previous sign-in address, so sign-in could not finish.";
  const next = ja
    ? "アプリの管理者にお知らせください。管理者の方はアプリを削除せず、アプリ名を添えて運営者に設定の移行をご相談ください。"
    : "Let the app owner know. If you manage this app, keep it installed and ask your operator to migrate its sign-in settings. Include the app name.";
  const privacy = ja
    ? "このページのURLは共有せず、タブを閉じてください。"
    : "Close this tab without sharing its address.";
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return new Response(`<!doctype html><html lang="${language}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style nonce="${nonce}">
:root{font:100%/1.75 system-ui,sans-serif;color:#202124;background:#f7f8fa}
body{margin:0;padding:clamp(1rem,7vw,5rem) 1rem}
main{max-width:32rem;margin:auto;padding:clamp(1.25rem,5vw,2.5rem);background:white;border:1px solid #dadce0;border-radius:1rem}
strong{font-size:.9rem;color:#485061}
h1{margin:.6em 0;font-size:clamp(1.35rem,5vw,1.7rem);line-height:1.4;text-wrap:balance}
p{margin:.75em 0;overflow-wrap:anywhere}
aside{margin-top:1.5rem;border-top:1px solid #dadce0;padding-top:1rem;font-size:.875rem;color:#485061}
</style></head><body><main><strong>Takosumi</strong><h1>${title}</h1>
<p>${detail}</p><p>${next}</p><aside>${privacy}</aside></main></body></html>`, {
    status: 404,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Product RP boundary only; the dedicated issuer's account routes retain
 * their own standard token/grant handler on the issuer origin. */
export async function handleSharedAuthAccountBoundaryRequest(
  request: Request,
  env: SharedAuthEnvironment,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const externalOidc = externalOidcConfigured(env);
  const legacyHumanPath = [
    "/sign-in",
    "/api/v1/auth",
    "/api/v1/account",
    "/api/v1/privacy",
    "/oauth/authorize",
    "/oauth/upstream",
    ...(externalOidc
      ? ["/.well-known/openid-configuration", "/oauth"]
      : []),
  ].some(
    (path) => url.pathname === path || url.pathname.startsWith(`${path}/`),
  );
  if (!sharedAuthConfigured(env) || !legacyHumanPath) {
    return undefined;
  }
  const ingressFailure = sharedAuthRequestFailure(request, env);
  if (ingressFailure) return ingressFailure;
  // This exact operation has its own operator-secret verifier in Accounts;
  // it never authenticates a human session. Keep that existing owner lane.
  if (request.method === "POST" &&
    /^\/api\/v1\/privacy\/requests\/prq_[a-z0-9]{20}\/complete$/u.test(url.pathname)) {
    return undefined;
  }
  try {
    const selected = composition(env);
    if (!selected) return sharedAuthUnavailableResponse();
    // Opt-in applies to the deployed product, including workers.dev, previews
    // and alternate routes. An unrecognized URL is never a legacy issuer.
    if (url.origin !== selected.origin) {
      return Response.json({ error: "not found" }, {
        status: 404, headers: { "cache-control": "no-store" },
      });
    }
    // The Accounts handler performs the registered-client and PKCE checks
    // before invoking the same composition's RP proof resolver.
    const appTarget = sharedAppIssuerTarget(env);
    if (appTarget && isSharedStagingAppAuthorizeRequest(request, url, appTarget.platformOrigin)) {
      return undefined;
    }
    if (url.pathname === "/sign-in") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return Response.json({ error: "method_not_allowed" }, {
          status: 405, headers: { allow: "GET, HEAD", "cache-control": "no-store" },
        });
      }
      if ([...url.searchParams.keys()].some((key) =>
        !["return", "return_to"].includes(key) || url.searchParams.getAll(key).length !== 1
      ) || (url.searchParams.has("return") && url.searchParams.has("return_to"))) {
        return Response.json({ error: "invalid_request" }, {
          status: 400, headers: { "cache-control": "no-store" },
        });
      }
      const login = new URL("/auth/oidc/login", selected.origin);
      const destination = sharedAuthLocalReturnPath(
        url.searchParams.get("return") ?? url.searchParams.get("return_to"),
        selected.origin,
      );
      // Unsafe legacy return values keep their existing fixed-login fallback.
      // The private RP validates and retains any accepted local destination.
      if (destination !== undefined) login.searchParams.set("return", destination);
      return new Response(null, { status: 302, headers: {
        location: login.href,
        "cache-control": "no-store",
      } });
    }
    if (url.pathname === "/api/v1/account/session/me") return undefined;
    // The account's notification pushers are served on the product host with
    // RP authentication (the platform's own handler): exactly the collection
    // and one item. Anything else under the prefix stays 404 here.
    if (NOTIFICATION_PUSHER_ROUTE.test(url.pathname)) return undefined;
    if (externalOidc && url.pathname === "/oauth/authorize") {
      const help = retiredAppAuthorizeHelp(request);
      if (help) return help;
    }
    return Response.json({ error: "not found" }, {
      status: 404, headers: { "cache-control": "no-store" },
    });
  } catch {
    return sharedAuthUnavailableResponse();
  }
}

function sharedAuthLocalReturnPath(value: string | null, origin: string): string | undefined {
  if (!value || value.length > 4096 || new TextEncoder().encode(value).byteLength > 4096 ||
    !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u0020\u007f]/u.test(value)) return undefined;
  try {
    const target = new URL(value, origin);
    // Dot-segment normalization must not produce a protocol-relative Location.
    if (target.origin !== origin || target.username || target.password || target.pathname.startsWith("//")) return undefined;
    const destination = `${target.pathname}${target.search}${target.hash}`;
    return new TextEncoder().encode(destination).byteLength <= 4096 ? destination : undefined;
  } catch {
    return undefined;
  }
}

function csrfValid(request: Request, origin: string): boolean {
  return request.method === "GET" || request.method === "HEAD" ||
    request.method === "OPTIONS" || request.headers.get("origin") === origin;
}

function hostedOidcLoginClientKey(value: string | null): string {
  if (value === null || value.length > 45) return "unknown";
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(value);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    return octets.every((octet) => octet <= 255)
      ? `ipv4:${octets.join(".")}` : "unknown";
  }
  try {
    const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    const halves = canonical.split("::");
    if (halves.length > 2) return "unknown";
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    if (canonical.includes("::") ? left.length + right.length >= 8 : left.length !== 8) return "unknown";
    const hextets = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
    if (hextets.some((part) => !/^[0-9a-f]{1,4}$/iu.test(part))) return "unknown";
    return `ipv6:${hextets.slice(0, 4).map((part) => Number.parseInt(part, 16).toString(16)).join(":")}::/64`;
  } catch {
    return "unknown";
  }
}

async function hostedOidcLoginAllowed(
  request: Request,
  env: SharedAuthEnvironment,
  waitActive: () => boolean,
): Promise<boolean> {
  const global = env.HOSTED_OIDC_LOGIN_GLOBAL_RATE_LIMITER;
  const client = env.HOSTED_OIDC_LOGIN_IP_RATE_LIMITER;
  if (!global || typeof global.limit !== "function" || !client || typeof client.limit !== "function") {
    throw new TypeError("shared login admission is unavailable");
  }
  async function allowed(limiter: SharedAuthLoginRateLimiter, key: string): Promise<boolean> {
    const result = await limiter.limit({ key });
    if (!result || typeof result.success !== "boolean") throw new TypeError("invalid shared login admission");
    return result.success;
  }
  if (!(await allowed(global, "hosted-oidc-login:global")) || !waitActive()) return false;
  // Evaluated at public ingress; never forward or use this header as identity.
  return await allowed(client, hostedOidcLoginClientKey(request.headers.get("cf-connecting-ip")));
}

export async function handleSharedAuthRouteRequest(
  request: Request,
  env: SharedAuthEnvironment,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!sharedAuthConfigured(env) && request.method === "GET" &&
    url.pathname === "/auth/oidc/session" && url.search === "") {
    // A browser fetch of an unmounted non-API path would otherwise receive
    // the dashboard SPA's HTML 200 from ASSETS. Reserve this one read as an
    // explicit absence so the ordinary shell can use its original bootstrap.
    return Response.json({ error: "not_found" }, {
      status: 404,
      headers: {
        "cache-control": "no-store",
        [SHARED_AUTH_ABSENCE_HEADER]: "1",
      },
    });
  }
  if (!SHARED_AUTH_PATHS.has(url.pathname) || !sharedAuthConfigured(env)) {
    return undefined;
  }
  if (request.headers.has("authorization") ||
    request.headers.has("x-takosumi-account-session")) {
    return Response.json({ error: "unauthenticated" }, {
      status: 401, headers: { "cache-control": "no-store" },
    });
  }
  try {
    const selected = composition(env);
    if (!selected) return undefined;
    if (url.origin !== selected.origin) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    if (!csrfValid(request, selected.origin)) {
      return Response.json({ error: "csrf_failed" }, {
        status: 403, headers: { "cache-control": "no-store" },
      });
    }
    if (selected.mode === "external-oidc" && request.method === "GET" && url.pathname === "/auth/oidc/session") {
      const identity = await authenticateSharedAuthRequest(request, env);
      if (identity?.kind === "unavailable") return sharedAuthUnavailableResponse();
      return Response.json({ authenticated: identity?.kind === "authenticated" }, {
        status: identity?.kind === "authenticated" ? 200 : 401,
        headers: { "cache-control": "no-store" },
      });
    }
    let waitActive = true;
    const response = await boundedRpc(
      async () => {
        if (request.method === "GET" && url.pathname === "/auth/oidc/login") {
          const allowed = await hostedOidcLoginAllowed(request, env, () => waitActive);
          // A late limiter result must not begin a new private operation after
          // the existing browser-route wait has already returned unavailable.
          if (!waitActive) throw new Error("shared login admission expired");
          if (!allowed) return Response.json({ error: "rate_limited" }, {
            status: 429,
            headers: { "cache-control": "no-store", "retry-after": "60" },
          });
        }
        return await (selected.mode === "external-oidc"
          ? handleExternalOidcRoute(request, selected.oidc, {
            ...(env.TAKOSUMI_FEDERATED_ASSERTION_ISSUER
              ? { revokeHostedGrant: (input) => env.TAKOSUMI_FEDERATED_ASSERTION_ISSUER!.revokeHostedGrantForSession(input) }
              : {}),
          })
          : selected.rpc.fetchSharedAuth(requestForRpc(request, true)));
      }, BROWSER_AUTH_DEADLINE_MS,
    ).finally(() => { waitActive = false; });
    if (!(response instanceof Response)) return sharedAuthUnavailableResponse();
    const headers = new Headers(response.headers);
    // Only the gateway's profile-OFF branch may mark route absence. A bound RP
    // cannot forge that provenance through the forwarded response headers.
    headers.delete(SHARED_AUTH_ABSENCE_HEADER);
    headers.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  } catch {
    return sharedAuthUnavailableResponse();
  }
}

/** Only an opaque grant previously returned by the authenticated RP is
 * accepted here. There is no browser path for this server-owned recheck. */
export async function reviewedInstallGrantCurrent(
  env: SharedAuthEnvironment, origin: string, subject: string, sid: string,
): Promise<boolean> {
  try {
    const auth = composition(env);
    const issuer = env.TAKOSUMI_FEDERATED_ASSERTION_ISSUER;
    if (auth?.mode !== "external-oidc" || auth.origin !== origin ||
      auth.oidc.issuer !== env.TAKOSUMI_ACCOUNTS_ISSUER ||
      !issuer || typeof issuer.isHostedGrantCurrent !== "function") return false;
    return await boundedRpc(() => issuer.isHostedGrantCurrent({ subject, sid }), 5_000) === true;
  } catch {
    return false;
  }
}

export async function authenticateSharedAuthRequest(
  request: Request,
  env: SharedAuthEnvironment,
  billingTrace?: string,
  options?: {
    readonly initialDashboardSession?: true;
    readonly browserAuthDeadline?: true;
    readonly timeoutMs?: number;
  },
): Promise<SharedAuthIdentity | { readonly kind: "unavailable"; readonly reportedByRp: true } | undefined> {
  if (!sharedAuthConfigured(env)) return undefined;
  // Explicit credentials have their own verifier; a failed bearer, forged
  // issuer-session header or raw account assertion cannot fall back to cookies.
  if (request.headers.has("authorization") ||
    request.headers.has("x-takosumi-account-session")) {
    return { kind: "unauthenticated" };
  }
  try {
    const selected = composition(env);
    if (!selected) return undefined;
    if (new URL(request.url).origin !== selected.origin) {
      return { kind: "unauthenticated" };
    }
    if (selected.mode === "external-oidc") {
      const identity = await authenticateExternalOidcRequest(request, selected.oidc);
      if (identity.kind !== "authenticated") return identity;
      if (!identity.sid) return { kind: "unauthenticated" };
      const status = env.TAKOSUMI_FEDERATED_ASSERTION_ISSUER;
      if (!status || typeof status.isHostedGrantCurrent !== "function") return { kind: "unavailable" };
      const timeoutMs = options?.timeoutMs ??
        (options?.initialDashboardSession || options?.browserAuthDeadline ? BROWSER_AUTH_DEADLINE_MS : 5_000);
      const current = await boundedRpc(() => status.isHostedGrantCurrent({ subject: identity.accountId, sid: identity.sid! }), timeoutMs);
      return current === true ? identity : { kind: "unauthenticated" };
    }
    const timeoutMs = options?.timeoutMs ??
      (options?.initialDashboardSession || options?.browserAuthDeadline ? BROWSER_AUTH_DEADLINE_MS : 5_000);
    const identity = await boundedRpc(
      () => selected.rpc.authenticateSharedAuth(requestForRpc(request, false, billingTrace)),
      timeoutMs,
    );
    if (identity?.kind === "unauthenticated") return { kind: "unauthenticated" };
    if (identity?.kind === "authenticated" && safeId(identity.accountId)) {
      const email = safeSharedAuthEmail(identity.email);
      return {
        kind: "authenticated",
        accountId: identity.accountId,
        ...(email ? { email } : {}),
        ...(typeof identity.emailVerified === "boolean"
          ? { emailVerified: identity.emailVerified }
          : {}),
      };
    }
    if (identity?.kind === "unavailable") return { kind: "unavailable", reportedByRp: true };
    return { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Read-only browser navigations may ride out a peer's in-flight RP refresh
 * within one bounded browser auth deadline. Never retry transport timeouts or
 * unauthenticated results, and never use this on state-changing requests. */
export async function authenticateSharedAuthWithContentionRetry(
  request: Request,
  env: SharedAuthEnvironment,
  billingTrace?: string,
): Promise<SharedAuthIdentity | { readonly kind: "unavailable"; readonly reportedByRp: true } | undefined> {
  if (request.method !== "GET") {
    return await authenticateSharedAuthRequest(request, env, billingTrace, { browserAuthDeadline: true });
  }
  const deadline = Date.now() + BROWSER_AUTH_DEADLINE_MS;
  let last: SharedAuthIdentity | { readonly kind: "unavailable"; readonly reportedByRp: true } | undefined;
  for (const delay of [0, ...SHARED_AUTH_CONTENTION_RETRY_MS]) {
    if (delay > 0) {
      const remainingBeforeWait = deadline - Date.now();
      if (remainingBeforeWait <= delay || !(await waitForContentionRetry(delay, request.signal))) {
        return last ?? { kind: "unavailable" };
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0 || request.signal.aborted) return last ?? { kind: "unavailable" };
    last = await authenticateSharedAuthRequest(request, env, billingTrace, { timeoutMs: remaining });
    if (!(last?.kind === "unavailable" && "reportedByRp" in last)) return last;
  }
  return last;
}

export async function resolveSharedAuthWorkspace(
  request: Request,
  env: SharedAuthEnvironment,
  accountId: string,
  workspaceId: string,
): Promise<SharedAuthWorkspace> {
  if (!safeId(accountId) || !safeId(workspaceId)) return { kind: "forbidden" };
  try {
    const selected = composition(env);
    if (!selected || new URL(request.url).origin !== selected.origin) {
      return { kind: "forbidden" };
    }
    if (selected.mode === "external-oidc") {
      // External-OIDC RP mode owns no env.HOSTED RPC; callers with Control D1
      // access check membership directly via ControlPlaneOperations.
      return { kind: "forbidden" };
    }
    const result = await boundedRpc(
      () => selected.rpc.resolveSharedAuthWorkspace(requestForRpc(request), workspaceId),
      5_000,
    );
    if (result?.kind === "forbidden") return { kind: "forbidden" };
    if (result?.kind === "authorized" &&
      result.accountId === accountId && result.workspaceId === workspaceId &&
      ["owner", "admin", "member", "viewer"].includes(result.role)) {
      return {
        kind: "authorized", accountId, workspaceId, role: result.role,
      };
    }
    return { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}
